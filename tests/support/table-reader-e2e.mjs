/**
 * Set CMB_E2E_OUT to a test build and QA_EXCEL to the single authorized workbook.
 * node tests/support/table-reader-e2e.mjs [private group] [--live] [--multi]
 * --multi uses only a generated workbook, no QA_EXCEL needed.
 * Loopback only by default. --live needs READER_KEY in this Node process only.
 * The remote model chooses the operation. Only a static question, the reader tool
 * schema, its validated call and verified counts can cross the loopback boundary.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import XLSX from "xlsx"
import { basename, resolve } from "node:path"
import { pickFile, reply, withFormatSession } from "./format-session.mjs"

const live = process.argv.includes("--live")
const key = live ? process.env.READER_KEY : undefined
delete process.env.READER_KEY
// Structured table operations are Bot-only. Desktop exercises Python in session-attachments-e2e.mjs.
const routes = ["private", "group"]
const multi = process.argv.includes("--multi")
const selected = process.argv.slice(2).filter((arg) => arg !== "--live" && arg !== "--multi")
const name = "read_attachment_text"
const questions = multi
  ? [
      {
        text: "附件 1 第 2 张可见表，用 sheetNumber，统计第 2 到 144 行 A 列非空的记录数。",
        sheetNumber: 2,
        columns: ["A"],
        count: 82
      },
      {
        text: "继续核对刚才的附件 1，用 sheet 指定表名“末页”，统计第 2 到 144 行 B 列非空的记录数。",
        sheet: "末页",
        columns: ["B"],
        count: 47
      },
      {
        text: "继续核对刚才的附件 1，第 3 张可见表，用 sheetNumber，统计第 2 到 144 行 A 列非空的记录数。",
        sheetNumber: 3,
        columns: ["A"],
        count: 63
      }
    ]
  : [
      {
        text: "附件 1 只有一个可见工作表。统计第 2 到 144 行 A 列非空的记录数。",
        columns: ["A"],
        count: 143
      },
      {
        text: "继续核对刚才的附件 1，统计唯一可见工作表第 2 到 144 行 B 列非空且不等于错误值 #NAME? 的记录数。",
        columns: ["B"],
        count: 142,
        filters: [{ column: "B", op: "ne", value: "#NAME?" }]
      },
      {
        text: "继续对刚才的附件 1 做筛选。唯一可见工作表第 2 到 144 行中，选取 A 和 B 两列，筛选 A 非空且 B 等于错误值 #NAME? 的记录，有多少条？",
        columns: ["A", "B"],
        count: 1,
        filters: [
          { column: "A", op: "notEmpty" },
          { column: "B", op: "eq", value: "#NAME?" }
        ]
      }
    ]
const instruction =
  "请用一次本地汇总，仅选择指定列，开启 summaryOnly" +
  (multi ? "" : "，省略工作表名") +
  "。只回答一个整数。"

// This tool definition is static in inline-documents.ts. Pass that exact schema
// and description, never the application prompt, directory or other tools.
function toolSchema(body) {
  const { description, parameters } = body.tools.find(
    (tool) => tool.function?.name === name
  ).function
  assert.ok(description.includes("summaryOnly"))
  assert.ok(parameters.properties.op.enum.includes("table"))
  const fields = parameters.properties.table.properties
  for (const field of ["columns", "startRow", "endRow", "filters", "summaryOnly"])
    assert.ok(fields[field])
  return { type: "function", function: { name, description, parameters } }
}

async function ask(question, tool, call, counts) {
  const messages = [{ role: "user", content: question.text + instruction }]
  if (call) {
    messages.push(
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: call.id,
            type: "function",
            function: { name, arguments: JSON.stringify(call.args) }
          }
        ]
      },
      { role: "tool", tool_call_id: call.id, content: JSON.stringify(counts) }
    )
  }
  const res = await fetch("https://api.deepseek.com/chat/completions", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60000),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({
      model: "deepseek-v4-flash",
      messages,
      temperature: 0,
      max_tokens: 384,
      thinking: { type: "disabled" },
      ...(!call && { tools: [tool] })
    })
  })
  if (!res.ok) {
    console.error("DeepSeek HTTP", res.status)
    throw new Error()
  }
  return (await res.json()).choices[0].message
}

async function choose(question, tool) {
  const { columns, filters } = question
  const table = {
    ...(question.sheet && { sheet: question.sheet }),
    ...(question.sheetNumber && { sheetNumber: question.sheetNumber }),
    startRow: 2,
    endRow: 144,
    columns,
    summaryOnly: true,
    ...(filters && { filters })
  }
  const expected = { position: 1, op: "table", table }
  let args = expected
  if (live) {
    const message = await ask(question, tool)
    assert.equal(message.tool_calls?.length, 1)
    const fn = message.tool_calls[0].function
    assert.equal(fn.name, name)
    args = JSON.parse(fn.arguments)
    // Permit equivalent ordering and optional non-empty filters on a single column.
    const normalized = structuredClone(args)
    normalized.table.columns.sort()
    if (!multi && normalized.table.sheetNumber === 1) delete normalized.table.sheetNumber
    const { filters: conditions = [] } = normalized.table
    assert.ok(Array.isArray(conditions))
    if (columns.length === 1) {
      const i = conditions.findIndex((f) => f.column === columns[0] && f.op === "notEmpty")
      if (i >= 0) {
        assert.deepEqual(conditions[i], { column: columns[0], op: "notEmpty" })
        conditions.splice(i, 1)
      }
      if (!conditions.length) delete normalized.table.filters
    } else conditions.sort((a, b) => a.column.localeCompare(b.column))
    assert.deepEqual(normalized, expected)
  }
  return { id: randomUUID(), name, args }
}

async function summarize(question, call, record) {
  assert.equal(record.tool_call_id, call.id)
  const result = JSON.parse(record.content)
  assert.ok(!("rows" in result) && result.end === true)
  const { matchedRows, columns } = result.summary
  const nonEmpty = Object.fromEntries(
    question.columns.map((column) => [column, columns[column].nonEmpty])
  )
  assert.equal(matchedRows, question.count)
  for (const count of Object.values(nonEmpty)) assert.equal(count, matchedRows)
  const answer = live
    ? (await ask(question, undefined, call, { matchedRows, nonEmpty })).content.trim()
    : String(matchedRows)
  assert.equal(answer, String(matchedRows))
  return answer
}

async function run(route, file) {
  const room = route === "group"
  let turn, failure
  const onError = () => {
    failure = true
  }
  async function respond(body, response) {
    const state = turn?.recipients.get(body.model)
    const last = body.messages.findLastIndex(
      (m) => m.role === "user" && !String(m.content).startsWith("<bot_reply_reminder>")
    )
    if (
      !state ||
      state.done ||
      failure ||
      last < 0 ||
      !body.tools?.some((t) => t.function?.name === name) ||
      !JSON.stringify(body.messages[last].content).includes(turn.prompt)
    ) {
      return reply(body, response, room ? "(pass)" : "Fixture ready")
    }
    const records = body.messages.slice(last + 1).filter((m) => m.role === "tool")
    if (!state.call) {
      assert.equal(records.length, 0)
      state.stage = "schema"
      const tool = toolSchema(body)
      state.stage = "choose"
      state.call = await choose(turn.question, tool)
      state.stage = "read"
      return reply(body, response, null, [state.call])
    }
    assert.equal(records.length, 1)
    state.stage = "verify"
    const answer = await summarize(turn.question, state.call, records[0])
    const content = state.marker + " " + answer
    state.done = true
    state.stage = "render"
    return room
      ? reply(body, response, null, [{ name: "bot_send_message", args: { content } }])
      : reply(body, response, content)
  }
  try {
    await withFormatSession(
      { route, respond, onError },
      async ({ app, page, chat, editor, models }) => {
        assert.ok(await app.evaluate(() => !process.env.READER_KEY && !process.env.QA_EXCEL))
        await pickFile(app, chat, room, file)
        const card = chat.getByRole("button", { name: "移除附件 " + basename(file), exact: true })
        await card.waitFor()
        for (const [index, question] of questions.entries()) {
          if (index) await card.waitFor({ state: "detached" })
          const tag = randomUUID().replaceAll("-", "")
          const recipients = new Map(
            models.map((model) => [model, { marker: "RESULT" + tag + model, stage: "request" }])
          )
          turn = { question, recipients, prompt: tag + " " + question.text + instruction }
          await editor.fill(turn.prompt)
          if (route === "private")
            await chat.locator('button[type="submit"][aria-label="发送消息"]:enabled').waitFor()
          await editor.press("Enter")
          const confirm = page.getByRole("button", { name: "确认发送", exact: true }).first()
          const deadline = Date.now() + (live ? 180000 : 30000)
          while (![...recipients.values()].every((s) => s.done)) {
            assert.ok(!failure && Date.now() < deadline)
            if (await confirm.isVisible()) await confirm.click()
            await page.waitForTimeout(100)
          }
          for (const state of recipients.values()) {
            await page
              .getByText(state.marker + " " + question.count, { exact: false })
              .last()
              .waitFor()
          }
          assert.ok(!failure)
          console.log(route, live ? "DeepSeek" : "mock", {
            turn: index + 1,
            recipients: recipients.size,
            count: question.count
          })
        }
      }
    )
    assert.ok(!failure)
  } catch {
    // Never print Playwright traces, paths, assertions, model messages or source data.
    console.error(
      "Table QA failed",
      route,
      turn ? [...turn.recipients.values()].map((s) => s.stage) : "setup"
    )
    process.exitCode = 1
  }
}

assert.ok(process.env.CMB_E2E_OUT, "Set CMB_E2E_OUT to a test build")
assert.ok(multi || /\.xlsx$/i.test(process.env.QA_EXCEL), "Set QA_EXCEL to the authorized workbook")
assert.ok(!live || key, "--live requires READER_KEY")
assert.ok(
  selected.every((route) => routes.includes(route)),
  "Unknown route"
)
const dir = multi ? await mkdtemp(resolve(tmpdir(), "qa-tabs-")) : undefined
try {
  const file = dir ? resolve(dir, "multi.xlsx") : resolve(process.env.QA_EXCEL)
  if (multi) {
    const book = XLSX.utils.book_new()
    for (const [name, size] of [
      ["首张", 1],
      ["隐藏", 22],
      ["分区二", 82],
      ["末页", 63]
    ]) {
      const rows = Array.from({ length: size }, (_, i) => [i + 1, i < 47 ? "ok" : ""])
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["id", "value"], ...rows]), name)
    }
    XLSX.utils.book_set_sheet_visibility(book, 1, 1)
    XLSX.writeFile(book, file)
  }
  for (const route of selected.length ? new Set(selected) : routes) {
    await run(route, file)
    if (process.exitCode) break
  }
} finally {
  if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 3 })
}
