import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import sharp from "sharp"
import { visualDocx } from "./document-attachment-fixtures.mjs"

const mib = 1024 * 1024

/** Synthetic local files and the loopback model from chat-attachment-e2e.spec.mjs. */
export async function verifyLargeFileJobs({ app, page, workspacePath, requests }) {
  const title = "D1 large file allocations"
  const scope = await page.evaluate(async ({ title, workspacePath }) => {
    const api = window.api
    const thread = await api.threads.create({ title, workspacePath, model: "custom:image-history" })
    await api.workspace.set(thread.thread_id, workspacePath)
    return { kind: "thread", threadId: thread.thread_id, workspacePath }
  }, { title, workspacePath })
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText(title, { exact: true }).first().click()
  const chat = page.locator('[data-chat-thread-id="' + scope.threadId + '"]')
  const editor = chat.locator("textarea.composer-textarea")
  await editor.waitFor()
  const select = async names => {
    await app.evaluate(({ dialog }, paths) => {
      const original = dialog.showOpenDialog
      dialog.showOpenDialog = async () => {
        dialog.showOpenDialog = original
        return { canceled: false, filePaths: paths }
      }
    }, names.map(name => join(workspacePath, name)))
  }
  const doc = Buffer.alloc(50 * mib, "x")
  doc.write("D1_START")
  doc.write("D1_AFTER_24K", 30000)
  doc.write("D1_PAST_EXCERPT", 60000)
  await writeFile(join(workspacePath, "exact.txt"), doc)
  await writeFile(join(workspacePath, "other.txt"), doc)
  const png = await sharp({ create: { width: 2600, height: 2600, channels: 3, background: "blue" } })
    .png({ compressionLevel: 0 }).toBuffer()
  assert.ok(png.length > 19 * mib && png.length <= 20 * mib)
  await writeFile(join(workspacePath, "large.png"), png)
  const figure = await sharp(randomBytes(1600 * 1500 * 3), {
    raw: { width: 1600, height: 1500, channels: 3 }
  }).png().toBuffer()
  const report = visualDocx([figure])
  assert.ok(report.length > 5 * mib)
  await writeFile(join(workspacePath, "large.docx"), report)
  const metrics = await app.evaluate(({ app }) => {
    const samples = []
    const sample = () => samples.push(app.getAppMetrics().reduce((n, m) => n + m.memory.workingSetSize, 0))
    sample()
    const timer = setInterval(sample, 100)
    globalThis.finishAttachmentSample = () => {
      clearInterval(timer)
      sample()
      return { samples: samples.length, peakKiB: Math.max(...samples) }
    }
    return { baselineKiB: samples[0] }
  })
  const started = Date.now()
  try {
    const batchTimes = []
    for (let i = 0; i < 3; i++) {
      await select(["exact.txt", "other.txt"])
      const batch = await page.evaluate(async scope => {
        const api = window.api.file
        const { files } = await api.select(scope)
        const tasks = files.map(file => ({
          attachmentId: crypto.randomUUID(), attempt: 1, source: { kind: "selected", ...file }
        }))
        const budget = { count: 0, bytes: 0, images: 0, chars: 0 }
        const tickets = await api.reserveJobs(scope, tasks, budget)
        const start = performance.now()
        try {
          await Promise.all(tickets.map(ticket => api.activateJob(ticket)))
          let rejected = false
          try {
            await api.reserveJobs(scope, [{
              attachmentId: crypto.randomUUID(), attempt: 1, source: { kind: "bytes", filename: "extra.txt", size: 1 }
            }], budget)
          } catch (e) { rejected = /100 MiB|额度/.test(String(e)) }
          if (!rejected) throw new Error("Additional byte admitted after two 50 MiB reservations")
          const files = await Promise.all(tickets.map(ticket => api.runJob(ticket, undefined, 16000)))
          return { ms: Math.round(performance.now() - start),
            sizes: files.map(f => [f.size, f.content.length, f.truncated]) }
        } finally {
          await Promise.all(tickets.map(ticket => api.cancelJob(ticket)))
        }
      }, scope)
      assert.deepEqual(batch.sizes, [[50 * mib, 16000, true], [50 * mib, 16000, true]])
      batchTimes.push(batch.ms)
    }
    console.log("D1 batch read and parse", { batchTimes })
    // The long text can finish before the photo in the same picker batch.
    const importTimes = []
    for (const names of [["large.docx"], ["exact.txt", "large.png"]]) {
      await select(names)
      const start = Date.now()
      await chat.getByRole("button", { name: "添加文件", exact: true }).click()
      await Promise.all(names.map(name => chat.getByRole("button", { name: "移除附件 " + name, exact: true })
        .waitFor({ timeout: 30000 })))
      importTimes.push(Date.now() - start)
    }
    assert.equal(await editor.inputValue(), "")
    const question = "D1 payload evidence"
    await editor.fill(question)
    await chat.getByRole("status").filter({ hasText: "exact.txt — 发送文字和可读附件内容" }).first().waitFor()
    await editor.press("Enter")
    const match = () => requests.filter(r => r.model === "image-history" &&
      JSON.stringify(r.messages?.filter(m => m.role === "user").at(-1)?.content).includes(question))
    for (let i = 0; i < 600 && !match().length; i++) await delay(100)
    assert.equal(match().length, 1, "expected one large attachment turn on the isolated endpoint")
    const body = match()[0]
    const content = body.messages.filter(m => m.role === "user").at(-1).content
    const text = content.filter(p => p.type === "text").map(p => p.text).join("")
    assert.equal(content.filter(p => p.type === "image_url").length, 2)
    assert.ok(text.includes("Row 1") && text.includes("D1_START") && text.includes("D1_AFTER_24K"))
    assert.ok(!text.includes("D1_PAST_EXCERPT") && text.length < 50000)
    const requestBytes = Buffer.byteLength(JSON.stringify(body))
    assert.ok(requestBytes <= 32 * mib)
    console.log("D1 isolated HTTP", { importTimes, requestBytes, textChars: text.length })
  } finally {
    Object.assign(metrics, await app.evaluate(() => globalThis.finishAttachmentSample()))
    console.log("D1 Electron working sets (process sum)", { ...metrics, ms: Date.now() - started })
  }
}
