// Run with Electron; compiled API, native meter and output are supplied by the caller.
const { app, BrowserWindow } = require("electron")
const assert = require("node:assert/strict")
const { execFileSync } = require("node:child_process")
const fs = require("node:fs/promises")
const http = require("node:http")
const os = require("node:os")
const path = require("node:path")
const [apiPath, meter, output, variant, trial, grace] = process.argv.slice(-6)
const graceMs = Number(grace)
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const profile = require("node:fs").mkdtempSync(path.join(os.tmpdir(), "bot-reclaim-bench-"))
app.setPath("userData", profile)
app.setPath("downloads", profile)
app.commandLine.appendSwitch("use-mock-keychain")
app.commandLine.appendSwitch("disable-background-networking")
if (process.platform === "darwin") app.setActivationPolicy("prohibited")
app.on("window-all-closed", () => {})

async function measure() {
  await app.whenReady()
  const { BrowserService, BotBrowserService, startElectronBotBrowser } = require(apiPath)
  const server = http.createServer((_, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8")
    res.end("<title>Weekly report</title><main>" + "<p>Sample report row</p>".repeat(400) + "</main>")
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const url = "http://127.0.0.1:" + server.address().port + "/weekly"
  const win = new BrowserWindow({ show: false })
  const panel = new BrowserService(() => win)
  const service = new BotBrowserService(() => startElectronBotBrowser(path.join(profile, "bot-profile")),
    () => profile, undefined, 30_000, graceMs)
  const signal = new AbortController().signal
  const owners = ["work-report-a--bot-a", "work-report-b--bot-b"]
  const result = { variant, trial: Number(trial), graceMs, electron: process.versions.electron,
    arch: process.arch, platform: process.platform, samples: {} }
  const targets = []
  const flags = () => owners.map(scope => service.hasOpenPages(scope))
  const now = () => performance.now()
  async function sample(name) {
    await wait(800)
    const samples = []
    for (let i = 0; i < 3; ++i) {
      const [bytes, counted] = execFileSync(meter, [String(process.pid)], { encoding: "utf8" }).trim().split(" ").map(Number)
      // The meter itself is a short-lived child of Electron; the standalone meter excludes itself.
      assert.ok(bytes > 0 && counted >= 2)
      samples.push({ mib: Math.round(bytes / 1048576 * 10) / 10, processes: counted })
      if (i < 2) await wait(180)
    }
    samples.sort((a,b) => a.mib - b.mib)
    result.samples[name] = { ...samples[1], readingsMiB: samples.map(s => s.mib), botPagesOpen: flags() }
  }
  async function finalDelivery(index) {
    const start = now()
    if (variant === "after") service.scheduleDeliveredPages(owners[index], "publication-" + index, () => true)
    await wait(graceMs)
    if (variant === "after") {
      while (service.hasOpenPages(owners[index]) && now() - start < graceMs + 5000) await wait(20)
      assert.equal(service.hasOpenPages(owners[index]), false)
      return Math.round(now() - start)
    }
    return null
  }
  try {
    await win.loadURL("about:blank")
    await panel.prepareTarget()
    await panel.navigate(url)
    await sample("panel")
    const start = now()
    for (let i = 0; i < 6; ++i) {
      const owner = owners[i % 2]
      const { pageId } = JSON.parse(await service.act(owner, { action: "navigate", url, newTab: true }, signal))
      assert.ok(pageId)
      targets.push([owner, pageId])
      if (i === 0) result.firstBotMs = Math.round(now() - start)
    }
    await sample("sixActive")
    result.firstReleaseMs = await finalDelivery(0)
    assert.ok(service.hasOpenPages(owners[1]))
    assert.ok((await service.act(owners[1], { action: "observe", pageId: targets[1][1] }, signal)).includes("Sample report row"))
    await sample("firstDelivered")
    result.lastReleaseMs = await finalDelivery(1)
    await sample("bothDelivered")
    await wait(31_000)
    await sample("naturalIdle")
    assert.equal(await panel.getWebContents().executeJavaScript("document.title"), "Weekly report")
    if (variant === "before") {
      for (const [scope, pageId] of targets) await service.act(scope, { action: "close", pageId }, signal)
      await wait(31_000)
      await sample("manuallyClosedIdle")
    }
    await fs.writeFile(output, JSON.stringify(result, null, 2) + "\n")
  } finally {
    await service.close()
    panel.disposeAll()
    win.destroy()
    server.closeAllConnections()
    server.close()
  }
}
measure().then(() => app.exit(0), error => { console.error(error); app.exit(1) })
