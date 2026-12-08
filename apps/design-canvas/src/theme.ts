import {
  canvasThemeProperties,
  type CanvasEditorThemeUpdate
} from "../../../src/shared/design-canvas-theme"
import type { DesignCanvasBridge } from "../../../src/shared/design-canvas"

export function applyCanvasTheme(update: CanvasEditorThemeUpdate) {
  const root = document.documentElement
  const properties = canvasThemeProperties(update.theme)
  for (const [name, value] of Object.entries(properties)) root.style.setProperty(name, value)
  root.style.colorScheme = update.theme.colorScheme
  root.dataset.canvasTheme = update.theme.colorScheme
  return { ...update, properties }
}

export type CanvasPresentationTheme = ReturnType<typeof applyCanvasTheme>

export function subscribeCanvasTheme(
  onTheme: NonNullable<DesignCanvasBridge["onTheme"]>,
  apply: (theme: CanvasPresentationTheme) => void
) {
  let dispose: () => void
  const ready = new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      dispose()
      reject(new Error("画布主题加载超时"))
    }, 5000)
    const unsubscribe = onTheme((update) => {
      apply(applyCanvasTheme(update))
      window.clearTimeout(timeout)
      resolve()
    })
    dispose = () => {
      window.clearTimeout(timeout)
      window.removeEventListener("pagehide", dispose)
      unsubscribe()
    }
    window.addEventListener("pagehide", dispose, { once: true })
  })
  return { ready, dispose: () => dispose() }
}
