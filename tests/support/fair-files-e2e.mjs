/** Synthetic fixtures only. Run on the D3 build with --fair-baseline, then --fair-files on D4. */
import { openBotChats } from "./open-bot-chats.cjs"
import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { dispatchFiles, waitForCall } from "./file-jobs-e2e.mjs"
import { setupChatFiles } from "./large-attachment-e2e.mjs"
import { visualDocx } from "./document-attachment-fixtures.mjs"

const large = [
  "long.txt",
  "D41_LONG_START"
    .padEnd(42000, "x")
    .concat("D41_MIDDLE")
    .padEnd(89988, "x")
    .concat("D41_LONG_END"),
  "text/plain"
]
const small = ["short.txt", "D41_SHORT_START".padEnd(1987, "s") + "D41_SHORT_END", "text/plain"]
const wide = "custom:d41-wide"

function timing(samples) {
  const sorted = samples.slice(1).sort((a, b) => a - b)
  return { cold: samples[0], runs: sorted.length, p50: sorted[9], p95: sorted[18] }
}

async function measureComposer(editor) {
  const samples = await editor.evaluate(async (editor) => {
    const chat = editor.closest("[data-chat-thread-id]")
    const wait = async (predicate) => {
      const end = performance.now() + 15000
      while (!predicate()) {
        if (performance.now() > end)
          throw new Error("Composer state timed out: " + chat.innerText.slice(-450))
        await new Promise((resolve) => requestAnimationFrame(resolve))
      }
    }
    const results = []
    for (let i = 0; i <= 20; i++) {
      const name = "warmup-" + i + ".txt"
      const files = new DataTransfer()
      files.items.add(new File(["s".repeat(2000)], name, { type: "text/plain" }))
      const t0 = performance.now()
      const current = () => chat.querySelector("textarea.composer-textarea")
      current().dispatchEvent(
        new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: files })
      )
      await wait(() => {
        const field = current()
        if (!field || field.disabled || field.readOnly) return false
        field.focus()
        return document.activeElement === field
      })
      const input = Math.ceil(performance.now() - t0)
      const remove = () =>
        chat.querySelector('[data-draft-attachment] [aria-label="移除附件 ' + name + '"]')
      await wait(remove)
      const card = Math.ceil(performance.now() - t0)
      await wait(
        () => chat.querySelector('button[aria-label="发送消息"]:enabled') && !remove().disabled
      )
      const ready = Math.ceil(performance.now() - t0)
      results.push({ input, card, ready })
      remove().click()
      await wait(() => !remove() && chat.querySelector('button[aria-label="发送消息"]:disabled'))
    }
    return results
  })
  const stats = Object.fromEntries(
    ["card", "ready", "input"].map((field) => [
      field,
      timing(samples.map((result) => result[field]))
    ])
  )
  console.log("D4.1 composer ms", JSON.stringify(stats))
  if (process.env.D41_BASELINE_P95_MS) {
    const limit = Number(process.env.D41_BASELINE_P95_MS)
    assert.ok(Number.isFinite(limit) && limit > 0)
    assert.ok(stats.ready.p95 <= Math.max(limit * 1.1, limit + 100), "Send-ready P95 regressed")
  }
}

async function measureJobs(page, scope, baseline) {
  const rollback = baseline && process.env.CMB_ATTACHMENT_D41_DISABLED === "1"
  const measurements = await page.evaluate(
    async ({ scope, baseline, rollback }) => {
      const api = window.api.file
      if (rollback && !window.api.disabledAttachmentD41) throw new Error("Rollback missing in preload")
      const budget = { count: 0, images: 0, chars: 0, bytes: 0 }
      const results = []
      for (const [n, size] of [
        [256, 48],
        [2, 50 * 1024 * 1024],
        [1, 2000]
      ]) {
        const start = performance.now()
        const items = Array.from({ length: n }, (_, i) => ({
          attachmentId: crypto.randomUUID(),
          attempt: 1,
          source: { kind: "bytes", filename: "batch-" + i + ".txt", size }
        }))
        const tickets = await api.reserveJobs(scope, items, budget)
        try {
          const files = await Promise.all(
            tickets.map(async (ticket) => {
              await api.activateJob(ticket)
              return {
                ...(await api.runJob(ticket, new Uint8Array(size).fill(97).buffer)),
                attachmentId: ticket.attachmentId
              }
            })
          )
          if (rollback && files.some((file) => file.fairText || file.draftTextToken))
            throw new Error("Main process accepted a new D4 candidate during rollback")
          const previewBytes = new TextEncoder().encode(JSON.stringify(files)).length
          const candidate = baseline ? files : await api.allocateDraft(scope, files)
          results.push({
            n,
            size,
            previewBytes,
            chars: candidate.reduce((total, f) => total + f.content.length, 0),
            ms: Math.ceil(performance.now() - start)
          })
        } finally {
          await Promise.all(tickets.map((ticket) => api.cancelJob(ticket)))
        }
      }
      return results
    },
    { scope: { ...scope, fairText: !baseline || rollback, modelId: wide }, baseline, rollback }
  )
  console.log("D4.1 job batch", JSON.stringify(measurements))
  assert.deepEqual(
    measurements.map((result) => result.chars),
    [256 * 48, 96000, 2000]
  )
  assert.ok(measurements.every((result) => result.ms < 15000))
}

export async function verifyFairFiles(context) {
  const { app, page, baseline, baseUrl } = context
  await page.setViewportSize({ width: 1360, height: 768 })
  await page.evaluate(
    (baseUrl) =>
      window.api.models.setCustomConfig({
        id: "d41-wide",
        name: "D41 Wide",
        baseUrl,
        model: "d41-wide",
        apiKey: "fixture",
        maxTokens: 256000,
        maxOutputTokens: 2048,
        inputModalities: ["text"]
      }),
    baseUrl
  )
  const { editor, scope } = await setupChatFiles(context, "D41 baseline", wide)
  const metrics = await app.evaluate(({ app }) => {
    const peak = {}
    const sample = () => {
      const byProcess = app
        .getAppMetrics()
        .map((m) => [m.type + "-" + m.pid, m.memory.workingSetSize])
      for (const [name, kib] of byProcess) peak[name] = Math.max(peak[name] ?? 0, kib)
      return Object.fromEntries(byProcess)
    }
    const start = sample()
    const timer = setInterval(sample, 100)
    globalThis.stopFairSample = () => {
      clearInterval(timer)
      return { end: sample(), peak }
    }
    return start
  })
  try {
    await measureComposer(editor)
    await measureJobs(page, scope, baseline)
  } finally {
    const sampled = await app.evaluate(() => globalThis.stopFairSample())
    console.log("D4.1 working set KiB", JSON.stringify({ start: metrics, ...sampled }))
  }
  if (baseline) return
  assert.deepEqual([large[1].length, small[1].length], [90000, 2000])
  await checkJobBoundaries(page, scope)
  await checkOrdinary(context)
  await checkExpiredDesign(context)
  await checkTextOnlyTail(context)
  await checkGroup(context)
}

async function checkExpiredDesign(context) {
  const { page, workspacePath, requests } = context
  await writeFile(join(workspacePath, "retry-note.txt"), "D41_RETRY_WORKSPACE")
  const { chat, editor } = await setupChatFiles(context, "D41 expired design", wide)
  const id = "da802b90-28e1-4450-9f97-79451405f563"
  const pasted = "D41_RETRY_PASTE" + "字".repeat(1100) + "D41_END_PASTE"
  await editor.fill(`请基于设计快照 ${id}\n`)
  await dispatchFiles(page, editor, [["retry.txt", "D41_RETRY_CARD", "text/plain"]], pasted)
  await chat.getByRole("button", { name: "移除附件 retry.txt", exact: true }).waitFor()
  assert.match(await editor.inputValue(), /粘贴文本/)
  await editor.press("Control+End")
  await page.keyboard.insertText(" D41_RETRY_QUESTION @retry-note.txt ")
  await chat.locator('button[aria-label="发送消息"]:enabled').click()
  await chat.getByRole("button", { name: "移除引用后发送" }).click({ timeout: 12000 })
  const body = JSON.stringify(await waitForCall(requests, "D41_RETRY_QUESTION", "d41-wide"))
  assert.ok(body.includes(pasted) && !body.includes(id) && !body.includes("粘贴文本"))
  assert.match(body, /D41_END_PASTE[\s\S]*D41_RETRY_CARD[\s\S]*D41_RETRY_QUESTION[\s\S]*D41_RETRY_WORKSPACE/)
  console.log("D4.1 expired design retry preserved paste, ordered attachment and @file over HTTP")
}

async function checkTextOnlyTail(context) {
  const { page, requests } = context
  const { chat, editor } = await setupChatFiles(context, "D41 omitted document", wide)
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jJXcAAAAASUVORK5CYII=",
    "base64"
  )
  const docx = visualDocx([png], { imageOnly: true })
  const question = "D41_OMITTED_CHART"
  const tail = "D41_EXACT_LIMIT"
  const log = "AB\n".padEnd(96000 - tail.length, "x") + tail + "BEYOND_LIMIT"
  await editor.fill(question)
  await dispatchFiles(page, editor, [
    ["only.docx", Array.from(docx), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
    ["long.log", log, "text/plain"]
  ])
  await chat.getByRole("button", { name: "移除附件 long.log", exact: true }).waitFor()
  await chat.locator('button[aria-label="发送消息"]:enabled').waitFor()
  await editor.press("Enter")
  const confirmation = page.locator("[data-attachment-confirmation]")
  await confirmation.waitFor({ timeout: 15000 })
  assert.match(await confirmation.innerText(), /省略 1 张图/)
  await confirmation.getByRole("button", { name: "不带图片发送" }).click()
  const body = JSON.stringify(await waitForCall(requests, question, "d41-wide"))
  assert.ok(body.includes(tail), "A skipped DOCX must not displace the long line's last character")
  assert.doesNotMatch(body, /BEYOND_LIMIT|image_url|only\.docx/)
  console.log("D4.1 text-only HTTP retained unit 96000, omitted the image and excluded unit 96001")
}

async function checkJobBoundaries(page, scope) {
  const result = await page.evaluate(
    async (scope) => {
      const api = window.api.file
      const other = await window.api.threads.create({
        title: "D41 different owner",
        workspacePath: scope.workspacePath,
        model: scope.modelId
      })
      await window.api.workspace.set(other.thread_id, scope.workspacePath)
      const items = [90000, 90000, 2000].map((size) => ({
        attachmentId: crypto.randomUUID(),
        attempt: 1,
        source: { kind: "bytes", size, filename: "same.txt" }
      }))
      const tickets = await api.reserveJobs(scope, items, {
        bytes: 0,
        chars: 0,
        images: 0,
        count: 0
      })
      try {
        const files = await Promise.all(
          tickets.map(async (ticket, index) => {
            await api.activateJob(ticket)
            const bytes = new Uint8Array(items[index].source.size).fill(65 + index)
            return {
              ...(await api.runJob(ticket, bytes.buffer)),
              attachmentId: ticket.attachmentId
            }
          })
        )
        const results = await api.allocateDraft(scope, files)
        const removed = await api.allocateDraft(scope, files.slice(1))
        const rejected = await Promise.allSettled([
          api.allocateDraft(scope, [{ ...files[0], draftTextToken: files[1].draftTextToken }]),
          api.allocateDraft(scope, [{ ...files[0], content: "forged" }]),
          api.allocateDraft({ ...scope, threadId: other.thread_id }, files)
        ])
        await api.releaseDraftText(files.map((file) => file.draftTextToken))
        const recovered = await api.allocateDraft(scope, [files[0]])
        return {
          lengths: results.map((file) => file.content.length),
          originals: results.map((file) => file.content[0]),
          removed: removed.map((file) => file.content.length),
          sealed: results.every(
            (file) => file.sourceSeal && !file.draftTextToken && !file.fairText
          ),
          invalid: rejected.map((r) => r.status),
          recovered: recovered[0].truncated && recovered[0].content === files[0].content
        }
      } finally {
        await Promise.all(tickets.map((ticket) => api.cancelJob(ticket)))
      }
    },
    { ...scope, modelId: wide, fairText: true }
  )
  assert.deepEqual(result, {
    lengths: [47000, 47000, 2000],
    originals: ["A", "B", "C"],
    removed: [90000, 2000],
    sealed: true,
    invalid: ["rejected", "rejected", "rejected"],
    recovered: true
  })
  console.log("D4.1 same-name, removal, forged input, different thread and released excerpt passed")
}

function verifyText(content, full) {
  const text =
    typeof content === "string"
      ? content
      : content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("")
  for (const marker of ["D41_LONG_START", "D41_MIDDLE", "D41_SHORT_START", "D41_SHORT_END"]) {
    assert.equal(text.split(marker).length, 2, "Unexpected count of " + marker)
  }
  assert.ok(text.includes(small[1]), "Short attachment was not complete")
  assert.equal(text.includes("D41_LONG_END"), full, "Wrong recipient excerpt")
  assert.equal(text.includes(large[1]), full, "Unexpected long document content")
  if (!full) {
    // 64k window, 2048 output, 1000 safety, 20% history and 2048 for the question.
    const allowance = Math.floor((64000 - 2048 - 1000) * 0.8) - 2048 - small[1].length
    assert.equal(text.match(/D41_LONG_STARTx+D41_MIDDLEx+/)?.[0].length, allowance)
  }
  assert.ok(!/\.bot-deliveries|Original file retained|draftTextToken|sourceSeal/.test(text))
  return Buffer.byteLength(text)
}

async function checkOrdinary(context) {
  const { page, requests } = context
  for (const [test, sequence] of [
    ["long-first", [[large, small]]],
    ["short-first", [[small, large]]],
    ["switch", [[large], [small]]],
    ["narrow", [[large, small]]]
  ]) {
    const changeModel = test === "switch"
    const narrow = test === "narrow"
    const { chat, editor } = await setupChatFiles(
      context,
      "D41 " + test,
      changeModel || narrow ? "custom:image-history" : wide
    )
    const question = "D41_QUESTION_" + test
    await editor.fill(question)
    for (const batch of sequence) {
      await dispatchFiles(page, editor, batch)
      for (const [name] of batch)
        await chat.getByRole("button", { name: "移除附件 " + name, exact: true }).waitFor()
    }
    const warning = chat
      .locator("[data-draft-attachment]")
      .filter({ hasText: /仅发送部分正文|正文已截取/ })
    const previewShort = async () => {
      await chat.getByRole("button", { name: "预览文档 short.txt", exact: true }).click()
      const dialog = page.getByRole("region", { name: "short.txt", exact: true })
      await dialog.getByText(/D41_SHORT_END/).waitFor()
      assert.doesNotMatch(await dialog.innerText(), /D41_LONG_START/)
      await page.keyboard.press("Escape")
      await dialog.waitFor({ state: "hidden" })
    }
    if (changeModel) {
      assert.equal(await warning.count(), 0)
      await chat.getByRole("button", { name: "预览文档 long.txt", exact: true }).click()
      const longPreview = page.getByRole("region", { name: "long.txt", exact: true })
      await longPreview.getByText(/D41_LONG_END/).waitFor()
      await previewShort()
      await longPreview.waitFor({ state: "hidden" })
      await chat
        .getByRole("button", { name: /Image history/ })
        .first()
        .click()
      await page
        .getByRole("button", { name: /D41 Wide/ })
        .last()
        .click()
      await chat
        .getByRole("button", { name: /D41 Wide/ })
        .first()
        .waitFor()
    }
    await chat.locator('button[aria-label="发送消息"]:enabled').waitFor()
    assert.equal(await warning.count(), 0)
    await previewShort()
    await chat.locator('button[aria-label="发送消息"]:enabled').waitFor()
    assert.equal(await editor.inputValue(), question)
    await editor.press("Enter")
    const content = await waitForCall(requests, question, narrow ? "image-history" : "d41-wide")
    const bytes = verifyText(content, !narrow)
    const order = JSON.stringify(content)
    assert.equal(
      order.indexOf("D41_LONG_START") < order.indexOf("D41_SHORT_START"),
      test !== "short-first"
    )
    const bubble = chat.locator('[data-message-bubble="user"]').filter({ hasText: question }).last()
    await bubble.locator("[data-file-card]").nth(1).waitFor()
    assert.doesNotMatch(
      await bubble.innerText(),
      /D41_LONG_START|D41_SHORT_START|正文已截取|仅发送部分正文/
    )
    await chat.getByText("Image history fixture completed.", { exact: true }).first().waitFor()
    if (narrow) {
      // Even after a cold read, the model only saw the prefix and the sidebar keeps the tail.
      await page.reload({ waitUntil: "domcontentloaded" })
      await page.getByText("D41 narrow", { exact: true }).first().click()
      await bubble.getByRole("button", { name: "预览文档 long.txt", exact: true }).click()
      const preview = page.locator("[data-sent-document]")
      await preview.getByText(/D41_LONG_END/).first().waitFor()
      assert.doesNotMatch(await preview.textContent(), /D41_SHORT_START|仅预览部分正文/)
      await page.keyboard.press("Escape")
      await preview.waitFor({ state: "hidden" })
    }
    console.log("D4.1 ordinary HTTP text bytes", test, bytes)
  }
}

async function checkGroup({ page, requests, baseUrl }) {
  const state = await page.evaluate(async (wide) => {
    const api = window.api.bots
    const make = (name, modelRef) =>
      api.create({
        name,
        modelRef,
        instructions: "Read the synthetic table",
        color: "#168bea",
        memoryMode: "disabled"
      })
    const a = await make("Wide Bot", wide)
    const b = await make("Small Bot", "custom:image-history")
    const group = await api.saveGroup({ name: "D41 group", memberIds: [a.id, b.id] })
    return { a: a.id, b: b.id, group: group.id }
  }, wide)
  await page.reload({ waitUntil: "domcontentloaded" })
  const chats = await openBotChats(page)
  await chats.getByRole("button", { name: "D41 group", exact: true }).click()
  const group = page.locator(".bot-group-composer")
  const editor = group.getByRole("textbox")
  const question = "D41_GROUP_DELIVERY"
  await editor.fill(question)
  await editor.press("End")
  await dispatchFiles(page, group, [large, small])
  await group.getByRole("button", { name: "移除附件 short.txt" }).waitFor()
  const notice = group.locator('[data-attachment-preflight][aria-busy="false"]')
  await notice.waitFor({ state: "attached" })
  await notice.locator("summary").click()
  assert.match(await notice.innerText(), /long\.txt — 仅发送部分正文/)
  assert.match(await notice.innerText(), /short\.txt — 发送全部已提取正文/)
  await editor.press("Enter")
  const big = await waitForCall(requests, question, "d41-wide")
  const little = await waitForCall(requests, question, "image-history")
  const bytes = [verifyText(big, true), verifyText(little, false)]
  const waitDelivery = async (status, attempt) => {
    for (let i = 0; i < 300; i++) {
      const result = await page.evaluate(
        async ({ a, b, group, status, attempt }) => {
          const rows = await window.api.bots.groupMessages(group)
          return rows.find(
            (row) =>
              row.attachmentDeliveries?.some(
                (r) => r.botId === b && r.status === status && r.attempt === attempt
              ) && row.attachmentDeliveries?.some((r) => r.botId === a && r.status === "succeeded")
          )?.id
        },
        { ...state, status, attempt }
      )
      if (result) return result
      await delay(150)
    }
    const records = await page.evaluate(
      async (id) =>
        (await window.api.bots.groupMessages(id)).map((r) => ({
          text: r.text?.slice(0, 160),
          deliveries: r.attachmentDeliveries
        })),
      state.group
    )
    throw new Error(
      "Incorrect receipt status or attempt: " +
        status +
        " " +
        attempt +
        " " +
        JSON.stringify({
          records,
          requests: requests.map((r) => [r.model, JSON.stringify(r.messages).length])
        })
    )
  }
  const requestId = await waitDelivery("failed", 1)
  await page.reload({ waitUntil: "domcontentloaded" })
  // Increase the original model's context without changing its id. Frozen retries must stay short.
  await page.evaluate(
    async ({ state, requestId, baseUrl }) => {
      await window.api.models.setCustomConfig({
        id: "image-history",
        name: "Image history",
        baseUrl,
        model: "image-history",
        apiKey: "fixture",
        maxTokens: 256000,
        maxOutputTokens: 2048,
        inputModalities: ["text", "image"],
        imageInputLimits: { estimatedTokensPerImage: 128 }
      })
      await window.api.bots.retryGroupAttachment(state.group, requestId, state.b, 1)
    },
    { state, requestId, baseUrl }
  )
  assert.equal(await waitDelivery("succeeded", 2), requestId)
  const deliveries = (model) =>
    requests
      .filter((call) => call.model === model)
      .map((call) => call.messages?.filter((m) => m.role === "user").at(-1)?.content)
      .filter((content) => JSON.stringify(content ?? "").includes(question))
  assert.equal(deliveries("d41-wide").length, 1)
  const smallCalls = deliveries("image-history")
  assert.equal(smallCalls.length, 2)
  verifyText(smallCalls[1], false)
  console.log("D4.1 group HTTP text bytes, frozen retry passed", bytes)
}
