import type { BotBrowserState } from "../../../shared/bots/contracts"

export class BotPreviewSchedule {
  private previous?: BotBrowserState
  private repeats = 0
  delay = 2500

  get passive(): boolean {
    return Boolean(this.previous?.delivered && this.repeats >= 1)
  }

  wake(): void {
    this.previous = undefined
    this.repeats = 0
    this.delay = 2500
  }

  next(state: BotBrowserState, statusOnly: boolean): BotBrowserState {
    const prior = this.previous
    const id = prior?.pageId
    const previous = prior?.pages.find(page => page.id === id)
    const page = state.pages.find(page => page.id === id)
    const same = !!(id && prior?.image && page && previous && previous.url === page.url &&
      previous.title === page.title && state.control === "bot" && state.generation === prior.generation &&
      !state.captureError && !state.dialogPending)
    // Keep a delivered still only while its exact tab is still in this task.
    // Metadata polling never navigates a parked page or renews its lifetime.
    if (statusOnly) {
      if (same && prior?.delivered && (!state.pageId || (state.pageId === id && state.delivered &&
          state.frameRevision === prior.frameRevision))) {
        this.delay = 2500
        return { ...state, pageId: id, image: prior.image, delivered: true }
      }
      this.wake()
      if (state.pageId) this.delay = 0
      return state
    }
    this.repeats = same && id === state.pageId && prior?.frameRevision === state.frameRevision &&
      prior?.image === state.image ? this.repeats + 1 : 0
    this.previous = state
    this.delay = this.passive ? 2500 : this.repeats >= 4 ? 10_000 : this.repeats >= 2 ? 5000 : 2500
    return state
  }
}
