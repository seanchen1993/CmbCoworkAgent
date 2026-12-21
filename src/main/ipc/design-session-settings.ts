import type { IpcMain, IpcMainInvokeEvent } from "electron"
import type {
  DesignSessionSettingsPatch,
  DesignSessionSnapshot
} from "../../shared/managed-design-session"
import { withDesignSessionMutationLock } from "../services/design/conversation-execution"

export function registerDesignSessionSettingsHandler(
  ipc: Pick<IpcMain, "handle">,
  authorize: (event: IpcMainInvokeEvent, id: string) => void,
  patch: (request: DesignSessionSettingsPatch) => DesignSessionSnapshot
): void {
  ipc.handle("design:session-settings-patch", (event, request: DesignSessionSettingsPatch) => {
    if (
      !request ||
      typeof request.id !== "string" ||
      !request.id.trim() ||
      !Number.isSafeInteger(request.expectedRevision) ||
      request.expectedRevision < 0
    ) {
      throw new Error("无效的设计会话设置请求")
    }
    authorize(event, request.id)
    return withDesignSessionMutationLock(request.id, async () => {
      authorize(event, request.id)
      return patch(request)
    })
  })
}
