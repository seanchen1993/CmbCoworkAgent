import "@open-pencil/core/runtime-assets/install"
import { CANVAS_PREVIEW } from "../../../src/shared/design-canvas-preview-ipc"
import type { CanvasInteractivePreviewRequest } from "../../../src/shared/design-canvas-preview-ipc"
import { compilePrototypePreview } from "./prototype-preview-compiler"

window.canvasPreview?.run?.(new URL(location.href).searchParams.get("epoch") ?? "", async (request: CanvasInteractivePreviewRequest) => compilePrototypePreview(request))

void CANVAS_PREVIEW
