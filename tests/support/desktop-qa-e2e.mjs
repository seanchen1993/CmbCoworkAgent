import assert from "node:assert/strict"
import { writeFile, unlink } from "node:fs/promises"
import { join } from "node:path"
import { setupChatFiles } from "./large-attachment-e2e.mjs"
import { dispatchFiles } from "./file-jobs-e2e.mjs"
import { visualDocx } from "./document-attachment-fixtures.mjs"

export function answerQuestion(body, response) {
  const { question, directory } = JSON.parse(body.messages[1].content)
  const call = body.messages.filter((m) => m.role === "tool").length
  const name = question === "QA_IMAGE" ? "view_attachment_image" : "read_attachment_text"
  const ref = directory.at(-1).ref
  const args =
    question === "QA_IMAGE"
      ? { ref, figureId: 1 }
      : question === "QA_SEARCH"
        ? { ref, op: "search", query: "MATCH_VERY_LATE" }
        : { ref, op: "tail" }
  const message = call
    ? { role: "assistant", content: "ACCEPTED_" + question }
    : {
        role: "assistant",
        content: null,
        tool_calls: [
          { type: "function", id: "qa01", function: { name, arguments: JSON.stringify(args) } }
        ]
      }
  response.writeHead(200, { "content-type": "application/json" })
  response.end(JSON.stringify({ choices: [{ message }] }))
}

async function consent(app) {
  await app.evaluate(({ dialog }) => {
    const prior = dialog.showMessageBox
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1)
      if (options.title !== "附件问答") return prior(...args)
      if (!options.detail.includes("http://127.0.0.1:")) throw new Error("Unexpected test route")
      return { response: options.detail.includes("QA_DENY") ? 0 : 1, checkboxChecked: false }
    }
  })
}

export async function verifyDesktopQa(context) {
  let { page, app } = context
  const { png, workspacePath, requests, baseUrl } = context
  const button = (name) =>
    page.getByRole("button", { name, exact: true }).filter({ visible: true }).first()
  const section = () => page.locator('[aria-label="附件问答面板"]:visible').first()
  const ask = async (question, expected, prior = 0) => {
    const start = requests.length
    const input = section().locator("textarea")
    await input.fill(question, { timeout: 12000 })
    try {
      await button("提交附件问题").click({ timeout: 12000 })
      await section()
        .getByText("ACCEPTED_" + question, { exact: true })
        .last()
        .waitFor({ timeout: 15000 })
    } catch (e) {
      console.log(
        "qa status",
        await section()
          .innerText({ timeout: 2000 })
          .catch(() => "closed")
      )
      throw e
    }
    const sent = requests
      .slice(start)
      .filter((r) =>
        r.tools?.some((t) =>
          ["read_attachment_text", "view_attachment_image"].includes(t.function?.name)
        )
      )
    assert.equal(sent.length, 2)
    const first = JSON.parse(sent[0].messages[1].content)
    assert.equal(first.history.length, prior)
    assert.doesNotMatch(
      JSON.stringify(sent[0]),
      /MATCH_VERY_LATE|PRIVATE_BODY|FINAL_MARK_582|data:image/
    )
    assert.match(JSON.stringify(sent[1]), expected)
    console.log(
      "QA",
      question,
      sent[0].model,
      first.directory.map((d) => d.name),
      "history",
      prior
    )
  }
  await consent(app)
  await page.setViewportSize({ width: 1280, height: 780 })
  if (process.platform === "win32") {
    await page.evaluate(() => window.api.sandbox.setMode("none"))
    assert.equal(await page.evaluate(() => window.api.sandbox.getMode()), "none")
  }
  const title = "D5 local QA"
  const { chat, editor, select, scope } = await setupChatFiles(context, title)
  const original = join(workspacePath, "d5-long.txt")
  await writeFile(
    original,
    "PRIVATE_BODY\n" + "x".repeat(2200000) + "MATCH_VERY_LATE\nFINAL_MARK_582"
  )
  if (process.argv.includes("--qa-pressure")) {
    // Measure in Chromium, without including Playwright's cross-process polling.
    const timings = { card: [], input: [], stop: [] }
    for (let i = 0; i < 25; i++) {
      await select(["d5-long.txt"])
      const measure = (click, selector) =>
        click.evaluate(
          (node, selector) =>
            new Promise((resolve, reject) => {
              const observer = new MutationObserver(() => {
                const el = document.querySelector(selector)
                if (el?.getClientRects().length && !el.readOnly && !el.disabled) {
                  clearTimeout(timeout)
                  observer.disconnect()
                  resolve(performance.now() - start)
                }
              })
              const timeout = setTimeout(() => {
                observer.disconnect()
                reject(new Error(selector))
              }, 10000)
              observer.observe(document.body, { attributes: true, childList: true, subtree: true })
              const start = performance.now()
              node.click()
            }),
          selector
        )
      timings.card.push(
        await measure(
          chat.getByRole("button", { name: "添加文件", exact: true }),
          "[data-draft-attachment]"
        )
      )
      const remove = chat.getByRole("button", { name: "移除附件 d5-long.txt" })
      await remove.waitFor()
      timings.input.push(await measure(button("附件问答"), 'textarea[aria-label="附件问题"]'))
      timings.stop.push(
        await measure(button("停止附件问答"), '[aria-label="附件问答面板"] [role="alert"]')
      )
      await button("结束附件问答").click()
      await remove.click()
      await remove.waitFor({ state: "hidden" })
    }
    for (const [name, values] of Object.entries(timings)) {
      const p95 = (samples) => samples.sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]
      console.log(
        "QA UI ms",
        name,
        "first5 p95",
        p95(values.slice(0, 5)),
        "next20 p95",
        p95(values.slice(5)),
        "max",
        Math.max(...values)
      )
    }
  }
  await editor.fill("D5_UNSENT_DRAFT")
  await select(["d5-long.txt"])
  await chat.getByRole("button", { name: "添加文件", exact: true }).click()
  await chat.getByRole("button", { name: "移除附件 d5-long.txt" }).waitFor()
  await button("附件问答").click()
  await section().locator("textarea").fill("QA_DENY")
  const beforeDeny = requests.length
  await button("提交附件问题").click()
  await section()
    .getByText(/未授权附件问答/)
    .waitFor({ timeout: 10000 })
  assert.doesNotMatch(JSON.stringify(requests.slice(beforeDeny)), /QA_DENY/)
  await button("结束附件问答").click()
  await button("附件问答").click()
  await ask("QA_SEARCH", /MATCH_VERY_LATE/)
  await ask("QA_FOLLOW", /FINAL_MARK_582/, 1)
  await button("结束附件问答").click()
  assert.equal(await editor.inputValue(), "D5_UNSENT_DRAFT")
  await chat.getByRole("button", { name: "移除附件 d5-long.txt" }).click()
  await unlink(original)
  app = await context.restart()
  await consent(app)
  page = await app.firstWindow()
  await page.setViewportSize({ width: 1280, height: 780 })
  await page
    .locator('[data-sidebar-thread-id="' + scope.threadId + '"]:visible')
    .first()
    .click()
  await button("附件问答历史").click()
  await page.getByTestId("attachment-qa-record").first().click({ timeout: 9000 })
  await button("继续附件问答").click()
  await ask("QA_REOPEN", /FINAL_MARK_582/, 2)
  await button("结束附件问答").click()
  if (process.argv.includes("--qa-pressure")) {
    const timings = await page.evaluate(async (scope) => {
      const target = {
        scope: { ...scope, modelId: "custom:image-history", entry: "ordinary", fairText: true }
      }
      const api = window.api.file.attachmentQa
      const [record] = await api.list(target)
      const times = []
      for (let i = 0; i < 25; i++) {
        const key = crypto.randomUUID()
        const current = api.prepare(target, key, { id: record.id }).then(
          () => "ready",
          () => "cancelled"
        )
        await new Promise((resolve) => setTimeout(resolve, 40))
        const start = performance.now()
        await api.close(key)
        if ((await current) !== "cancelled") throw Error("index completed before stop")
        times.push(performance.now() - start)
      }
      // A successful fresh preparation proves rapid aborts did not jam the slot.
      const key = crypto.randomUUID()
      await api.prepare(target, key, { id: record.id })
      await api.close(key)
      return times
    }, scope)
    const sorted = timings.sort((a, b) => a - b)
    console.log(
      "QA close IPC + prepare settled ms",
      "n",
      sorted.length,
      "p95",
      sorted[23],
      "max",
      sorted[24]
    )
  }
  await button("附件问答历史").click()
  await button("删除附件问答").click()
  await button("确认删除附件问答").click()
  await page.getByTestId("attachment-qa-record").waitFor({ state: "hidden" })
  await button("结束附件问答").click()

  const reopened = page.locator('[data-chat-thread-id="' + scope.threadId + '"]:visible').first()
  await dispatchFiles(page, reopened.locator("textarea.composer-textarea"), [
    ["standalone.png", Array.from(png), "image/png"]
  ])
  await reopened
    .getByRole("button", { name: "移除附件 standalone.png" })
    .waitFor({ timeout: 10000 })
  await button("附件问答").click()
  await section().getByLabel("允许读取图片").check({ timeout: 10000 })
  await ask("QA_IMAGE", /data:image\/webp;base64/)
  await button("结束附件问答").click()

  const threads = await page.evaluate(async (workspacePath) => {
    const result = []
    for (const metadata of [
      { harnessProjectSession: { projectId: "image-regression", kind: "chat" } },
      {
        harnessFeature: {
          projectId: "feature-image-regression",
          slug: "image-feature",
          source: "harness"
        }
      }
    ]) {
      const title = "D5 Project " + result.length
      const row = await window.api.threads.create({
        title,
        workspacePath,
        ...metadata,
        model: "custom:image-history"
      })
      result.push({ title, id: row.thread_id })
    }
    return result
  }, workspacePath)
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByRole("tab", { name: "项目模式" }).click()
  await button("知道了，不再提示")
    .click({ timeout: 3000 })
    .catch(() => {})
  const drop = async (target, root) => {
    await dispatchFiles(page, target, [["mixed.docx", Array.from(visualDocx([png]))]])
    await root.getByRole("button", { name: "移除附件 mixed.docx" }).waitFor({ timeout: 10000 })
    await button("附件问答").click()
  }
  const image = async () => {
    await section().getByLabel("允许读取图片").check({ timeout: 10000 })
    await ask("QA_IMAGE", /data:image\/webp;base64/)
    await button("结束附件问答").click()
  }
  for (const thread of threads) {
    await page.getByText(thread.title, { exact: true }).first().click()
    const root = page.locator('[data-chat-thread-id="' + thread.id + '"]')
    const editor = root.locator("textarea.composer-textarea")
    await editor.waitFor()
    await drop(editor, root)
    await image()
  }
  const [a, b] = await page.evaluate(async (baseUrl) => {
    const api = window.api
    await api.models.setCustomConfig({
      id: "qa-text",
      name: "Text QA",
      baseUrl,
      model: "qa-text",
      apiKey: "test",
      inputModalities: ["text"],
      maxTokens: 64000,
      maxOutputTokens: 2048
    })
    const make = (name, modelRef) =>
      api.bots.create({
        name,
        modelRef,
        instructions: "Review file",
        color: "#336699",
        memoryMode: "disabled"
      })
    const a = await make("QA visual", "custom:image-history"),
      b = await make("QA plain", "custom:qa-text")
    await api.bots.saveGroup({ name: "QA Room", memberIds: [a.id, b.id] })
    return [a, b]
  }, baseUrl)
  await page.reload({ waitUntil: "domcontentloaded" })
  await page.getByText("Bots", { exact: true }).first().click()
  await button("QA visual").click()
  const root = page.locator('[data-chat-surface="bot"][data-chat-thread-id="' + a.threadId + '"]')
  const box = root.locator('[role="textbox"][contenteditable="true"]')
  await box.waitFor()
  await root.getByText("Image history fixture completed.", { exact: true }).first().waitFor()
  await drop(box, root)
  await image()
  await button("QA Room").click()
  const group = page.locator(".bot-group-composer")
  await group.getByRole("textbox").fill("GROUP DRAFT")
  await drop(group, group)
  await page.getByLabel("问答接收人").selectOption(b.id)
  await ask("QA_GROUP", /Row 1/)
  assert.equal(requests.at(-1).model, "qa-text")
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /view_attachment_image|data:image/)
  await button("结束附件问答").click()
  await button("附件问答").click()
  await page.getByLabel("问答接收人").selectOption(a.id)
  await image()
  await button("附件问答历史").click()
  await page.getByLabel("问答接收人").selectOption(b.id)
  await page.getByTestId("attachment-qa-record").first().click({ timeout: 9000 })
  assert.doesNotMatch(await section().innerText(), /QA_IMAGE/)
  await button("继续附件问答").click()
  await ask("QA_GROUP_REPEAT", /Row 1/, 1)
  await button("结束附件问答").click()
  console.log("Attachment QA desktop integration passed")
}
