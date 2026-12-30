import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { setTimeout as wait } from "node:timers/promises"

const { BrowserWindow } = createRequire(import.meta.url)("electron")

export async function workbenchIdleJourney(api, base) {
  const win = new BrowserWindow({ show: false, focusable: false })
  const idle = 600
  let replaying = false
  const service = new api.BrowserService(() => win, () => replaying, idle)
  const options = { viewportId: "test", visible: false, deferBlank: true }
  const bounds = { x: 0, y: 0, width: 700, height: 500 }
  const children = win.contentView.children.length
  const report = new URL("/idle-report/first", base).href
  const second = new URL("/idle-report/second", base).href
  const batches = []
  const send = win.webContents.send.bind(win.webContents)
  win.webContents.send = (channel, ...args) => {
    if (channel === "browser:consoleBatch") batches.push(args[0])
    return send(channel, ...args)
  }
  const until = async fn => {
    for (let i = 0; i < 80 && !fn(); i++) await wait(50)
    assert.ok(fn())
  }
  try {
    await win.loadURL("about:blank")
    service.attach(options)
    assert.equal(service.getWebContents(), null)
    service.appendConsoleEntry({ level: "info", message: "Import complete" })
    assert.equal(service.getState().consoleEntries.at(-1).message, "Import complete")
    assert.equal(service.clearConsole().consoleCount, 0)
    assert.equal(service.getWebContents(), null)
    await service.setViewport({ ...options, bounds, revision: 1, metrics: null })
    await service.navigate(report)
    service.setBounds(bounds, true)
    await service.navigate(second)
    const page = service.getWebContents()
    await page.executeJavaScript("document.cookie='idle-check=1;path=/';true")
    assert.equal(service.canReleaseAutomation(), false)
    service.clearConsole()
    await page.executeJavaScript("for(let i=0;i<300;i++)console.log('line'+i);true")
    await until(() => batches.at(-1)?.entries.at(-1)?.message === "line299")
    assert.ok(batches.length < 10)
    assert.ok(batches.every(batch => batch.entries.length === 1))
    assert.equal(service.getState().consoleCount, 200)
    const open = service.setConsoleExpanded(options.viewportId, true)
    assert.equal(open.consoleEntries.length, 200)
    assert.equal(open.consoleEntries[0].message, "line100")
    batches.length = 0
    await page.executeJavaScript("console.log('next1');console.log('next2')")
    await until(() => batches.length > 0)
    assert.deepEqual(batches.flatMap(b => b.entries.map(item => item.message)), ["next1", "next2"])
    batches.length = 0
    replaying = true
    service.setBounds(bounds, false)
    await page.executeJavaScript("console.log('hidden')")
    await wait(idle + 150)
    assert.equal(batches.length, 0)
    assert.equal(service.getWebContents(), page)
    const finish = service.beginAutomation()
    replaying = false
    await wait(idle + 150)
    assert.equal(service.getWebContents(), page)
    finish()
    await until(() => !service.getWebContents())
    assert.equal(win.contentView.children.length, children)
    assert.equal(service.getState().url, second)
    assert.ok(service.canReleaseAutomation())
    service.attach(options)
    assert.equal(service.getWebContents(), null)
    // An old visibility update cannot accidentally wake the page.
    await service.setViewport({ ...options, bounds, revision: 1, metrics: null, visible: true })
    assert.equal(service.getWebContents(), null)
    await service.setViewport({ ...options, bounds, revision: 2, metrics: null, visible: true })
    await until(() => service.getState().url === second && !service.getState().isLoading)
    assert.ok((await service.getWebContents().executeJavaScript("document.cookie")).includes("idle-check=1"))
    service.goBack()
    await until(() => service.getState().url === report && !service.getState().isLoading)
    await service.navigate(new URL("/saved-draft", base).href)
    service.setBounds(bounds, false)
    await wait(idle + 250)
    assert.ok(service.getWebContents())
    assert.equal(await service.getWebContents().executeJavaScript(
      "document.querySelector('iframe').contentDocument.querySelector('textarea').value"
    ), "unsent draft")
    service.setBounds(bounds, true)
    await service.navigate(report)
    const submitting = service.getWebContents()
    await submitting.executeJavaScript(`{
      const form = document.createElement("form")
      form.action = "/idle-submit"
      form.method = "POST"
      document.body.appendChild(form)
      form.submit()
    }`)
    await until(() => service.getState().url.endsWith("/idle-report/receipt") && !service.getState().isLoading)
    service.setBounds(bounds, false)
    await wait(idle + 250)
    assert.equal(service.getWebContents(), submitting, "a redirected POST must not be treated as a report")
    console.log("WORKBENCH_IDLE_PASS")
  } finally {
    service.disposeAll()
    win.destroy()
  }
}
