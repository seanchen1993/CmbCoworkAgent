/** Run after npm run build: npx tsx tests/design-canvas-agent-electron.spec.mts */
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import { _electron, type ElectronApplication } from "playwright"
import type { CanvasBatchResult, CanvasLayoutDiagnostic } from "../src/shared/design-canvas"
import type { DesignSessionSnapshot } from "../src/shared/managed-design-session"

interface AgentReport {
  captureCalls: number
  layout?: { diagnostics: CanvasLayoutDiagnostic[] }
  filled?: CanvasBatchResult
  conflict?: CanvasBatchResult
  repaired?: CanvasBatchResult
  repairedLayout?: { diagnostics: CanvasLayoutDiagnostic[] }
  textScreenshot?: { status: string; reason: string }
  png?: { metadata: { mimeType: string }; url: string }
  cancelled?: CanvasBatchResult
}

interface AgentFixture {
  create: () => Promise<string>
  verifyBriefRevision: () => Promise<{
    startRevision: number
    savedRevision?: number
    stale: string
  }>
  start: (id: string, mode: "text" | "vision" | "cancel") => void
  releaseManual: () => void
  stopBeforeCommit: (id: string) => void
  phase: string
  nodeId?: string
  error?: string
  report: AgentReport
  snapshot: (id: string) => DesignSessionSnapshot
  startBackground: (id: string) => Promise<{ during: boolean; screenshot: number; revision: number; layout: boolean }>
  host: import("../src/main/services/design/canvas/editor-host").DesignCanvasEditorHost
}
declare global { var agentFixture: AgentFixture }

const require = createRequire(import.meta.url)
const work = await mkdtemp(join(tmpdir(), "cmb-canvas-agent-"))
const output = resolve("out")
let bundle: string | undefined
let app: ElectronApplication | undefined
try {
  const cache = resolve("node_modules/.cache")
  await mkdir(cache, { recursive: true })
  bundle = await mkdtemp(join(cache, "design-canvas-agent-electron-"))
  const entry = join(bundle, "main.cjs")
  const html = join(work, "main.html")
  await writeFile(html, '<meta charset="utf-8"><title>Canvas agent harness</title>')
  await build({
    platform: "node", target: "node22", bundle: true, format: "cjs",
    // Resolve native dependencies and LangChain's own runtime from the installed tree.
    packages: "external", external: ["electron"], outfile: entry,
    stdin: { resolveDir: process.cwd(), contents: `
      const { app, BrowserWindow, protocol } = require("electron");
      const { DatabaseSync } = require("node:sqlite");
      const { AIMessage, AIMessageChunk } = require("@langchain/core/messages");
      const { NativeSqliteAdapter } = require("./src/main/db/native-sqlite-adapter");
      const { DesignSessionStore } = require("./src/main/services/design/session-store");
      const { DesignRunManager } = require("./src/main/services/design/run-manager");
      const { CanvasDocumentService, EMPTY_CANVAS_SCENE } = require("./src/main/services/design/canvas/document-service");
      const { DesignCanvasController } = require("./src/main/ipc/design-canvas");
      const { DesignCanvasEditorHost } = require("./src/main/services/design/canvas/editor-host");
      const { CanvasExecutionHost } = require("./src/main/services/design/canvas/execution-host");
      const { createCanvasAgentTools } = require("./src/main/services/design/canvas/agent-tools");
      const { inspectCanvasImage } = require("./src/main/services/design/canvas/image-assets");
      const { executeCanvasAgent } = require("./src/main/services/design/canvas/agent-run");
      protocol.registerSchemesAsPrivileged([{ scheme:"design-canvas",
        privileges:{ standard:true,secure:true,supportFetchAPI:true,corsEnabled:true } }]);
      app.setPath("userData", ${JSON.stringify(join(work, "profile"))});
      app.whenReady().then(async () => {
        const store = new DesignSessionStore(new NativeSqliteAdapter(new DatabaseSync(${JSON.stringify(join(work, "canvas.sqlite"))})));
        const window = new BrowserWindow({ width:1100,height:730,show:false,webPreferences:{sandbox:true} });
        await window.loadFile(${JSON.stringify(html)});
        const host = new DesignCanvasEditorHost({
          resourcesDir: ${JSON.stringify(output)}, preloadPath: ${JSON.stringify(join(output, "preload/design-canvas.js"))}
        });
        let activeGate, blockedRevision, callIndex = 0;
        const controllers = new Map();
        const manager = new DesignRunManager(store, {
          abort: (id) => controllers.get(id)?.abort(),
          finalize: () => { throw Error("Unexpected HTML finalization"); },
          publish: () => {},
          execute: async (request, runId, emit) => {
            if (request.kind === "questions") {
              emit({ type:"done", questions:[{ id:"scope", label:"Scope", type:"text" }] });
              return;
            }
            const abort = new AbortController();
            controllers.set(runId, abort);
            try {
              if (request.modelId === "background") {
                try {
                  const result = await fixture.runBackground(request, runId, abort.signal);
                  fixture.background.resolve(result);
                  emit({ type:"done", canvasSummary:"后台绘制完成" });
                } catch (error) { fixture.background.reject(error); throw error; }
                return;
              }
              const access = canvas.openAgentAccess(request.designSessionId);
              if (!access) throw Error("No canvas attachment");
              const recorder = { ...access, capture: (...args) => {
                fixture.report.captureCalls = (fixture.report.captureCalls ?? 0) + 1;
                return access.capture(...args);
              }};
              const mode = request.modelId;
              await executeCanvasAgent({
                runId, access: recorder, signal: abort.signal, emit, prompt: request.prompt, vision: mode === "vision",
                stream: async function* ({ tools, vision, signal }) {
                  const invoke = async (name, args = {}) => {
                    const result = await tools.find(tool => tool.name === name).invoke({
                      type:"tool_call", id: "tool-" + ++callIndex, name, args
                    }, { signal });
                    return [JSON.parse(result.content), result];
                  };
                  const call = async (name, args) => (await invoke(name, args))[0];
                  const batch = async (commandId, baseRevision, operations) =>
                    call("canvas_batch_edit", { commandId, baseRevision, operations });
                  const read = await call("canvas_get_state");
                  if (mode === "text") {
                    const space = await call("canvas_locate_space", { width:320, height:200 });
                    const edit = { type:"tool_call", id:"scaffold-call", name:"canvas_batch_edit", args:{
                      commandId:"scaffold", baseRevision:read.revision,
                      operations:[{ type:"create_frame", parentId:space.pageId, binding:"artboard",
                        properties:{ name:"运营看板", x:space.x, y:space.y, width:320, height:200, layoutMode:"VERTICAL", itemSpacing:12 } }]
                    }};
                    const editMessage = new AIMessage({ id:"scaffold-ai", content:"正在绘制画板", tool_calls:[edit] });
                    const args = JSON.stringify(edit.args);
                    yield ["messages", [new AIMessageChunk({ id:editMessage.id, content:"正在绘制画板",
                      additional_kwargs:{ reasoning_content:"先规划结构" }, tool_call_chunks:[
                        { type:"tool_call_chunk", id:edit.id, name:edit.name, index:0, args:args.slice(0, 30) }
                      ] }), {}]];
                    activeGate = Promise.withResolvers();
                    fixture.phase = "streaming-arguments";
                    await activeGate.promise;
                    yield ["messages", [new AIMessageChunk({ id:editMessage.id, content:"", tool_call_chunks:[
                      { type:"tool_call_chunk", index:0, args:args.slice(30) }
                    ] }), {}]];
                    yield ["values", { messages:[editMessage] }];
                    const scaffoldResult = await tools.find(tool => tool.name === edit.name).invoke(edit, { signal });
                    const scaffold = JSON.parse(scaffoldResult.content);
                    yield ["values", { messages:[editMessage, scaffoldResult] }];
                    fixture.report.scaffold = scaffold;
                    if (scaffold.status !== "committed") throw Error(JSON.stringify(scaffold));
                    fixture.nodeId = scaffold.bindings.artboard;
                    const frame = fixture.nodeId;
                    const filled = await batch("children", scaffold.revision, [
                      { type:"create_text", parentId:frame, properties:{ text:"设计画布渐进绘制", name:"标题", width:290, height:38 } },
                      { type:"create_shape", shape:"RECTANGLE", parentId:frame, binding:"card",
                        properties:{ name:"待修复", width:430, height:260, fill:"#447acc" } }
                    ]);
                    fixture.report.filled = filled;
                    if (filled.status !== "committed") throw Error(JSON.stringify(filled));
                    fixture.report.layout = await call("canvas_check_layout", { nodeId:frame });
                    activeGate = Promise.withResolvers();
                    fixture.phase = "manual";
                    await activeGate.promise;
                    const change = [{ type:"update_node", nodeId:filled.bindings.card, properties:{ width:220, height:60 } }];
                    fixture.report.conflict = await batch("stale", filled.revision, change);
                    const current = await call("canvas_get_state");
                    await call("canvas_get_selection");
                    fixture.report.repaired = await batch("repair", current.revision, change);
                    fixture.report.repairedLayout = await call("canvas_check_layout", { nodeId:frame });
                    fixture.report.textScreenshot = await call("canvas_capture_screenshot", { nodeId:frame });
                  } else if (mode === "vision") {
                    const [metadata, toolMessage] = await invoke("canvas_capture_screenshot", { nodeId:fixture.nodeId });
                    const image = vision.project([toolMessage]).at(-1).content.find(block => block.type === "image_url");
                    fixture.report.png = { metadata, url:image?.image_url.url };
                  } else {
                    const first = await batch("retained", read.revision, [{ type:"create_shape", shape:"ELLIPSE",
                      parentId:read.pageId, properties:{ name:"已保存图层", x:500, width:80, height:80 } }]);
                    fixture.report.retained = first;
                    if (first.status !== "committed") throw Error(JSON.stringify(first));
                    blockedRevision = first.revision + 1;
                    fixture.report.cancelled = await batch("dropped", first.revision, [{ type:"create_shape", shape:"RECTANGLE",
                      parentId:read.pageId, properties:{ name:"未保存图层", x:680, width:80, height:80 } }]);
                    fixture.phase = "cancel-finished";
                  }
                  yield { messages:[new AIMessage("画布检查完成")] };
                }
              });
            } catch (error) {
              fixture.error = String(error);
              throw error;
            } finally { controllers.delete(runId); }
          }
        });
        const documents = new CanvasDocumentService(store, manager, undefined,
          (id) => manager.canvasBusy(id) && Boolean(fixture.background));
        const publish = documents.files.publish.bind(documents.files);
        documents.files.publish = async (...args) => {
          const result = await publish(...args);
          if (args[2] === blockedRevision) {
            blockedRevision = undefined;
            activeGate = Promise.withResolvers();
            fixture.phase = "before-canvas-commit";
            await activeGate.promise;
          }
          return result;
        };
        const canvas = new DesignCanvasController(documents, host);
        const fixture = globalThis.agentFixture = {
          host, phase:"ready", report:{ captureCalls:0 }, snapshot:(id) => manager.get(id),
          verifyBriefRevision: async () => {
            const snapshot = await documents.create({ requestId:"clarification", workspace:${JSON.stringify(work)} });
            const id = snapshot.id;
            const bounds = { x:0,y:0,width:1024,height:650 };
            const attached = await canvas.attach(window, id, bounds, 0);
            if (attached.status !== "ready") throw Error(JSON.stringify(attached));
            const startRevision = await canvas.prepareBriefRun(id, (target) => target.startRevision, window);
            const brief = { id:"brief", revision:0, status:"pending", canvasRevision:startRevision, prompt:"运营看板", userPrompt:"运营看板" };
            manager.start({ requestId:"brief", kind:"questions", designSessionId:id, prompt:brief.prompt }, true, { brief });
            await documents.commitCandidate(id, "manual", 0, JSON.stringify({ ...EMPTY_CANVAS_SCENE, revision:1 }));
            let stale = "";
            try {
              await canvas.prepareBriefRun(id, (target) => {
                if (target.startRevision !== startRevision) throw Error("画布已变更");
                manager.checkBriefConfirmation({ sessionId:id, requestId:"stale", expectedBriefId:"brief", expectedBriefRevision:0, expectedCanvasRevision:startRevision, skip:true });
              }, window);
            } catch (error) { stale = String(error); }
            await canvas.detach(window, { sessionId:id, attachmentId:attached.attachmentId });
            return { startRevision, savedRevision:manager.get(id).state.canvas?.revision, stale };
          },
          create: async () => {
            const created = await documents.create({ requestId:"agent-fixture", workspace:${JSON.stringify(work)} });
            const bounds = { x:0,y:0,width:1024,height:650 };
            const attached = await canvas.attach(window, created.id, bounds, 0);
            if (attached.status !== "ready") throw Error(JSON.stringify(attached));
            canvas.setViewport(window, { sessionId:created.id, attachmentId:attached.attachmentId, bounds, viewportSeq:1, visible:true });
            return created.id;
          },
          start: async (id, mode) => {
            await manager.waitForCanvas(id);
            return manager.start({ kind:"canvas", designSessionId:id, requestId:mode, modelId:mode, prompt:"绘制运营仪表盘" });
          },
          releaseManual: () => activeGate.resolve(),
          stopBeforeCommit: async (id) => { manager.stop(id); activeGate.resolve(); await manager.waitForCanvas(id); },
          startBackground: async (id) => {
            const file = ${JSON.stringify(join(work,"background.png"))};
            await require("sharp")({create:{width:8,height:6,channels:4,background:"#33aaff"}}).png().toFile(file);
            const [image] = await documents.installImages(id, [await inspectCanvasImage(file)], () => {});
            fixture.background = Promise.withResolvers();
            await canvas.prepareRun(window, id, (canvasTarget) => manager.start({
              kind:"canvas", designSessionId:id, requestId:"background", modelId:"background", prompt:"后台绘制图片",
              canvasTarget, canvasImages:[{assetId:image.assetId}]
            }));
            return fixture.background.promise;
          },
          runBackground: async (request, runId, signal) => {
            const id = request.designSessionId;
            const execution = new CanvasExecutionHost({
              resourcesDir:${JSON.stringify(output)}, preloadPath:${JSON.stringify(join(output,"preload/design-canvas.js"))}
            });
            let during = false, screenshot = 0, layout = false;
            await execution.run(id, request.canvasTarget, documents, signal, async (access) => {
                const other = await documents.create({requestId:"another-visible-canvas",workspace:${JSON.stringify(work)}});
                await canvas.attach(window, other.id, {x:0,y:0,width:1100,height:730}, 0);
                const loaded = new Promise(resolve => window.webContents.once("did-finish-load", resolve));
                window.webContents.reload();
                await loaded;
                const background = BrowserWindow.getAllWindows().find(candidate => execution.owns(candidate));
                during = Boolean(background && !background.isVisible());
                const child = background?.contentView.children.find(view => "webContents" in view);
                if (!child || !await child.webContents.executeJavaScript(
                  'typeof window.designCanvasBridge.onTheme === "undefined" && !document.documentElement.dataset.canvasTheme'
                )) throw Error("Hidden execution must use the default presentation");
                const result = await access.inspect({kind:"layout",nodeId:fixture.nodeId}, signal);
                layout = "layout" in result && result.layout.some(layer => layer.type === "TEXT");
                const png = await access.capture(fixture.nodeId, signal);
                screenshot = "bytes" in png ? png.bytes.byteLength : 0;
                const assetId = request.canvasImages[0].assetId;
                const state = await access.inspect({kind:"state"}, signal);
                const tools = createCanvasAgentTools({ access, signal, runId, resolveImage: (image) => {
                  if (image !== assetId) throw Error("Unauthorized image");
                  return documents.imageBytes(id, image);
                } });
                const filled = await tools.find(tool => tool.name === "canvas_batch_edit").invoke({
                  type:"tool_call",name:"canvas_batch_edit",id:"background-image",args:{
                  commandId:"background-image",baseRevision:state.revision,operations:[
                    {type:"create_shape",shape:"RECTANGLE",parentId:state.pageId,binding:"picture",properties:{name:"后台图片"}},
                    {type:"image_fill",nodeId:"$picture",assetId}
                  ]}
                }, { signal });
                if (JSON.parse(filled.content).status !== "committed") throw Error(filled.content);
                const reopened = await canvas.attach(window, id, {x:0,y:0,width:1100,height:730}, 0);
                if (reopened.status !== "ready") throw Error(reopened.message);
              });
            return { during,screenshot,revision:(await host.command({type:"get_state"})).revision,layout };
          }
        };
      }).catch((error) => { console.error(error); app.exit(1); });
    ` }
  })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const noSandbox = env.CMB_DESIGN_CANVAS_TEST_NO_SANDBOX === "1"
  app = await _electron.launch({ executablePath: require("electron") as string,
    args: noSandbox ? ["--no-sandbox", entry] : [entry],
    env, chromiumSandbox: true, timeout: 25_000 })
  assert.equal(await app.evaluate(({ app }) => app.commandLine.hasSwitch("no-sandbox")), noSandbox)
  await app.firstWindow()
  const until = async (test: () => Promise<boolean>): Promise<void> => {
    for (let i = 0; i < 250; i++) {
      const problem = await app!.evaluate(() => globalThis.agentFixture?.error)
      assert.equal(problem, undefined, problem)
      if (await test()) return
      await new Promise((done) => setTimeout(done, 60))
    }
    throw new Error("Canvas agent fixture did not reach expected progress")
  }
  await until(() => app!.evaluate(() => Boolean(globalThis.agentFixture)))
  assert.match(await app.evaluate(() => process.versions.electron), /^39\./)
  const briefRevision = await app.evaluate(() => globalThis.agentFixture.verifyBriefRevision())
  assert.equal(briefRevision.startRevision, 0)
  assert.equal(briefRevision.savedRevision, 1)
  assert.match(briefRevision.stale, /画布已变更|画布已更新/)
  const id = await app.evaluate(() => globalThis.agentFixture.create())
  const snapshot = (): Promise<DesignSessionSnapshot> => app!.evaluate((_e, session) => globalThis.agentFixture.snapshot(session), id)
  const report = (): Promise<AgentReport> => app!.evaluate(() => globalThis.agentFixture.report)
  const start = (mode: "text" | "vision" | "cancel"): Promise<void> =>
    app!.evaluate(async (_e, [session, scenario]) => { await globalThis.agentFixture.start(session, scenario) }, [id, mode] as const)
  const reached = (phase: string): Promise<void> => until(() => app!.evaluate((_e, current) => globalThis.agentFixture.phase === current, phase))
  const done = (): Promise<void> => until(async () => (await snapshot()).state.generationState === "done")

  await start("text")
  await reached("streaming-arguments")
  await until(async () => (await snapshot()).state.liveOutput?.canvasToolProgress?.stage === "generating")
  const streaming = (await snapshot()).state
  assert.equal(streaming.liveOutput?.toolName, "canvas_batch_edit")
  assert.deepEqual(streaming.liveOutput?.canvasToolProgress, { stage: "generating", argumentChars: 30 })
  assert.equal(streaming.liveOutput?.text, "正在绘制画板")
  assert.equal(streaming.liveOutput?.reasoning, "先规划结构")
  assert.equal(typeof streaming.generationMetrics?.firstModelChunkAt, "number")
  await app.evaluate(() => globalThis.agentFixture.releaseManual())
  await reached("manual")
  const progress = await snapshot()
  assert.equal(progress.state.canvas?.revision, 2)
  assert.equal(progress.state.canvasRun?.committedBatches, 2)
  const firstReports = await report()
  assert.equal(firstReports.filled?.status, "committed")
  const card = firstReports.filled.bindings.card
  assert.ok(firstReports.layout?.diagnostics.some((item) =>
    item.kind === "overflow" && item.nodeId === card))
  await app.evaluate(async () => {
    await globalThis.agentFixture.host.webContents!.executeJavaScript(`
      (() => {
        Array.from(document.querySelectorAll(".layer-name")).find(el => el.textContent === "运营看板").click();
        return new Promise((resolve) => requestAnimationFrame(() => {
          const input = document.querySelector('[data-property="x"]');
          input.value = "87";
          input.dispatchEvent(new Event("change", { bubbles:true }));
          resolve();
        }));
      })()
    `)
  })
  await until(async () => (await snapshot()).state.canvas?.revision === 3)
  await app.evaluate(() => globalThis.agentFixture.releaseManual())
  await done()
  const completed = (await snapshot()).state
  assert.equal(completed.liveOutput, null)
  assert.equal(completed.messages.at(-1)?.content, "画布检查完成")
  assert.deepEqual(completed.messages.at(-1)?.executionEvents?.map(({ kind }) => kind), ["tool_call", "tool_result"])
  const drawing = await report()
  assert.deepEqual(drawing.conflict, { status: "conflict", revision: 3 })
  assert.equal(drawing.repaired?.status, "committed")
  assert.equal(drawing.repaired.revision, 4)
  assert.ok(drawing.repairedLayout)
  assert.ok(!drawing.repairedLayout.diagnostics.some((issue) => issue.severity === "error"))
  assert.deepEqual(drawing.textScreenshot, { status: "skipped", reason: "model_lacks_vision" })
  assert.equal(drawing.captureCalls, 0)
  assert.equal((await snapshot()).state.canvasRun?.committedBatches, 3)

  await start("vision")
  await done()
  const image = (await report()).png
  assert.ok(image)
  assert.equal(image.metadata.mimeType, "image/png")
  const png = Buffer.from(image.url.split(",")[1], "base64")
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
  assert.ok(png.readUInt32BE(16) > 0 && png.readUInt32BE(20) > 0 && png.length <= 2 * 1024 * 1024)
  assert.equal((await report()).captureCalls, 1)

  await start("cancel")
  await reached("before-canvas-commit")
  assert.equal((await snapshot()).state.canvas?.revision, 5)
  await app.evaluate((_e, session) => globalThis.agentFixture.stopBeforeCommit(session), id)
  await reached("cancel-finished")
  const stopped = await snapshot()
  assert.equal(stopped.state.generationState, "cancelled")
  assert.equal(stopped.state.canvas?.revision, 5)
  assert.equal(stopped.state.canvasRun?.committedBatches, 1)
  assert.match(stopped.state.messages.at(-1)?.content ?? "", /已保留 1 批修改/)
  assert.deepEqual((await report()).cancelled, { status: "cancelled", revision: 5 })
  await access(join(work, ".cmb-design", id, "revisions/5.json"))
  await assert.rejects(access(join(work, ".cmb-design", id, "revisions/6.json")))
  const state = await app.evaluate(() => globalThis.agentFixture.host.command({ type: "get_state" }))
  assert.ok("nodes" in state)
  if ("nodes" in state) {
    assert.ok(state.nodes.some(({ name }) => name === "已保存图层"))
    assert.ok(!state.nodes.some(({ name }) => name === "未保存图层"))
  }
  assert.deepEqual(await app.evaluate(() => globalThis.agentFixture.host.attemptedExternalUrls), [])
  const background = await app.evaluate((_electron, session) => globalThis.agentFixture.startBackground(session), id)
  assert.equal(background.during, true)
  assert.equal(background.layout, true)
  assert.ok(background.screenshot > 24)
  assert.equal(background.revision, 6)
  console.log("Electron canvas progressive drawing, cancellation, vision, and hidden execution across switch/reload passed")
} finally {
  try { await app?.close() }
  finally {
    await Promise.all([
      rm(work, { recursive: true, force: true }),
      bundle ? rm(bundle, { recursive: true, force: true }) : Promise.resolve()
    ])
  }
}
