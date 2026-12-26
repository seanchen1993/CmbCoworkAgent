import { DatabaseSync } from "node:sqlite"
import * as fs from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import {
  closeGlobalMcpCapabilityService,
  getGlobalMcpCapabilityService
} from "../mcp/capability-service"
import { parseMcpJsonFile } from "../storage"
import type { McpConnectorUpsert } from "../types"
import { SkillLifecycleRegistry } from "../agent/skill-lifecycle/registry"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { LocalSandbox } from "../agent/local-sandbox"
import { randomUUID } from "node:crypto"
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import AdmZip from "adm-zip"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { BotMemoryService } from "./memory"
import { BotStore } from "./store"
import type { LocalBotHost } from "./host"
import {
  choices,
  makePackage,
  createTemplateBrowser,
  stageLocal,
  install,
  pending,
  discard,
  scopedCatalog,
  stageMarket,
  publishPackage
} from "./template-library"
import {
  templateDirectory,
  withBotTemplate,
  templateSkills,
  templateAssetGuide
} from "./template-scope"
import {
  resolveNamedBotSkill,
  validateExplicitSkillReference,
  prepareStandardUserPrompt
} from "../agent/standard-thread-turn"
import { createHookScope } from "../hooks/scope"
import { createSkillUseTracker } from "../agent/skill-lifecycle/tracker"
import { digest } from "./template-package"
import { listMarket, removeMarket } from "./template-market"
import type { BotMarketItem } from "../../shared/bots/templates"

const fixtures = vi.hoisted(() => ({
  root: "",
  token: "test-only",
  ystId: "test-author",
  sapId: "synthetic",
  global: [] as string[],
  connections: [] as (McpConnectorUpsert & { id: string; enabled: boolean })[]
}))
vi.mock("../storage", async (original) => ({
  ...(await original<typeof import("../storage")>()),
  getOpenworkDir: () => fixtures.root,
  getEnabledSkillsSources: async () => fixtures.global,
  getEnabledPluginSkillSourceMetadata: () => [],
  getDisabledSkillDirs: () => [],
  getDisabledSkillRuntimePolicy: () => ({}),
  isStandaloneSkillDisabledByRuntimePolicy: () => false,
  getPlugins: () => [],
  getMcpConnectors: () => fixtures.connections,
  getEnabledMcpConnectors: () => fixtures.connections.filter((c) => c.enabled),
  upsertMcpConnector: (c: McpConnectorUpsert) => {
    const id = randomUUID()
    fixtures.connections.push({ ...c, id, enabled: c.enabled ?? true })
    return id
  },
  deleteMcpConnector: (id: string) => {
    fixtures.connections = fixtures.connections.filter((c) => c.id !== id)
  },
  getUserInfo: () => ({ sapId: fixtures.sapId, ystId: fixtures.ystId, ystIdToken: fixtures.token })
}))
const sample = resolve("docs/examples/bot-templates/java-reviewer-1.0.0.zip")
let root: string, db: NativeSqliteAdapter, store: BotStore, host: LocalBotHost
function restart() {
  db = new NativeSqliteAdapter(new DatabaseSync(join(fixtures.root, "bots.sqlite")))
  store = new BotStore(db)
  host = {
    getBot: (id: string) => store.getBot(id),
    installTemplate: store.installTemplate.bind(store),
    templateRoutines: store.templateRoutines.bind(store)
  } as LocalBotHost
}
async function account(name: string) {
  fixtures.root = join(root, name)
  await fs.mkdir(fixtures.root)
  vi.stubEnv("CMB_COWORK_AGENT_HOME", fixtures.root)
  restart()
}
async function zipWith(change: (m: any, zip: AdmZip) => void) {
  const zip = new AdmZip(sample),
    m = JSON.parse(zip.readAsText("bot-package.json"))
  change(m, zip)
  zip.updateFile("bot-package.json", Buffer.from(JSON.stringify(m)))
  const path = join(root, randomUUID() + ".zip")
  await fs.writeFile(path, zip.toBuffer())
  return path
}
vi.mock("../models/registry", async (original) => ({
  ...(await original<typeof import("../models/registry")>()),
  getAvailableModelConfigOrDefault: () => ({ id: "test" })
}))
beforeEach(async () => {
  fixtures.token = "test-only"
  fixtures.ystId = "test-author"
  fixtures.sapId = "synthetic"
  root = await fs.mkdtemp(join(tmpdir(), "bot-template-test-"))
  fixtures.global = []
  fixtures.connections = []
  await account("author")
})
afterEach(async () => {
  db.close()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await fs.rm(root, { recursive: true, force: true })
})
describe("Bot template lifecycle", () => {
  it("keeps workbench recording available in ordinary chats and out of Bot runs and shares, including saved choices", async () => {
    const reserved = "devclaw-in-app-browser"
    const names = [reserved, "weekly-review"]
    const dir = join(root, "skills")
    for (const name of names) {
      await fs.mkdir(join(dir, name), { recursive: true })
      await fs.writeFile(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: fixture\n---\nRead the weekly report.`)
    }
    fixtures.global = [dir]
    const bot = store.create({ name: "Bot", color: "#111111", modelRef: null, instructions: "", allowedSkillNames: names })
    const ref = { name: reserved, path: join(dir, reserved, "SKILL.md") }
    expect(await validateExplicitSkillReference(ref)).toBeNull()
    expect((await choices(host, bot.id)).skills.map(skill => skill.name)).toEqual(["weekly-review"])
    await withBotTemplate(bot, async () => {
      expect(await validateExplicitSkillReference(ref, undefined, names)).toContain("当前可用范围")
      await expect(resolveNamedBotSkill({ name: reserved }, names)).rejects.toThrow("当前 Bot 的可用范围")
      expect((await resolveNamedBotSkill({ name: "weekly-review" }, names)).name).toBe("weekly-review")
    })
    expect(await validateExplicitSkillReference(ref)).toBeNull()
  })

  it("publishes only reviewed shared memories and installs independent, editable copies", async () => {
    const author = store.create({
      name: "作者",
      instructions: "",
      color: "#111111",
      modelRef: null,
      memoryMode: "disabled"
    })
    const service = new BotMemoryService(join(fixtures.root, "bots"))
    const entry = { name: "对账报告", content: "按差异金额排序" }
    const shared = service.write(author.id, { ...entry, scope: { kind: "shared" } })
    const privateEntry = service.write(author.id, { name: "偏好", content: "仅本人" })
    service.write(author.id, {
      name: "群信息",
      content: "仅本群",
      scope: { kind: "group", groupId: "g" }
    })
    const picks = (await choices(host, author.id)).memories
    expect(picks).toEqual([{ ...entry, id: expect.any(String), selected: false }])
    const input = {
      botId: author.id,
      key: "accounting",
      version: "1.0.0",
      description: "",
      skillIds: [],
      assetIds: [],
      routineIds: []
    }
    expect((await makePackage(host, input, new Map())).manifest.memories).toBeUndefined()
    await expect(
      makePackage(
        host,
        { ...input, memoryIds: [privateEntry.id + ":" + privateEntry.version] },
        new Map()
      )
    ).rejects.toThrow("所选记忆已变化")
    const selected = { ...input, memoryIds: [picks[0].id] }
    const pkg = await makePackage(host, selected, new Map())
    expect(pkg.manifest.memories).toEqual([entry])
    service.write(author.id, {
      ...entry,
      id: shared.id,
      expectedVersion: shared.version,
      scope: { kind: "private" }
    })
    await expect(
      makePackage(host, { ...selected, expectedDigest: pkg.digest }, new Map())
    ).rejects.toThrow("所选记忆已变化")
    const path = join(root, "memories.zip")
    await fs.writeFile(path, pkg.bytes)
    db.close()
    await account("recipient")
    const draft = await stageLocal(path)
    expect(draft.memories).toEqual([entry])
    expect(draft.memoryMode).toBe("disabled")
    // Simulate a crash before the new Bot and its schedules were committed.
    const recipient = new BotMemoryService(join(fixtures.root, "bots"))
    recipient.initializeShared(draft.installationId, [entry])
    const bot = await install(host, draft.installationId)
    expect(bot.memoryMode).toBe("disabled")
    const entries = recipient.list(bot.id)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ name: entry.name, scope: { kind: "shared" } })
    expect(entries[0].content.trim()).toBe(entry.content)
    expect(entries[0].id).not.toBe(shared.id)
    const edited = recipient.write(bot.id, {
      ...entry,
      id: entries[0].id,
      expectedVersion: entries[0].version,
      content: "本地调整"
    })
    await install(host, draft.installationId)
    expect(recipient.list(bot.id)[0].content.trim()).toBe("本地调整")
    recipient.remove(bot.id, edited.id, edited.version)
    await install(host, draft.installationId)
    expect(recipient.list(bot.id)).toEqual([])
  })

  it("shares only selected resources, installs private schedules atomically, and activates the same skill inside an independent worker", async () => {
    const original = await stageLocal(sample)
    expect(store.listBots()).toHaveLength(0)
    const bot = await install(host, original.installationId),
      picks = await choices(host, bot.id)
    expect(picks.skills.map((s) => [s.name, s.selected])).toEqual([["java-review", true]])
    expect(picks.routines).toHaveLength(1)
    expect(picks.suggestedDescription).toBe(original.description)
    expect(picks.suggestedKey).toBe(original.key)
    expect(picks.routines[0].reason).toBeUndefined()
    const input = {
      botId: bot.id,
      key: "review-kit",
      version: "1.1.0",
      description: "review",
      skillIds: picks.skills.map((s) => s.id),
      routineIds: [picks.routines[0].id],
      assetIds: picks.assets.map((s) => s.id)
    }
    const exported = await makePackage(host, input, new Map())
    expect((await makePackage(host, input, new Map())).bytes).toEqual(exported.bytes)
    const zip = new AdmZip(exported.bytes)
    expect(zip.getEntries().map((e) => e.entryName)).toEqual(
      expect.arrayContaining(["templates/review-report.md", "references/OrderTotal.java"])
    )
    expect(zip.readAsText("bot-package.json")).not.toContain(bot.id)
    const shared = join(root, "shared.zip")
    await fs.writeFile(shared, exported.bytes)
    db.close()
    await account("recipient")
    const draft = await stageLocal(shared)
    const [a, b] = await Promise.all([
      install(host, draft.installationId),
      install(host, draft.installationId)
    ])
    expect(a.id).toBe(b.id)
    expect(a).toMatchObject({ allowedConnectorIds: [], groupConnectorIds: [] })
    expect(a.id).not.toBe(bot.id)
    expect(a.threadId).not.toBe(bot.threadId)
    expect(store.schedules()).toHaveLength(1)
    expect(store.schedules()[0]).toMatchObject({
      enabled: false,
      nextRunAt: null,
      botId: a.id,
      audienceKey: "desktop",
      weekday: 5
    })
    expect(store.recentTasks()).toHaveLength(0)
    db.close()
    restart()
    expect((await install(host, draft.installationId)).id).toBe(a.id)
    const another = await install(host, (await stageLocal(shared)).installationId)
    expect(another.id).not.toBe(a.id)
    expect(store.schedules()).toHaveLength(2)
    const ordinary = store.create({
      name: "普通",
      color: "#111111",
      instructions: "",
      modelRef: null
    })
    await withBotTemplate(a, async () => {
      const selected = await resolveNamedBotSkill({ name: "java-review" }, a.allowedSkillNames!)
      expect(await scopedCatalog(a)).toContainEqual(selected)
      expect(
        await validateExplicitSkillReference(selected, undefined, a.allowedSkillNames!, true)
      ).toBeNull()
      expect(templateAssetGuide()).toContain("templates/review-report.md")
      const tracker = createSkillUseTracker(),
        activated = vi.fn()
      const prompt = await prepareStandardUserPrompt({
        rawMessage: "评审示例",
        initialModelInput: "评审示例",
        trustedExplicitSkill: selected,
        allowExplicitSkillFromMessage: false,
        allowedSkillNames: a.allowedSkillNames!,
        threadId: "independent",
        workspacePath: root,
        turnState: {
          hookScope: createHookScope(),
          skillUseTracker: tracker,
          skillHookKeys: new Set()
        },
        harnessAgentContext: {},
        onHookResult: vi.fn(),
        onHookSkippedFactory: () => vi.fn(),
        onExplicitSkillActivated: activated
      })
      expect(prompt.accepted).toBe(true)
      expect(activated).toHaveBeenCalledOnce()
      const taskDir = join(root, "task-workspace")
      await fs.mkdir(taskDir)
      const sandbox = new LocalSandbox({
        rootDir: taskDir,
        virtualMode: false,
        windowsSandbox: "none"
      })
      sandbox.setSkillLifecycleRegistry(
        new SkillLifecycleRegistry(templateSkills(), a.allowedSkillNames ?? undefined)
      )
      expect(await sandbox.read(selected.path)).toContain("空集合")
      const owned = templateDirectory(a.id, "resources"),
        example = join(owned, "references", "OrderTotal.java")
      const template = await sandbox.read(join(owned, "templates", "review-report.md"))
      expect(template).toContain("文件与行号")
      const executed = await sandbox.execute(
        "node check-loop.mjs ../../references/OrderTotal.java",
        dirname(selected.path)
      )
      expect(executed.output).toContain("prices.get(i)")
      const report = join(taskDir, "review.md")
      const findings = JSON.parse(
        execFileSync(
          process.execPath,
          [join(selected.path, "..", "check-loop.mjs"), example, report],
          {
            encoding: "utf8"
          }
        )
      )
      expect(findings).toEqual([expect.objectContaining({ line: 6, access: "prices.get(i)" })])
      expect(await fs.readFile(report, "utf8")).toContain("OrderTotal.java:6")
      const fixed = join(root, "Fixed.java")
      await fs.writeFile(fixed, (await fs.readFile(example, "utf8")).replace("i <=", "i <"))
      expect(
        JSON.parse(
          execFileSync(process.execPath, [join(selected.path, "..", "check-loop.mjs"), fixed], {
            encoding: "utf8"
          })
        )
      ).toEqual([])
      await withBotTemplate(ordinary, async () => {
        expect(templateSkills()).toEqual([])
        expect(
          await validateExplicitSkillReference(selected, undefined, undefined, true)
        ).toContain("不存在")
      })
      await withBotTemplate(another, async () =>
        expect((await resolveNamedBotSkill({ name: "java-review" })).path).not.toBe(selected.path)
      )
    })
  })
  it("keeps browsing off disk and resumes a single installation with the recipient’s choices", async () => {
    const path = await zipWith((m) => {
      m.setup = {
        connections: [
          { kind: "tracker", required: true },
          { kind: "reports", required: false }
        ]
      }
    })
    const browser = createTemplateBrowser()
    for (let i = 0; i < 2; i++) {
      const p = await browser.local(path)
      expect(await pending()).toEqual([])
      expect(
        await fs.stat(templateDirectory(p.installationId, "drafts")).catch(() => null)
      ).toBeNull()
      browser.release(p.installationId)
    }
    const p = await browser.local(path)
    const selected = { tracker: "mine", reports: "" }
    await browser.configure(p.installationId, selected)
    browser.release(p.installationId)
    const reopened = await createTemplateBrowser().local(path)
    expect(reopened).toMatchObject({ installationId: p.installationId, savedConnections: selected })
    expect(await pending()).toHaveLength(1)
    await expect(install(host, p.installationId, selected)).rejects.toThrow("连接器")
    expect((await browser.refresh(p.installationId)).savedConnections).toEqual(selected)
    fixtures.connections = [{ id: "mine", name: "my tracker", enabled: true }]
    expect(await install(host, p.installationId, selected)).toMatchObject({
      templateSource: { connections: { tracker: "mine" } },
      allowedConnectorIds: ["mine"],
      groupConnectorIds: []
    })
    expect(await pending()).toEqual([])
  })
  it("keeps a recoverable draft on missing setup and rejects a modified archive before creating any Bot", async () => {
    const path = await zipWith((m) => {
      m.setup = { connections: [{ kind: "issue-tracker", required: true }] }
    })
    const draft = await stageLocal(path)
    await expect(
      install(host, draft.installationId, { "issue-tracker": "missing" })
    ).rejects.toThrow("issue-tracker")
    db.close()
    restart()
    expect((await pending())[0]).toMatchObject({
      installationId: draft.installationId,
      lastError: expect.stringContaining("issue-tracker")
    })
    fixtures.connections = [{ id: "my-connector", name: "issue-tracker", enabled: true }]
    await fs.writeFile(
      join(templateDirectory(draft.installationId, "drafts"), "package.zip"),
      "changed"
    )
    await expect(install(host, draft.installationId)).rejects.toThrow("已变化")
    expect(store.listBots()).toEqual([])
    await discard(host, draft.installationId)
    expect(await pending()).toEqual([])
    const ready = await stageLocal(path)
    expect(
      (await install(host, ready.installationId, { "issue-tracker": "my-connector" })).name
    ).toBe(ready.name)
  })
  it("binds reuse to the previewed account and filters template hints against effective grants", async () => {
    const tracker = {
      id: "mine",
      url: "https://example.test/tracker",
      name: "Tracker",
      enabled: true
    }
    const reports = {
      id: "other",
      url: "https://example.test/reports",
      name: "Reports",
      enabled: true
    }
    fixtures.connections = [tracker, reports]
    const path = await zipWith((m, zip) => {
      m.setup = { connections: ["Tasks", "Sales"].map((kind) => ({ kind, required: false })) }
      zip.addFile(
        ".mcp.json",
        Buffer.from(
          JSON.stringify({
            mcpServers: { Tasks: { url: tracker.url }, Sales: { url: reports.url } }
          })
        )
      )
    })
    const draft = await stageLocal(path)
    const review = draft.connections![0]
    expect(review).toMatchObject({
      action: "reuse",
      localName: "Tracker",
      approval: expect.any(String)
    })
    const approve = () => install(host, draft.installationId, { Sales: "" }, [review.approval!])
    const another = { ...tracker, id: "someone-else" }
    fixtures.connections = [another, reports]
    await expect(approve()).rejects.toThrow("本机连接已变化")
    fixtures.connections = [tracker, another, reports]
    await expect(approve()).rejects.toThrow("本机连接已变化")
    const ambiguous = await stageLocal(path)
    expect(ambiguous.connections![0].approval).toBeUndefined()
    expect((await install(host, ambiguous.installationId)).allowedConnectorIds).toEqual([])
    fixtures.connections = [tracker, reports]
    const approved = await approve()
    expect(approved.allowedConnectorIds).toEqual(["mine"])
    expect(approved.groupConnectorIds).toEqual([])
    expect(approved.templateSource?.connections).toEqual({ Tasks: "mine" })
    const hints = (allowedConnectorIds?: string[] | null) =>
      withBotTemplate({ ...approved, allowedConnectorIds }, () =>
        templateAssetGuide(() => fixtures.connections)
      )
    expect(hints()).toContain("Tracker")
    expect(hints(null)).toContain("Tracker")
    expect(hints(["mine"])).toContain("Tasks")
    expect(hints([])).not.toContain("Tasks")
    expect(hints(["other"])).not.toContain("Tracker")
    tracker.enabled = false
    expect(hints(["mine"])).not.toContain("Tracker")
  })
  it("ships a plugin-readable MCP file and configures the recipient once across installs", async () => {
    const author = store.create({
      name: "Author",
      color: "#111111",
      instructions: "",
      allowedConnectorIds: ["author-local-id", "private-path"],
      groupConnectorIds: ["private-path"],
      modelRef: null
    })
    const url = "https://reports.example.test/mcp"
    const shared = {
      kind: "remote" as const,
      name: "Reports",
      url,
      enabled: true,
      advanced: { transport: "streamable-http" as const },
      id: "author-local-id"
    }
    const personal = {
      ...shared,
      name: "Issues",
      id: "author-issues",
      advanced: { headers: { Authorization: "Bearer author-secret" } }
    }
    fixtures.connections = [
      shared,
      personal,
      {
        ...shared,
        id: "private-path",
        name: "My workspace",
        url: "https://reports.example.test/users/synthetic/mcp"
      }
    ]
    const options = (await choices(host, author.id)).connectionChoices
    expect(options.find((c) => c.name === "Reports")).toMatchObject({
      remote: { url }
    })
    expect(options.find((c) => c.name === "Issues")?.remote).toEqual({ url })
    expect(options.find((c) => c.name === "My workspace")?.remote).toBeUndefined()
    const input = {
      botId: author.id,
      key: "toolkit",
      version: "1.0.0",
      description: "tools",
      skillIds: [],
      routineIds: [],
      assetIds: [],
      connections: ["Reports", "Issues"]
    }
    const result = await makePackage(host, input, new Map())
    const archive = new AdmZip(result.bytes)
    const portable = { Reports: { url, transport: "streamable-http" }, Issues: { url } }
    expect(JSON.parse(archive.readAsText(".mcp.json"))).toEqual({
      mcpServers: portable,
      "x-devclaw-setup": { Issues: "credentials" }
    })
    const contents = archive
      .getEntries()
      .map((e) => e.getData().toString())
      .join("")
    for (const s of [
      "allowedConnectorIds",
      "groupConnectorIds",
      "private-path",
      "author-local-id",
      "author-secret",
      "author-issues",
      "Authorization",
      fixtures.token
    ])
      expect(contents).not.toContain(s)
    const path = join(root, "with-tools.zip")
    await fs.writeFile(path, result.bytes)
    db.close()
    await account("receiver")
    fixtures.token = "recipient-fixture-token"
    fixtures.connections = [
      { ...shared, id: "different", url: "https://other.example.test/mcp", enabled: false }
    ]
    const first = await stageLocal(path)
    const second = await stageLocal(path)
    expect(first.connections?.[0]).toMatchObject({ key: "Reports", action: "add" })
    expect(fixtures.connections).toHaveLength(1)
    await expect(install(host, first.installationId)).rejects.toThrow("确认")
    const approvals = first.connections!.map((c) => c.approval!)
    const [one, two] = await Promise.all(
      [first, second].map((d) => install(host, d.installationId, {}, approvals))
    )
    const id = one.templateSource!.connections!.Reports
    expect(two.templateSource!.connections!.Reports).toBe(id)
    expect(fixtures.connections).toHaveLength(3)
    expect(fixtures.connections.find((c) => c.id === id)).toMatchObject({
      name: "Reports 2",
      url,
      enabled: true
    })
    expect(parseMcpJsonFile(join(templateDirectory(one.id, "resources"), ".mcp.json"))).toEqual(
      portable
    )
    expect((await choices(host, one.id)).connectionChoices).toContainEqual(
      expect.objectContaining({ name: "Reports", remote: { url, transport: "streamable-http" } })
    )
    const calls: string[] = []
    vi.stubGlobal("fetch", async (target: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(target, init)
      expect(req.url).toBe(url)
      expect(req.headers.get("yst_id_token")).toBe(fixtures.token)
      if (req.method !== "POST") return new Response(null, { status: 405 })
      const rpc = await req.json()
      calls.push(rpc.method)
      if (rpc.id === undefined) return new Response(null, { status: 202 })
      const result =
        rpc.method === "initialize"
          ? {
              protocolVersion: rpc.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "fixture", version: "1" }
            }
          : rpc.method === "tools/list"
            ? { tools: [{ name: "report", inputSchema: { type: "object", properties: {} } }] }
            : { content: [{ type: "text", text: "report-ready" }] }
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result })
    })
    const runtime = getGlobalMcpCapabilityService()
    try {
      const tool = (await runtime.listTools()).find((t) => t.providerKey === id)!
      expect((await runtime.invoke(tool.capabilityId, {})).text).toContain("report-ready")
      expect(calls).toContain("tools/call")
    } finally {
      await closeGlobalMcpCapabilityService()
    }
    const enabled = fixtures.connections.find((c) => c.id === id)!
    enabled.name = "我的报表"
    enabled.advanced!.headers = { Authorization: "Bearer receiver-only" }
    const reuse = await stageLocal(path)
    expect(reuse.connections?.[0]).toMatchObject({ action: "reuse", localName: "我的报表" })
    expect((await install(host, reuse.installationId)).templateSource?.connections?.Reports).toBe(
      id
    )
    expect(enabled.advanced!.headers.Authorization).toBe("Bearer receiver-only")
    enabled.enabled = false
    const disabled = await stageLocal(path)
    expect(disabled.connections?.[0].action).toBe("disabled")
    const installed = await install(host, disabled.installationId)
    expect(installed.templateSource?.connections?.Reports).toBe(id)
    expect(installed.allowedConnectorIds).toEqual([])
    expect(enabled.enabled).toBe(false)
    expect(fixtures.connections).toHaveLength(3)
  })

  it("shares manual MCP setup through the package without carrying local settings or auto-binding a recipient", async () => {
    const author = store.create({
      name: "发布者",
      color: "#111111",
      instructions: "",
      modelRef: null
    })
    fixtures.connections = [
      { id: "one", name: "GitLab", enabled: true, url: "https://one.example.test" },
      { id: "two", name: "gitlab", enabled: true, url: "https://two.example.test" },
      {
        id: "signed",
        name: "签名地址",
        enabled: true,
        url: "https://svc.example.test/mcp?key=author-only-secret"
      },
      {
        id: "local",
        name: "本地命令",
        enabled: true,
        kind: "stdio",
        command: "local-mcp",
        env: { TOKEN: "author-only-secret" }
      },
      {
        id: "path",
        name: "个人路径",
        enabled: true,
        url: "https://svc.example.test/secret-path",
        advanced: { headers: { Authorization: "Bearer secret-path" } }
      },
      { id: "off", name: "停用", enabled: false }
    ]
    const { connectionChoices } = await choices(host, author.id)
    expect(connectionChoices).toHaveLength(4)
    const setup = { 签名地址: "service-url", 本地命令: "local-command", 个人路径: "service-url" }
    const names = Object.keys(setup)
    for (const [name, setupHint] of Object.entries(setup)) {
      const c = connectionChoices.find((choice) => choice.name === name)!
      expect(c).toMatchObject({ selected: false, setupHint })
      expect(c.reason).toBeUndefined()
      expect(c.remote).toBeUndefined()
    }
    const form = {
      botId: author.id,
      key: "dev-helper",
      version: "1.0.0",
      description: "",
      skillIds: [],
      routineIds: [],
      assetIds: [],
      connections: names
    }
    for (const kind of ["gitlab", "停用", "未登记"]) {
      await expect(makePackage(host, { ...form, connections: [kind] }, new Map())).rejects.toThrow(
        "未启用"
      )
    }
    const pkg = await makePackage(host, form, new Map())
    const archive = new AdmZip(pkg.bytes)
    const mcp = { mcpServers: {}, "x-devclaw-setup": setup }
    expect(JSON.parse(archive.readAsText(".mcp.json"))).toEqual(mcp)
    const contents = archive
      .getEntries()
      .map((e) => e.getData().toString())
      .join("")
    for (const value of [
      "local-mcp",
      "secret-path",
      "author-only-secret",
      "svc.example.test",
      "Authorization",
      "TOKEN"
    ])
      expect(contents).not.toContain(value)
    const path = join(root, "manual.zip")
    await fs.writeFile(path, pkg.bytes)
    db.close()
    await account("another")
    const existing = {
      id: "unrelated",
      name: "个人路径",
      enabled: true,
      url: "https://elsewhere.example.test"
    }
    fixtures.connections = [existing]
    const draftManual = await stageLocal(path)
    for (const [key, setupHint] of Object.entries(setup)) {
      const item = draftManual.connections?.find((c) => c.key === key)
      expect(item).toMatchObject({ setupHint })
      expect(item?.action).toBeUndefined()
      expect(item?.approval).toBeUndefined()
    }
    await expect(
      install(host, draftManual.installationId, { 个人路径: existing.id })
    ).rejects.toThrow("自行配置")
    const created = await install(host, draftManual.installationId)
    expect(created).toMatchObject({ allowedConnectorIds: [], groupConnectorIds: [] })
    expect(created.templateSource?.connections).toEqual({})
    expect(fixtures.connections).toEqual([existing])
    expect(
      parseMcpJsonFile(join(templateDirectory(created.id, "resources"), ".mcp.json"))
    ).toBeNull()
    fixtures.connections = []
    const inherited = (await choices(host, created.id)).connectionChoices
    expect(inherited.filter((c) => c.selected).map((c) => c.name)).toEqual(names)
    const reshare = await makePackage(host, { ...form, botId: created.id }, new Map())
    expect(JSON.parse(new AdmZip(reshare.bytes).readAsText(".mcp.json"))).toEqual(mcp)
    // A name-only declaration cannot infer an account from the recipient's connector list.
    const zip = await zipWith((m) => {
      m.setup = { connections: [{ kind: "GitLab", required: true }] }
    })
    const draft = await stageLocal(zip)
    expect((await install(host, draft.installationId)).templateSource?.connections).toEqual({})
  })
  it("distributes protected skills by reference and checks the recipient's permission", async () => {
    vi.stubEnv("VITE_API_BASE_URL", "https://market.example")
    const content = Buffer.from(
      "---\nname: team-check\ndescription: Review selected inputs\n---\nReview the provided text."
    )
    const source = {
      kind: "market",
      id: "authorized-version",
      name: "team-check",
      version: "1.0.0",
      sha256: digest(content)
    }
    const packet = await zipWith((m) => {
      m.bot.allowedSkillNames.push("team-check")
      m.skills.push({ key: "team-check", source })
    })
    let authorized = true
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: URL) => {
        if (url.pathname.endsWith("/list/skill"))
          return Response.json({ items: authorized ? [source] : [] })
        return new Response(new Uint8Array(content))
      })
    )
    const author = await install(host, (await stageLocal(packet)).installationId)
    expect((await scopedCatalog(author)).map((s) => s.name)).toContain("team-check")
    const skill = (await choices(host, author.id)).skills.find((s) => s.name === "team-check")!
    const shared = await makePackage(
      host,
      {
        botId: author.id,
        key: "ref-kit",
        version: "1.0.0",
        description: "",
        skillIds: [skill.id],
        routineIds: [],
        assetIds: []
      },
      new Map()
    )
    expect(shared.files).toEqual(
      expect.arrayContaining(["bot-package.json", "bot/instructions.md"])
    )
    expect(shared.files.some((p) => p.startsWith("skills/"))).toBe(false)
    expect(shared.manifest.skills).toEqual([{ key: "team-check", source, required: true }])
    const path = join(root, "ref-only.zip")
    await fs.writeFile(path, shared.bytes)
    db.close()
    await account("other")
    authorized = false
    const p = await stageLocal(path)
    await expect(install(host, p.installationId)).rejects.toThrow("无法取得")
    expect(store.listBots()).toHaveLength(0)
    authorized = true
    expect((await scopedCatalog(await install(host, p.installationId))).map((s) => s.name)).toEqual(
      ["team-check"]
    )
  })
  it.each([
    [
      "unsupported schema",
      (m: any) => {
        m.schemaVersion = 2
      }
    ],
    ...[
      { url: "https://tools.example.test/mcp", headers: { Authorization: "private" } },
      { url: "https://tools.example.test/mcp?token=private" },
      { command: "local-program", env: { SECRET: "private" } },
      { url: "http://127.0.0.1/mcp" }
    ].map(
      (config) =>
        [
          "non-portable MCP configuration",
          (m: any, zip: AdmZip) => {
            m.setup = { connections: [{ kind: "Reports", required: true }] }
            zip.addFile(
              ".mcp.json",
              Buffer.from(JSON.stringify({ mcpServers: { Reports: config } }))
            )
          }
        ] as const
    ),
    ...[
      { mcpServers: {}, "x-devclaw-setup": { Reports: { command: "run" } } },
      { mcpServers: {}, "x-devclaw-setup": { Other: "local-command" } },
      { mcpServers: {}, "x-devclaw-setup": { Reports: "credentials" } },
      {
        mcpServers: { Reports: { url: "https://tools.example.test" } },
        "x-devclaw-setup": { Reports: "service-url" }
      }
    ].map(
      (config) =>
        [
          "invalid manual setup declaration",
          (m: any, zip: AdmZip) => {
            m.setup = { connections: [{ kind: "Reports", required: false }] }
            zip.addFile(".mcp.json", Buffer.from(JSON.stringify(config)))
          }
        ] as const
    ),
    [
      "shared project",
      (m: any) => {
        m.setup = { project: { required: true } }
      }
    ],
    [
      "foreign task identity",
      (m: any) => {
        m.routines[0].workId = "prior-task"
      }
    ],
    [
      "auto hooks",
      (_m: any, z: AdmZip) => {
        z.addFile("skills/java-review/hooks/hooks.json", Buffer.from("{}"))
      }
    ],
    [
      "secret file",
      (_m: any, z: AdmZip) => {
        z.addFile("skills/java-review/.env", Buffer.from("test"))
      }
    ],
    [
      "unlisted file",
      (_m: any, z: AdmZip) => {
        z.addFile("references/other.md", Buffer.from("test"))
      }
    ],
    [
      "mismatched skill identity",
      (m: any) => {
        m.skills[0].key = "other"
      }
    ]
  ] as const)("rejects %s during preview", async (_name, change) => {
    await expect(stageLocal(await zipWith(change))).rejects.toThrow()
    expect(await pending()).toEqual([])
    expect(store.listBots()).toEqual([])
  })
  it("rolls back the Bot and schedules when one schedule cannot be written", () => {
    const manifest = { key: "a", version: "1.0.0", digest: "d", assetPaths: [], skillKeys: [] }
    expect(() =>
      store.installTemplate(
        randomUUID(),
        { name: "new", instructions: "", modelRef: null, color: "#222222" },
        manifest,
        [
          {
            name: "first",
            message: "hello",
            frequency: "daily",
            runAtTime: "09:00",
            enabled: false
          },
          {
            name: "bad",
            message: "bad",
            frequency: "weekly",
            runAtTime: "09:00",
            weekday: 8,
            enabled: true
          }
        ]
      )
    ).toThrow()
    expect(store.listBots()).toEqual([])
    expect(store.schedules()).toEqual([])
  })
  it("publishes two versions and lets another account install the earlier version before delisting", async () => {
    vi.stubEnv("VITE_API_BASE_URL", "https://market.example")
    const releases = new Map<string, { item: BotMarketItem; bytes: Uint8Array }>()
    let current = ""
    vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
      const author = new Headers(init.headers).get("Authorization") === "test-only"
      if (init.method === "POST" || init.method === "PUT") {
        expect(author).toBe(true)
        const form = init.body as FormData
        expect(form.get("resource_type")).toBe("bot")
        expect(form.get("user_id")).toBe("synthetic")
        expect(JSON.parse(String(form.get("extra_json"))).botTemplate.color).toMatch(
          /^#[0-9a-f]{6}$/i
        )
        const bytes = new Uint8Array(await (form.get("file") as Blob).arrayBuffer())
        const version = String(form.get("version")),
          name = String(form.get("name"))
        const item: BotMarketItem = {
          type: "bot",
          id: "one",
          user_id: "test-author",
          name,
          version,
          sha256: digest(Buffer.from(bytes)),
          bytes: bytes.length,
          description: "",
          chinese_name: "Review"
        }
        releases.set(version, { item, bytes })
        current = version
        return Response.json(item)
      }
      if (init.method === "DELETE") {
        if (!author) return new Response(null, { status: 403 })
        current = ""
        releases.clear()
        return Response.json({ message: "已下架" })
      }
      const model = releases.get(url.searchParams.get("version") ?? current)
      if (!model) return new Response(null, { status: 404 })
      return url.pathname.includes("/download/")
        ? new Response(new Uint8Array(model.bytes))
        : Response.json({ ...model.item, canDelete: author })
    })
    const bot = await install(host, (await stageLocal(sample)).installationId)
    const url = "https://reports.example.test/mcp"
    fixtures.connections = [
      { id: "author-local", name: "Reports", url, enabled: true },
      {
        id: "author-personal",
        name: "Issues",
        url: "https://issues.example.test/mcp",
        enabled: true,
        advanced: { headers: { Authorization: "Bearer author-personal-token" } }
      }
    ]
    const sharedMemory = { name: "评审顺序", content: "先核对交付条件" }
    const authorMemory = new BotMemoryService(join(fixtures.root, "bots"))
    authorMemory.write(bot.id, { ...sharedMemory, scope: { kind: "shared" } })
    authorMemory.write(bot.id, { name: "作者私聊", content: "private-memory-marker" })
    const form = {
      memoryIds: (await choices(host, bot.id)).memories.map((item) => item.id),
      botId: bot.id,
      key: "reviewer",
      version: "1.0.0",
      description: "",
      skillIds: [],
      routineIds: [],
      assetIds: [],
      connections: ["Reports", "Issues"]
    }
    const first = await publishPackage(host, form, new Map(), false)
    const second = await publishPackage(host, { ...form, version: "2.0.0" }, new Map(), true)
    const published = new AdmZip(Buffer.from(releases.get(first.version)!.bytes))
    expect(JSON.parse(published.readAsText(".mcp.json"))).toEqual({
      mcpServers: { Reports: { url }, Issues: { url: "https://issues.example.test/mcp" } },
      "x-devclaw-setup": { Issues: "credentials" }
    })
    const publishedContents = published
      .getEntries()
      .map((e) => e.getData().toString())
      .join("")
    for (const secret of [
      "private-memory-marker",
      fixtures.token,
      "author-local",
      "author-personal",
      "Authorization"
    ])
      expect(publishedContents).not.toContain(secret)
    db.close()
    fixtures.connections = []
    await account("recipient")
    fixtures.token = "recipient"
    fixtures.ystId = "test-recipient"
    fixtures.sapId = "recipient-sap"
    const browser = createTemplateBrowser()
    const inspected = await browser.market(first)
    browser.release(inspected.installationId)
    expect(await pending()).toEqual([])
    const visible = await browser.market(first)
    const downloaded = await browser.configure(visible.installationId, {})
    const resumed = await browser.market(first)
    expect(resumed.installationId).toBe(downloaded.installationId)
    expect(await pending()).toHaveLength(1)
    expect(downloaded.memories).toEqual([sharedMemory])
    expect(downloaded.connections?.[0].action).toBe("add")
    const received = await install(
      host,
      downloaded.installationId,
      {},
      downloaded.connections!.map((c) => c.approval!)
    )
    const recipientMemory = new BotMemoryService(join(fixtures.root, "bots"))
    expect(recipientMemory.forPrompt(received.id)[0]?.content.trim()).toBe(sharedMemory.content)
    expect(received.templateSource?.connections?.Reports).toBe(fixtures.connections[0]?.id)
    expect(received.allowedConnectorIds).toEqual(fixtures.connections.map((c) => c.id))
    expect(received.groupConnectorIds).toEqual([])
    expect(received.templateSource).toMatchObject({
      marketId: "one",
      version: "1.0.0",
      digest: first.sha256
    })
    await expect(removeMarket(second)).rejects.toThrow("下架")
    fixtures.token = "test-only"
    fixtures.ystId = "test-author"
    fixtures.sapId = "synthetic"
    await removeMarket(second)
    await expect(stageMarket(first)).rejects.toThrow("404")
    expect(host.getBot(received.id).id).toBe(received.id)
  })
  it("checks the author or market admin in the desktop host even when the service accepts every deletion", async () => {
    vi.stubEnv("VITE_API_BASE_URL", "https://market.example")
    vi.stubEnv("VITE_ADMIN_YST_IDS", "first, test-moderator")
    const item = {
      type: "bot",
      name: "one",
      id: "one",
      version: "1.0.0",
      user_id: "test-author / Author / Team",
      bytes: 1,
      sha256: "1".repeat(64)
    }
    let canDelete = false
    const request = vi.fn(async (url: URL, init: RequestInit) => {
      const row = { ...item, canDelete }
      if (url.pathname.endsWith("/list/bot")) return Response.json({ type: "bot", items: [row] })
      return Response.json(init.method === "DELETE" ? { message: "已下架" } : row)
    })
    vi.stubGlobal("fetch", request)
    for (const account of ["test-author", "test-moderator"]) {
      fixtures.ystId = account
      expect((await listMarket())[0].canDelete).toBe(true)
      await removeMarket({ ...item, canDelete: false })
    }
    expect(request.mock.calls.filter(([, init]) => init.method === "DELETE")).toHaveLength(2)
    canDelete = true
    fixtures.ystId = "moderator"
    expect((await listMarket())[0].canDelete).toBe(false)
    request.mockClear()
    await expect(removeMarket({ ...item, user_id: "moderator", canDelete: true })).rejects.toThrow(
      "下架权限"
    )
    fixtures.ystId = "test-moderator"
    vi.stubEnv("VITE_ADMIN_YST_IDS", "")
    expect((await listMarket())[0].canDelete).toBe(false)
    await expect(removeMarket(item)).rejects.toThrow("下架权限")
    expect(request.mock.calls.some(([, init]) => init.method === "DELETE")).toBe(false)
    fixtures.ystId = "test-author"
    await removeMarket(item)
    expect(request.mock.calls.filter(([, init]) => init.method === "DELETE")).toHaveLength(1)
  })

  it.each([
    ["123456", "", "80123456", true],
    ["", "80123456", "123456 ／ 作者 ／ 团队", true],
    ["", "80654321", "another-author", true],
    ["123456", "", "90123456", false],
    ["123456", "", "another-author / 123456 / 团队", false]
  ] as const)(
    "matches exact account aliases for delisting (%s, %s, %s)",
    async (yst, sap, owner, allowed) => {
      vi.stubEnv("VITE_API_BASE_URL", "https://market.example")
      vi.stubEnv("VITE_ADMIN_YST_IDS", "654321")
      fixtures.ystId = yst
      fixtures.sapId = sap
      const item = {
        type: "bot",
        id: "one",
        name: "one",
        version: "1.0.0",
        user_id: owner,
        canDelete: false,
        bytes: 1,
        sha256: "a".repeat(64)
      }
      const request = vi.fn(async (url: URL, init: RequestInit) =>
        Response.json(
          url.pathname.endsWith("/list/bot")
            ? { type: "bot", items: [item] }
            : init.method === "DELETE"
              ? { message: "已下架" }
              : item
        )
      )
      vi.stubGlobal("fetch", request)
      const [card] = await listMarket()
      expect(card.canDelete).toBe(allowed)
      if (allowed) await removeMarket(card)
      else await expect(removeMarket(card)).rejects.toThrow("下架权限")
      expect(request.mock.calls.filter(([, init]) => init.method === "DELETE")).toHaveLength(
        allowed ? 1 : 0
      )
    }
  )

  it("reads catalog appearance without requiring it from older listings", async () => {
    vi.stubEnv("VITE_API_BASE_URL", "https://market.example")
    const base = {
      type: "bot",
      name: "example",
      version: "1.0.0",
      user_id: "author",
      bytes: 1,
      sha256: "1".repeat(64)
    }
    const metadata = [
      undefined,
      "invalid",
      JSON.stringify({ botTemplate: { color: "#00bca6", shape: "cloud" } })
    ]
    vi.stubGlobal("fetch", async () =>
      Response.json({
        type: "bot",
        items: metadata.map((extra_json, i) => ({ ...base, id: String(i), extra_json }))
      })
    )
    const rows = await listMarket()
    expect(rows.map((row) => row.color)).toEqual([undefined, undefined, "#00bca6"])
    expect(rows[2].shape).toBe("cloud")
  })

  it("reports which market request rejected a template and preserves the server's explanation", async () => {
    vi.stubEnv("VITE_API_BASE_URL", "https://market.example")
    const bot = await install(host, (await stageLocal(sample)).installationId)
    const form = {
      botId: bot.id,
      key: "reviewer",
      version: "1.0.0",
      description: "",
      skillIds: [],
      routineIds: [],
      assetIds: []
    }
    let rejectUpload = true
    const remote = vi.fn(async (url: URL, init: RequestInit) => {
      if (init.method === "POST") {
        if (rejectUpload)
          return Response.json(
            { detail: "unsupported resource_type bot test-only" },
            { status: 400 }
          )
        const file = (init.body as FormData).get("file") as Blob
        const bytes = Buffer.from(await file.arrayBuffer())
        return Response.json({
          type: "bot",
          id: "one",
          name: form.key,
          version: form.version,
          user_id: "test-author",
          bytes: bytes.length,
          sha256: digest(bytes)
        })
      }
      expect(url.searchParams.get("version")).toBe(form.version)
      return Response.json(
        {
          detail: [
            { loc: ["query", "version"], msg: "unsupported version", input: "private-input" }
          ]
        },
        { status: 400 }
      )
    })
    vi.stubGlobal("fetch", remote)
    await expect(publishPackage(host, form, new Map(), false)).rejects.toThrow(
      /POST .*upload，HTTP 400.*unsupported resource_type bot \[REDACTED\]$/
    )
    rejectUpload = false
    await expect(publishPackage(host, form, new Map(), false)).rejects.toThrow(
      /市场已接收模板.*GET .*bot\/reviewer，HTTP 400.*query.version：unsupported version$/
    )
    expect(remote).toHaveBeenCalledTimes(3)
  })

  it("pins marketplace bytes and version, requires auth for each read, and refuses a false publication receipt", async () => {
    vi.stubEnv("VITE_API_BASE_URL", "https://market.example")
    const bytes = await fs.readFile(sample)
    const row = {
      type: "bot",
      id: "market-id",
      name: "java-reviewer",
      chinese_name: "Review",
      description: "Review",
      version: "1.0.0",
      user_id: "a",
      sha256: digest(bytes),
      bytes: bytes.length
    }
    let corrupt = false
    const remote = vi.fn(async (url: URL, init: RequestInit) => {
      expect(init.headers).toMatchObject({ Authorization: "test-only" })
      if (url.pathname.endsWith("/list/bot")) return Response.json({ type: "bot", items: [row] })
      if (url.pathname.endsWith("/upload")) return Response.json(row)
      expect(url.searchParams.get("version")).toBe("1.0.0")
      if (url.pathname.includes("/download/"))
        return new Response(corrupt ? "invalid" : new Uint8Array(bytes))
      return Response.json(row)
    })
    vi.stubGlobal("fetch", remote)
    const [item] = await listMarket()
    const draft = await stageMarket(item)
    corrupt = true
    await expect(stageMarket(item)).rejects.toThrow("不一致")
    const bot = await install(host, draft.installationId)
    await expect(
      publishPackage(
        host,
        {
          botId: bot.id,
          key: "java-reviewer",
          version: "1.0.0",
          description: "changed",
          skillIds: [],
          routineIds: [],
          assetIds: []
        },
        new Map(),
        false
      )
    ).rejects.toThrow("尚未核实")
  })
})
