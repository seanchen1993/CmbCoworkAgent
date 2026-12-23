import assert from "node:assert/strict"
import { mkdir, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import AdmZip from "adm-zip"
import sharp from "sharp"
import { visualDocx } from "./document-attachment-fixtures.mjs"
import { setupChatFiles } from "./large-attachment-e2e.mjs"

// Twenty distinct, lightly textured rasters. Unlike a padding-only size test, most
// of this archive must actually be decoded by the Office worker.
async function report() {
  const images = []
  const colors = []
  let seed = 123456789
  const noise = n => {
    const bytes = Buffer.alloc(n)
    for (let i = 0; i < n; i++) {
      seed ^= seed << 13
      seed ^= seed >>> 17
      seed ^= seed << 5
      bytes[i] = seed & 255
    }
    return bytes
  }
  const raw = { width: 720, height: 320, channels: 3 }
  for (let i = 0; i < 20; i++) {
    const rgb = [35 + i % 5 * 46, 45 + Math.floor(i / 5) * 55, 154]
    colors.push(rgb)
    const pixels = noise(raw.width * raw.height * raw.channels)
    for (let j = 0; j < pixels.length; j++) pixels[j] = rgb[j % 3] + (pixels[j] & 7) - 4
    images.push(await sharp(pixels, { raw }).png().toBuffer())
  }
  const zip = new AdmZip(visualDocx(images))
  const target = 9_368_059
  zip.addFile("word/media/padding.bin", noise(target - zip.toBuffer().length - 16_384))
  zip.addZipComment("x".repeat(target - zip.toBuffer().length))
  const bytes = zip.toBuffer()
  assert.equal(bytes.length, target)
  return { bytes, colors }
}

// Exclude Playwright's pre-click stability checks. End after a frame in which
// the requested content was visible, including image decode when applicable.
async function click(button) {
  await button.evaluate(() => document.addEventListener("click", () => {
    window.viewerClick = performance.now()
  }, { capture: true, once: true }))
  await button.click()
}

async function painted(page, selector, text = "") {
  const timing = await page.evaluate(async ({ selector, text }) => {
    const start = window.viewerClick
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    while (performance.now() - start < 15000) {
      await frame()
      const el = document.querySelector(selector)
      if (!el?.offsetWidth || !el.textContent.includes(text)) continue
      if (el.tagName === "IMG") {
        if (!el.naturalWidth) continue
        await el.decode()
      }
      await frame()
      const r = el.getBoundingClientRect()
      const node = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      if (node && el.contains(node)) return Math.round(performance.now() - start)
    }
    throw new Error("Missing visible content " + selector)
  }, { selector, text })
  assert.ok(Number.isFinite(timing) && timing > 0)
  return timing
}

async function checkOrder(article, colors) {
  await article.evaluate(async (root, expected) => {
    const figures = root.querySelectorAll("[data-draft-figure]")
    if (figures.length !== expected.length) throw new Error("Missing drawings: " + figures.length)
    const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
    for (const [i, el] of figures.entries()) {
      const img = el.querySelector("img")
      img.scrollIntoView({ block: "center", behavior: "instant" })
      await img.decode()
      ctx.drawImage(img, 0, 0, 1, 1)
      const rgb = ctx.getImageData(0, 0, 1, 1).data
      if (el.closest("p")?.textContent.trim() !== "Row " + (i + 1) ||
          el.getAttribute("aria-label") !== "第 " + (i + 1) + " 张图片" ||
          (i === 1 && !el.closest("td")) ||
          expected[i].some((channel, k) => Math.abs(rgb[k] - channel) > 16))
        throw new Error("Incorrect row, image or table position at " + (i + 1))
    }
  }, colors)
}

export async function verifyViewerPerformance(context) {
  const { app, page, workspacePath, requests } = context
  const { bytes, colors } = await report()
  const text = Buffer.from("VIEWER_HEAD\n" + "附件性能回归，逐行预览。\n".repeat(25000) + "VIEWER_TAIL")
  const dir = process.env.ATTACHMENT_SCREENSHOTS
  if (dir) await mkdir(dir, { recursive: true })
  await page.setViewportSize({ width: 1360, height: 820 })
  const { chat, editor, select } = await setupChatFiles(context, "Viewer performance")
  const button = name => chat.getByRole("button", { name, exact: true })
  const draft = page.locator("[data-attachment-preview]")
  const baseline = requests.length
  const created = []
  await app.evaluate(({ app, dialog }) => {
    const proto = process.getBuiltinModule("node:worker_threads").Worker.prototype
    const send = proto.postMessage
    const picker = dialog.showOpenDialog
    const state = { parses: 0, office: 0, peak: 0 }
    proto.postMessage = function (job, ...args) {
      if (job?.type === "parse" && job.source) state.parses++
      if (job?.type === "read-text" && job.source?.originalBytes) state.office++
      return send.call(this, job, ...args)
    }
    // Sum of Electron working sets, including shared pages. Sampled peak, not unique RSS.
    const sample = () => {
      state.mib = Math.round(app.getAppMetrics().reduce((n, p) => n + p.memory.workingSetSize, 0) / 1024)
      state.peak = Math.max(state.peak, state.mib)
    }
    const timer = setInterval(sample, 100)
    globalThis.viewerPerf = { state, sample, restore() {
      clearInterval(timer)
      proto.postMessage = send
      dialog.showOpenDialog = picker
      delete globalThis.viewerPerf
    } }
  })
  try {
    for (const [name, data] of [["report.docx", bytes], ["long.txt", text]]) {
      const word = data === bytes
      const file = join(workspacePath, name)
      await writeFile(file, data, { flag: "wx" })
      created.push(file)
      for (let run = 0; run < 5; run++) {
        const shot = async label => {
          if (dir && !run) await page.screenshot({ path: join(dir, "viewer-" + label + ".png") })
        }
        const beforeMiB = await app.evaluate(() => {
          const { state, sample } = globalThis.viewerPerf
          state.peak = 0
          sample()
          return state.mib
        })
        await select([name])
        await click(button("添加文件"))
        const cardMs = await painted(page, "[data-draft-attachment]")
        await click(editor)
        await page.keyboard.press("a")
        assert.equal(await editor.inputValue(), "a")
        const typedMs = await page.evaluate(() => Math.round(performance.now() - window.viewerClick))
        assert.ok(Number.isFinite(typedMs))
        const open = button("预览文档 " + name)
        await open.waitFor({ timeout: 15000 })
        await click(open)
        const first = '[data-attachment-preview] [data-draft-figure="0"] img'
        const previewMs = word ? await painted(page, first)
          : await painted(page, "[data-draft-document-body]", "VIEWER_HEAD")
        await shot(name)
        let zoomMs
        if (word) {
          await click(draft.getByRole("button", { name: "预览图片 report.docx · 第 1 张", exact: true }))
          zoomMs = await painted(page, '[role="dialog"] img')
          const zoom = page.getByRole("dialog", { name, exact: true })
          assert.equal(await zoom.locator("img").getAttribute("src"), await page.locator(first).getAttribute("src"))
          await shot("zoom")
          await page.keyboard.press("Escape")
          await zoom.waitFor({ state: "hidden" })
          await checkOrder(draft.locator("article"), colors)
        } else {
          await draft.evaluate(panel => {
            const list = [...panel.querySelectorAll("*")].find(node =>
              node.scrollHeight > 100000 && /auto|scroll/.test(getComputedStyle(node).overflowY))
            if (!list) throw new Error("Missing long text scroll container")
            list.scrollTop = list.scrollHeight
          })
          await draft.getByText("VIEWER_TAIL", { exact: true }).waitFor()
        }
        await draft.press("Escape")
        await draft.waitFor({ state: "hidden" })
        assert.equal(await editor.inputValue(), "a")
        await button("移除附件 " + name).click()
        await chat.locator("[data-draft-attachment]").waitFor({ state: "detached" })
        await editor.fill("")
        const stats = await app.evaluate(() => {
          globalThis.viewerPerf.sample()
          return globalThis.viewerPerf.state
        })
        assert.equal(stats.parses, 0, "Preview contacted the model parser")
        assert.equal(stats.office, word ? run + 1 : 5, "Expected exactly one Office read per Word click")
        assert.equal(requests.length, baseline, "Preview sent a model request")
        console.log("ViewerPerf", JSON.stringify({ name, bytes: data.length, run,
          phase: run ? "warm" : word ? "cold" : "first-text",
          cardMs, typedMs, previewMs, zoomMs, beforeMiB, peakMiB: stats.peak, afterMiB: stats.mib,
          officeReads: stats.office, modelParses: stats.parses, modelRequests: requests.length - baseline }))
      }
    }
  } finally {
    try {
      await app.evaluate(() => globalThis.viewerPerf.restore())
    } finally {
      await Promise.all(created.map(file => unlink(file)))
    }
  }
}
