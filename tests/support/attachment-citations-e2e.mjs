// Set CMB_E2E_OUT to an isolated build. Synthetic PDF, loopback model only.
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { visualPdf } from "./document-attachment-fixtures.mjs"
import { pickFile, reply, withFormatSession } from "./format-session.mjs"

assert.ok(process.env.CMB_E2E_OUT)
const folder = await mkdtemp(join(tmpdir(), "citation-"))
const file = join(folder, "example.pdf")
const question = "CITATION_PROBE 请核对末页"
try {
  await writeFile(file, visualPdf(3))
  for (const route of ["ordinary", "project", "feature", "private", "group"]) {
    const room = route === "group"
    const bot = room || route === "private"
    const errors = []
    const done = new Set()
    async function respond(body, response) {
      const last = body.messages.findLastIndex(m => m.role === "user" &&
        JSON.stringify(m.content).includes(question))
      if (last < 0 || done.has(body.model) || !body.tools?.some(t => t.function.name === (bot ? "read_attachment_text" : "view_attachment_image")))
        return reply(body, response, room ? "(pass)" : "Fixture ready")
      if (!bot) assert.doesNotMatch(JSON.stringify(body.tools), /read_attachment_text/)
      const request = JSON.stringify(body.messages[last].content)
      assert.doesNotMatch(request, /\[原文\]\(cite\)/)
      assert.doesNotMatch(request, /附件出处|#doc-/)
      const record = body.messages.slice(last + 1).find(m => m.role === "tool")
      if (!record) return reply(body, response, null, [
        bot ? { name: "read_attachment_text", args: { position: 1, op: "page", page: 0 } }
            : { name: "view_attachment_image", args: { position: 1, page: 0 } }
      ])
      assert.match(record.content, bot ? /D3_PAGE_3/ : /PDF 文件第 3 页/)
      assert.doesNotMatch(record.content, /"cite"|#doc-/)
      done.add(body.model)
      // Reproduce the literal placeholder, including inside a list, plus a legitimate link.
      const content = "验证结果[原文](cite)。\n\n- 末页已核对[原文](cite)。\n- [官网](https://example.org/cite)"
      return room
        ? reply(body, response, null, [{ name: "bot_send_message", args: { content } }])
        : reply(body, response, content)
    }
    await withFormatSession({ route, respond, onError: error => errors.push(error) },
      async ({ app, page, chat, editor, models }) => {
        await pickFile(app, chat, room, file)
        await chat.getByRole("button", { name: "移除附件 example.pdf", exact: true }).waitFor()
        await editor.fill(question)
        if (route === "private")
          await chat.locator('button[type="submit"][aria-label="发送消息"]:enabled').waitFor()
        await editor.press("Enter")
        const confirm = page.getByRole("button", { name: "确认发送", exact: true }).first()
        const deadline = Date.now() + 30000
        while (done.size < models.length && !errors.length && Date.now() < deadline) {
          if (await confirm.isVisible()) await confirm.click()
          await page.waitForTimeout(100)
        }
        if (errors.length) throw errors[0]
        assert.deepEqual(done, new Set(models))
        const sites = page.locator('a[href="https://example.org/cite"]:visible')
        await sites.nth(models.length - 1).waitFor()
        assert.equal(await page.locator('[data-document-citation], a[href^="#doc-"]').count(), 0)
        assert.equal(await page.locator('a[href="cite"]').count(), 0)
        assert.equal(await page.locator('a[href="https://example.org/cite"]:visible').count(), models.length)
        assert.doesNotMatch(await page.locator("body").innerText(), /验证结果原文|已核对原文/)
        assert.doesNotMatch(await page.locator("body").innerText(), /查看原文|查看附件 \d+ 原文/)
        console.log(route, "verified", models.length)
      })
  }
} finally {
  await rm(folder, { recursive: true, force: true, maxRetries: 5 })
}
