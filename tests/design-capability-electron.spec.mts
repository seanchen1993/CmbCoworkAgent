/** After npm run build: npx tsx tests/design-capability-electron.spec.mts */
import assert from "node:assert/strict"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import AdmZip from "adm-zip"
import { _electron, type ElectronApplication, type Locator } from "playwright"
import type {} from "../src/preload/index.d.ts"
import {
  REQUIREMENT_SETTINGS_STORAGE_KEY,
  type RequirementUserSettings
} from "../src/renderer/src/lib/requirement-product-store"
import type {
  DesignAttachToThreadRequest,
  DesignArtboardItem,
  DesignPage,
  DesignSessionItem,
  DesignThreadAttachment,
  SnapshotRef
} from "../src/shared/design-capability"
import { DESIGN_ATTACHMENT_IPC } from "../src/shared/design-capability-ipc"
import type {
  AssetChunk,
  BaselineResult,
  ContextSection,
  Result
} from "../src/shared/design-codegen"
import { formatSkillUseBlock } from "../src/shared/skill-use-block"

const require = createRequire(import.meta.url)
const packagedExecutable = process.env.CMB_DESIGN_CAPABILITY_ELECTRON_EXECUTABLE
const demoArchive = process.env.CMB_DESIGN_DEMO_PLUGIN_ZIP
const demoName = "prd-design-to-frontend"
const designTools = [
  "design_list_sessions",
  "design_list_artboards",
  "design_pin_snapshot",
  "design_list_snapshots",
  "design_get_context",
  "design_export_baseline",
  "design_read_asset"
]
const root = await realpath(await mkdtemp(join(tmpdir(), "cmb-design-capability-electron-")))
const workspace = join(root, "design-workspace")
const otherWorkspace = join(root, "other-workspace")
const agentHome = join(root, "agent-home")
const fixtureFile = join(root, "boards.zip")
const modelId = "design-capability-fixture"
const modelRef = "custom:" + modelId
const pngHeader = Buffer.from("89504e470d0a1a0a", "hex")
const imageHash = "69b5845008d42c4e738bf8c86a42567401c2c8ae"
const sourcePng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC",
  "base64"
)

type ToolArgs = Record<string, unknown>
interface Step {
  tool: string
  args: () => ToolArgs
  check: (result: string) => void
}
const call = (tool: string, args: ToolArgs | (() => ToolArgs), check: Step["check"]): Step => ({
  tool,
  args: typeof args === "function" ? args : () => args,
  check
})
function data<T>(raw: string): T {
  const result = JSON.parse(raw) as Result<T>
  assert.ok(result.ok, raw)
  return result.data
}
function denied(raw: string): void {
  const result = JSON.parse(raw) as Result<unknown>
  assert.equal(result.ok, false, raw)
  assert.equal(result.error.code, "ACCESS_DENIED", raw)
}

let active: { marker: string; steps: Step[]; checked: number; completed: boolean } | undefined
let modelError: unknown
let responseId = 0
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.url, "/v1/chat/completions")
    let json = ""
    for await (const chunk of request) json += chunk
    const body = JSON.parse(json) as {
      messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>
      tools?: Array<{ function: { name: string } }>
      stream?: boolean
    }
    const plan = active
    let toolCall:
      | { index: number; id: string; type: string; function: { name: string; arguments: string } }
      | undefined
    let content = "Fixture"
    if (
      plan &&
      body.messages.some(
        (message) =>
          message.role === "user" && JSON.stringify(message.content)?.includes(plan.marker)
      )
    ) {
      assert.equal(body.stream, true)
      assert.deepEqual(
        body.tools
          ?.map((tool) => tool.function.name)
          .filter((name) => name.startsWith("design_"))
          .sort(),
        [...designTools].sort()
      )
      for (; plan.checked < plan.steps.length; plan.checked++) {
        const id = `call_${plan.marker}_${plan.checked}`
        const reply = body.messages.find(
          (message) => message.role === "tool" && message.tool_call_id === id
        )
        const step = plan.steps[plan.checked]
        if (reply) {
          const result =
            typeof reply.content === "string"
              ? reply.content
              : (reply.content as Array<{ text: string }>).map((part) => part.text).join("")
          step.check(result)
          continue
        }
        assert.ok(
          body.tools?.some((tool) => tool.function.name === step.tool),
          `Missing ${step.tool}`
        )
        assert.ok(body.tools?.every((tool) => !tool.function.name.startsWith("design_codegen_")))
        toolCall = {
          index: 0,
          id,
          type: "function",
          function: { name: step.tool, arguments: JSON.stringify(step.args()) }
        }
        break
      }
      if (!toolCall) {
        plan.completed = true
        content = "设计能力验证完成"
      }
    }
    const envelope = { id: "fixture-" + ++responseId, model: modelId, created: 1 }
    if (!body.stream) {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(
        JSON.stringify({
          ...envelope,
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }]
        })
      )
      return
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" })
    const send = (delta: object, finish_reason: string | null): void => {
      response.write(
        `data: ${JSON.stringify({
          ...envelope,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason }]
        })}\n\n`
      )
    }
    send(
      toolCall ? { role: "assistant", tool_calls: [toolCall] } : { role: "assistant", content },
      null
    )
    send({}, toolCall ? "tool_calls" : "stop")
    response.end("data: [DONE]\n\n")
  } catch (error) {
    modelError ??= error
    response.writeHead(500, { "Content-Type": "application/json" })
    response.end(JSON.stringify({ error: { message: String(error) } }))
  }
})

let electron: ElectronApplication | undefined
try {
  const skills = await Promise.all(
    ["snapshot-inspect", "snapshot-implement"].map(async (name, i) => {
      const folder = join(agentHome, "skills", name)
      await mkdir(folder, { recursive: true })
      const evidence = `ORDINARY_DESIGN_SKILL_BODY_${i}`
      const path = join(await realpath(folder), "SKILL.md")
      await writeFile(
        path,
        [
          "---",
          `name: ${name}`,
          "description: Read an attached design snapshot in an ordinary coding thread.",
          "---",
          "",
          evidence,
          "Use design_list_snapshots, design_get_context, design_export_baseline and design_read_asset."
        ].join("\n")
      )
      return { name, path, evidence }
    })
  )
  await mkdir(workspace)
  await mkdir(otherWorkspace)
  await writeFile(
    join(agentHome, "userinfo-models.json"),
    JSON.stringify({
      sapId: "localhost-fixture",
      userName: "Local fixture"
    })
  )
  const archive = new AdmZip()
  archive.addFile(
    "design.json",
    Buffer.from(
      JSON.stringify([
        {
          id: "1:1",
          type: "FRAME",
          name: "Shared artboard",
          width: 240,
          height: 160,
          children: [
            {
              id: "1:2",
              type: "RECTANGLE",
              name: "Fixture image",
              width: 48,
              height: 48,
              fills: [{ type: "IMAGE", scaleMode: "FILL", imageHash }]
            }
          ]
        },
        { id: "1:3", type: "FRAME", name: "Private artboard", x: 300, width: 160, height: 120 }
      ])
    )
  )
  archive.addFile(`images/${imageHash}.png`, sourcePng)
  archive.writeZip(fixtureFile)

  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key, value]) =>
        value && /^(path|systemroot|windir|comspec|pathext|temp|tmp|tmpdir)$/i.test(key)
    )
  ) as Record<string, string>
  for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
    env[key] = join(root, key)
    await mkdir(env[key])
  }
  Object.assign(env, {
    CMB_COWORK_AGENT_HOME: agentHome,
    CMB_TASK_CARDS_MOCK: "1",
    CMB_E2E_DISABLE_GPU: "1",
    HTTP_PROXY: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost"
  })
  electron = await _electron.launch({
    executablePath: packagedExecutable || (require("electron") as string),
    args: [
      ...(packagedExecutable ? [] : [resolve(".")]),
      `--user-data-dir=${join(root, "electron")}`
    ],
    env,
    chromiumSandbox: true,
    timeout: 60_000
  })
  const browser = await electron.firstWindow()
  await browser.waitForFunction(() => typeof window.api?.design?.describeScope === "function")
  assert.equal(await browser.evaluate(() => "codegen" in window.api.design), false)
  await electron.context().route(/^https?:/, (route) => route.abort())
  // Drive the real import pipeline with a deterministic file picker.
  await electron.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, fixtureFile)
  await new Promise<void>((done, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", done)
  })
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  await browser.evaluate(
    async ({ modelId, modelRef, port }) => {
      await window.api.models.setCustomConfig({
        id: modelId,
        name: "Design capability fixture",
        model: modelId,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        apiKey: "fixture-local",
        maxTokens: 64000,
        maxOutputTokens: 2048
      })
      await window.api.models.setDefault(modelRef)
      await window.api.routing.setMode("pinned")
    },
    { modelId, modelRef, port: address.port }
  )

  function pluginFixture(version: string): Buffer {
    const zip = new AdmZip()
    zip.addFile(
      "plugin.json",
      Buffer.from(JSON.stringify({ name: demoName, version, skills: "skills" }))
    )
    zip.addFile(
      `skills/${demoName}/SKILL.md`,
      Buffer.from(
        `---\nname: ${demoName}\ndescription: Implement from an authorized design snapshot.\n---\n` +
          "Use design_list_snapshots and read references/design-tools.md."
      )
    )
    zip.addFile(
      `skills/${demoName}/references/design-tools.md`,
      Buffer.from(designTools.join("\n"))
    )
    return zip.toBuffer()
  }

  const demoBytes = demoArchive ? await readFile(demoArchive) : pluginFixture("2.0.0")
  const demoSkill = await browser.evaluate(
    async ({ v1, v2, fileName, name }) => {
      const plugins = window.api.plugins
      const installedV1 = await plugins.install(
        Uint8Array.from(v1).buffer,
        name + "-v1.zip",
        "local"
      )
      if (!installedV1.success) throw new Error(installedV1.error || "v1 install failed")
      const before = (await plugins.list()).find((plugin) => plugin.name === name)
      const bytes = Uint8Array.from(v2).buffer
      const inspection = await plugins.inspectZip(bytes)
      if (
        inspection.inspectionError ||
        inspection.manifest?.version !== "2.0.0" ||
        inspection.manifest.author !== undefined ||
        Object.hasOwn(inspection.manifest, "designCodegen") ||
        inspection.skills.join() !== name
      )
        throw new Error(JSON.stringify(inspection))
      const installedV2 = await plugins.install(bytes, fileName, "local")
      if (!installedV2.success) throw new Error(installedV2.error || "v2 install failed")
      const installed = (await plugins.list()).filter((plugin) => plugin.name === name)
      if (
        !before ||
        installed.length !== 1 ||
        installed[0].id !== before.id ||
        installed[0].version !== "2.0.0"
      )
        throw new Error("v2 did not replace the existing plugin")
      const skill = (await window.api.skills.listPlugins()).find(
        (skill) => skill.pluginId === before.id
      )
      if (!skill) throw new Error("Installed plugin Skill was not discovered")
      return { name: skill.name, path: skill.path, evidence: `name: ${name}` }
    },
    {
      v1: [...pluginFixture("1.0.0")],
      v2: [...demoBytes],
      fileName: demoArchive ? basename(demoArchive) : demoName + "-v2.0.0.zip",
      name: demoName
    }
  )
  skills.push(demoSkill)
  console.log(`PASS ordinary plugin inspect and v1 → v2 upgrade (${demoArchive || "fixture ZIP"})`)

  const createThread = (title: string, path: string): Promise<string> =>
    browser
      .evaluate(
        ({ title, path, modelRef }) =>
          window.api.threads.create({
            title,
            workspacePath: path,
            model: modelRef,
            agentMode: "normal"
          }),
        { title, path, modelRef }
      )
      .then((thread) => thread.thread_id)
  const existingThread = await createThread("Existing coding thread", otherWorkspace)
  const { sessionWorkspace, ...attachment } = await browser.evaluate(async (workspace) => {
    const { canvas } = window.api.design
    const stage = await canvas.stagePixsoImport({
      mode: "new",
      requestId: "capability-boards",
      workspacePath: workspace
    })
    if (!stage) throw new Error("Fixture design import was cancelled")
    const created = await canvas.commitPixsoImport({
      mode: "new",
      jobId: stage.jobId,
      commandId: "create-boards"
    })
    if (created.status !== "created") throw new Error(JSON.stringify(created))
    const sessionId = created.session.id
    const sessionWorkspace = created.session.workspacePath
    if (!sessionWorkspace) throw new Error("Fixture design session workspace is missing")
    const status = await canvas.attach({
      sessionId,
      bounds: { x: 0, y: 0, width: 720, height: 510 },
      viewportSeq: 1
    })
    if (status.status !== "ready") throw new Error(JSON.stringify(status))
    return { sessionId, attachmentId: status.attachmentId, sessionWorkspace }
  }, workspace)
  const pullThread = await createThread("Pull coding thread", sessionWorkspace)
  const scope = await browser.evaluate((arg) => window.api.design.describeScope(arg), attachment)
  const board = scope.artboards.find((item) => item.name === "Shared artboard")
  const privateBoard = scope.artboards.find((item) => item.name === "Private artboard")
  assert.ok(board && privateBoard, JSON.stringify(scope))
  const newThread = await createThread("New coding thread", sessionWorkspace)
  const request: DesignAttachToThreadRequest = {
    ...attachment,
    threadId: newThread,
    requestId: randomUUID(),
    pageId: scope.pageId,
    expectedRevision: scope.revision,
    scope: { kind: "selected-artboards", nodeIds: [board.id] },
    requireSameWorkspace: true
  }
  const attach = (arg: DesignAttachToThreadRequest): Promise<DesignThreadAttachment> =>
    browser.evaluate((arg) => window.api.design.attachToThread(arg), arg)
  const list = (threadId: string): Promise<SnapshotRef[]> =>
    browser.evaluate((id) => window.api.threads.listDesignAttachments(id), threadId)
  const revoke = (threadId: string, snapshotId: string): Promise<void> =>
    browser.evaluate(
      ([threadId, snapshotId]) => window.api.threads.revokeDesignAttachment(threadId, snapshotId),
      [threadId, snapshotId] as const
    )

  await assert.rejects(
    attach({
      ...request,
      requestId: randomUUID(),
      threadId: existingThread,
      requireSameWorkspace: true
    }),
    /画布工作区已变更/
  )
  await assert.rejects(attach({ ...request, attachmentId: "other-lease" }), /画布连接已变更/)
  await assert.rejects(
    attach({ ...request, expectedRevision: scope.revision + 1 }),
    /revision changed/i
  )
  await assert.rejects(
    attach({ ...request, scope: { kind: "selected-layers", nodeIds: [board.id] } }),
    /选区已变更/
  )
  const [newAttachment, duplicate] = await Promise.all([attach(request), attach(request)])
  assert.deepEqual(duplicate, newAttachment)
  const { threadId: attachedThread, ...pushed } = newAttachment
  assert.equal(attachedThread, newThread)
  assert.equal(pushed.source.revision, scope.revision)
  assert.deepEqual(pushed.source.nodeIds, [board.id])
  assert.deepEqual(await list(newThread), [pushed])
  await assert.rejects(attach({ ...request, threadId: existingThread }), /发送请求已用于/)
  const { threadId: existingId, ...crossPush } = await attach({
    ...request,
    threadId: existingThread,
    requestId: randomUUID(),
    requireSameWorkspace: undefined
  })
  assert.equal(existingId, existingThread)
  assert.notEqual(crossPush.snapshotId, pushed.snapshotId)
  assert.deepEqual(crossPush.source, pushed.source)
  assert.deepEqual(await list(existingThread), [crossPush])
  assert.deepEqual(await list(pullThread), [])
  await assert.rejects(revoke(existingThread, pushed.snapshotId), /unavailable to this caller/i)
  assert.deepEqual(
    await browser.evaluate((arg) => window.api.design.describeScope(arg), attachment),
    scope,
    "Push leaves the live editor attached"
  )

  async function turn(
    threadId: string,
    steps: Step[],
    skill?: (typeof skills)[number]
  ): Promise<void> {
    const marker = "DESIGN_FIXTURE_" + randomUUID().replaceAll("-", "")
    const plan = { marker, steps, checked: 0, completed: false }
    active = plan
    const prompt = skill ? marker + "\n\n" + formatSkillUseBlock(skill) : marker
    try {
      await browser.evaluate(
        ({ threadId, prompt, modelRef }) =>
          new Promise<void>((done, reject) => {
            const timeout = setTimeout(() => {
              cleanup()
              reject(new Error("Design capability turn timed out"))
            }, 90_000)
            const cleanup = window.api.agent.invoke(
              threadId,
              prompt,
              (event) => {
                if (event.type !== "done" && event.type !== "error") return
                clearTimeout(timeout)
                cleanup()
                if (event.type === "error") reject(new Error(JSON.stringify(event)))
                else done()
              },
              modelRef,
              "normal"
            )
          }),
        { threadId, prompt, modelRef }
      )
    } catch (error) {
      throw modelError ?? error
    } finally {
      active = undefined
    }
    if (modelError) throw modelError
    assert.equal(plan.checked, steps.length)
    assert.equal(
      plan.completed,
      true,
      "The model reached its completion after the real tool results"
    )
  }

  function readSnapshot(getRef: () => SnapshotRef, done?: (evidence: unknown) => void): Step[] {
    const args = (): { snapshotId: string } => ({ snapshotId: getRef().snapshotId })
    let reference: string
    let original: string
    let baseline: BaselineResult
    let referenceSha: string
    return [
      call(
        "design_get_context",
        () => ({ ...args(), section: "summary" }),
        (raw) => {
          const summary = data<Extract<ContextSection, { section: "summary" }>>(raw)
          assert.equal(summary.section, "summary")
          assert.deepEqual(summary.value.source, getRef().source)
          assert.ok(summary.value.referenceAssetId)
          reference = summary.value.referenceAssetId
        }
      ),
      call(
        "design_export_baseline",
        () => ({ ...args(), framework: "html", styling: "css" }),
        (raw) => {
          baseline = data<BaselineResult>(raw)
          assert.equal(baseline.framework, "html")
          assert.deepEqual(baseline.source, getRef().source)
          assert.ok(baseline.entryPaths.length)
          assert.ok(baseline.files.some((file) => baseline.entryPaths.includes(file.path)))
        }
      ),
      call(
        "design_get_context",
        () => ({ ...args(), section: "assets" }),
        (raw) => {
          const { value } = data<Extract<ContextSection, { section: "assets" }>>(raw)
          const image = value.items.find(
            (asset) => asset.mimeType === "image/png" && asset.assetId !== reference
          )
          assert.ok(image, "Expected an image asset from the selected artboard")
          original = image.assetId
        }
      ),
      call(
        "design_read_asset",
        () => ({ ...args(), assetId: reference }),
        (raw) => {
          const chunk = data<AssetChunk>(raw)
          const png = Buffer.from(chunk.base64, "base64")
          assert.equal(chunk.asset.assetId, reference)
          assert.equal(chunk.asset.mimeType, "image/png")
          assert.deepEqual(png.subarray(0, pngHeader.length), pngHeader)
          assert.equal(png.length, chunk.asset.byteLength)
          referenceSha = createHash("sha256").update(png).digest("hex")
          assert.equal(referenceSha, chunk.asset.sha256)
        }
      ),
      call(
        "design_read_asset",
        () => ({ ...args(), assetId: original }),
        (raw) => {
          const chunk = data<AssetChunk>(raw)
          const png = Buffer.from(chunk.base64, "base64")
          assert.equal(chunk.asset.assetId, original)
          assert.deepEqual(png.subarray(0, pngHeader.length), pngHeader)
          done?.({
            snapshotId: getRef().snapshotId,
            source: getRef().source,
            baseline,
            referenceSha
          })
        }
      )
    ]
  }

  const evidence: unknown[] = []
  for (const skill of skills) {
    await turn(
      newThread,
      [
        call("read_file", { file_path: skill.path }, (raw) =>
          assert.ok(raw.includes(skill.evidence), raw)
        ),
        call("design_list_snapshots", {}, (raw) =>
          assert.deepEqual(data<DesignPage<SnapshotRef>>(raw).items, [pushed])
        ),
        ...(skill.name === demoName
          ? [
              call(
                "read_file",
                {
                  file_path: join(skill.path, "..", "references", "design-tools.md")
                },
                (raw) => {
                  for (const tool of designTools) assert.ok(raw.includes(tool), raw)
                }
              )
            ]
          : []),
        ...readSnapshot(
          () => pushed,
          (report) => evidence.push(report)
        )
      ],
      skill
    )
  }
  assert.equal(evidence.length, skills.length)
  for (const result of evidence.slice(1)) {
    assert.deepEqual(
      result,
      evidence[0],
      "Ordinary skills share the grant, source, baseline and reference"
    )
  }

  await browser.evaluate((arg) => window.api.design.canvas.detach(arg), attachment)
  await assert.rejects(
    browser.evaluate((arg) => window.api.design.describeScope(arg), attachment),
    /画布尚未就绪/
  )
  let pulled: SnapshotRef
  let discovered: DesignSessionItem
  let artboards: { revision: number; items: DesignArtboardItem[] }
  await turn(pullThread, [
    call("design_list_sessions", {}, (raw) => {
      const session = data<DesignPage<DesignSessionItem>>(raw).items.find(
        (item) => item.sessionId === attachment.sessionId
      )
      assert.ok(session)
      discovered = session
      assert.equal(session.revision, scope.revision)
    }),
    call(
      "design_list_artboards",
      () => ({ sessionId: discovered.sessionId }),
      (raw) => {
        artboards = data<typeof artboards>(raw)
        assert.equal(artboards.revision, discovered.revision)
        assert.ok(
          artboards.items.some((item) => item.nodeId === board.id && item.pageId === scope.pageId)
        )
      }
    ),
    call(
      "design_pin_snapshot",
      () => ({
        sessionId: discovered.sessionId,
        pageId: scope.pageId,
        expectedRevision: artboards.revision,
        nodeIds: [board.id]
      }),
      (raw) => {
        pulled = data<SnapshotRef>(raw)
        assert.notEqual(pulled.snapshotId, pushed.snapshotId)
        assert.deepEqual(pulled.source, pushed.source)
      }
    ),
    ...readSnapshot(() => pulled),
    call(
      "design_export_baseline",
      () => ({
        snapshotId: pulled.snapshotId,
        framework: "html",
        styling: "css",
        nodeIds: [privateBoard.id]
      }),
      denied
    ),
    call("design_get_context", { snapshotId: pushed.snapshotId, section: "summary" }, denied)
  ])
  assert.deepEqual(await list(pullThread), [pulled!])

  await turn(existingThread, [
    call("design_list_sessions", {}, (raw) =>
      assert.deepEqual(data<DesignPage<DesignSessionItem>>(raw).items, [])
    ),
    call("design_list_artboards", { sessionId: attachment.sessionId }, denied),
    call(
      "design_pin_snapshot",
      {
        sessionId: attachment.sessionId,
        pageId: scope.pageId,
        expectedRevision: scope.revision,
        nodeIds: [board.id]
      },
      denied
    ),
    ...readSnapshot(() => crossPush)
  ])

  await revoke(newThread, pushed.snapshotId)
  assert.deepEqual(await list(newThread), [])
  await turn(newThread, [
    call("design_get_context", { snapshotId: pushed.snapshotId, section: "summary" }, denied),
    call(
      "design_export_baseline",
      { snapshotId: pushed.snapshotId, framework: "html", styling: "css" },
      denied
    )
  ])
  await revoke(pullThread, pulled!.snapshotId)
  assert.deepEqual(await list(pullThread), [])
  console.log("PASS canvas push, ordinary skills, closed-editor pull, scope and grant isolation")

  // Seed the isolated profile before reload hydrates product-mode settings.
  // An empty requirements list then stays navigable on both visits.
  const requirementSettings: RequirementUserSettings = {
    version: 1,
    selectedSystemId: null,
    lastSelectedSkillNames: [],
    customSystems: [],
    quickStart: { persona: "design", skipPersonaSelection: true }
  }
  await browser.evaluate(({ key, value }) => localStorage.setItem(key, value), {
    key: REQUIREMENT_SETTINGS_STORAGE_KEY,
    value: JSON.stringify(requirementSettings)
  })
  // Reload after the direct IPC fixtures so the real sidebar and Skill catalog see them.
  await browser.reload()
  const composer = browser.locator("textarea.composer-textarea:visible")
  await browser.getByRole("combobox", { name: "工作模式", exact: true }).click()
  await browser.getByRole("option", { name: "对话模式", exact: true }).click()
  await browser.locator(`[data-sidebar-thread-id="${existingThread}"]`).click()
  await composer.fill("保留已有草稿")

  async function openCanvasCodegen(): Promise<Locator> {
    await browser.getByRole("combobox", { name: "工作模式", exact: true }).click()
    await browser.getByRole("option", { name: "产品模式", exact: true }).click()
    await browser.getByRole("button", { name: "设计模式", exact: true }).click()
    await browser.locator(`[data-design-session-id="${attachment.sessionId}"]`).click()
    const entry = browser.getByRole("button", { name: "生成代码", exact: true })
    await entry.waitFor()
    assert.equal(await entry.count(), 1)
    assert.equal(await browser.getByRole("button", { name: "发送到编码 Agent" }).count(), 0)
    await entry.click()
    const dialog = browser.getByRole("dialog", { name: "生成代码", exact: true })
    await dialog.getByRole("checkbox", { name: "Shared artboard", exact: true }).check()
    return dialog
  }

  const requestsBeforeUi = responseId
  const existingDialog = await openCanvasCodegen()
  await existingDialog.getByRole("textbox", { name: "搜索编码会话", exact: true }).fill("other-workspace")
  await existingDialog.getByRole("combobox", { name: "编码会话" }).selectOption(existingThread)
  await existingDialog.getByRole("textbox", { name: "生成要求（可选）" }).fill("验证附加时保留草稿")
  await existingDialog.getByRole("button", { name: "附加并打开会话" }).click()
  const insertRequest = browser
    .getByRole("list", { name: "设计附件" })
    .getByRole("button", { name: "插入生成请求" })
  await insertRequest.waitFor()
  assert.equal(await composer.inputValue(), "保留已有草稿")
  const crossFromDialog = (await list(existingThread)).find(
    (ref) => ref.snapshotId !== crossPush.snapshotId
  )
  assert.ok(crossFromDialog)
  assert.deepEqual(crossFromDialog.source, crossPush.source)

  // Keep the focus-triggered refresh pending until the request is inserted.
  const attachmentRefresh = await electron.evaluateHandle(
    ({ ipcMain }, { channel, threadId }) => {
      type ListHandler = (event: Electron.IpcMainInvokeEvent, id: string) => Promise<SnapshotRef[]>
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, ListHandler> })
        ._invokeHandlers
      const original = handlers.get(channel)
      if (!original) throw new Error("Design attachment list handler is missing")
      const started = Promise.withResolvers<void>()
      const pending = Promise.withResolvers<void>()
      ipcMain.removeHandler(channel)
      ipcMain.handle(channel, async (event, id: string) => {
        if (id === threadId) {
          started.resolve()
          await pending.promise
        }
        return original(event, id)
      })
      return {
        started: started.promise,
        release(): void {
          ipcMain.removeHandler(channel)
          ipcMain.handle(channel, original)
          pending.resolve()
        }
      }
    },
    { channel: DESIGN_ATTACHMENT_IPC.list, threadId: existingThread }
  )
  try {
    await browser.evaluate(() => {
      window.dispatchEvent(new Event("focus"))
    })
    await attachmentRefresh.evaluate(({ started }) =>
      Promise.race([
        started,
        new Promise<never>((_, reject) => {
          const timeout = setTimeout(
            () => reject(new Error("Focus did not refresh attachments")),
            10_000
          )
          void started.then(() => clearTimeout(timeout))
        })
      ])
    )
    await insertRequest.click()
    await browser.waitForFunction(
      (snapshotId) =>
        [...document.querySelectorAll<HTMLTextAreaElement>("textarea.composer-textarea")].some(
          ({ value }) =>
            value.includes(snapshotId) && /^保留已有草稿[\s\S]*验证附加时保留草稿$/.test(value)
        ),
      crossFromDialog.snapshotId
    )
    assert.match(await composer.inputValue(), /^保留已有草稿[\s\S]*验证附加时保留草稿$/)
  } finally {
    await attachmentRefresh.evaluate(({ release }) => release())
    await attachmentRefresh.dispose()
  }

  const marker = "DESIGN_FIXTURE_" + randomUUID().replaceAll("-", "")
  const newDialog = await openCanvasCodegen()
  assert.equal(await newDialog.getByRole("combobox", { name: "目标代码目录", exact: true }).inputValue(), sessionWorkspace)
  const skillPicker = newDialog.getByRole("combobox", { name: "技能（可选）" })
  const skillSearch = browser.getByRole("searchbox", { name: "搜索技能" })
  const skillList = browser.getByRole("listbox", { name: "技能" })
  await skillPicker.click()
  await browser.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "搜索技能")
  await skillSearch.fill("本地")
  await skillList.getByRole("option", { name: /snapshot-inspect/ }).waitFor()
  assert.equal(await skillList.getByRole("option", { name: demoSkill.name }).count(), 0)
  await skillSearch.fill("  SNAPSHOT-INSP  ")
  assert.equal(await skillList.getByRole("option").count(), 1)
  await skillSearch.press("Enter")
  await skillList.waitFor({ state: "hidden" })
  assert.match(await skillPicker.innerText(), /snapshot-inspect/)
  await skillPicker.click()
  assert.equal(await skillSearch.inputValue(), "")
  await skillSearch.fill("no-such-design-skill")
  await browser.getByText("未找到匹配的技能", { exact: true }).waitFor()
  await skillSearch.press("Escape")
  await skillList.waitFor({ state: "hidden" })
  assert.match(await skillPicker.innerText(), /snapshot-inspect/)
  await skillPicker.click()
  await skillList.getByRole("option", { name: "不指定技能" }).click()
  assert.equal(await skillPicker.innerText(), "不指定技能")
  await skillPicker.click()
  await skillSearch.fill(demoSkill.name)
  await skillList.getByRole("option", { name: demoSkill.name }).click()
  await newDialog.getByRole("textbox", { name: "生成要求（可选）" }).fill(marker)
  await newDialog.getByRole("button", { name: "附加并打开会话" }).click()
  await browser.getByRole("list", { name: "设计附件" }).waitFor()
  await browser.getByRole("button", { name: "移除技能" }).waitFor()
  await browser.waitForFunction(
    (marker) =>
      [...document.querySelectorAll<HTMLTextAreaElement>("textarea.composer-textarea")].some(
        (entry) => entry.value.includes(marker)
      ),
    marker
  )
  const createdThread = await browser.evaluate(
    async ({ existing, pull, earlier, designWorkspace }) => {
      const { threads } = await window.api.threads.listPage()
      return threads.find(
        (thread) =>
          ![existing, pull, earlier].includes(thread.thread_id) &&
          thread.title === "boards" &&
          thread.metadata?.workspacePath === designWorkspace
      )?.thread_id
    },
    { existing: existingThread, pull: pullThread, earlier: newThread, designWorkspace: sessionWorkspace }
  )
  assert.ok(createdThread, "Dialog created a new thread in the canvas workspace")
  const [fromDialog] = await list(createdThread)
  assert.ok(fromDialog)
  assert.ok((await composer.inputValue()).includes(fromDialog.snapshotId))
  assert.equal(responseId, requestsBeforeUi, "Opening either conversation must not call the model")

  const uiTurn = {
    marker,
    checked: 0,
    completed: false,
    steps: [
      call("read_file", { file_path: demoSkill.path }, (raw) =>
        assert.ok(raw.includes(demoSkill.evidence))
      ),
      call("design_list_snapshots", {}, (raw) =>
        assert.deepEqual(data<DesignPage<SnapshotRef>>(raw).items, [fromDialog])
      )
    ]
  }
  active = uiTurn
  await browser.getByRole("button", { name: "发送消息", exact: true }).click()
  await browser.getByText("设计能力验证完成", { exact: true }).last().waitFor({ timeout: 90_000 })
  if (modelError) throw modelError
  assert.equal(uiTurn.checked, uiTurn.steps.length)
  assert.ok(uiTurn.completed)
  active = undefined
  console.log("PASS unified toolbar handoff, cross-workspace draft preservation, and manual send")
} finally {
  await electron?.close()
  if (server.listening) {
    server.closeAllConnections()
    await new Promise<void>((done) => server.close(() => done()))
  }
  await rm(root, { recursive: true, force: true })
}
