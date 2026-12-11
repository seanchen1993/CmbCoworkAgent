import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"

const { BrowserWindow, nativeImage } = createRequire(import.meta.url)("electron")
const hash = bytes => createHash("sha256").update(bytes).digest("hex")

// All three pages have the same URL and title. Check the downloaded group attachment,
// including the corners of the viewport, rather than trusting a tool receipt or filename.
export default async function captureJourney(api, service, url, workspace) {
  const { BrowserService, createBotBrowserTools, createBotDeliveryTools, deliverBotImFile,
    startDevZhaohu, ImGatewayWsClient } = api
  // An embedded workbench view needs a compositor surface on macOS. Paint it without taking focus or input.
  const shell = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, opacity: 0, width: 900, height: 700, webPreferences: { backgroundThrottling: false } })
  shell.setIgnoreMouseEvents(true)
  const workbench = new BrowserService(() => shell)
  const rooms = ["payments", "operations"]
  const colors = ["#e14332", "#2349d3", "#20a045"]
  const signal = new AbortController().signal
  const mock = await startDevZhaohu(workspace("mock-gateway"))
  const client = new ImGatewayWsClient({
    url: () => "ws://127.0.0.1:" + mock.port + "/ws", token: () => mock.token,
    appVersion: "browser-capture-test", onRemoteEvent: () => { throw Error("unexpected event") },
    onBotEvent: async () => { throw Error("unexpected inbound Bot event") }
  })
  const pages = []
  const act = async (room, input) => {
    const scope = "capture-" + room
    const [browser] = createBotBrowserTools({ id: scope }, service, signal, () => {})
    return JSON.parse(await browser.invoke(input))
  }
  const selectSection = (index) => `() => {
    document.title = "Same title";
    document.body.style.margin = "0";
    document.body.replaceChildren(...${JSON.stringify(colors)}.map((color, i) => {
      const section = document.createElement("section");
      section.style.cssText = "height:150vh; box-sizing:border-box; padding:32px; background:" + color;
      section.textContent = ["payments", "operations", "workbench"][i];
      return section;
    }));
    document.querySelectorAll("section")[${index}].scrollIntoView({ block: "start", behavior: "instant" });
    return document.elementFromPoint(10, 10).closest("section")?.textContent;
  }`
  function verifyPage(bytes, color, fullPage = false) {
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a")
    const image = nativeImage.createFromBuffer(bytes)
    const { width, height } = image.getSize()
    assert.ok(width > 500 && height > 300)
    if (fullPage) assert.ok(height > 1500, `expected a tall document, got ${width}×${height}`)
    const bgra = image.toBitmap()
    const scale = Math.round(Math.sqrt(bgra.length / (width * height * 4)))
    const stride = width * scale
    const rows = height * scale
    for (const [x, y] of [[1, 1], [stride - 2, 1], [1, rows - 2], [stride - 2, rows - 2], [stride >> 1, rows >> 1]]) {
      const offset = (y * stride + x) * 4
      const actual = [2, 1, 0].map(i => bgra[offset + i])
      const band = fullPage ? colors[Math.floor(y * colors.length / rows)] : color
      const expected = [1, 3, 5].map(i => parseInt(band.slice(i, i + 2), 16))
      // macOS can color-manage sRGB into the display profile. Each fixture has a distinct dominant channel.
      const channel = expected.indexOf(Math.max(...expected))
      assert.ok(actual[channel] > Math.max(...actual.filter((_, i) => i !== channel)) + 60,
        "captured pixels: " + actual + ", expected " + expected)
    }
  }
  try {
    client.start()
    for (let n = 0; n < 100 && !client.supportsBotChannel(); ++n) await wait(50)
    assert.ok(client.supportsBotChannel())
    await shell.loadURL("data:text/html,<title>Workbench fixture</title>")
    shell.showInactive()
    await workbench.prepareTarget({ visible: true })
    workbench.setBounds({ x: 0, y: 0, width: 800, height: 600 })
    await workbench.navigate(url)
    const regular = workbench.getWebContents()
    regular.setBackgroundThrottling(false)
    assert.equal(await regular.executeJavaScript("(" + selectSection(2) + ")()"), "workbench")
    for (const [index, room] of rooms.entries()) {
      await mkdir(workspace("capture-" + room), { recursive: true })
      const binding = await client.botBindingCommand({ action: "create", kind: "group", botId: room, label: room }, "bind-" + room)
      const response = await fetch(mock.url + "messages?room=" + room, {
        method: "POST", headers: { origin: new URL(mock.url).origin }, body: binding.instruction
      })
      assert.ok(response.ok)
      const { pageId } = await act(room, { action: "navigate", url })
      assert.ok(pageId)
      pages.push({ room, pageId })
      const marked = await act(room, { action: "evaluate", pageId, function: selectSection(index) })
      assert.equal(marked.pageId, pageId)
    }
    assert.equal((await act(rooms[0], { action: "screenshot", pageId: pages[1].pageId })).ok, false)
    assert.equal((await act(rooms[1], { action: "screenshot" })).ok, false)
    await Promise.all(pages.map(async ({ room, pageId }, index) => {
      const fullPage = index === 1
      const capture = await act(room, { action: "screenshot", pageId, ...(fullPage && { fullPage }) })
      assert.equal(capture.pageId, pageId)
      assert.equal(capture.mimeType, "image/png")
      const dir = workspace("capture-" + room)
      const file = join(dir, capture.file)
      const original = await readFile(file)
      verifyPage(original, colors[index], fullPage)
      const [deliver] = createBotDeliveryTools(dir, signal)
      const receipt = JSON.parse(await deliver.invoke({ files: [capture.file] }))
      assert.equal(receipt.files.length, 1)
      await writeFile(file, "edited after selection")
      const deliveryId = "test-" + room
      const state = await deliverBotImFile(c => client.botFileCommand(c), deliveryId, room, receipt.files[0], () => {})
      assert.equal(state, "accepted")
      const response = await fetch(mock.url + "file?room=" + room + "&id=" + deliveryId)
      assert.ok(response.ok)
      const received = Buffer.from(await response.arrayBuffer())
      verifyPage(received, colors[index], fullPage)
      assert.equal(hash(received), hash(original))
      const other = await fetch(mock.url + "file?room=" + rooms[1 - index] + "&id=" + deliveryId)
      assert.equal(other.status, 404)
    }))
    assert.equal(await regular.executeJavaScript('document.elementFromPoint(10, 10).closest("section").textContent'), "workbench")
    const ordinary = await workbench.captureScreenshot()
    assert.ok(ordinary.success, ordinary.error)
    verifyPage(nativeImage.createFromDataURL(ordinary.dataUrl).toPNG(), colors[2])
    const before = await regular.executeJavaScript("({ x: scrollX, y: scrollY, width: innerWidth, height: document.documentElement.scrollHeight })")
    const full = await workbench.captureScreenshot({ fullPage: true })
    assert.ok(full.success, full.error)
    const fullPng = Buffer.from(full.dataUrl.split(",")[1], "base64")
    verifyPage(fullPng, colors[2], true)
    assert.equal(fullPng.readUInt32BE(16), before.width)
    assert.equal(fullPng.readUInt32BE(20), before.height)
    assert.deepEqual(await regular.executeJavaScript("({ x: scrollX, y: scrollY })"), { x: before.x, y: before.y })
    workbench.setBounds({ x: 0, y: 0, width: 480, height: 270 })
    workbench.setZoomFactor(0.25)
    for (let i = 0; i < 50 && await regular.executeJavaScript("innerWidth") !== 1920; i++) await wait(20)
    assert.equal(await regular.executeJavaScript("innerWidth"), 1920)
    await regular.executeJavaScript("(" + selectSection(2) + ")()")
    const desktop = await workbench.captureScreenshot({ fullPage: true })
    assert.ok(desktop.success, desktop.error)
    const desktopPng = Buffer.from(desktop.dataUrl.split(",")[1], "base64")
    assert.equal(desktopPng.readUInt32BE(16), 1920)
    assert.equal(desktopPng.readUInt32BE(20), 4860)
    verifyPage(desktopPng, colors[2], true)
    assert.equal(await regular.executeJavaScript("scrollY"), 3240)
    assert.equal(shell.isFocused(), false)
    console.log("BOT_PAGE_PNG_DELIVERY_PASS: same URL, three colors, two group downloads verified")
  } finally {
    client.stop()
    mock.close()
    for (const { room, pageId } of pages) await act(room, { action: "close", pageId }).catch(() => {})
    workbench.disposeAll()
    shell.destroy()
  }
}
