import { getGlobalBrowserService } from "./browser-service-registry"
import { cancelRecordingScriptExecutionInBuiltinBrowser } from "../record/common/browser-script-execution-service"
import {
  getScriptRecording,
  stopScriptRecording
} from "../record/script-record/script-recording-service"

/** Close only the ordinary task's Panel session after its thread is deleted. */
export async function closeDeletedBrowserPanelSession(threadId: string): Promise<void> {
  await getGlobalBrowserService()?.closeDeletedSession(threadId, async () => {
    await cancelRecordingScriptExecutionInBuiltinBrowser(threadId)
    const recording = getScriptRecording()
    if (
      (recording.status === "recording" || recording.status === "paused") &&
      recording.sessionId === threadId
    )
      await stopScriptRecording()
  })
}
