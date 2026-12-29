import {
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule
} from "quickjs-emscripten"
import type { CanvasPluginPermission, CanvasPluginUiIntent } from "../../../../src/shared/design-canvas-plugin"
import { CanvasPluginRuntimeBridge, type PluginRequest } from "./plugin-runtime-bridge"

export interface QuickJSPluginStorage {
  get: (key: string) => Promise<import("../../../../src/shared/design-canvas-plugin").CanvasPluginStorageValue | null> | import("../../../../src/shared/design-canvas-plugin").CanvasPluginStorageValue | null
  set: (key: string, value: import("../../../../src/shared/design-canvas-plugin").CanvasPluginStorageValue) => Promise<void> | void
  delete: (key: string) => Promise<void> | void
  keys: () => Promise<string[]> | string[]
}

export interface QuickJSPluginRuntimeOptions {
  module?: QuickJSWASMModule
  moduleLoader?: () => Promise<QuickJSWASMModule>
  bridge: CanvasPluginRuntimeBridge
  pluginId: string
  permissions: CanvasPluginPermission[]
  editorEpoch: string
  incarnation: number
  command?: string
  timeoutMs?: number
  html?: string
  storage?: QuickJSPluginStorage
  onUiMessage?: (value: unknown) => void
  onShowUI?: (html: string, options?: Record<string, unknown>) => void
  onUiResize?: (width: number, height: number) => void
  onUiVisibility?: (visible: boolean) => void
  onUiClose?: () => void
  onPluginClose?: (message?: string) => void
  onLog?: (level: "log" | "warn" | "error", values: unknown[]) => void
  onCrash?: (error: Error) => void
}

const NODE_METHODS = new Set([
  "appendChild", "insertChild", "remove", "clone", "resize", "resizeWithoutConstraints", "rescale",
  "setPluginData", "setSharedPluginData", "setPluginRelaunchData", "setRelaunchData",
  "getPluginData", "getPluginDataKeys", "getSharedPluginData", "getSharedPluginDataKeys", "getRelaunchData",
  "findAll", "findOne", "loadAsync", "getMainComponentAsync", "createInstance", "detachInstance",
  "setFillsAsync", "setStrokesAsync", "setVectorNetworkAsync", "exportAsync"
])

const SCAFFOLD = `
(() => {
  const __nodeMethods = new Set(${JSON.stringify([...NODE_METHODS])});
  const __nodeAsyncMethods = new Set(${JSON.stringify([...NODE_METHODS].filter((name) => name.endsWith("Async")))});
  const __unwrap = (value) => {
    if (Array.isArray(value)) return value.map(__unwrap);
    if (value && typeof value === "object" && typeof value.__nodeHandle === "string") return { __nodeHandle: value.__nodeHandle, __nodeIncarnation: value.__nodeIncarnation };
    return value;
  };
  const __wrap = (value) => {
    if (Array.isArray(value)) return value.map(__wrap);
    if (!value || typeof value !== "object") return value;
    if (typeof value.__nodeHandle === "string") {
      const handle = value;
      return new Proxy(handle, {
        get(target, property) {
          if (property === "then") return undefined;
          if (property === "__nodeHandle" || property === "__nodeIncarnation") return target[property];
          if (property === "toJSON") return () => ({ __nodeHandle: target.__nodeHandle, __nodeIncarnation: target.__nodeIncarnation });
          if (__nodeMethods.has(String(property))) return (...args) => {
            if ((String(property) === "findAll" || String(property) === "findOne") && typeof args[args.length - 1] === "function") {
              const callback = args.pop();
              return __wrap(__callWithCallback("node:" + target.__nodeHandle, String(property), args, callback));
            }
            return __wrap((__nodeAsyncMethods.has(String(property)) ? __callAsync : __call)("node:" + target.__nodeHandle, String(property), args));
          };
          return __wrap(__call("node:" + target.__nodeHandle, "getProperty", [String(property)]));
        },
        set(target, property, next) {
          __call("node:" + target.__nodeHandle, "setProperty", [String(property), __unwrap(next)]);
          return true;
        }
      });
    }
    return value;
  };
  const __ui = { on(type, callback) { if (type === "message") __setUiHandler(callback); }, postMessage(value) { __uiPost(value); }, resize(width, height) { __uiResize(width, height); }, hide() { __uiHide(); }, show() { __uiShow(); }, close() { __uiClose(); } };
  Object.defineProperty(__ui, "onmessage", { configurable: true, get() { return __getUiHandler(); }, set(callback) { __setUiHandler(callback); } });
  const __viewport = new Proxy({}, { get(_target, property) { if (["center", "zoom", "bounds"].includes(String(property))) return __wrap(__call("figma.viewport", "getProperty", [String(property)])); return (...args) => __wrap(__call("figma.viewport", String(property), args)); }, set(_target, property, value) { __call("figma.viewport", "setProperty", [String(property), __unwrap(value)]); return true; } });
  const __storage = { getAsync(key) { return __storageCall("get", key); }, setAsync(key, value) { return __storageCall("set", key, value); }, deleteAsync(key) { return __storageCall("delete", key); }, keysAsync() { return __storageCall("keys"); } };
  const __api = new Proxy({ ui: __ui, viewport: __viewport, clientStorage: __storage, command: __command__ }, {
    get(target, property) {
      if (property in target) return target[property];
      if (property === "showUI") return (html, options) => __showUI(html, options);
      if (property === "notify") return (message, options) => { const id = __notify(message, options); return { cancel() { __notifyCancel(id); } }; };
      if (property === "closePlugin") return (message) => __pluginClose(message);
      if (property === "on" || property === "once" || property === "off") return (event, callback) => __event(property, event, callback);
      if (property === "commitUndo") return () => __call("figma", "commitUndo", []);
      if (property === "triggerUndo") return () => __call("figma", "triggerUndo", []);
      if (property === "getNodeById" || property === "getNodeByIdAsync") return (id) => __wrap(property === "getNodeByIdAsync" ? __callAsync("figma", String(property), [id]) : __call("figma", String(property), [id]));
      if (property === "currentPage" || property === "root") return __wrap(__call("figma", "getProperty", [String(property)]));
      if (property === "viewport" || property === "ui" || property === "clientStorage") return target[property];
      return (...args) => __wrap(__call("figma", String(property), args));
    },
    set(target, property, value) {
      __call("figma", "setProperty", [String(property), __unwrap(value)]);
      target[property] = value;
      return true;
    }
  });
  globalThis.figma = __api;
  globalThis.pixso = __api;
  globalThis.board = __api;
  globalThis.__wrap = __wrap;
  globalThis.__command__ = __command__;
  globalThis.__html__ = __html__;
})();
`

export class QuickJSPluginRuntime {
  private module?: QuickJSWASMModule
  private runtime?: QuickJSRuntime
  private context?: QuickJSContext
  private readonly callbacks = new Map<string, Set<QuickJSHandle>>()
  private readonly onceCallbacks = new Map<string, Set<QuickJSHandle>>()
  private readonly pendingPromiseHandles = new Set<QuickJSHandle>()
  private readonly pendingPromiseRejectors = new Set<() => void>()
  private uiHandler?: QuickJSHandle
  private disposed = false
  private source = ""
  private uiIntent: CanvasPluginUiIntent = "none"

  private constructor(private readonly options: QuickJSPluginRuntimeOptions) {}

  get startupUiIntent(): CanvasPluginUiIntent {
    return this.uiIntent
  }

  static async create(options: QuickJSPluginRuntimeOptions): Promise<QuickJSPluginRuntime> {
    const instance = new QuickJSPluginRuntime(options)
    instance.module = options.module ?? await options.moduleLoader?.()
    if (!instance.module) throw new Error("QUICKJS_MODULE_UNAVAILABLE")
    instance.startRuntime()
    return instance
  }

  private startRuntime(): void {
    const module = this.module!
    const runtime = module.newRuntime()
    runtime.setMemoryLimit(64 * 1024 * 1024)
    runtime.setMaxStackSize(1024 * 1024)
    const timeout = this.options.timeoutMs ?? 5_000
    const deadline = () => Date.now() + timeout
    let activeDeadline = deadline()
    runtime.setInterruptHandler(() => this.disposed || Date.now() > activeDeadline)
    this.runtime = runtime
    this.context = runtime.newContext()
    const html = this.context.newString(this.options.html ?? "")
    this.context.setProp(this.context.global, "__html__", html)
    html.dispose()
    const command = this.context.newString(this.options.command ?? "")
    this.context.setProp(this.context.global, "__command__", command)
    command.dispose()
    this.installHostBindings()
    const result = this.context!.evalCode(SCAFFOLD, "cmb-plugin-scaffold.js")
    this.context!.unwrapResult(result).dispose()
    this.activeDeadline = () => { activeDeadline = deadline() }
  }

  private activeDeadline = (): void => undefined

  private installHostBindings(): void {
    const context = this.context!
    const global = context.global
    const native = (name: string, callback: (...args: QuickJSHandle[]) => QuickJSHandle | { error: QuickJSHandle }): void => {
      const fn = context.newFunction(name, (...args) => {
        try { return callback(...args) }
        catch (error) { return { error: context.newError(error instanceof Error ? error.message : String(error)) } }
      })
      context.setProp(global, name, fn)
      fn.dispose()
    }
    native("__call", (...args) => {
      const path = String(context.dump(args[0]) ?? "")
      const method = String(context.dump(args[1]) ?? "")
      const values = args.length > 2 ? context.dump(args[2]) : []
      const request: PluginRequest = {
        pluginId: this.options.pluginId,
        editorEpoch: this.options.editorEpoch,
        incarnation: this.options.incarnation,
        requestId: 0,
        path,
        method,
        values: Array.isArray(values) ? values : [],
        permissions: this.options.permissions
      }
      const value = this.options.bridge.executeSync(request)
      return this.toHandle(value)
    })
    native("__callWithCallback", (...args) => {
      const path = String(context.dump(args[0]) ?? "")
      const method = String(context.dump(args[1]) ?? "")
      const values = args.length > 2 ? context.dump(args[2]) : []
      const callback = args[3]
      const request: PluginRequest = {
        pluginId: this.options.pluginId,
        editorEpoch: this.options.editorEpoch,
        incarnation: this.options.incarnation,
        requestId: 0,
        path,
        method: "findAll",
        values: Array.isArray(values) ? values : [],
        permissions: this.options.permissions
      }
      const candidates = this.options.bridge.executeSync(request)
      const matches: unknown[] = []
      const wrap = context.getProp(context.global, "__wrap")
      for (const candidate of Array.isArray(candidates) ? candidates : []) {
        const argument = this.toHandle(candidate)
        const wrappedResult = context.callFunction(wrap, context.global, argument)
        argument.dispose()
        const wrapped = context.unwrapResult(wrappedResult)
        const result = context.callFunction(callback, context.undefined, wrapped)
        wrapped.dispose()
        const passed = context.unwrapResult(result)
        const keep = Boolean(context.dump(passed))
        passed.dispose()
        if (keep) {
          matches.push(candidate)
          if (method === "findOne") break
        }
      }
      wrap.dispose()
      return this.toHandle(method === "findOne" ? (matches[0] ?? null) : matches)
    })
    native("__callAsync", (...args) => {
      const path = String(context.dump(args[0]) ?? "")
      const method = String(context.dump(args[1]) ?? "")
      const values = args.length > 2 ? context.dump(args[2]) : []
      const request: PluginRequest = {
        pluginId: this.options.pluginId,
        editorEpoch: this.options.editorEpoch,
        incarnation: this.options.incarnation,
        requestId: 0,
        path,
        method,
        values: Array.isArray(values) ? values : [],
        permissions: this.options.permissions
      }
      const deferred = context.newPromise()
      const tracked = deferred.handle.dup()
      this.pendingPromiseHandles.add(tracked)
      const rejectPending = () => { const reason = context.newError("PLUGIN_CRASHED"); deferred.reject(reason); reason.dispose() }
      this.pendingPromiseRejectors.add(rejectPending)
      void Promise.resolve(this.options.bridge.execute(request)).then(
        (value) => { const result = this.toHandle(value); deferred.resolve(result); result.dispose() },
        (error) => { const reason = context.newError(error instanceof Error ? error.message : String(error)); deferred.reject(reason); reason.dispose() }
      ).then(() => {
        this.pendingPromiseHandles.delete(tracked)
        this.pendingPromiseRejectors.delete(rejectPending)
        tracked.dispose()
        void this.drainJobs()
      }, () => {
        this.pendingPromiseHandles.delete(tracked)
        this.pendingPromiseRejectors.delete(rejectPending)
        tracked.dispose()
      })
      return deferred.handle
    })
    native("__showUI", (...args) => {
      const options = context.dump(args[1]) as Record<string, unknown> | undefined
      this.uiIntent = options?.visible === false ? "hidden" : "shown"
      this.options.onShowUI?.(String(context.dump(args[0]) ?? ""), options)
      return context.undefined
    })
    native("__uiPost", (...args) => {
      this.options.onUiMessage?.(context.dump(args[0]))
      return context.undefined
    })
    native("__uiResize", (...args) => {
      const width = Number(context.dump(args[0]))
      const height = Number(context.dump(args[1]))
      if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) this.options.onUiResize?.(width, height)
      return context.undefined
    })
    native("__uiHide", () => { this.uiIntent = "hidden"; this.options.onUiVisibility?.(false); return context.undefined })
    native("__uiShow", () => { this.uiIntent = "shown"; this.options.onUiVisibility?.(true); return context.undefined })
    native("__uiClose", () => { this.uiIntent = "ui_closed"; this.options.onUiClose?.(); return context.undefined })
    native("__pluginClose", (...args) => {
      this.uiIntent = "plugin_closed"
      this.options.onPluginClose?.(args.length ? String(context.dump(args[0]) ?? "") : undefined)
      return context.undefined
    })
    let notifyId = 0
    native("__notify", (...args) => { const id = ++notifyId; this.options.onLog?.("log", [context.dump(args[0]), context.dump(args[1]), { notifyId: id }]); return context.newNumber(id) })
    native("__notifyCancel", (...args) => { this.options.onLog?.("log", [{ notifyCancel: context.dump(args[0]) }]); return context.undefined })
    native("__setUiHandler", (handle) => { this.uiHandler?.dispose(); this.uiHandler = handle.dup(); return context.undefined })
    native("__getUiHandler", () => this.uiHandler ? this.uiHandler.dup() : context.undefined)
    native("__event", (...args) => {
      const operation = String(context.dump(args[0]))
      const event = String(context.dump(args[1]) ?? "")
      const callback = args[2]
      const set = this.callbacks.get(event) ?? new Set<QuickJSHandle>()
      if (operation === "off") {
        for (const item of set) item.dispose()
        set.clear()
        this.onceCallbacks.get(event)?.clear()
      } else if (callback) {
        if (operation === "once") {
          const once = callback.dup()
          set.add(once)
          const onceSet = this.onceCallbacks.get(event) ?? new Set<QuickJSHandle>()
          onceSet.add(once)
          this.onceCallbacks.set(event, onceSet)
        } else set.add(callback.dup())
      }
      this.callbacks.set(event, set)
      return context.undefined
    })
    native("__storageCall", (...args) => {
      const operation = String(context.dump(args[0]))
      const key = args.length > 1 ? String(context.dump(args[1]) ?? "") : ""
      const value = args.length > 2 ? context.dump(args[2]) : undefined
      const deferred = context.newPromise()
      const storage = this.options.storage
      const task = operation === "get" ? storage?.get(key) : operation === "set" ? storage?.set(key, value as import("../../../../src/shared/design-canvas-plugin").CanvasPluginStorageValue) : operation === "delete" ? storage?.delete(key) : storage?.keys()
      const tracked = deferred.handle.dup()
      this.pendingPromiseHandles.add(tracked)
      const rejectPending = () => { const reason = context.newError("PLUGIN_CRASHED"); deferred.reject(reason); reason.dispose() }
      this.pendingPromiseRejectors.add(rejectPending)
      void Promise.resolve(task).then(
        (result) => { const valueHandle = this.toHandle(result); deferred.resolve(valueHandle); valueHandle.dispose() },
        (error) => { const reason = context.newError(error instanceof Error ? error.message : String(error)); deferred.reject(reason); reason.dispose() }
      ).then(() => {
        this.pendingPromiseHandles.delete(tracked)
        this.pendingPromiseRejectors.delete(rejectPending)
        tracked.dispose()
        void this.drainJobs()
      }, () => {
        this.pendingPromiseHandles.delete(tracked)
        this.pendingPromiseRejectors.delete(rejectPending)
        tracked.dispose()
      })
      return deferred.handle
    })
    const consoleObject = context.newObject()
    context.setProp(global, "console", consoleObject)
    consoleObject.dispose()
    for (const [name, level] of [["log", "log"], ["warn", "warn"], ["error", "error"]] as const) {
      const consoleObject = context.getProp(global, "console")
      const fn = context.newFunction(name, (...args) => { this.options.onLog?.(level, args.map((item) => context.dump(item))); return context.undefined })
      context.setProp(consoleObject, name, fn)
      fn.dispose(); consoleObject.dispose()
    }
  }

  private toHandle(value: unknown): QuickJSHandle {
    const context = this.context!
    if (value === undefined) return context.undefined
    if (value === null) return context.null
    if (typeof value === "string") return context.newString(value)
    if (typeof value === "number") return context.newNumber(value)
    if (typeof value === "boolean") return value ? context.true : context.false
    if (value instanceof Uint8Array) return context.newArrayBuffer(new Uint8Array(value).buffer as ArrayBuffer)
    let serialized: string | undefined
    try { serialized = JSON.stringify(value) }
    catch { return context.undefined }
    if (serialized === undefined) return context.undefined
    const json = context.newString(serialized)
    const jsonObject = context.getProp(context.global, "JSON")
    const parse = context.getProp(jsonObject, "parse")
    const result = context.callFunction(parse, jsonObject, json)
    json.dispose()
    parse.dispose()
    jsonObject.dispose()
    return context.unwrapResult(result)
  }

  private executeInTurn<T>(fn: () => T): T {
    this.activeDeadline()
    return this.options.permissions.includes("document:write")
      ? this.options.bridge.runPluginTurn(this.options.pluginId, this.options.permissions, fn)
      : fn()
  }

  private executeCallbackTurn<T>(fn: () => T): T {
    this.activeDeadline()
    return this.options.permissions.includes("document:write")
      ? this.options.bridge.runPluginCallbackTurn(this.options.pluginId, fn)
      : fn()
  }

  async evaluate(source: string, filename = "plugin.js"): Promise<void> {
    if (this.disposed) throw new Error("PLUGIN_CRASHED")
    this.source = source
    try {
      this.executeInTurn(() => {
        const code = `(function(module, exports) {\n${source}\n})(module, exports)`
        const context = this.context!
        const moduleHandle = context.newObject()
        const exportsHandle = context.newObject()
        context.setProp(context.global, "module", moduleHandle)
        context.setProp(context.global, "exports", exportsHandle)
        moduleHandle.dispose(); exportsHandle.dispose()
        const result = context.evalCode(code, filename)
        context.unwrapResult(result).dispose()
      })
      await this.drainJobs()
    } catch (error) {
      this.options.onCrash?.(error instanceof Error ? error : new Error(String(error)))
      this.dispose()
      throw error
    }
  }

  async dispatchUiMessage(value: unknown): Promise<void> {
    if (!this.uiHandler || this.disposed) return
    try {
      this.executeCallbackTurn(() => {
        const argument = this.toHandle(value)
        const result = this.context!.callFunction(this.uiHandler!, this.context!.undefined, argument)
        argument.dispose()
        this.context!.unwrapResult(result).dispose()
      })
      await this.drainJobs()
    } catch (error) {
      this.options.onCrash?.(error instanceof Error ? error : new Error(String(error)))
      this.dispose()
      throw error
    }
  }

  async dispatchEvent(type: string, value?: unknown): Promise<void> {
    const callbacks = [...(this.callbacks.get(type) ?? [])]
    for (const callback of callbacks) {
      try {
        this.executeCallbackTurn(() => {
          const argument = this.toHandle(value)
          const result = this.context!.callFunction(callback, this.context!.undefined, argument)
          argument.dispose()
          this.context!.unwrapResult(result).dispose()
        })
      } catch (error) {
        this.options.onCrash?.(error instanceof Error ? error : new Error(String(error)))
        this.dispose()
        throw error
      }
      const once = this.onceCallbacks.get(type)
      if (once?.delete(callback)) {
        this.callbacks.get(type)?.delete(callback)
        callback.dispose()
      }
    }
    await this.drainJobs()
  }

  private async drainJobs(): Promise<void> {
    for (let index = 0; index < 64; index++) {
      if (this.disposed) break
      this.activeDeadline()
      this.runtime?.executePendingJobs()
      await Promise.resolve()
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.runtime?.removeInterruptHandler()
    this.uiHandler?.dispose()
    for (const callbacks of this.callbacks.values()) for (const callback of callbacks) callback.dispose()
    this.onceCallbacks.clear()
    this.callbacks.clear()
    for (const reject of this.pendingPromiseRejectors) {
      try { reject() } catch { /* context may already be unwinding */ }
    }
    this.pendingPromiseRejectors.clear()
    for (let index = 0; index < 8; index++) {
      try { this.runtime?.executePendingJobs() } catch { break }
    }
    for (const handle of this.pendingPromiseHandles) handle.dispose()
    this.pendingPromiseHandles.clear()
    this.context?.dispose()
    this.runtime?.dispose()
    this.context = undefined
    this.runtime = undefined
  }
}

export async function createQuickJSPluginRuntime(options: QuickJSPluginRuntimeOptions): Promise<QuickJSPluginRuntime> {
  return QuickJSPluginRuntime.create(options)
}
