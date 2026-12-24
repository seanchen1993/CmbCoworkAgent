import assert from "node:assert/strict"
import net from "node:net"
import { chromium } from "playwright"

async function availablePort(): Promise<number> {
  const server = net.createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("No TCP port")
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return address.port
}

async function main(): Promise<void> {
  const port = await availablePort()
  const browser = await chromium.launch({ headless: true, args: [`--remote-debugging-port=${port}`] })
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const html = `<iframe id="logoutShare" srcdoc="<p>other</p>"></iframe>
      <iframe name="results" srcdoc="<div data-testid='COMPLETED'>已完成</div>"></iframe>`
    await page.goto(`data:text/html,${encodeURIComponent(html)}`)
    const remote = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    try {
      const recordedContext = remote.contexts().find((candidate) =>
        candidate.pages().some((candidatePage) => candidatePage.url() === page.url())
      ) as (typeof context & {
        _startRecording: (options: { language: string }, sink: Record<string, Function>) => Promise<void>
        _stopRecording: () => Promise<void>
      }) | undefined
      assert.ok(recordedContext)
      let code = ""
      await recordedContext._startRecording({ language: "javascript" }, {
        actionAdded: (_page: unknown, _action: unknown, line: string) => { code = line },
        actionUpdated: (_page: unknown, _action: unknown, line: string) => { code = line },
        signalAdded: () => undefined
      })
      await page.frameLocator('iframe[name="results"]').getByTestId("COMPLETED").click()
      await page.waitForTimeout(200)
      await recordedContext._stopRecording()
      assert.match(code, /iframe\[name="results"\].*contentFrame\(\).*getByTestId\('COMPLETED'\)/u)
      await page.evaluate(() => {
        const frame = document.createElement("iframe")
        frame.id = "inserted-before-results"
        document.body.prepend(frame)
      })
      await page.locator('iframe[name="results"]').contentFrame().getByTestId("COMPLETED").click()
    } finally {
      await remote.close()
    }
  } finally {
    await browser.close()
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
