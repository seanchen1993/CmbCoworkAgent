import { WebglAddon } from "@xterm/addon-webgl"
import type { Terminal } from "@xterm/xterm"

const HIDDEN_WEBGL_IDLE_MS = 60_000

/** The terminal, scrollback and PTY outlive the optional GPU renderer. */
export class TerminalWebglRenderer {
  private addon: WebglAddon | undefined
  private activateIdle: number | undefined
  private releaseTimer: ReturnType<typeof setTimeout> | undefined
  private disabled = false

  constructor(private readonly terminal: Pick<Terminal, "loadAddon">) {}

  setVisible(visible: boolean): void {
    if (this.disabled) return
    if (visible) {
      clearTimeout(this.releaseTimer)
      this.releaseTimer = undefined
      if (!this.addon && this.activateIdle === undefined) {
        // xterm's DOM renderer is already usable while the newly selected tab paints.
        this.activateIdle = window.requestIdleCallback(() => {
          this.activateIdle = undefined
          this.activate()
        }, { timeout: 250 })
      }
      return
    }
    this.cancelActivation()
    if (this.addon && this.releaseTimer === undefined) {
      this.releaseTimer = setTimeout(() => {
        this.releaseTimer = undefined
        this.release()
      }, HIDDEN_WEBGL_IDLE_MS)
    }
  }

  private activate(): void {
    try {
      const addon = new WebglAddon()
      this.addon = addon
      this.terminal.loadAddon(addon)
      addon.onContextLoss(() => {
        if (this.addon === addon) this.dispose()
      })
    } catch (error) {
      console.warn("[ClaudeCode] WebGL unavailable; using the DOM renderer", error)
      this.dispose()
    }
  }

  private cancelActivation(): void {
    if (this.activateIdle === undefined) return
    window.cancelIdleCallback(this.activateIdle)
    this.activateIdle = undefined
  }

  private release(): void {
    const addon = this.addon
    this.addon = undefined
    addon?.dispose()
  }

  dispose(): void {
    this.disabled = true
    this.cancelActivation()
    clearTimeout(this.releaseTimer)
    this.releaseTimer = undefined
    this.release()
  }
}
