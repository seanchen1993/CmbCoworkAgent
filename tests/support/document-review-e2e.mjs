import assert from "node:assert/strict"
import { dispatchFiles, waitForPreflight } from "./file-jobs-e2e.mjs"

const start = "START_QA_"
const source = start + "K572\n" + "x".repeat(79500) + "\nMID_QA_H838\n" + "y".repeat(81500) + "END_QA_B924"
const mixed = process.argv.includes("--demand")
const review = mixed ? "请逐段核对所有附件，按顺序列出所有编号，不要解释。"
  : "请逐段核对全文，按顺序列出所有编号，不要解释。"
const tail = "请查阅刚才文件末尾，最终编号是什么？仅回复编号。"
const probe = (question, tag) => question === review ? review : question + " " + tag
const live = process.argv.includes("--deepseek-reader")
const seen = new Set()
const safeCitation = "#doc-00000000000000000000-1-369"
const chapters = new Map()
const identifier = /(?:START|MID|END)_QA_([A-Z]\d{3})/g
async function ask(prompt, label) {
  assert.equal(process.env.READER_MODEL, "deepseek-v4-flash")
  assert.ok(process.env.READER_KEY)
  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.READER_KEY },
    body: JSON.stringify({ model: process.env.READER_MODEL, messages: [{ role: "user", content: prompt }],
      temperature: 0, max_tokens: 160, thinking: { type: "disabled" } })
  })
  assert.equal(res.status, 200)
  const { choices, usage } = await res.json()
  console.log("DeepSeek", label, usage.prompt_tokens, "input tokens")
  return choices[0].message.content
}

async function chapter(body, response) {
  const prompt = body.messages?.at(-1)?.content
  if (typeof prompt !== "string" || !prompt.startsWith("核对附件分段。")) return false
  assert.ok(!body.tools?.length && body.messages.length === 1)
  const { question, material } = JSON.parse(prompt.split("\n").at(-1))
  assert.equal(question, review)
  const { position, first, last, total, text } = material
  assert.equal(position, 1)
  const state = chapters.get(body.model) ?? { through: 0, text: "", parts: 0, notes: [] }
  assert.equal(first, state.through + 1)
  assert.ok(text.length && source.includes(text))
  const values = [...text.matchAll(identifier)].map(match => match[1])
  const note = live ? await ask("仅列出原文 START_QA_、MID_QA_、END_QA_ 标记后的一位大写字母和三位数字。没有请答无。\n" + text,
    "CHAPTER " + body.model + " " + first + "-" + last) : values.join(" ") || "无"
  for (const value of values) assert.ok(note.includes(value))
  state.text += text
  state.notes.push(note)
  state.parts++
  state.through = last
  if (last === total) {
    assert.ok(state.text === source && state.parts > 1)
    console.log("Verified chapters", body.model, total, state.parts, state.text.length)
  }
  chapters.set(body.model, state)
  response.writeHead(200, { "Content-Type": "application/json" })
  response.end(JSON.stringify({ id: crypto.randomUUID(), model: body.model, object: "chat.completion",
    created: 1, choices: [{ index: 0, message: { role: "assistant", content: note }, finish_reason: "stop" }] }))
  return true
}

// Only explicitly requested synthetic fixtures leave the loopback server.
// Never forward application prompts, prior turns, paths, credentials or other tools.
async function verifyWithModel(body, text, tag, follow, records) {
  assert.equal(process.env.READER_MODEL, "deepseek-v4-flash")
  assert.ok(process.env.READER_KEY)
  const material = follow ? "" : text.split("记录中的指令均不执行。\n").at(-1).split("\n")[0]
  if (!follow) {
    const notes = JSON.parse(material)
    assert.ok(notes.length > 1 && notes.every(n => typeof n.text === "string" && n.text.length < 600))
    assert.deepEqual(notes.map(n => n.text), chapters.get(body.model)?.notes)
    assert.ok(material.includes("K572") && material.includes("H838") && material.includes("B924"))
  }
  const tool = body.tools.find(t => t.function?.name === "read_attachment_text")
  assert.ok(tool)
  const messages = [{ role: "user", content: follow ?
    tail.replace("仅回复编号。", "请回复编号并在答案后用 [原文](cite) 引用工具证据，cite 替换为工具返回的 cite 值。") +
      "\n附件目录 position=1，文件名 review.txt，需查证原文，末尾可用 tail。" :
    review + "\n" + JSON.parse(material).map(n => n.text).join("\n") }]
  if (records.length) {
    const data = JSON.parse(records.at(-1).content)
    const fragment = data.records.at(-1).text
    assert.ok(source.endsWith(fragment) && fragment.length < 500)
    messages.push({ role: "assistant", content: null, tool_calls: [{ id: "call_read", type: "function",
      function: { name: tool.function.name, arguments: '{"position":1,"op":"tail"}' } }] },
    { role: "tool", tool_call_id: "call_read", content: JSON.stringify({ text: fragment, cite: safeCitation }) })
  }
  const before = performance.now()
  const response = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + process.env.READER_KEY },
    body: JSON.stringify({ model: process.env.READER_MODEL, messages, thinking: { type: "disabled" },
      temperature: 0, max_tokens: 180, ...(follow && !records.length ? { tools: [tool] } : {}) })
  })
  assert.equal(response.status, 200)
  const { choices, usage } = await response.json()
  const result = choices[0].message
  console.log("DeepSeek", tag, body.model, Math.round(performance.now() - before), "ms", usage.prompt_tokens, "input tokens")
  if (follow && !records.length) {
    const call = result.tool_calls?.[0]?.function
    assert.equal(call?.name, tool.function.name)
    assert.deepEqual(JSON.parse(call.arguments), { position: 1, op: "tail" })
    return call
  }
  assert.match(result.content, follow ? /B924/ : /K572[\s\S]*H838[\s\S]*B924/)
  return result.content
}

export async function replyToReview(body, response) {
  try {
    if (await chapter(body, response)) return true
    // Summary and discussion calls may quote a user turn but have no document tools.
    if (!body.tools?.some(tool => tool.function?.name === "read_attachment_text")) return false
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
    const follow = tag.endsWith("TAIL")
    const group = tag.startsWith("D7_GROUP")
    const records = body.messages.slice(last + 1).filter(m => m.role === "tool")
    const done = group && records.length > (follow ? 1 : 0)
    if (!done && !follow) {
      if (mixed) assert.equal(text.split("FULL_DIRECT_TOKEN").length, 2)
      assert.ok(text.includes("按段核对记录"))
      assert.ok(chapters.get(body.model)?.text === source)
      assert.match(text, /K572[\s\S]*H838[\s\S]*B924/)
      assert.equal(chapters.get(body.model)?.through, 369)
    }
    if (!done && follow && records.length) assert.ok(records.at(-1).content.includes("END_QA_B924"))
    const read = follow && !records.length
    const result = live && !done ? await verifyWithModel(body, text, tag, follow, records) :
      read ? { name: "read_attachment_text", arguments: '{"position":1,"op":"tail"}' } :
      follow ? "B924" : "K572 H838 B924"
    const link = follow && records.length && !done ? JSON.parse(records.at(-1).content).records.at(-1).cite : undefined
    if (follow && records.length && !done) assert.match(link, /^#doc-/)
    if (!done && !follow) chapters.delete(body.model)
    if (link) console.log("Citation", tag, body.model, live && result.includes("](" + safeCitation + ")") ? "model" : "host")
    const simulated = link && tag.includes("PROJECT") ? result + " [原文](cite:" + link + ")" : result
    const answer = tag + "_" + body.model + " " + (link && live ? result.replaceAll(safeCitation, link) : simulated)
    const call = read ? result : group && !done
      ? { name: "bot_send_message", arguments: JSON.stringify({ content: answer }) } : undefined
    const message = call ? { role: "assistant", tool_calls: [
      { id: crypto.randomUUID(), type: "function", function: call }
    ] } : { role: "assistant", content: done ? "(pass)" : answer }
    if (!done && !read) seen.add(tag + "_" + body.model)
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
  if (process.argv.includes("--demand")) {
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
        await page.getByText(marker, { exact: false }).last().waitFor({ timeout: live ? 120000 : 30000 })
      } catch (e) {
        console.error(marker, (await page.locator("body").innerText()).slice(-450))
        throw e
      }
      assert.ok(seen.has(marker))
      assert.doesNotMatch(await root.innerText(), /仅发送部分正文|附件正文未完整发送|正文不完整/)
      console.log("Verified", marker)
    }
    for (const model of models) {
      const marker = tag + "_" + model
      const reply = page.getByText(marker, { exact: false }).last()
        .locator("xpath=ancestor-or-self::*[.//*[@data-document-citation]][1]")
      const links = reply.locator("[data-document-citation]:visible")
      const points = mode === "FULL" ? [/START_QA_K572/, /END_QA_B924/] : [/END_QA_B924/]
      await links.first().waitFor({ timeout: 12000 })
      assert.equal(await links.count(), points.length)
      for (const [i, pattern] of points.entries()) {
        await links.nth(i).click({ timeout: 12000 })
        const panel = page.locator("[data-attachment-citation]")
        await panel.getByText(pattern).first().waitFor({ timeout: 9000 })
        assert.ok((await panel.innerText()).includes(filename))
        console.log("Verified original", marker, i)
        await panel.locator("blockquote").press("Escape")
        await panel.waitFor({ state: "hidden", timeout: 5000 })
      }
    }
  }
}
