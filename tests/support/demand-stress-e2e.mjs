import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readdir } from "node:fs/promises"
import { basename, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as delay } from "node:timers/promises"
import { newProject } from "./deferred-attachment-e2e.mjs"
import { verifySingleBlueRequest } from "./desktop-qa-e2e.mjs"
import { visualDocx } from "./document-attachment-fixtures.mjs"
import { dispatchFiles } from "./file-jobs-e2e.mjs"
import { setupChatFiles } from "./large-attachment-e2e.mjs"

const elapsed = start => Math.round(performance.now() - start)
const remove = (chat, name) => chat.getByRole("button", { name: "移除附件 " + name, exact: true })
const cards = chat => chat.locator("[data-draft-attachment] [data-file-card]")

async function open(context, kind, label) {
  const title = "Demand " + kind + " " + label
  const { chat, editor } = kind === "ordinary"
    ? await setupChatFiles(context, title)
    : await newProject(context.page, context.workspacePath, kind === "feature", title)
  const id = await chat.getAttribute("data-chat-thread-id")
  assert.ok(id)
  return { ...context, id, chat, editor }
}

// These are point samples from the isolated Electron application. Working sets include
// shared pages. Active resources describe Node event-loop work, not all OS handles.
async function sample(app) {
  return app.evaluate(({ app }) => {
    const memory = process.memoryUsage()
    const processes = app.getAppMetrics()
    const mib = bytes => Math.round(bytes / 1048576)
    return {
      mainRssMiB: mib(memory.rss),
      mainHeapMiB: mib(memory.heapUsed),
      mainExternalMiB: mib(memory.external),
      rendererMiB: Math.round(processes.filter(p => p.type === "Tab")
        .reduce((n, p) => n + p.memory.workingSetSize, 0) / 1024),
      sumWorkingSetsMiB: Math.round(processes.reduce((n, p) => n + p.memory.workingSetSize, 0) / 1024),
      resources: process.getActiveResourcesInfo().length
    }
  })
}

// Inspect the fixture's own live database read-only. The runner starts with an empty
// profile, so checking all rows also catches chunks left behind without a parent.
async function deleteAndCheck({ db, home, page, id }) {
  const result = await page.evaluate(id => window.api.threads.delete(id), id)
  assert.equal(result?.deletionError, undefined)
  assert.equal(db.prepare("SELECT 1 FROM threads WHERE thread_id=?").get(id), undefined)
  const tables = ["attachment_qa", "attachment_qa_chunks", "attachment_qa_turns",
    "file_job_pending", "file_job_handoffs", "chat_image_messages", "chat_image_input_owners"]
  const pending = tables.map(table => db.prepare("SELECT count(*) AS n FROM " + table))
  for (let i = 0; ; i++) {
    const files = await readdir(join(home, "chat-images"), { recursive: true, withFileTypes: true })
      .catch(error => { if (error.code !== "ENOENT") throw error; return [] })
    const counts = Object.fromEntries(tables.map((table, j) => [table, pending[j].get().n]))
    counts.files = files.filter(entry => entry.isFile()).length
    if (!Object.values(counts).some(Boolean)) return
    assert.ok(i < 50, "Artifacts after thread deletion: " + JSON.stringify(counts))
    await delay(100)
  }
}

async function verifyPickerLimit(context, kind) {
  // Both threads must be in the same sidebar. Navigate without a reload after
  // deleting the populated one so a fresh renderer cannot hide retained drafts.
  const blank = await open(context, kind, "empty")
  const state = await open(context, kind, "picker")
  const { chat, editor, page, requests } = state
  const batch = Array.from({ length: 256 }, (_, i) => ["item-" + (i + 1) + ".txt", "PICK_" + i])
  const before = requests.length
  const start = performance.now()
  await dispatchFiles(page, editor, batch)
  await cards(chat).nth(255).waitFor({ state: "attached", timeout: 120000 })
  const readyMs = elapsed(start)
  await chat.getByText(/已达到附件数量上限（256 个）/).waitFor()
  await dispatchFiles(page, editor, [["extra.txt", "SHOULD_NOT_BE_IMPORTED"]])
  await page.getByText(/附件超过客户端处理上限（256 个）/).first().waitFor({ timeout: 5000 })
  assert.deepEqual(await cards(chat).evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label"))),
    batch.map(([name]) => "预览文档 " + name))
  await remove(chat, batch[255][0]).click()
  await cards(chat).nth(255).waitFor({ state: "detached" })
  assert.equal(await cards(chat).count(), 255)
  // Delete with 255 live entries rather than first clearing the whole composer.
  await deleteAndCheck(state)
  await page.getByText("Demand " + kind + " empty", { exact: true }).first().click({ timeout: 10000 })
  await blank.editor.waitFor({ timeout: 10000 })
  await chat.waitFor({ state: "hidden", timeout: 10000 })
  assert.equal(await blank.editor.inputValue(), "")
  assert.equal(await cards(blank.chat).count(), 0)
  assert.equal(requests.length, before)
  console.log("F05", kind, JSON.stringify({ readyMs, accepted: 256, rejected: 257, deleted: 255 }))
  if (kind === "feature") await sampleIdleRenderer(blank)
  await deleteAndCheck(blank)
}

async function sampleIdleRenderer({ app, page }) {
  await delay(5000)
  console.log("P04 idle", JSON.stringify(await sample(app)))
  // Optional diagnostic only, after all natural samples. Runtime.getHeapUsage
  // reports V8 used heap bytes for this renderer, not Chromium's whole working set.
  let session
  try {
    session = await page.context().newCDPSession(page)
    const heap = async () => ({
      usedJSHeapSize: (await session.send("Runtime.getHeapUsage")).usedSize,
      ...await sample(app)
    })
    const before = await heap()
    await session.send("HeapProfiler.collectGarbage")
    const after = await heap()
    console.log("P04 renderer forced GC", JSON.stringify({ before, after }))
  } catch (error) {
    console.log("P04 renderer forced GC unavailable", error.message)
  } finally {
    await session?.detach()
  }
}

function sourceText(marker) {
  return "local synthetic line\n".repeat(950) + marker
}

async function addBatch({ page, editor, chat, requests, db }, files) {
  const before = requests.length
  const ninth = "overflow-9.txt"
  await dispatchFiles(page, editor, [
    ...files, ["note.txt", "DIRECT_NOTE_714"], [ninth, sourceText("NINTH_SOURCE")]
  ])
  await cards(chat).nth(9).waitFor({ timeout: 15000 })
  await editor.fill("最后一行 D6_TAIL")
  await editor.press("Enter")
  await page.getByText(/overflow-9\.txt.*超出每批 8 份自动读取文档的上限。请分批发送或更换模型。/).first().waitFor({ timeout: 10000 })
  assert.equal(requests.length, before)
  assert.equal(db.prepare("SELECT count(*) AS n FROM attachment_qa").get().n, 0)
  assert.equal(await editor.inputValue(), "最后一行 D6_TAIL")
  assert.equal(await cards(chat).count(), 10)
  await remove(chat, ninth).click()
  await cards(chat).nth(9).waitFor({ state: "detached" })
}

function measure(body) {
  let textBytes = 0, visualBytes = 0, images = 0
  for (const message of body.messages) {
    if (typeof message.content === "string") textBytes += Buffer.byteLength(message.content)
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type === "text") textBytes += Buffer.byteLength(part.text)
      if (part.type === "image_url") {
        const url = part.image_url.url
        assert.match(url, /^data:image\/webp;base64,/)
        visualBytes += Buffer.byteLength(url.split(",")[1], "base64")
        images++
      }
    }
  }
  return { jsonBytes: Buffer.byteLength(JSON.stringify(body)), textBytes, visualBytes, images }
}

// Record renderer events on the same wall clock as the loopback server. A Playwright
// locator wait can resume hundreds of milliseconds after the answer actually appears.
async function timeAnswer(chat, editor, tag) {
  const timer = await chat.evaluateHandle((root, answer) => {
    let start, visible, frame, timeout
    const entered = event => { if (event.key === "Enter") start ??= Date.now() }
    root.addEventListener("keydown", entered, true)
    const result = new Promise(resolve => {
      timeout = setTimeout(() => resolve(null), 25000)
      const check = () => {
        if (start && !visible) {
          for (const bubble of root.querySelectorAll('[data-message-bubble="assistant"]')) {
            if (!bubble.textContent.includes(answer)) continue
            const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT)
            while (walker.nextNode()) {
              if (!walker.currentNode.textContent.includes(answer)) continue
              const range = document.createRange()
              range.selectNodeContents(walker.currentNode)
              const rect = range.getBoundingClientRect()
              if (rect.width && rect.height && rect.top < innerHeight && rect.bottom > 0 &&
                  walker.currentNode.parentElement.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
                visible = Date.now()
            }
          }
        }
        if (visible && !root.querySelector('button[aria-label="停止生成"]')) {
          resolve({ visible, visibleMs: visible - start, completeMs: Date.now() - start })
        } else frame = requestAnimationFrame(check)
      }
      frame = requestAnimationFrame(check)
    })
    return { result, dispose() {
      cancelAnimationFrame(frame)
      clearTimeout(timeout)
      root.removeEventListener("keydown", entered, true)
    } }
  }, "ACCEPTED_" + tag)
  try {
    await editor.press("Enter")
    const timing = await timer.evaluate(clock => clock.result)
    assert.ok(timing, "Timed out waiting for a visible answer and the stop button to clear")
    return timing
  } finally {
    await timer.evaluate(clock => clock.dispose())
    await timer.dispose()
  }
}

async function ask({ chat, editor, requests, db, id }, tag, files) {
  const before = requests.length
  await editor.fill((tag === "D6_IMAGE" ? "看第一张图 " : "最后一行 ") + tag)
  const form = editor.locator("xpath=ancestor::form[1]")
  await form.getByRole("button", { name: "发送消息", exact: true }).click({ trial: true, timeout: 8000 })
  const { visible, visibleMs, completeMs } = await timeAnswer(chat, editor, tag)
  const calls = requests.slice(before).filter(body => JSON.stringify(body.messages).includes(tag))
  assert.equal(calls.length, 2)
  const first = JSON.stringify(calls[0].messages)
  assert.doesNotMatch(first, /local synthetic line|FINAL_SOURCE_|data:image|Row 1|NINTH_SOURCE|overflow-9/)
  if (files.length === 8) assert.equal(first.split("DIRECT_NOTE_714").length, 2)
  const replies = calls[1].messages.filter(m => m.role === "tool")
  assert.equal(replies.length, 1)
  if (tag === "D6_IMAGE") await verifySingleBlueRequest(calls[1])
  else {
    assert.match(JSON.stringify(replies), /FINAL_SOURCE_1\b/)
    assert.doesNotMatch(JSON.stringify(replies), /FINAL_SOURCE_[2-9]|NINTH_SOURCE/)
  }
  const rows = db.prepare("SELECT manifest FROM attachment_qa WHERE thread=? AND published=1").all(id)
  assert.equal(rows.length, 1)
  assert.deepEqual(JSON.parse(rows[0].manifest), files.map(([name, value]) => {
    const bytes = Buffer.from(value)
    return { name, size: bytes.length, sha: createHash("sha256").update(bytes).digest("hex") }
  }))
  const [initial, next] = calls.map(measure)
  const total = Object.fromEntries(Object.keys(initial).map(key => [key, initial[key] + next[key]]))
  const responseToVisibleMs = visible - calls[1].answerTime
  assert.ok(responseToVisibleMs >= 0)
  return { visibleMs, responseToVisibleMs, completeMs, tools: replies.length, initial, total }
}

// The loopback fixture holds D6_HOLD open until the client aborts. Prepare two new
// drafts while that request is in flight, then stop and ensure neither was submitted.
async function stopDuringImport({ page, chat, editor, requests, app }) {
  const before = requests.length
  await editor.fill("暂停回答 D6_HOLD")
  await editor.press("Enter")
  const held = () => requests.slice(before).filter(body => JSON.stringify(body.messages).includes("D6_HOLD"))
  for (let i = 0; !held().length && i < 300; i++) await delay(50)
  assert.equal(held().length, 1)
  const stop = chat.getByRole("button", { name: "停止生成", exact: true })
  await stop.waitFor({ timeout: 5000 })
  const names = ["concurrent-a.txt", "concurrent-b.txt"]
  await dispatchFiles(page, editor, names.map(name => [name, sourceText("PENDING_IMPORT")]))
  await cards(chat).nth(1).waitFor({ timeout: 12000 })
  const busy = await sample(app)
  const start = performance.now()
  await stop.click()
  await stop.waitFor({ state: "hidden", timeout: 12000 })
  const stopMs = elapsed(start)
  for (const name of names) await remove(chat, name).click()
  await cards(chat).first().waitFor({ state: "detached" })
  assert.equal(held().length, 1)
  assert.doesNotMatch(JSON.stringify(requests.slice(before)), /concurrent-[ab]\.txt|PENDING_IMPORT/)
  return { busy, stopMs, stoppedJsonBytes: measure(held()[0]).jsonBytes }
}

export async function verifyDemandStress(context) {
  const { app, page, workspacePath, requests, png } = context
  assert.match(basename(workspacePath), /^chat-attachment-e2e-/)
  const home = join(workspacePath, "CMB_COWORK_AGENT_HOME")
  const db = new DatabaseSync(join(home, "cmbcoworkagent.sqlite"), { readOnly: true })
  const fixture = { ...context, db, home }
  let round = 0
  try {
    db.exec("PRAGMA busy_timeout=3000")
    await page.setViewportSize({ width: 1280, height: 780 })
    const word = Array.from(visualDocx([png]))
    console.log("P04 initial", JSON.stringify(await sample(app)))
    for (const kind of ["ordinary", "project", "feature"]) {
      const modes = kind === "ordinary" ? ["batch", "text", "image", "text"] : ["batch", "text", "image"]
      for (const mode of modes) {
        const state = await open(fixture, kind, "round " + ++round)
        const { chat, editor } = state
        const before = requests.length
        // Same name, different content: position 1 must survive in both the
        // restored manifest and the tool reply. All texts exceed 16 KiB.
        const files = mode === "image" ? [["picture.docx", word]] :
          Array.from({ length: mode === "batch" ? 8 : 1 }, (_, i) =>
            [i < 2 ? "same.txt" : "body-" + (i + 1) + ".txt", sourceText("FINAL_SOURCE_" + (i + 1))])
        const start = performance.now()
        if (mode === "batch") await addBatch(state, files)
        else {
          await dispatchFiles(page, editor, files)
          await remove(chat, files[0][0]).waitFor({ timeout: 10000 })
        }
        const prepareMs = elapsed(start)
        assert.equal(requests.length, before)
        const answer = await ask(state, mode === "image" ? "D6_IMAGE" : "D6_TAIL", files)
        const stopped = await stopDuringImport(state)
        await deleteAndCheck(state)
        const cycleMs = elapsed(start)
        await delay(750)
        const idle = await sample(app)
        console.log("P04 round", JSON.stringify({
          kind, round, mode, firstInProcess: round === 1, prepareMs, ...answer, ...stopped, cycleMs, idle
        }))
      }
      await verifyPickerLimit(fixture, kind)
    }
    assert.equal(round, 10)
  } catch (error) {
    console.log("P04/F05 failure", round, (await page.locator("body").innerText()).slice(-800))
    throw error
  } finally {
    db.close()
  }
}
