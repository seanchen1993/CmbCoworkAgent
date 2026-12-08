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
import { BotStore } from "./store"
import type { LocalBotHost } from "./host"
import {
  choices,
  makePackage,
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
  getUserInfo: () => ({ sapId: "synthetic", ystIdToken: fixtures.token })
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
  it("keeps a recoverable draft on missing setup and rejects a modified archive before creating any Bot", async () => {
    const path = await zipWith((m) => {
      m.setup = { connections: [{ kind: "issue-tracker", required: true }] }
    })
    const draft = await stageLocal(path)
    await expect(install(host, draft.installationId)).rejects.toThrow("issue-tracker")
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
  it("ships a plugin-readable MCP file and configures the recipient once across installs", async () => {
    const author = store.create({
      name: "Author",
      color: "#111111",
      instructions: "",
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
      shareEndpoint: true,
      remote: { url }
    })
    expect(options.find((c) => c.name === "Issues")?.remote).toBeUndefined()
    expect(options.find((c) => c.name === "My workspace")?.remote).toBeUndefined()
    const input = {
      botId: author.id,
      key: "toolkit",
      version: "1.0.0",
      description: "tools",
      skillIds: [],
      routineIds: [],
      assetIds: [],
      connections: [
        { kind: "Reports", required: true, shareEndpoint: true },
        { kind: "Issues", required: false }
      ]
    }
    const result = await makePackage(host, input, new Map())
    const archive = new AdmZip(result.bytes)
    const portable = { Reports: { url, transport: "streamable-http" } }
    expect(JSON.parse(archive.readAsText(".mcp.json"))).toEqual({ mcpServers: portable })
    const contents = archive
      .getEntries()
      .map((e) => e.getData().toString())
      .join("")
    for (const s of [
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
    const approvals = [first.connections![0].approval!]
    const [one, two] = await Promise.all(
      [first, second].map((d) => install(host, d.installationId, {}, approvals))
    )
    const id = one.templateSource!.connections!.Reports
    expect(two.templateSource!.connections!.Reports).toBe(id)
    expect(fixtures.connections).toHaveLength(2)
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
    await expect(install(host, disabled.installationId)).rejects.toThrow("启用")
    expect(fixtures.connections).toHaveLength(2)
  })

  it("shares only enabled MCP names or inherited requirements and binds the recipient's own connector", async () => {
    const author = store.create({
      name: "发布者",
      color: "#111111",
      instructions: "",
      modelRef: null
    })
    const git = {
      id: "author-only-id",
      name: "GitLab",
      enabled: true,
      url: "https://author.example.invalid/mcp",
      env: { TOKEN: "author-only-secret" }
    }
    fixtures.connections = [
      git,
      { id: "another", name: "gitlab", enabled: true },
      { id: "off", name: "停用", enabled: false }
    ]
    const picks = await choices(host, author.id)
    expect(picks.connectionChoices).toEqual([
      { id: "GitLab", name: "GitLab", selected: false, required: true }
    ])
    const input = {
      botId: author.id,
      key: "git-review",
      version: "1.0.0",
      description: "review",
      skillIds: [],
      routineIds: [],
      assetIds: [],
      connections: [{ kind: "GitLab", required: true }]
    }
    const pkg = await makePackage(host, input, new Map())
    expect(pkg.manifest.setup?.connections).toEqual(input.connections)
    const serialized = JSON.stringify(pkg.manifest)
    for (const privateValue of [git.id, git.env.TOKEN, git.url])
      expect(serialized).not.toContain(privateValue)
    for (const kind of ["停用", "随便输入"]) {
      await expect(
        makePackage(host, { ...input, connections: [{ kind, required: true }] }, new Map())
      ).rejects.toThrow("未启用")
    }
    fixtures.connections = []
    await expect(
      makePackage(host, { ...input, expectedDigest: pkg.digest }, new Map())
    ).rejects.toThrow("未启用")
    const path = join(root, "connector.zip")
    await fs.writeFile(path, pkg.bytes)
    db.close()
    await account("mcp-recipient")
    fixtures.connections = [{ id: "recipient-id", name: "我的代码库", enabled: true }]
    const draft = await stageLocal(path)
    await expect(install(host, draft.installationId, { GitLab: git.id })).rejects.toThrow("连接器")
    const recipient = await install(host, draft.installationId, { GitLab: "recipient-id" })
    expect(recipient.templateSource?.connections).toEqual({ GitLab: "recipient-id" })
    expect((await choices(host, recipient.id)).connectionChoices).toContainEqual({
      id: "GitLab",
      name: "GitLab",
      selected: true,
      required: true,
      inheritedOnly: true
    })
    expect(
      (await makePackage(host, { ...input, botId: recipient.id }, new Map())).manifest.setup
        ?.connections
    ).toEqual(input.connections)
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
        const bytes = new Uint8Array(await (form.get("file") as Blob).arrayBuffer())
        const version = String(form.get("version")),
          name = String(form.get("name"))
        const item: BotMarketItem = {
          type: "bot",
          id: "one",
          user_id: "author",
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
    const form = {
      botId: bot.id,
      key: "reviewer",
      version: "1.0.0",
      description: "",
      skillIds: [],
      routineIds: [],
      assetIds: [],
      connections: [
        { kind: "Reports", required: true, shareEndpoint: true },
        { kind: "Issues", required: false }
      ]
    }
    const first = await publishPackage(host, form, new Map(), false)
    const second = await publishPackage(host, { ...form, version: "2.0.0" }, new Map(), true)
    const published = new AdmZip(Buffer.from(releases.get(first.version)!.bytes))
    expect(JSON.parse(published.readAsText(".mcp.json"))).toEqual({
      mcpServers: { Reports: { url } }
    })
    const publishedContents = published
      .getEntries()
      .map((e) => e.getData().toString())
      .join("")
    for (const secret of [fixtures.token, "author-local", "author-personal", "issues.example.test"])
      expect(publishedContents).not.toContain(secret)
    db.close()
    fixtures.connections = []
    await account("recipient")
    fixtures.token = "recipient"
    const downloaded = await stageMarket(first)
    expect(downloaded.connections?.[0].action).toBe("add")
    const received = await install(host, downloaded.installationId, {}, [
      downloaded.connections![0].approval!
    ])
    expect(received.templateSource?.connections?.Reports).toBe(fixtures.connections[0]?.id)
    expect(received.templateSource).toMatchObject({
      marketId: "one",
      version: "1.0.0",
      digest: first.sha256
    })
    await expect(removeMarket(second)).rejects.toThrow("下架")
    fixtures.token = "test-only"
    await removeMarket(second)
    await expect(stageMarket(first)).rejects.toThrow("404")
    expect(host.getBot(received.id).id).toBe(received.id)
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
