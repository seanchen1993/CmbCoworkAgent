import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { writeFile, unlink } from "node:fs/promises"
import { join } from "node:path"
import AdmZip from "adm-zip"
import sharp from "sharp"
import { verifyBlueFigure, verifySingleBlueRequest, verifyWordSelection } from "./desktop-qa-e2e.mjs"
import { mixedWordDrawings, visualPptx, visualXlsx } from "./document-attachment-fixtures.mjs"
import { dispatchFiles } from "./file-jobs-e2e.mjs"
import { verifyLongReview } from "./document-review-e2e.mjs"
import { setupChatFiles } from "./large-attachment-e2e.mjs"

// Observe the actual parse requests. No source bytes or user paths are recorded.
async function observeParses(app) {
  await app.evaluate(() => {
    const proto = process.getBuiltinModule("node:worker_threads").Worker.prototype
    const send = proto.postMessage
    globalThis.parseNames = []
    proto.postMessage = function (value, ...args) {
      if (value?.type === "parse" && value.source?.fileName)
        globalThis.parseNames.push(value.source.fileName)
      return send.call(this, value, ...args)
    }
    globalThis.restoreParser = () => {
      proto.postMessage = send
      delete globalThis.parseNames
      delete globalThis.restoreParser
    }
  })
  return () => app.evaluate(() => globalThis.parseNames)
}

export async function newProject(page, workspacePath, feature, title = feature ? "R1 Feature" : "R1 Project") {
  const id = await page.evaluate(async ({ title, workspacePath, feature }) => {
    const metadata = feature
      ? { harnessFeature: { projectId: "feature-image-regression", slug: "image-feature", source: "harness" } }
      : { harnessProjectSession: { projectId: "image-regression", kind: "chat" } }
    const row = await window.api.threads.create({ title, workspacePath, ...metadata, model: "custom:image-history" })
    return row.thread_id
  }, { title, workspacePath, feature })
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByRole("combobox", { name: "工作模式", exact: true }).click()
  await page.getByRole("option", { name: "项目模式", exact: true }).click()
  await page.getByRole("button", { name: "知道了，不再提示" }).first().click({ timeout: 1800 }).catch(() => {})
  await page.getByText(title, { exact: true }).first().click()
  const chat = page.locator('[data-chat-thread-id="' + id + '"]')
  const editor = chat.locator("textarea.composer-textarea")
  await editor.waitFor()
  return { chat, editor }
}

async function paddedWord(png) {
  const red = await sharp({ create: { width: 12, height: 6, channels: 3, background: "red" } }).png().toBuffer()
  const small = mixedWordDrawings(red, png, "small")
  const zip = new AdmZip(small)
  const target = 9368059
  const pad = Buffer.alloc(target - 16384)
  let seed = 123456789
  for (let i = 0; i < pad.length; i++) {
    seed ^= seed << 13
    seed ^= seed >>> 17
    seed ^= seed << 5
    pad[i] = seed & 255
  }
  zip.addFile("word/media/padding.bin", pad)
  for (const entry of zip.getEntries()) entry.header.time = new Date(2026, 0, 1)
  zip.addZipComment("x".repeat(target - zip.toBuffer().length))
  const big = zip.toBuffer()
  assert.equal(big.length, target)
  console.log("R1 Word", big.length, createHash("sha256").update(big).digest("hex"))
  return { big, small }
}

async function measurePicker(context, kind, chat, editor, bytes, parses) {
  const { app, page, workspacePath } = context
  const name = "speed.docx"
  const file = join(workspacePath, name)
  await writeFile(file, bytes)
  const plus = chat.getByRole("button", { name: kind === "group" ? "添加群附件" : "添加文件", exact: true })
  const preview = chat.getByRole("button", { name: "预览文档 " + name, exact: true })
  for (let run = 0; run < 5; run++) {
    // Separate independent single-click samples. Chromium may otherwise
    // select the entire preceding word when successive clicks land together.
    if (run > 0) await page.waitForTimeout(600)
    const before = await parses()
    await app.evaluate(({ dialog }, path) => {
      const original = dialog.showOpenDialog
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = original
        return { canceled: false, filePaths: [path] }
      }
    }, file)
    await plus.click({ trial: true })
    const start = performance.now()
    await plus.click()
    await chat.locator("[data-draft-attachment]").first().waitFor()
    const first = performance.now()
    // The editor can be remounted when the first card appears.
    await editor.evaluate(el => {
      el.addEventListener("pointerdown", () => {
        const down = performance.now()
        el.dataset.clickStart = String(down)
        el.dataset.previousLength = String((el.value ?? el.textContent).length)
        el.addEventListener("input", () => {
          el.dataset.clickToInput = String(performance.now() - down)
        }, { once: true, capture: true })
      }, { once: true, capture: true })
    })
    await editor.click()
    // Use the window keyboard. A locator keypress could silently refocus a
    // broken editor and hide the very regression this measurement targets.
    await page.keyboard.press("a")
    const input = performance.now()
    const event = await editor.evaluate(el => {
      // Controlled textareas cancel beforeinput and update value from React.
      // In this case measure until the new value is observed (includes an IPC hop).
      const elapsed = el.dataset.clickToInput === undefined && el.tagName === "TEXTAREA"
        ? performance.now() - Number(el.dataset.clickStart)
        : Number(el.dataset.clickToInput)
      const previous = Number(el.dataset.previousLength)
      delete el.dataset.clickStart
      delete el.dataset.previousLength
      delete el.dataset.clickToInput
      const value = el.value ?? el.textContent
      if (!Number.isFinite(elapsed) || !value.includes("a") || value.length !== previous + 1) {
        throw new Error("Missing input on " + el.tagName + ", active " +
          document.activeElement?.tagName + ", elapsed " + elapsed + ", length " +
          (el.value ?? el.textContent).length)
      }
      return elapsed
    })
    assert.ok(Number.isFinite(event) && event >= 0, "The click must focus the real input")
    await preview.waitFor({ timeout: 15000 })
    const ready = performance.now()
    assert.deepEqual(await parses(), before)
    const click = performance.now()
    await preview.click()
    const draft = page.locator("[data-attachment-preview]")
    await draft.locator('[data-draft-figure][aria-label="第 1 张图片"] img').waitFor({ timeout: 8000 })
    const visible = performance.now()
    await draft.press("Escape")
    await chat.getByRole("button", { name: "移除附件 " + name, exact: true }).click()
    await preview.waitFor({ state: "hidden" })
    console.log("P01", JSON.stringify({ kind, run, first: Math.round(first-start), input: Math.round(input-first), event: Math.round(event),
      ready: Math.round(ready-start), preview: Math.round(visible-click) }))
  }
  await unlink(file)
}

export async function verifyDesktopQa(context) {
  const { page, app, png, requests, workspacePath } = context
  if (process.argv.includes("--history-profile")) {
    const { profileHistory } = await import("./demand-history-e2e.mjs")
    return profileHistory(context)
  }
  const { small, big } = await paddedWord(png)
  if (process.argv.includes("--bot-demand")) {
    const { verifyBotDemand } = await import("./bot-demand-e2e.mjs")
    return verifyBotDemand(context, { small, big }, observeParses, measurePicker)
  }
  if (process.argv.includes("--demand") && process.argv.includes("--stress")) {
    const { verifyDemandStress } = await import("./demand-stress-e2e.mjs")
    return verifyDemandStress(context)
  }
  if (process.argv.includes("--demand")) return verifyDelivery(context, small)
  const parses = await observeParses(app)
  const previous = requests.length
  await page.setViewportSize({ width: 1280, height: 780 })
  try {
    for (const kind of ["ordinary", "project", "feature"]) {
      const { chat, editor, select } = kind === "ordinary"
        ? await setupChatFiles(context, "R1 Ordinary")
        : await newProject(page, workspacePath, kind === "feature")
      if (process.env.CMB_TEST_CARD_SPEED === "1")
        await measurePicker(context, kind, chat, editor, big, parses)
      const before = await parses()
      const name = "mixed.docx"
      const file = join(workspacePath, name)
      const remove = (name) => chat.getByRole("button", { name: "移除附件 " + name, exact: true })
      const open = chat.getByRole("button", { name: "预览文档 " + name, exact: true })
      if (select) {
        await writeFile(file, big)
        await select([name])
      }
      if (process.env.CMB_TEST_CARD_SPEED !== "1") {
        await page.evaluate(() => {
          const read = FileReader.prototype.readAsArrayBuffer
          FileReader.prototype.readAsArrayBuffer = function (file) {
            if (file.name !== "paused.txt") return read.call(this, file)
            FileReader.prototype.readAsArrayBuffer = read
          }
        })
        await dispatchFiles(page, editor, [["paused.txt", "unavailable"]])
        const cancel = chat.getByRole("button", { name: "取消读取 paused.txt" })
        await cancel.waitFor({ timeout: 5000 })
        await editor.fill("still editable")
        const stop = performance.now()
        await cancel.click()
        await chat.locator('[data-file-job-state="reading"]').waitFor({ state: "hidden" })
        const stopped = performance.now()
        await dispatchFiles(page, editor, [["next.txt", "a".repeat(2048)]])
        await remove("next.txt").waitFor({ timeout: 5000 })
        const next = performance.now()
        assert.equal(await editor.inputValue(), "still editable")
        await remove("next.txt").click()
        console.log("F03", kind, Math.round(stopped - stop), Math.round(next - stop))
        assert.ok(stopped - stop <= 300 && next - stop <= 2000)
      }
      const t0 = performance.now()
      if (select) await chat.getByRole("button", { name: "添加文件", exact: true }).click()
      else await dispatchFiles(page, editor, [[name, Array.from(small)]], kind === "feature" ? "paste" : undefined)
      await chat.locator("[data-draft-attachment]").first().waitFor()
      const firstCard = performance.now()
      await editor.fill("keep editing " + kind)
      const edited = performance.now()
      await remove(name).waitFor({ timeout: 15000 })
      const ready = performance.now()
      const extras = [
        ["deck.pptx", Array.from(visualPptx(png))], ["sheet.xlsx", Array.from(visualXlsx(png))],
        ["bad.pdf", [37, 80, 68, 70, 45, 0]], ["long.txt", "abc".repeat(35000)], ["opaque.bin", [0, 1, 2]]
      ]
      await dispatchFiles(page, editor, extras)
      for (const [other] of extras) await remove(other).waitFor({ timeout: 10000 })
      await page.waitForTimeout(450)
      assert.deepEqual(await parses(), before, "Parser started during registration")
      assert.equal(await editor.inputValue(), "keep editing " + kind)
      const clicked = performance.now()
      await open.click({ timeout: 5000 })
      const draft = page.locator("[data-attachment-preview]")
      const fourth = draft.locator('[data-draft-figure][aria-label="第 4 张图片"]')
      await fourth.scrollIntoViewIfNeeded({ timeout: 8000 })
      await fourth.locator("img").waitFor({ timeout: 10000 })
      const preview = performance.now()
      assert.equal(await draft.locator("figcaption, article [data-chat-search-text]").count(), 0)
      assert.doesNotMatch(await draft.locator("article").textContent(), /mixed\.docx/)
      assert.doesNotMatch(await draft.innerText(), /调整发送范围|核对末尾|选图|选段|表格选区|只发/)
      assert.match(await draft.innerText(), /Row 1[\s\S]*Row 2[\s\S]*Row 3[\s\S]*Row 4/)
      await fourth.getByRole("button", { name: "预览图片 mixed.docx · 第 4 张", exact: true }).click()
      const full = page.getByRole("dialog", { name: "mixed.docx", exact: true })
      await full.locator("img").waitFor()
      await verifyBlueFigure(full.locator("img"))
      await page.keyboard.press("Escape")
      await full.waitFor({ state: "hidden" })
      const reads = (await parses()).slice(before.length)
      assert.deepEqual(reads, [], "Opening and zooming used the model's parser")
      await draft.press("Escape")
      await draft.waitFor({ state: "hidden" })
      const pick = (file) => chat.getByRole("button", { name: "预览文档 " + file, exact: true })
      await pick("bad.pdf").click()
      await draft.getByRole("button", { name: "重试预览" }).waitFor({ timeout: 6000 })
      assert.doesNotMatch(await draft.innerText(), /Error invoking|file-jobs:|remote method/)
      await draft.press("Escape")
      await pick("long.txt").click()
      await draft.getByText(/abcabcabc/).first().waitFor({ timeout: 6000 })
      assert.doesNotMatch(await draft.innerText(), /额度|按需读取|模型投递/)
      await draft.press("Escape")
      if (kind === "ordinary") {
        await open.click()
        await fourth.scrollIntoViewIfNeeded({ timeout: 8000 })
        await fourth.locator("img").waitFor({ timeout: 8000 })
        await fourth.getByRole("button", { name: "预览图片 mixed.docx · 第 4 张", exact: true }).click()
        await full.locator("img").waitFor()
        // Exercise the desktop notification, without touching a real account.
        await app.evaluate(({ BrowserWindow }) => {
          for (const win of BrowserWindow.getAllWindows()) win.webContents.send("models:userInfoChanged")
        })
        await draft.waitFor({ state: "hidden", timeout: 5000 })
        await full.waitFor({ state: "hidden", timeout: 5000 })
        assert.equal(await editor.inputValue(), "keep editing " + kind)
      }
      if (select) {
        await unlink(file)
        await open.click()
        await draft.getByText("找不到原文件或文件已更改，请重新添加文件。").waitFor({ timeout: 6000 })
        assert.equal(await draft.locator("article, img, textarea, [data-draft-document-body]").count(), 0)
        await draft.press("Escape")
      }
      for (const [other] of extras) await remove(other).click()
      await remove(name).click()
      assert.equal(await chat.locator("[data-draft-attachment]").count(), 0)
      console.log("R1", kind, JSON.stringify({ firstMs: Math.round(firstCard - t0),
        editMs: Math.round(edited - firstCard), readyMs: Math.round(ready - t0),
        previewMs: Math.round(preview - clicked), reads: reads.length }))
    }
    assert.equal(requests.length, previous, "Registration or preview sent a model request")
  } catch (error) {
    console.log("R1 UI", (await page.locator("body").innerText()).slice(-600), await parses())
    throw error
  } finally {
    await app.evaluate(() => globalThis.restoreParser())
  }
}


async function verifyDelivery(context, word) {
  let { page } = context
  const { workspacePath, requests } = context
  const send = async (editor, tag, text = tag) => {
    const before = requests.length
    await editor.fill(text)
    await editor.locator("xpath=ancestor::form[1]").getByRole("button", {
      name: "发送消息", exact: true
    }).click({ trial: true, timeout: 8000 })
    await editor.press("Enter")
    await page.getByText("ACCEPTED_" + tag, { exact: true }).last().waitFor({ timeout: 20000 })
    const turns = requests.slice(before).filter(body => JSON.stringify(body.messages).includes(tag))
    assert.ok(turns.length)
    console.log("R2", tag, turns.map(t => [t.model, t.tools?.map(tool => tool.function.name)
      .filter(name => name.includes("attachment")), JSON.stringify(t.messages.at(-1)).length]))
    return turns
  }
  async function verifySent(chat) {
    await chat.getByRole("button", { name: /预览文档 mixed\.docx/ }).last().click()
    const book = page.locator("[data-sent-document]")
    const figure = book.locator('[data-draft-figure][aria-label="第 4 张图片"]')
    await figure.scrollIntoViewIfNeeded({ timeout: 10000 })
    await figure.locator("img").waitFor({ timeout: 10000 })
    await verifyBlueFigure(figure.locator("img"))
    assert.match(await book.innerText(), /Row 1[\s\S]*Row 4/)
    await figure.getByRole("button", { name: "预览图片 mixed.docx · 第 4 张" }).press("Escape")
    await book.waitFor({ state: "hidden" })
  }
  try {
    await page.setViewportSize({ width: 1280, height: 780 })
    if (process.argv.includes("--project-pick")) return await verifyProjectSelection(context)
    if (process.argv.includes("--empty")) return await verifyEmpty(context)
    if (process.argv.includes("--selections")) return await verifySelections(context)
    if (process.argv.includes("--policies")) return await verifyPolicies(context)
    if (process.argv.includes("--review-only")) return await verifyReview(context)
    let ordinaryId
    const localOriginal = join(workspacePath, "mixed.docx")
    for (const kind of ["ordinary", "project", "feature"]) {
      const { chat, editor, scope, select } = kind === "ordinary"
        ? await setupChatFiles(context, "R2 document tools")
        : await newProject(page, workspacePath, kind === "feature")
      if (scope) {
        ordinaryId = scope.threadId
        await writeFile(localOriginal, word)
        await select(["mixed.docx"])
        await chat.getByRole("button", { name: "添加文件", exact: true }).click()
      } else await dispatchFiles(page, editor, [["mixed.docx", Array.from(word)]])
      await chat.getByRole("button", { name: "移除附件 mixed.docx" }).waitFor({ timeout: 8000 })
      if (kind === "project") {
        await chat.getByRole("button", { name: "预览文档 mixed.docx" }).click()
        const panel = page.locator("[data-attachment-preview]")
        await panel.getByText(/Row 1/).first().waitFor()
        await panel.press("Escape")
      }
      const turns = await send(editor, "D6_STRUCTURE", "文档里有多少图片 D6_STRUCTURE")
      const first = JSON.stringify(turns[0].messages)
      assert.doesNotMatch(first, /Row [1-4]|data:image|\.emf|p0\.png|word\/media\//i)
      assert.match(first, /mixed\.docx/)
      assert.equal(turns.length, 1)
      assert.doesNotMatch(JSON.stringify(turns[0].tools), /read_attachment_text/)
      await verifySent(chat)
      const view = await send(editor, "D6_FOURTH", "看原文第四张 D6_FOURTH")
      assert.equal(view.length, 2)
      console.log("R2", kind, "fourth", await verifySingleBlueRequest(view[1]))
    }
    const next = await context.restart()
    page = await next.firstWindow()
    await page.setViewportSize({ width: 1280, height: 780 })
    await page.locator('[data-sidebar-thread-id="' + ordinaryId + '"]:visible').first().click()
    const restored = page.locator('[data-chat-thread-id="' + ordinaryId + '"]')
    await restored.getByText("ACCEPTED_D6_STRUCTURE", { exact: true }).waitFor()
    await verifySent(restored)
    for (const change of [() => writeFile(localOriginal, Buffer.alloc(word.length)), () => unlink(localOriginal)]) {
      await change()
      await restored.getByRole("button", { name: /预览文档 mixed\.docx/ }).last().click()
      const panel = page.locator("[data-sent-document]")
      await panel.getByText("找不到原文件或文件已更改，请重新添加文件。").waitFor({ timeout: 8000 })
      assert.equal(await panel.locator("article, img, textarea").count(), 0)
      await panel.press("Escape")
      await panel.waitFor({ state: "hidden" })
    }
    console.log("Verified local original after restart and blocked same-size replacement and deletion")
    const editor = restored.locator("textarea.composer-textarea")
    const read = await send(editor, "D6_TAIL", "最后一行 D6_TAIL")
    assert.equal(read.length, 1)
    assert.doesNotMatch(JSON.stringify(read[0]), /read_attachment_text|Row 4/)
    const marker = "TINY_DOCUMENT_3721"
    const beforeTiny = requests.length
    await page.evaluate(() => {
      const read = FileReader.prototype.readAsArrayBuffer
      FileReader.prototype.readAsArrayBuffer = function (file) {
        if (file.name !== "tiny") return read.call(this, file)
        FileReader.prototype.readAsArrayBuffer = read
        globalThis.resumeTiny = () => {
          delete globalThis.resumeTiny
          read.call(this, file)
        }
      }
    })
    await dispatchFiles(page, editor, [["tiny", marker]])
    await page.waitForFunction(() => !!globalThis.resumeTiny, undefined, { timeout: 5000 })
    await editor.fill("D6_TINY")
    const submit = restored.getByRole("button", { name: "发送消息", exact: true })
    const stop = restored.getByRole("button", { name: "停止等待", exact: true })
    await submit.click({ timeout: 8000 })
    await stop.click({ timeout: 4000 })
    await stop.waitFor({ state: "hidden" })
    assert.equal(await editor.inputValue(), "D6_TINY")
    await submit.click({ timeout: 4000 })
    await stop.waitFor({ timeout: 4000 })
    await editor.fill("edited")
    await stop.waitFor({ state: "hidden", timeout: 4000 })
    await editor.fill("D6_TINY")
    await editor.press("Enter")
    await stop.waitFor({ timeout: 4000 })
    assert.equal(requests.length, beforeTiny)
    await page.evaluate(() => globalThis.resumeTiny())
    await restored.getByText("ACCEPTED_D6_TINY", { exact: true }).waitFor({ timeout: 20000 })
    await stop.waitFor({ state: "hidden" })
    assert.equal(await editor.inputValue(), "")
    const tiny = requests.slice(beforeTiny).filter(body => JSON.stringify(body.messages).includes("D6_TINY"))
    assert.equal(tiny.length, 1)
    assert.equal(JSON.stringify(tiny[0].messages).split(marker).length, 2)
    assert.ok(!tiny[0].tools?.some(t => t.function.name.includes("attachment")))
    console.log("R2 after restart: preview and follow-up scope, complete short text once")
    await verifyPolicies({ ...context, app: next, page })
  } catch (error) {
    console.log("R2 last screen", (await page.locator("body").innerText()).slice(-600))
    throw error
  }

  async function verifyPolicies(resumed) {
    const add = async (editor, root, name, bytes) => {
      await dispatchFiles(page, editor, [[name, Array.from(bytes)]])
      await root.getByRole("button", { name: "移除附件 " + name }).waitFor({ timeout: 10000 })
    }
    await verifyWordSelection(resumed, word, add, send, async () => {})
    const tools = await setupChatFiles(resumed, "R2 text tools", "custom:qa-text")
    await add(tools.editor, tools.chat, "mixed.docx", word)
    const textOnly = await send(tools.editor, "D6_STRUCTURE")
    assert.equal(textOnly.length, 1)
    assert.doesNotMatch(JSON.stringify(textOnly[0].tools), /read_attachment_text/)
    assert.equal(textOnly[0].model, "qa-text")
    assert.ok(!textOnly[0].tools?.some(t => t.function.name === "view_attachment_image"))
    const hasRunner = await resumed.page.evaluate(() => window.electron.fileProgramAvailable())
    const payload = JSON.stringify(textOnly[0].messages)
    assert.doesNotMatch(payload, /data:image/)
    if (hasRunner) {
      assert.equal(await tools.chat.getByRole("button", { name: "文件编程", exact: true }).count(), 0)
      assert.doesNotMatch(payload, /Row [1-4]/)
      assert.match(payload, /附件目录/)
    } else {
      assert.match(payload, /Row 1[\s\S]*Row 4/)
      assert.ok(!textOnly[0].tools?.some(t => t.function.name === "run_file_program"))
    }
    const direct = await setupChatFiles(resumed, "R2 no tools", "custom:plain")
    await add(direct.editor, direct.chat, "mixed.docx", word)
    const full = await send(direct.editor, "D6_DIRECT")
    assert.equal(full.length, 1)
    assert.equal(full[0].model, "plain")
    assert.match(JSON.stringify(full[0].messages), /Row 1[\s\S]*Row 4/)
    assert.doesNotMatch(JSON.stringify(full[0].messages), /data:image/)
    const beforeLong = requests.length
    await dispatchFiles(page, direct.editor, [["long.txt", "FIRST\n" + "内容".repeat(60000) + "\nLAST"]])
    await direct.chat.getByRole("button", { name: "移除附件 long.txt" }).waitFor()
    await direct.editor.fill("D6_BLOCK")
    await direct.editor.press("Enter")
    await page.getByText(/超出当前可用额度|无法完整发送正文|正文较长，请在问题中指定关键词或页码/).first().waitFor({ timeout: 10000 })
    assert.equal(requests.length, beforeLong)
    assert.equal(await direct.editor.inputValue(), "D6_BLOCK")
    console.log("R2 text tools, no tools, Word preview and partial refusal passed")
    await verifyEmpty(resumed)
    await verifySelections(resumed)
    await verifyReview(resumed)
  }

  async function verifyEmpty(resumed) {
    for (const [name, bytes] of [["standalone.png", Array.from(context.png)],
      ["blank.txt", "Example material only"], ["large.txt", "long".repeat(5000)]]) {
      const { chat, editor } = await setupChatFiles(resumed, "R2 intent " + name)
      const before = requests.length
      await dispatchFiles(page, editor, [[name, bytes]])
      await chat.getByRole("button", { name: "移除附件 " + name }).waitFor()
      await chat.getByRole("button", { name: "发送消息", exact: true }).click()
      await chat.getByText("ACCEPTED_D6_EMPTY", { exact: true }).waitFor({ timeout: 12000 })
      const calls = requests.slice(before).filter(body => JSON.stringify(body.messages).includes("用户仅附文件"))
      assert.equal(calls.length, 1)
      assert.match(JSON.stringify(calls[0].messages.at(-1)), /请询问用户的需求/)
      assert.doesNotMatch(await chat.innerText(), /请询问用户的需求/)
      console.log("R2 ask first", name)
    }
  }

  async function verifySelections(resumed) {
    const plain = await setupChatFiles(resumed, "R2 bad encoding", "custom:plain")
    const bad = [...Buffer.from("A".repeat(8192)), 0xf0, 0x9f]
    const before = requests.length
    await dispatchFiles(page, plain.editor, [["bad.txt", bad]])
    await plain.chat.getByRole("button", { name: "移除附件 bad.txt" }).waitFor()
    await plain.editor.fill("D6_BAD")
    await plain.editor.press("Enter")
    await page.getByText(/无法读取正文|无法核实文本编码/).first().waitFor({ timeout: 10000 })
    assert.equal(requests.length, before)
    assert.equal(await plain.editor.inputValue(), "D6_BAD")
    const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: "blue" } })
      .png().toBuffer()
    for (const kind of ["sheet", "long", "short"]) {
      const { chat, editor } = await setupChatFiles(resumed, "R2 preview " + kind)
      const panel = page.locator("[data-attachment-preview]")
      const marker = "MATCH_🌐"
      const prefix = "VERIFY_HEAD\r\n".padEnd(33 * 32768 - 3, "x")
      const [name, bytes] = kind === "sheet" ? ["cells.xlsx", Array.from(visualXlsx(png))]
        : ["range.txt", kind === "short" ? "VERIFY_SHORT" : prefix + marker + "_END"]
      const count = requests.length
      await dispatchFiles(page, editor, [[name, bytes]])
      await chat.getByRole("button", { name: "预览文档 " + name, exact: true }).click()
      if (kind === "sheet") {
        await panel.getByText("147", { exact: true }).waitFor()
        await panel.getByRole("tab", { name: "Report" }).waitFor()
      } else {
        await panel.getByText(kind === "long" ? /VERIFY_HEAD/ : /VERIFY_SHORT/).first().waitFor()
      }
      assert.doesNotMatch(await panel.innerText(), /调整发送范围|核对末尾|选图|选段|表格选区|只发/)
      await panel.press("Escape")
      await panel.waitFor({ state: "hidden" })
      assert.equal(requests.length, count)
      const sent = await send(editor, "D6_PREVIEW" + kind.toUpperCase())
      assert.equal(sent.length, 1)
      const body = JSON.stringify(sent[0].messages.filter(m => m.role === "user"))
      assert.doesNotMatch(body, /data:image/)
      assert.ok(body.includes(name))
      if (kind === "short") {
        assert.match(body, /VERIFY_SHORT/)
        assert.ok(!sent[0].tools?.some(t => t.function.name.includes("attachment")))
      } else {
        assert.doesNotMatch(body, /VERIFY_HEAD|MATCH_🌐/)
        assert.ok(!sent[0].tools?.some(t => t.function.name === "read_attachment_text"))
        assert.match(body, /附件目录/)
      }
    }
  }

  async function verifyReview(resumed) {
    const hasRunner = await resumed.page.evaluate(() => window.electron.fileProgramAvailable())
    const long = await setupChatFiles(resumed, "R2 long text", "custom:qa-text")
    if (hasRunner) {
      await verifyLongReview(page, long.chat, long.editor, "ORDINARY")
    } else {
      await dispatchFiles(page, long.editor, [["amount.csv", "item,amount\nCSV_DIRECT,42"]])
      await long.chat.getByRole("button", { name: "移除附件 amount.csv" }).waitFor()
      const [csv] = await send(long.editor, "D6_DIRECT")
      assert.match(JSON.stringify(csv.messages), /CSV_DIRECT/)
      assert.doesNotMatch(JSON.stringify(csv.messages), /附件目录/)
    }
    const project = await newProject(page, workspacePath, false, "R2 long project")
    await verifyLongReview(page, project.chat, project.editor, "PROJECT")
    await verifyProjectSelection(resumed)
  }

  async function verifyProjectSelection(resumed) {
    for (const feature of [false, true]) {
      const selectionTarget = await newProject(page, workspacePath, feature, "R2 pick " + feature)
      const add = async (editor, root, name, bytes) => {
        await dispatchFiles(page, editor, [[name, Array.from(bytes)]])
        await root.getByRole("button", { name: "移除附件 " + name }).waitFor({ timeout: 10000 })
      }
      await verifyWordSelection({ ...resumed, selectionTarget }, word, add, send, async () => {})
    }
  }
}
