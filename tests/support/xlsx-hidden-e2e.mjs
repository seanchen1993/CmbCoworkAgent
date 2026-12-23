import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { mixedWorkbook } from "./document-attachment-fixtures.mjs"
import { setupChatFiles } from "./large-attachment-e2e.mjs"
import { waitForPreflight } from "./file-jobs-e2e.mjs"

async function checkSheet(panel) {
  await panel.locator('[data-office-row="0"][data-office-column="0"]').filter({ hasText: "PUBLIC_HEADER" }).waitFor()
  assert.equal(await panel.locator('[data-office-row="2"][data-office-column="2"]').innerText(), "PUBLIC_TAIL")
  assert.doesNotMatch(await panel.innerHTML(), /SECRET_COLUMN|SECRET_ROW|SECRET_COVERED|取消合并|没有缓存结果|file-jobs:run|无法核对隐藏区域中的图片/)
  const images = panel.locator("[data-draft-figure] img")
  assert.equal(await images.count(), 1)
  await images.scrollIntoViewIfNeeded()
  const color = await images.evaluate(async image => {
    await image.decode()
    const ctx = document.createElement("canvas").getContext("2d")
    ctx.drawImage(image, 0, 0, 1, 1)
    return Array.from(ctx.getImageData(0, 0, 1, 1).data)
  })
  assert.ok(color[2] > 220 && color[0] < 35, "preview must show the public blue drawing only")
}

export async function verifyHiddenWorkbook(context) {
  const { page, app, workspacePath, requests, deferred } = context
  await page.setViewportSize({ width: 1360, height: 820 })
  const { chat, editor, select } = await setupChatFiles(context, "Mixed visible and hidden workbook")
  const name = "mixed.xlsx"
  await writeFile(join(workspacePath, name), await mixedWorkbook(), { flag: "wx" })
  if (deferred) await app.evaluate(() => {
    const worker = process.getBuiltinModule("node:worker_threads").Worker.prototype
    const post = worker.postMessage
    globalThis.xlsxProbe = { count: 0, restore: () => { worker.postMessage = post } }
    worker.postMessage = function (job, ...args) {
      if (job?.type === "parse" && job.source) globalThis.xlsxProbe.count++
      return post.call(this, job, ...args)
    }
  })
  try {
    await select([name])
    await chat.getByRole("button", { name: "添加文件", exact: true }).click()
    await chat.getByRole("button", { name: "预览文档 " + name, exact: true }).click()
    const panel = page.locator("[data-attachment-preview]")
    await checkSheet(panel)
    await page.keyboard.press("Escape")
    await panel.waitFor({ state: "hidden" })
    assert.equal(requests.length, 0)
    if (deferred) {
      assert.equal(await app.evaluate(() => globalThis.xlsxProbe.count), 0)
      console.log("XLSX on demand: visible cells and blue drawing only, zero model parses and requests")
      return
    }
    const question = "XLSX_VISIBLE_CHECK"
    await editor.fill(question)
    await waitForPreflight(chat)
    await editor.press("Enter")
    await chat.getByText("Image history fixture completed.", { exact: true }).first().waitFor({ timeout: 15000 })
    const turns = requests.map(request => request.messages.filter(row => row.role === "user").at(-1)?.content)
      .filter(content => JSON.stringify(content ?? "").includes(question))
    assert.equal(turns.length, 1)
    assert.match(JSON.stringify(turns[0]), /PUBLIC_HEADER[\s\S]*PUBLIC_TAIL/)
    assert.doesNotMatch(JSON.stringify(requests), /SECRET_COLUMN|SECRET_ROW|SECRET_COVERED|image_url|data:image\//)
    const bubble = chat.locator('[data-message-bubble="user"]').filter({ hasText: question }).last()
    await bubble.getByRole("button", { name: "预览文档 " + name }).click()
    await checkSheet(page.locator("[data-sent-document]"))
    assert.equal(requests.length, 1)
    console.log("XLSX direct: visible cells delivered via loopback HTTP, only blue drawing in draft and sent FileViewer")
  } finally {
    if (deferred) await app.evaluate(() => {
      globalThis.xlsxProbe.restore()
      delete globalThis.xlsxProbe
    })
  }
}
