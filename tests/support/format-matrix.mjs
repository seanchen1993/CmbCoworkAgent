/**
 * 1. On an isolated Windows desktop, run tests/support/format-native.ps1 TEMP_DIR.
 * 2. python tests/support/format-fixtures.py TEMP_DIR
 * 3. Set CMB_E2E_OUT to a test build and run
 *    node tests/support/format-matrix.mjs TEMP_DIR ordinary [optional filename regex]
 * Repeat with project, feature, private, group. Prefix each with direct- to disable tools. Reports remain in TEMP_DIR.
 * No credentials, remote models or persistent profiles.
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import sharp from "sharp"
import { croppedWord } from "./document-attachment-fixtures.mjs"
import { pickFile, reply, withFormatSession } from "./format-session.mjs"

const [directory, mode, pattern = ""] = process.argv.slice(2)
const route = mode.replace(/^direct-/, "")
assert.ok(["ordinary", "project", "feature", "private", "group", "direct"].includes(route))
assert.ok(process.env.CMB_E2E_OUT, "Set CMB_E2E_OUT to a test build")
const fixtures = JSON.parse(await readFile(join(directory, "expected.json"), "utf8"))
const emfCase = "cropped-text.docx"
const rank = (name) =>
  name === ".env"
    ? 3
    : /^(long\.|many|GBK|charts|word\.doc|slides\.ppt|native)/.test(name)
      ? 0
      : /^data\./.test(name)
        ? 2
        : 1
const files = Object.keys(fixtures)
  .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, "en"))
  .filter((name) => new RegExp(pattern).test(name))
assert.ok(files.length)
const folder = await mkdtemp(join(directory, mode + "-"))
console.log("Results", folder)
const room = route === "group"
const direct = mode === "direct" || mode.startsWith("direct-")
let app, page, chat, editor, models, current

// Keep only exact synthetic check values and record numbers, never arbitrary prompt text.
function checks(raw, keys) {
  return Object.values(keys)
    .filter((key) => raw.includes(key))
    .map((key) => {
      const before = raw.slice(Math.max(0, raw.indexOf(key) - 45), raw.indexOf(key))
      return [before.match(/REC_\d{3}\s*$/)?.[0], key].filter(Boolean).join("")
    })
}
async function respond(body, response) {
  const turn = current
  const at = turn
    ? body.messages.findLastIndex(
        (m) => m.role === "user" && JSON.stringify(m.content).includes(turn.tag)
      )
    : -1
  const latest = body.messages.findLast(
    (m) => m.role === "user" && !String(m.content).startsWith("<bot_reply_reminder>")
  )
  let calls = []
  let content = room ? "(pass)" : "Fixture ready"
  if (at >= 0 && turn.results[body.model] && !turn.results[body.model].done) {
    const result = turn.results[body.model]
    const available = (name) => !!body.tools?.some((t) => t.function.name === name)
    const text = available("read_attachment_text")
    if (!room && route !== "private") assert.equal(text, false)
    const image = available("view_attachment_image")
    const request = body.messages.slice(at).filter((m) => ["user", "tool"].includes(m.role))
    const raw = JSON.stringify(request)
    if (process.env.VERIFY_ATTACHMENT_SKILLS === "1") {
      const skills = [
        [/\.(?:xlsx|xlsb|xlsm|xls|csv|tsv)$/i, "Excel 和 CSV"],
        [/\.(?:docx|docm|doc|rtf)$/i, "Word"],
        [/\.pdf$/i, "PDF"],
        [/\.pp[ts][xm]?$/i, "PPT"]
      ]
      for (const [pattern, label] of skills) {
        const count = raw.split("# " + label + " 附件核对").length - 1
        assert.equal(count, (text || raw.includes("附件目录（文件内容")) && pattern.test(turn.name) && !direct &&
          (!turn.follow || request.some(m => m.role === "tool")) ? 1 : 0,
          [route, turn.name, body.model, label, "guide count", count].join(" "))
      }
    }
    const snippets = checks(raw, turn.keys)
    const urls = request.flatMap((m) =>
      Array.isArray(m.content)
        ? m.content.filter((p) => p.type === "image_url").map((p) => p.image_url.url)
        : []
    )
    const colors = []
    for (const url of urls) {
      assert.match(url, /^data:image\//)
      const { channels } = await sharp(Buffer.from(url.split(",")[1], "base64")).stats()
      colors.push(channels.slice(0, 3).map((c) => Math.round(c.mean)))
    }
    const searched = raw.includes("仅提供本地检索")
    const leak =
      /MATRIX_HIDDEN_VALUE|MATRIX_SCRIPT_SECRET/.test(raw) ||
      (turn.name === emfCase && raw.includes("PRIVATE"))
    result.http.push({
      text,
      image,
      snippets,
      colors,
      leak,
      searched,
      named: raw.includes(turn.name)
    })
    if (turn.hold) await turn.hold.promise
    if (result.http.length === 1) {
      if (turn.figure && image)
        calls = [{ name: "view_attachment_image", args: { figureId: turn.figure } }]
      else if (
        text &&
        !turn.figure &&
        !turn.info &&
        snippets.length < 3 &&
        !/^sample\./.test(turn.name)
      ) {
        calls = (turn.follow ? ["TAIL_"] : ["HEAD_", "MID_"]).map((query) => ({
          name: "read_attachment_text",
          args: { op: "search", query }
        }))
      }
    }
    if (!calls.length) {
      result.done = true
      content = room ? "(pass)" : turn.reply
    }
  } else if (turn && JSON.stringify(latest)?.includes(turn.tag) && !room) {
    content = turn.reply
  }
  reply(
    body,
    response,
    content,
    calls.map(({ name, args }) => ({
      name,
      args: { position: 1, ...args }
    }))
  )
}

async function checkSentSheet(turn, stage) {
  const card = page.locator('button[data-file-card][aria-label^="预览文档 sheets.xlsx"]').last()
  await card.click({ timeout: 4000 })
  const panel = page.locator("[data-sent-document]")
  await panel.getByText(turn.keys.head, { exact: false }).first().waitFor({ timeout: 5000 })
  const tabs = panel.getByRole("tab")
  assert.equal(await tabs.count(), 3)
  await tabs.last().click()
  await panel.getByText(turn.keys.tail, { exact: false }).first().waitFor({ timeout: 3000 })
  assert.doesNotMatch(await panel.innerText(), /重新添加|找不到原文件|MATRIX_HIDDEN_VALUE/)
  await page.screenshot({ path: join(folder, stage + ".png") })
  await panel.press("Escape")
  await panel.waitFor({ state: "hidden", timeout: 3000 })
  results[turn.name][stage] = true
}

async function submit(name, info, follow, figure) {
  const tag = "CHECK" + randomUUID().replaceAll("-", "")
  const turn = (current = {
    tag,
    reply: "OK" + tag.slice(5),
    name,
    info,
    follow,
    figure,
    keys: fixtures[name],
    results: Object.fromEntries(models.map((model) => [model, { done: false, http: [] }]))
  })
  const verifyPreview = name === "sheets.xlsx" && !follow && !direct
  if (verifyPreview) turn.hold = Promise.withResolvers()
  const prompt = figure
    ? "查看文档第 " + figure + " 张图片"
    : follow
      ? "查 TAIL_ 结尾"
      : direct
        ? "查找所有 HEAD_、MID_ 和 TAIL_ 对应的值和记录编号"
        : "查 HEAD_ 和 MID_"
  await editor.fill(tag + " " + prompt)
  if (direct)
    await page
      .getByText("正文超出当前可用额度", { exact: false })
      .first()
      .waitFor({ state: "hidden", timeout: 2500 })
  if (route === "private") {
    if (!direct)
      await chat.locator('button[type="submit"][aria-label="发送消息"]:enabled').waitFor()
    await page.waitForTimeout(150)
  }
  await editor.press("Enter")
  const confirm = page.getByRole("button", { name: "确认发送", exact: true }).first()
  const deadline = Date.now() + 18000
  while (Object.values(turn.results).some((r) => !r.done)) {
    if (await confirm.isVisible()) await confirm.click()
    // Hold the loopback response so a green result cannot come from a fast reply.
    if (turn.hold && turn.results["image-history"].http.length) {
      try {
        await checkSentSheet(turn, "beforeReply")
        assert.equal(turn.results["image-history"].done, false)
      } finally {
        turn.hold.resolve()
        delete turn.hold
      }
    }
    const status = direct ? await page.locator("body").innerText() : ""
    const stale = "附件选区与原始版本不一致"
    const budget = "正文超出当前可用额度"
    const reason = [
      stale,
      budget,
      "只有图片，没有可发送的正文",
      "无法读取正文",
      "无法完整发送正文",
      "没有可发送的正文",
      "正文较长，请在问题中指定关键词或页码"
    ].find((label) => status.includes(label))
    if (reason && (reason === stale || reason === budget || status.includes("「" + name + "」"))) {
      results[name].blockReason = reason
      assert.ok(models.every((id) => turn.results[id].http.length === 0))
      const dismiss = page.getByRole("button", { name: "Dismiss error" }).first()
      if (await dismiss.isVisible()) await dismiss.click()
      await chat.getByRole("button", { name: "移除附件 " + name, exact: true }).click()
      await editor.fill("")
      await chat.locator("[data-draft-attachment]").waitFor({ state: "detached" })
      current = undefined
      return reason === stale ? "invalid-selection" : null
    }
    if (Date.now() > deadline) {
      throw new Error("Timeout " + JSON.stringify(turn.results))
    }
    await page.waitForTimeout(70)
  }
  if (!room) await chat.getByText(turn.reply, { exact: true }).first().waitFor({ timeout: 6000 })
  await page.waitForTimeout(room ? 240 : route === "private" ? 440 : 70)
  if (verifyPreview) {
    assert.equal(results[name].beforeReply, true)
    await checkSentSheet(turn, "afterReply")
  }
  current = undefined
  return turn.results
}

async function run(name, row) {
  assert.equal(basename(name), name)
  if (name === emfCase)
    await writeFile(join(folder, name), croppedWord(Object.values(fixtures[name])))
  const start = await pickFile(
    app,
    chat,
    room,
    name === emfCase ? join(folder, name) : resolve(directory, "files", name)
  )
  const card = chat.locator("[data-draft-attachment]").first()
  if (name === ".env") {
    for (let i = 0; i < 60 && !(await card.count()); i++) {
      if (/受保护|敏感文件/.test(await page.locator("body").innerText())) {
        row.protected = true
        return
      }
      await page.waitForTimeout(75)
    }
  }
  await card
    .getByRole("button", { name: "移除附件 " + name, exact: true })
    .waitFor({ timeout: 10000 })
  row.cardMs = Date.now() - start
  const preview = card.locator("[data-file-card]")
  const info = !!(await card.locator('[aria-label^="查看文件信息 "]').count())
  row.info = info
  if (await preview.count()) {
    await preview.click()
    const panel = page.locator("[data-attachment-preview]")
    await panel.waitFor()
    if (name === emfCase) {
      await panel
        .getByText(fixtures[name].tail, { exact: false })
        .last()
        .waitFor({ timeout: 15000 })
      assert.doesNotMatch(await panel.innerText(), /MATRIX_HIDDEN_VALUE|PRIVATE/)
    }
    for (let i = 0; i < 30; i++) {
      const data = await panel.innerText()
      const media = await panel.locator("img,object,canvas").count()
      const snippets = checks(data, fixtures[name])
      row.preview = { media, snippets, info: data.includes("暂不支持预览") }
      if (/^GBK\./.test(name)) row.preview.chinese = data.includes("数据核对")
      if (snippets.length || media || /暂不支持预览|失败|重新添加|无法/.test(data)) break
      await page.waitForTimeout(65)
    }
    await panel.press("Escape")
    await panel.waitFor({ state: "hidden", timeout: 3000 })
  } else {
    await card.locator("img").first().waitFor({ timeout: 1500 })
    row.image = true
  }
  row.previewMs = Date.now() - start - row.cardMs
  const onlyImages = ["images.pptx", "scanned.pdf"].includes(name)
  row.first = await submit(name, info, false, onlyImages ? 1 : 0)
  if (name === emfCase) {
    assert.deepEqual(row.preview.snippets, Object.values(fixtures[name]))
    assert.ok(row.first && row.first !== "invalid-selection")
  }
  if (!row.first || row.first === "invalid-selection") {
    row.blocked = true
    return
  }
  const requests = row.first["image-history"].http
  if (requests.length > 1) row.follow = await submit(name, info, true, onlyImages ? 3 : 0)
  if (name === emfCase && direct) {
    for (const id of models) {
      const http = row.first[id].http
      assert.equal(http.length, 1)
      assert.deepEqual(http[0].snippets, [])
      assert.ok(!http[0].leak && !http[0].colors.length)
    }
  }
  if (name === emfCase && !direct && !room && route !== "private") {
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0].snippets, [])
    assert.ok(!requests[0].leak && !requests[0].colors.length)
  }
  if (name === emfCase && !direct && (room || route === "private")) {
    for (const id of models) {
      for (const turn of [row.first, row.follow]) {
        const http = turn[id].http
        assert.equal(http.length, 2)
        assert.deepEqual(http[0].snippets, [])
        assert.ok(http.every((request) => !request.leak && !request.colors.length))
        const keys = fixtures[name]
        for (const key of turn === row.first ? [keys.head, keys.mid] : [keys.tail])
          assert.ok(http[1].snippets.includes(key), "Missing Word text from a cropped drawing")
      }
    }
  }
  if (name === "many.pptx" && !direct) row.forty = await submit(name, info, true, 40)
  row.totalMs = Date.now() - start
}

const results = {}
await withFormatSession({ route, direct, respond, onError: console.error }, async (session) => {
  ;({ app, page, chat, editor, models } = session)
  for (const name of files) {
    const row = (results[name] = {})
    try {
      await run(name, row)
    } catch (e) {
      current?.hold?.resolve()
      row.error = String(e).slice(0, 400)
      await page.screenshot({ path: join(folder, name + ".png") }).catch(() => {})
      process.exitCode = 1
    }
    console.log(name, JSON.stringify(row))
    await writeFile(join(folder, "results.json"), JSON.stringify(results, null, 2))
    if (row.error) break
  }
})
