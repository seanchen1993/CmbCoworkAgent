import assert from "node:assert/strict"
import { dispatchFiles, waitForPreflight } from "./file-jobs-e2e.mjs"

const start = "START_QA_"
const source = start + "K572\n" + "x".repeat(79500) + "\nMID_QA_H838\n" + "y".repeat(81500) + "END_QA_B924"
const mixed = process.argv.includes("--demand") || process.argv.includes("--bot-demand")
const review = mixed ? "请逐段核对所有附件，按顺序列出所有编号，不要解释。"
  : "请逐段核对全文，按顺序列出所有编号，不要解释。"
const tail = "请查阅刚才文件末尾，最终编号是什么？仅回复编号。"
const probe = (question, tag) => question === review ? review : question + " " + tag
const seen = new Set()
export async function replyToReview(body, response) {
  try {
    assert.ok(!String(body.messages?.at(-1)?.content).startsWith("核对附件分段。"))
    // Summary and discussion calls may quote a user turn but have no document tools.
    const hasReader = body.tools?.some(tool => tool.function?.name === "read_attachment_text")
    const last = body.messages.findLastIndex(m => m.role === "user" && !String(m.content).startsWith("<bot_reply_reminder>"))
    if (last < 0) return false
    const content = body.messages[last].content
    const text = typeof content === "string" ? content : content.map(item => item.text ?? "").join("")
    // Group reference data may quote old probes, including the other bot's
    // answer. Match the current user's request only and leave D6 traffic alone.
    const current = text.slice(Math.max(0, text.lastIndexOf("User request for group ")))
    const surface = current.includes(review) && text.match(/probe-(ordinary|project|private|group)\.txt/)?.[1]
    const tag = surface ? "D7_" + surface.toUpperCase() + "FULL" : current.match(/D[67]_[A-Z]+/g)?.at(-1)
    if (!tag?.startsWith("D7_") || !current.includes(probe(tag.endsWith("TAIL") ? tail : review, tag))) return false
    if (!text.includes("附件目录")) return false
    assert.ok(!hasReader)
    assert.doesNotMatch(text, /按段核对记录|END_QA_B924|op=review/)
    const group = tag.startsWith("D7_GROUP")
    const done = group && body.messages.slice(last + 1).some(m => m.role === "tool")
    const result = "NO_AUTO_READ"
    const answer = tag + "_" + body.model + " " + result
    const call = group && !done
      ? { name: "bot_send_message", arguments: JSON.stringify({ content: answer }) } : undefined
    const message = call ? { role: "assistant", tool_calls: [
      { id: crypto.randomUUID(), type: "function", function: call }
    ] } : { role: "assistant", content: done ? "(pass)" : answer }
    if (!done) seen.add(tag + "_" + body.model)
    const base = { id: crypto.randomUUID(), model: body.model, created: 1 }
    const finish = call ? "tool_calls" : "stop"
    if (body.stream) {
      response.writeHead(200, { "Content-Type": "text/event-stream" })
      if (call) message.tool_calls[0].index = 0
      for (const [delta, reason] of [[message, null], [{}, finish]]) response.write("data: " +
        JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }] }) + "\n\n")
      response.end("data: [DONE]\n\n")
    } else {
      response.writeHead(200, { "Content-Type": "application/json" })
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }] }))
    }
    return true
  } catch (error) {
    console.error("Review fixture", String(error.message).slice(0, 220), error.stack?.split("\n").find(line => line.includes(".mjs:")))
    response.writeHead(400).end()
    return true
  }
}

export async function verifyLongReview(page, root, editor, surface) {
  const filename = "probe-" + surface.toLowerCase() + ".txt"
  await dispatchFiles(page, surface === "GROUP" ? root : editor, [[filename, source],
    ...(mixed ? [["tiny.txt", "FULL_DIRECT_TOKEN"]] : [])])
  if (mixed) await root.getByRole("button", { name: "移除附件 tiny.txt" }).waitFor()
  await root.getByRole("button", { name: "移除附件 " + filename }).waitFor()
  if (mixed) {
    await root.getByRole("button", { name: "预览文档 " + filename, exact: true }).waitFor()
  } else await waitForPreflight(root)
  assert.doesNotMatch(await root.innerText(), /仅发送部分正文|部分正文不会随消息发送/)
  const models = surface === "GROUP" ? ["qa-text", "image-history"] :
    [surface === "ORDINARY" ? "qa-text" : "image-history"]
  for (const [mode, question] of [["FULL", review], ["TAIL", tail]]) {
    const tag = "D7_" + surface + mode
    await editor.click()
    if (mode === "TAIL" && surface === "PRIVATE") {
      await page.keyboard.insertText(probe(question, tag))
      await root.getByRole("button", { name: "发送消息", exact: true }).click({ trial: true, timeout: 12000 })
      await editor.press("Enter")
    } else {
      await editor.fill(probe(question, tag))
      await editor.press("Enter")
    }
    for (const model of models) {
      const marker = tag + "_" + model
      try {
        await page.getByText(marker, { exact: false }).last().waitFor({ timeout: 30000 })
      } catch (e) {
        console.error(marker, (await page.locator("body").innerText()).slice(-450))
        throw e
      }
      assert.ok(seen.has(marker))
      assert.doesNotMatch(await root.innerText(), /仅发送部分正文|附件正文未完整发送|正文不完整/)
      console.log("Verified", marker)
    }
    assert.equal(await page.locator('[data-document-citation], a[href^="#doc-"]').count(), 0)
    assert.doesNotMatch(await root.innerText(), /查看原文|查看附件 \d+ 原文/)
  }
}
