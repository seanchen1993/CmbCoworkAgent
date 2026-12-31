import assert from "node:assert/strict"
import { channel } from "node:diagnostics_channel"
import { createRequire } from "node:module"
import { workbenchIdleJourney } from "./workbench-idle-journey.mjs"

const require = createRequire(import.meta.url)
const { BrowserWindow } = require("electron")

/** Exercise the native browser tools and old recorded-script format against a real ordinary panel. */
export default async function workbenchJourney(api, service, engine, url, workspace) {
  const win = new BrowserWindow({ show: false, focusable: false })
  const panel = new api.BrowserService(() => win)
  api.initializeBrowserControl(true)
  const capabilities = api.getGlobalMcpCapabilityService()
  const spawned = []
  const onSpawn = ({ process: child }) => spawned.push(child)
  const children = () => spawned.filter(child => child.spawnargs?.some(arg =>
    arg.startsWith("--cdp-endpoint=") || /@playwright[\\/]mcp/.test(arg)))
  const processEvents = channel("child_process")
  processEvents.subscribe(onSpawn)
  const act = (scope, input) => service.act(scope, input, new AbortController().signal)
  api.setGlobalBrowserService(panel)
  try {
    await win.loadURL("about:blank")
    assert.equal(panel.getWebContents(), null)
    const tasks = ["same-url-first", "same-url-second"]
    const ids = await Promise.all(
      tasks.map(async (scope) => JSON.parse(await act(scope, { action: "navigate", url })).pageId)
    )
    const scope = panel.getAutomationScope()
    assert.equal(scope.clients.size, 0)
    const { tools } = await capabilities.getSnapshot()
    const browserTools = tools.filter(tool => tool.providerDisplayName === "In-app-browser")
    const idsByName = new Map(browserTools.map(tool => [tool.toolName, tool.toolId]))
    assert.ok(idsByName.has("browser_tabs"))
    assert.ok(browserTools.every(tool => tool.visibility === "eager"))
    assert.ok(!idsByName.has("browser_take_screenshot"))
    assert.ok(!idsByName.has("browser_run_code_unsafe"))
    assert.equal(scope.clients.size, 0, "tool discovery must not attach to a page")
    for (const role of ["communication", "execution"]) {
      const scoped = api.createBotMcpScope(capabilities, role, () => null)
      assert.equal((await scoped.listTools()).length, 0)
      await assert.rejects(scoped.invoke(idsByName.get("browser_tabs"), { action: "list" }), /Bot 无权/)
    }
    assert.equal(children().length, 0, "discovery must not spawn Playwright MCP")
    const call = async (name, args) => {
      const tool = await capabilities.getTool(idsByName.get(name))
      const workspacePath = workspace("a")
      const result = await api.invokeBrowser({
        tool, args, workspacePath, threadId: "ordinary",
        invoke: signal => capabilities.invoke(tool.capabilityId, args, signal, { workspacePath })
      })
      assert.ok(!result.isError, result.text)
      return result.text
    }
    assert.equal(panel.getWebContents(), null, "discovery must not create a blank page")
    const [list, secondList] = await Promise.all([
      call("browser_tabs", { action: "list" }), call("browser_tabs", { action: "list" })
    ])
    const tabLines = response => response.split("\n").filter(line => /^- \d+:/.test(line))
    assert.deepEqual(tabLines(list), tabLines(secondList))
    assert.equal(children().length, 0, "first use must not launch Playwright MCP")
    assert.equal(scope.clients.size, 1, "concurrent first calls share one direct connection")
    assert.equal(tabLines(list).length, 1, list)
    const contents = panel.getWebContents()
    await call("browser_navigate", { url })
    const size = await contents.executeJavaScript("[innerWidth, innerHeight]")
    assert.ok(size.every(value => value > 0), "first action needs a nonempty viewport: " + size)
    const snapshot = await call("browser_snapshot", {})
    const ref = snapshot.match(/textbox [^\n]*?\[ref=([^\]]+)\]/)?.[1]
    assert.ok(ref, snapshot)
    await call("browser_type", { target: ref, text: "direct input" })
    assert.match(await call("browser_evaluate", { function: "() => document.querySelector('input').value" }), /direct input/)
    assert.match(await call("browser_find", { text: "Confirm" }), /Confirm/)
    assert.match(await call("browser_click", { target: "input[type=file]" }), /File chooser/)
    await assert.rejects(call("browser_file_upload", { paths: ["../other/upload.txt"] }))
    await call("browser_file_upload", { paths: ["upload.txt"] })
    assert.equal(await contents.executeJavaScript("document.querySelector('input[type=file]').files[0].name"), "upload.txt")
    panel.setBounds({ x: 0, y: 0, width: 532, height: 386 }, true)
    for (let i = 0; i < 50 && await contents.executeJavaScript("innerWidth") !== 532; i++)
      await new Promise(resolve => setTimeout(resolve, 20))
    assert.deepEqual(await contents.executeJavaScript("[innerWidth, innerHeight]"), [532, 386])
    await call("browser_tabs", { action: "new" })
    await call("browser_navigate", { url })
    await assert.rejects(call("browser_type", { target: ref, text: "out of scope" }), /元素引用/)
    assert.match(await call("browser_click", { target: "button" }), /Synthetic confirmation/)
    await call("browser_handle_dialog", { accept: true })
    assert.match(await call("browser_evaluate", { function: "() => document.querySelector('#answer').textContent" }), /accepted/)
    await call("browser_evaluate", { function: "() => document.body.dataset.owner = 'manual-tab'" })
    await Promise.all([
      ...tasks.map((scope, index) =>
        act(scope, {
          action: "evaluate",
          pageId: ids[index],
          function: `() => document.body.dataset.owner = "${scope}"`
        })
      ),
      api.executeRecordingScriptInBuiltinBrowser({
        script: 'await page.evaluate(() => document.body.dataset.owner = "replay-panel");'
      })
    ])
    assert.equal(await contents.executeJavaScript("document.body.dataset.owner"), "replay-panel")
    assert.match(
      await call("browser_evaluate", { function: "() => document.body.dataset.owner" }),
      /manual-tab/
    )
    for (const [index, scope] of tasks.entries()) {
      assert.match(
        await act(scope, {
          action: "evaluate",
          pageId: ids[index],
          function: "() => document.body.dataset.owner"
        }),
        new RegExp(scope)
      )
    }
    await call("browser_tabs", { action: "select", index: 0 })
    assert.match(
      await call("browser_evaluate", { function: "() => document.body.dataset.owner" }),
      /replay-panel/
    )
    // Temporary script contexts used by older recordings get their own cookies and pages.
    await api.executeRecordingScriptInBuiltinBrowser({
      script: `
      const isolated = await browser.newContext();
      const extra = await isolated.newPage();
      await extra.goto(${JSON.stringify(url)});
      await extra.evaluate(() => document.cookie = "ephemeral=yes; path=/");
      await isolated.close();`
    })
    assert.ok(!(await contents.executeJavaScript("document.cookie")).includes("ephemeral"))
    assert.ok(!(await engine.context.cookies()).some((c) => c.name === "ephemeral"))
    const done = "work-browser-report--owner"
    const clean = new URL("/readonly-report", url).href
    const draft = new URL("/saved-draft", url).href
    const open = (address) => act(done, { action: "navigate", url: address, newTab: true })
    const cleanId = JSON.parse(await open(clean)).pageId
    // An iframe can commit during the initial accessibility snapshot. Continue on the
    // exact opened page reported by the tool; issuing another navigation creates a new tab.
    const draftId = await open(draft).then(result => JSON.parse(result).pageId, error => {
      if (!error.pageId || error.url !== draft || !error.message.includes("观察期间页面已改变")) throw error
      return error.pageId
    })
    const cleanPage = engine.context.pages().find(page => page.url() === clean)
    const draftPage = engine.context.pages().find(page => page.url() === draft)
    assert.ok(cleanPage && draftPage)
    const text = JSON.parse(await act(done, { action: "read_page", pageId: cleanId, maxTextChars: 6 }))
    assert.equal(text.title, "Report")
    assert.equal(text.nextTextOffset, 6)
    const tail = JSON.parse(await act(done, { action: "read_page", pageId: cleanId, textOffset: 6 }))
    assert.match(text.text + tail.text, /Report complete/)
    assert.equal(tail.nextTextOffset, undefined)
    const editor = draftPage.frameLocator("iframe").locator("textarea")
    assert.equal(await editor.inputValue(), "unsent draft")
    assert.match(await act(done, { action: "observe", pageId: draftId }), /unsent draft|textbox/)
    const closed = cleanPage.waitForEvent("close", { timeout: 8000 })
    service.scheduleDeliveredPages(done, "final-report", () => true)
    await closed
    const taskTabs = await service.preview(done, cleanId)
    assert.equal(taskTabs.pageId, null)
    assert.ok(taskTabs.pages.some(tab => tab.id === cleanId && tab.title === "Report"))
    assert.ok(!engine.context.pages().some(page => page.url() === clean))
    const restored = await service.preview(done, cleanId, true)
    assert.equal(restored.pageId, cleanId)
    assert.ok(restored.image)
    assert.equal(await editor.inputValue(), "unsent draft")
    assert.equal(await contents.executeJavaScript("document.body.dataset.owner"), "replay-panel")
    assert.match(await act(tasks[1], { action: "observe", pageId: ids[1] }), /pageId/)
    await act(done, { action: "close", pageId: draftId })
    await act(done, { action: "close", pageId: cleanId })
    console.log("DELIVERED_BROWSER_PASS: reopened the original report tab; preserved embedded draft, ordinary panel and other Bot")
    const research = "work-tab-capacity--owner"
    const reportPrefix = clean + "#research-"
    const savedIds = []
    for (let i = 0; i < 6; i++) {
      const receipt = await act(research, { action: "navigate", url: reportPrefix + i, newTab: true })
      savedIds.push(JSON.parse(receipt).pageId)
    }
    const liveReports = () => engine.context.pages().filter(page => page.url().startsWith(reportPrefix))
    assert.equal(liveReports().length, 6)
    const allClosed = Promise.all(liveReports().map(page => page.waitForEvent("close", { timeout: 8000 })))
    service.scheduleDeliveredPages(research, "completed-research", () => true)
    await allClosed
    assert.deepEqual((await service.preview(research)).pages.map(tab => tab.id), savedIds)
    assert.equal(liveReports().length, 0)
    const next = JSON.parse(await act(research, { action: "navigate", url: reportPrefix + "next" }))
    assert.ok(!savedIds.includes(next.pageId))
    assert.deepEqual(liveReports().map(page => page.url()), [reportPrefix + "next"])
    const previous = await service.preview(research, savedIds[4], true)
    assert.ok(previous.image)
    assert.equal(previous.pageId, savedIds[4])
    assert.deepEqual(previous.pages.map(tab => tab.id), [...savedIds, next.pageId])
    assert.deepEqual(liveReports().map(page => page.url()).sort(), [reportPrefix + "4", reportPrefix + "next"])
    await service.removeBot(research)
    console.log("SAVED_TAB_CAPACITY_PASS: six saved reports, one new destination and only one selected report reloaded")
    for (const [index, scope] of tasks.entries())
      await act(scope, { action: "close", pageId: ids[index] })
    console.log(
      "SHARED_WORKBENCH_PASS: chat tab selection, replay, 2 workbench and 2 Bot pages at the same URL"
    )
    api.disableBrowserControl()
    await capabilities.invalidate("browser disabled")
    await assert.rejects(capabilities.invoke(idsByName.get("browser_tabs"), { action: "list" }), /not found/)
    await api.disposeSharedBrowserScriptExecutionConnection()
    assert.equal(scope.clients.size, 0)
    api.initializeBrowserControl(true)
    assert.ok(await capabilities.getTool(idsByName.get("browser_tabs")))
    assert.equal(scope.clients.size, 0, "discovery after restart must remain lazy")
    await call("browser_tabs", { action: "list" })
    assert.equal(scope.clients.size, 1)
    const closedPanels = []
    const requestClose = panel.requestPanelClose.bind(panel)
    panel.requestPanelClose = id => { closedPanels.push(id); requestClose(id) }
    await call("browser_close", {})
    assert.deepEqual(closedPanels, ["ordinary"])
    assert.equal(scope.clients.size, 0)
    await call("browser_tabs", { action: "list" })
    assert.equal(scope.clients.size, 1)
    await api.closeGlobalMcpCapabilityService()
    assert.equal(scope.clients.size, 0)
    assert.equal(children().length, 0)
    // An early, hidden layout may have supplied bounds before Chromium has
    // ever rendered a visible frame. This must not produce a zero-size page.
    panel.disposeAll()
    panel.attach({ visible: false })
    panel.setBounds({ x: 0, y: 0, width: 478, height: 369 }, false)
    await panel.prepareTarget({ visible: false })
    const hiddenSize = await panel.getWebContents().executeJavaScript("[innerWidth,innerHeight]")
    assert.ok(hiddenSize.every(v => v > 0), "hidden layout before the first frame: " + hiddenSize)
    assert.equal(panel.getState().visible, false)
    console.log("LAZY_PLAYWRIGHT_PASS: " + browserTools.length + " tools, no MCP process, one direct connection, released on disable and shutdown")
  } finally {
    processEvents.unsubscribe(onSpawn)
    await api.closeGlobalMcpCapabilityService()
    await api.disposeSharedBrowserScriptExecutionConnection()
    api.disableBrowserControl()
    api.setGlobalBrowserService(null)
    panel.disposeAll()
    win.destroy()
  }
  await workbenchIdleJourney(api, url)
}
