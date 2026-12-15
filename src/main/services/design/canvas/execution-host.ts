import { BrowserWindow } from "electron"
import { randomUUID } from "node:crypto"
import { DesignCanvasController } from "../../../ipc/design-canvas"
import type { CanvasRunTarget } from "../../../../shared/design-canvas"
import type { CanvasDocumentService } from "./document-service"
import { DesignCanvasEditorHost } from "./editor-host"

const bounds = { x: 0, y: 0, width: 1280, height: 800 }

export class CanvasExecutionHost {
  private readonly windows = new Set<BrowserWindow>()

  constructor(
    private readonly editorOptions: { resourcesDir?: string; preloadPath?: string } = {}
  ) {}

  owns(window: BrowserWindow): boolean {
    return this.windows.has(window)
  }

  async run(
    id: string,
    target: CanvasRunTarget | undefined,
    documents: CanvasDocumentService,
    signal: AbortSignal,
    execute: (
      access: NonNullable<ReturnType<DesignCanvasController["openAgentAccess"]>>
    ) => Promise<void>
  ) {
    signal.throwIfAborted()
    const window = new BrowserWindow({
      show: false,
      width: bounds.width,
      height: bounds.height,
      webPreferences: { backgroundThrottling: false, sandbox: true }
    })
    this.windows.add(window)
    const host = new DesignCanvasEditorHost({
      ...this.editorOptions,
      partition: "design-canvas-run-" + randomUUID(),
      backgroundThrottling: false
    })
    const controller = new DesignCanvasController(documents, host, undefined, true)
    const abort = () => {
      void host.detach().catch(() => undefined)
    }
    signal.addEventListener("abort", abort, { once: true })
    try {
      const attached = await controller.attach(window, id, bounds, 0)
      signal.throwIfAborted()
      if (attached.status !== "ready") throw new Error(attached.message)
      if (target) {
        if (target.startRevision !== attached.revision) throw new Error("画布修订已变更")
        await controller.setExecutionTarget(target)
      }
      const access = controller.openAgentAccess(id, window, attached.attachmentId)
      if (!access) throw new Error("画布执行环境不可用")
      await execute(access)
      if (!signal.aborted) await controller.saveExecutionPreview(id).catch(() => undefined)
    } finally {
      signal.removeEventListener("abort", abort)
      try {
        await controller.shutdown()
      } finally {
        try {
          await host.dispose()
        } finally {
          this.windows.delete(window)
          if (!window.isDestroyed()) window.destroy()
        }
      }
    }
  }
}
