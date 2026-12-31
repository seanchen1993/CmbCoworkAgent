import assert from "node:assert/strict"
import { getQuickJS } from "quickjs-emscripten"
import { createDefaultEditorState, createDocumentGraph, createEditor } from "@open-pencil/core"
import { reactive } from "vue"
import { CanvasPluginRuntimeBridge } from "../src/plugin/plugin-runtime-bridge"
import { QuickJSPluginRuntime } from "../src/plugin/quickjs-runtime"
import type { createOpenPencilAdapter } from "../src/openpencil-adapter"
import { RESERVED_CANVAS_PLUGIN_IDS } from "../../../src/shared/design-canvas-plugin"

const graph = createDocumentGraph("design", "light")
const editor = createEditor({ graph, state: reactive(createDefaultEditorState(graph.getPages()[0].id)) })
const adapter = {
  editor,
  ui: { readOnly: false, saving: false, replacing: false },
  runEdit: <T>(_label: string, edit: () => T) => editor.recordEdit({ label: _label, ownStep: true }, edit)
} as unknown as ReturnType<typeof createOpenPencilAdapter>
const epoch = "canvas-epoch"
const bridge = new CanvasPluginRuntimeBridge(adapter, epoch)
const permissions = ["document:read", "document:write"] as const
const request = (path: string, method: string, values: unknown[] = [], incarnation = 0): Promise<unknown> =>
  bridge.execute({ pluginId: "com.example.test", requestId: Math.random(), path, method, values, permissions: [...permissions], editorEpoch: epoch, incarnation })

try {
  const page = editor.graph.getPages()[0]
  const created = await request("figma", "createRectangle") as { __nodeHandle?: string }
  assert.ok(created.__nodeHandle)
  const nodePath = `node:${created.__nodeHandle}`
  await request(nodePath, "setProperty", ["name", "Plugin rectangle"])
  await request(nodePath, "setPluginData", ["answer", "42"])
  const pluginNode = editor.graph.getNode(created.__nodeHandle!)!
  assert.equal(pluginNode.pluginData?.find((item) => item.pluginId === "com.example.test" && item.key === "answer")?.value, "42")

  pluginNode.pluginData = [
    ...(pluginNode.pluginData ?? []),
    { pluginId: "cmb-design-chart", key: "chart", value: "keep" },
    { pluginId: "open-pencil", key: "core", value: "keep" }
  ]
  await assert.rejects(() => request(nodePath, "setSharedPluginData", ["open-pencil", "x", "blocked"]), /RESERVED_PLUGIN_ID/)
  await assert.rejects(() => request(nodePath, "setSharedPluginData", ["cmb-design-canvas", "x", "blocked"]), /RESERVED_PLUGIN_ID/)
  await request(nodePath, "setPluginData", ["answer", ""])
  assert.equal(pluginNode.pluginData?.some((item) => item.pluginId === "com.example.test" && item.key === "answer"), false)
  assert.equal(pluginNode.pluginData?.some((item) => item.pluginId === "cmb-design-chart"), true)
  assert.equal(pluginNode.pluginData?.some((item) => item.pluginId === "open-pencil"), true)

  await assert.rejects(() => bridge.execute({ pluginId: "com.example.test", requestId: 1, path: nodePath, method: "setProperty", values: ["name", "blocked"], permissions: [...permissions], editorEpoch: "old", incarnation: 0 }), /STALE_HANDLE/)
  await assert.rejects(() => request(nodePath, "setProperty", ["name", "blocked"], 1), /STALE_HANDLE/)
  adapter.ui.readOnly = true
  await assert.rejects(() => request(nodePath, "setProperty", ["name", "blocked"]), /READ_ONLY/)
  adapter.ui.readOnly = false
  adapter.ui.saving = true
  await assert.rejects(() => request(nodePath, "setProperty", ["name", "blocked"]), /BUSY/)
  adapter.ui.saving = false

  for (let index = 0; index < 4; index++) editor.undoAction()
  assert.equal(editor.graph.getNode(created.__nodeHandle!), undefined)

  const events: string[] = []
  const stop = bridge.onEvent((event) => events.push(event.type))
  bridge.dispatch({ type: "selectionchange", nodeIds: [page.id] })
  bridge.dispatch({ type: "selectionchange", nodeIds: [page.id] })
  stop()
  assert.deepEqual(events, ["selectionchange", "selectionchange"])
  assert.equal(RESERVED_CANVAS_PLUGIN_IDS.has("cmb-design-chart"), true)
  assert.equal(RESERVED_CANVAS_PLUGIN_IDS.has("com.example.plugin"), false)

  let uiReply: unknown
  const storage = new Map<string, string>()
  const quick = await QuickJSPluginRuntime.create({
    module: await getQuickJS(), bridge, pluginId: "com.example.test",
    permissions: ["document:read", "document:write", "selection:read", "selection:write", "ui", "storage"],
    editorEpoch: epoch, incarnation: 0, timeoutMs: 100,
    onUiMessage: (value) => { uiReply = value },
    storage: {
      get: (key) => storage.get(key) ?? null,
      set: (key, value) => { storage.set(key, value) },
      delete: (key) => { storage.delete(key) },
      keys: () => [...storage.keys()]
    }
  })
  await quick.evaluate(`
    const rect = pixso.createRectangle();
    rect.x = 120;
    rect.resize(200, 100);
    rect.fills = [{ type: "SOLID", color: { r: 0.2, g: 0.4, b: 0.8 } }];
    rect.setPluginData("runtime", "yes");
    rect.setPluginRelaunchData("open");
    pixso.currentPage.selection = [rect];
    if (pixso.currentPage.selection.length !== 1) throw new Error("selection bridge failed");
    if (pixso.currentPage.findAll((node) => node.type === "RECTANGLE").length < 1) throw new Error("findAll callback failed");
    if (!pixso.currentPage.findOne((node) => node.type === "RECTANGLE")) throw new Error("findOne callback failed");
    pixso.ui.onmessage = async (message) => {
      if (message?.type === "write-turn") {
        const callbackRect = pixso.createRectangle();
        callbackRect.setPluginData("callback", "created");
        callbackRect.setRelaunchData("callback-open");
        pixso.ui.postMessage({ type: "callback-created", id: callbackRect.id });
        return;
      }
      if (message?.type === "read-only") {
        pixso.currentPage.findAll((node) => node.type === "RECTANGLE");
        return;
      }
      await pixso.clientStorage.setAsync("k", "v");
      await pixso.clientStorage.setAsync("object", { nested: true });
      pixso.ui.postMessage({ echo: message, object: await pixso.clientStorage.getAsync("object") });
    };
  `)
  const runtimeNodeId = [...editor.state.selectedIds][0]
  assert.ok(runtimeNodeId)
  assert.equal(editor.graph.getNode(runtimeNodeId)?.pluginData?.some((item) => item.key === "runtime" && item.value === "yes"), true)
  assert.equal(editor.graph.getNode(runtimeNodeId)?.pluginData?.some((item) => item.key === "__cmb_plugin_relaunch__" && item.value === "open"), true)
  await quick.dispatchUiMessage({ type: "roundtrip" })
  assert.deepEqual(uiReply, { echo: { type: "roundtrip" }, object: { nested: true } })
  assert.equal(storage.get("k"), "v")
  await quick.dispatchUiMessage({ type: "write-turn" })
  const callbackNodeId = (uiReply as { id?: string }).id
  assert.ok(callbackNodeId)
  assert.equal(editor.graph.getNode(callbackNodeId!)?.pluginData?.some((item) => item.key === "callback"), true)
  assert.equal(editor.graph.getNode(callbackNodeId!)?.pluginData?.some((item) => item.key === "__cmb_plugin_relaunch__"), true)
  editor.undoAction()
  assert.equal(editor.graph.getNode(callbackNodeId!), undefined)
  adapter.ui.readOnly = true
  await quick.dispatchUiMessage({ type: "read-only" })
  adapter.ui.saving = true
  await quick.dispatchUiMessage({ type: "read-only" })
  adapter.ui.saving = false
  adapter.ui.readOnly = false
  await quick.evaluate(`try { pixso.currentPage.selection[0].setSharedPluginData("open-pencil", "blocked", "x") } catch (error) { pixso.ui.postMessage({ reserved: String(error) }) }`)
  assert.match(String((uiReply as { reserved?: unknown })?.reserved), /RESERVED_PLUGIN_ID/)
  editor.undoAction()
  assert.equal(editor.graph.getNode(runtimeNodeId), undefined)
  editor.redoAction()
  assert.ok(editor.graph.getNode(runtimeNodeId))
  const stableCount = editor.graph.getPages()[0].childIds.length
  await assert.rejects(() => quick.evaluate(`pixso.createEllipse(); throw new Error("rollback")`), /rollback/)
  assert.equal(editor.graph.getPages()[0].childIds.length, stableCount)
  const quick2 = await QuickJSPluginRuntime.create({
    module: await getQuickJS(), bridge, pluginId: "com.example.test",
    permissions: ["document:read", "document:write", "selection:read", "selection:write"],
    editorEpoch: epoch, incarnation: 0
  })
  await assert.rejects(() => quick2.evaluate(`const stale = pixso.currentPage.selection[0]; stale.remove(); stale.x = 1`), /STALE_HANDLE/)
  bridge.setIncarnation(1)
  const quick3 = await QuickJSPluginRuntime.create({ module: await getQuickJS(), bridge, pluginId: "com.example.test", permissions: ["document:read", "document:write"], editorEpoch: epoch, incarnation: 0 })
  await assert.rejects(() => quick3.evaluate(`pixso.currentPage.selection[0].x = 2`), /STALE_HANDLE/)
  quick2.dispose()
  quick3.dispose()

  const lifecycleEvents: Array<{ type: string; html?: string; width?: number; height?: number; visible?: boolean }> = []
  const lifecycleRuntime = await QuickJSPluginRuntime.create({
    module: await getQuickJS(), bridge, pluginId: "com.example.test",
    permissions: ["document:read", "ui"], editorEpoch: epoch, incarnation: 1,
    onShowUI: (html, options) => lifecycleEvents.push({ type: "show", html, visible: options?.visible as boolean | undefined }),
    onUiResize: (width, height) => lifecycleEvents.push({ type: "resize", width, height }),
    onUiVisibility: (visible) => lifecycleEvents.push({ type: "visibility", visible }),
    onUiClose: () => lifecycleEvents.push({ type: "ui-close" }),
    onPluginClose: () => lifecycleEvents.push({ type: "plugin-close" })
  })
  await lifecycleRuntime.evaluate(`
    pixso.showUI("<html>one</html>", { width: 360, height: 400 });
    pixso.ui.resize(560, 480);
    pixso.ui.hide();
    pixso.ui.show();
    pixso.ui.close();
  `)
  assert.deepEqual(lifecycleEvents, [
    { type: "show", html: "<html>one</html>", visible: undefined },
    { type: "resize", width: 560, height: 480 },
    { type: "visibility", visible: false },
    { type: "visibility", visible: true },
    { type: "ui-close" }
  ])
  assert.equal(lifecycleRuntime.startupUiIntent, "ui_closed")
  lifecycleRuntime.dispose()

  let pluginCloseMessage = ""
  const pluginCloseRuntime = await QuickJSPluginRuntime.create({
    module: await getQuickJS(), bridge, pluginId: "com.example.test",
    permissions: ["document:read"], editorEpoch: epoch, incarnation: 1,
    onPluginClose: (message) => { pluginCloseMessage = message ?? "" }
  })
  await pluginCloseRuntime.evaluate(`figma.closePlugin("done")`)
  assert.equal(pluginCloseRuntime.startupUiIntent, "plugin_closed")
  assert.equal(pluginCloseMessage, "done")
  pluginCloseRuntime.dispose()

  let crashed = false
  const infinite = await QuickJSPluginRuntime.create({
    module: await getQuickJS(), bridge, pluginId: "com.example.test",
    permissions: ["document:read"], editorEpoch: epoch, incarnation: 1, timeoutMs: 30,
    onCrash: () => { crashed = true }
  })
  await assert.rejects(() => infinite.evaluate("while (true) {}"), /interrupted/)
  assert.equal(crashed, true)
  infinite.dispose()
  console.log("plugin-runtime-bridge full smoke passed")
} finally {
  editor.dispose()
}

