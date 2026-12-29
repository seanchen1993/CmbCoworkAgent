import {
  runCanvasCommand,
  type CanvasAdapter,
  type CanvasCommandHandlers,
  type CanvasCommandPayload,
  type CanvasCommandId,
  type OpenPencilCommandRunner
} from "./canvas-command-registry"

export function createCanvasMenuActions(
  adapter: CanvasAdapter,
  runOpenPencilCommand: OpenPencilCommandRunner,
  handlers?: CanvasCommandHandlers
) {
  return {
    run(id: CanvasCommandId, payload?: CanvasCommandPayload) {
      return runCanvasCommand(adapter, id, runOpenPencilCommand, payload, handlers)
    }
  }
}
