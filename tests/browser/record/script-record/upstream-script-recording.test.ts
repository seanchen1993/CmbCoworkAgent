import { beforeEach, describe, expect, it, vi } from "vitest"

const fixture = vi.hoisted(() => ({
  sink: null as null | Record<string, (...args: unknown[]) => void>,
  start: vi.fn(),
  stop: vi.fn(async () => undefined),
  invalidate: vi.fn(async () => undefined),
  browser: {},
  page: {}
}))

vi.mock("../../../../src/main/browser/record/common/browser-connection-service", () => ({
  invalidateSharedBrowserConnection: fixture.invalidate,
  connectInAppBrowser: async () => ({
    browser: fixture.browser,
    page: fixture.page,
    context: {
      _startRecording: async (_options: unknown, sink: typeof fixture.sink) => {
        fixture.start()
        fixture.sink = sink
      },
      _stopRecording: fixture.stop
    }
  })
}))

import {
  getScriptRecording,
  pauseScriptRecording,
  recordScriptNavigation,
  resetScriptRecordingForTests,
  resumeScriptRecording,
  startScriptRecording,
  startUpstreamScriptRecording,
  stopScriptRecording,
  updateScriptRecordingDraft
} from "../../../../src/main/browser/record/script-record/script-recording-service"

describe("upstream Playwright recording", () => {
  beforeEach(() => {
    resetScriptRecordingForTests()
    fixture.sink = null
    fixture.start.mockClear()
    fixture.stop.mockClear()
    fixture.invalidate.mockClear()
  })

  it("uses Playwright Codegen to generate the complete test", async () => {
    const started = startScriptRecording({ threadId: "thread-1" })
    expect(started.script).toContain("import { test, expect } from '@playwright/test';")
    expect(started.script).toContain("test('test', async ({ page }) => {")
    await startUpstreamScriptRecording()
    fixture.sink?.actionAdded(fixture.page, { name: "click", selector: 'iframe[name="results"] >> internal:control=enter-frame >> internal:testid=[data-testid="COMPLETED"s]', button: "left", clickCount: 1, modifiers: [] }, "  await page1.invalid();")
    expect(getScriptRecording().script).toContain("import { test, expect } from '@playwright/test';")
    expect(getScriptRecording().script).toContain("contentFrame().getByTestId('COMPLETED').click()")
    expect(getScriptRecording().script).not.toContain("page1.invalid")
    expect(getScriptRecording().actions).toHaveLength(1)
    recordScriptNavigation("https://example.com/results")
    expect(getScriptRecording().script).toContain("await page.goto('https://example.com/results')")
    const stopped = await stopScriptRecording()
    expect(stopped.script).toContain("contentFrame().getByTestId('COMPLETED').click()")
    expect(fixture.stop).toHaveBeenCalledOnce()
  })

  it("keeps the selected page named page even if the upstream callback uses page1", async () => {
    startScriptRecording({ currentUrl: "https://example.com" })
    await startUpstreamScriptRecording()
    fixture.sink?.actionAdded(fixture.page, { name: "click", selector: 'internal:role=link[name="Repositories"i]', button: "left", clickCount: 1, modifiers: [] }, "  await page1.getByRole('link').click();")
    const script = getScriptRecording().script
    expect(script).toContain("await page.getByRole('link', { name: 'Repositories' }).click()")
    expect(script).not.toContain("page1")
    expect(script).toContain("await page.goto('https://example.com')")
    expect(getScriptRecording().actions).toHaveLength(2)
    await stopScriptRecording()
  })

  it("records file uploads as setInputFiles with a path the user must replace", async () => {
    startScriptRecording()
    await startUpstreamScriptRecording()
    fixture.sink?.actionAdded(fixture.page, {
      name: "fill",
      selector: 'input[type="file"]',
      text: 'C:\\fakepath\\avatar.png'
    }, "")
    const script = getScriptRecording().script
    expect(script).toContain("setInputFiles('/请填写文件的完整路径/avatar.png')")
    expect(script).not.toContain("fakepath")
    expect(getScriptRecording().actions[0]).toMatchObject({ kind: "fileUpload" })
    fixture.sink?.actionAdded(fixture.page, {
      name: "setInputFiles",
      selector: 'input[name="attachment"]',
      files: ["report.pdf"]
    }, "")
    expect(getScriptRecording().script).toContain("setInputFiles('/请填写文件的完整路径/report.pdf')")
    await stopScriptRecording()
  })

  it("keeps a seeded script and appends upstream code after resuming", async () => {
    const seed = `import { test } from "@playwright/test";
test("recorded script flow", async ({ page }) => {
  await page.goto("https://example.com/start");
});`
    startScriptRecording({ seedScript: seed })
    await startUpstreamScriptRecording()
    pauseScriptRecording()
    fixture.sink?.actionAdded(fixture.page, { name: "click", selector: 'internal:text="paused"s', button: "left", clickCount: 1, modifiers: [] }, "")
    expect(getScriptRecording().script).not.toContain("getByText('paused')")
    resumeScriptRecording()
    fixture.sink?.actionAdded(fixture.page, { name: "click", selector: 'internal:text="ready"s', button: "left", clickCount: 1, modifiers: [] }, "")
    expect(getScriptRecording().script).toContain("await page.goto")
    expect(getScriptRecording().script).toContain("getByText('ready', { exact: true })")
    expect(getScriptRecording().script).not.toContain("getByText('paused')")
    await stopScriptRecording()
  })

  it("does not overwrite the last action after a pause", async () => {
    startScriptRecording()
    await startUpstreamScriptRecording()
    fixture.sink?.actionAdded(fixture.page, { name: "click", selector: 'internal:testid=[data-testid="before-pause"s]', button: "left", clickCount: 1, modifiers: [] }, "")
    pauseScriptRecording()
    fixture.sink?.actionAdded(fixture.page, { name: "click", selector: 'internal:testid=[data-testid="while-paused"s]', button: "left", clickCount: 1, modifiers: [] }, "")
    resumeScriptRecording()
    fixture.sink?.actionUpdated(fixture.page, { name: "click", selector: 'internal:testid=[data-testid="after-resume"s]', button: "left", clickCount: 1, modifiers: [] }, "")
    const script = getScriptRecording().script
    expect(script).toContain("getByTestId('before-pause')")
    expect(script).toContain("getByTestId('after-resume')")
    expect(script).not.toContain("while-paused")
    await stopScriptRecording()
  })

  it("retains a user edited draft when recording continues", async () => {
    startScriptRecording()
    await startUpstreamScriptRecording()
    const draft = `import { test } from "@playwright/test";
test("recorded script flow", async ({ page }) => {
  await page.goto("https://example.com/edited");
});`
    updateScriptRecordingDraft({ script: draft })
    fixture.sink?.actionAdded(fixture.page, { name: "click", selector: 'internal:testid=[data-testid="after-edit"s]', button: "left", clickCount: 1, modifiers: [] }, "")
    expect(getScriptRecording().script).toContain("https://example.com/edited")
    expect(getScriptRecording().script).toContain("after-edit")
    await stopScriptRecording()
  })

  it("stops each recorder and starts the next session without prior actions", async () => {
    for (let index = 0; index < 3; index += 1) {
      startScriptRecording()
      await startUpstreamScriptRecording()
      fixture.sink?.actionAdded(fixture.page, { name: "click", selector: `internal:testid=[data-testid="session-${index}"s]`, button: "left", clickCount: 1, modifiers: [] }, "")
      const stopped = await stopScriptRecording()
      expect(stopped.actions).toHaveLength(1)
      expect(stopped.script).toContain(`session-${index}`)
      if (index > 0) expect(stopped.script).not.toContain(`session-${index - 1}`)
    }
    expect(fixture.start).toHaveBeenCalledTimes(3)
    expect(fixture.stop).toHaveBeenCalledTimes(3)
  })

  it("invalidates the shared connection if Playwright cannot stop recording", async () => {
    startScriptRecording()
    await startUpstreamScriptRecording()
    fixture.stop.mockRejectedValueOnce(new Error("stop failed"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const stopped = await stopScriptRecording()
      expect(stopped.status).toBe("completed")
      expect(fixture.invalidate).toHaveBeenCalledWith(fixture.browser)
    } finally {
      warn.mockRestore()
    }
  })
})
