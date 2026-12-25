// CMB_E2E_OUT must point at an isolated build. All requests stay on loopback.
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sharp from "sharp"
import { visualPdf } from "./document-attachment-fixtures.mjs"
import { pickFile, reply, withFormatSession } from "./format-session.mjs"

assert.ok(process.env.CMB_E2E_OUT)
const folder = await mkdtemp(join(tmpdir(), "pdf-skill-"))
const file = join(folder, "synthetic.pdf")
const question = "能看到这个pdf的内容"
const routes = ["ordinary", "project", "feature", "private", "group"]
try {
  await writeFile(file, visualPdf(17))
  for (const route of routes) {
    const room = route === "group"
    const bot = room || route === "private"
    const errors = []
    const finished = new Set()
    async function respond(body, response) {
      const message = body.messages.findLast(
        (m) => m.role === "user" && JSON.stringify(m.content).includes(question)
      )
      if (!message || !body.tools?.some(t => t.function.name === (bot ? "read_attachment_text" : "view_attachment_image")))
        return reply(body, response, room ? "(pass)" : "Fixture ready")
      if (!bot) assert.doesNotMatch(JSON.stringify(body.tools), /read_attachment_text/)
      const raw = JSON.stringify(message)
      assert.match(raw, /# PDF 附件核对/)
      assert.doesNotMatch(raw, /D3_HIDDEN|D3_PAGE_|## 按页核对/)
      const tools = body.messages.slice(body.messages.indexOf(message) + 1).filter(m => m.role === "tool")
      const images = Array.isArray(message.content)
        ? message.content.filter(b => b.type === "image_url") : []
      if (!tools.length) {
        assert.equal(images.length, 0)
        return reply(body, response, null, [
          bot ? { name: "read_attachment_text", args: { position: 1, op: "page", page: 0 } }
            : { name: "view_attachment_image", args: { position: 1, page: 0 } }
        ])
      }
      assert.match(tools[0].content, bot ? /D3_PAGE_17/ : /PDF 文件第 17 页/)
      assert.doesNotMatch(tools[0].content, /D3_HIDDEN|#doc-|"cite"/)
      if (bot && body.model !== "qa-text" && tools.length === 1)
        return reply(body, response, null, [
          { name: "view_attachment_image", args: { position: 1, page: 0 } }
        ])
      assert.equal(images.length, body.model === "qa-text" ? 0 : 1)
      if (images.length) {
        const bytes = Buffer.from(images[0].image_url.url.split(",")[1], "base64")
        const meta = await sharp(bytes).metadata()
        assert.equal(meta.format, "webp")
        assert.equal(meta.width, 1280)
        // A blue block occurs only on physical page 17, beyond the figure index.
        const [r, g, b] = await sharp(bytes)
          .extract({ left: 980, top: 426, width: 1, height: 1 }).removeAlpha().raw().toBuffer()
        assert.ok(b > 190 && r < 60 && g < 60, "missing page 17 pixel marker")
      }
      finished.add(body.model)
      reply(body, response, room ? "(pass)" : "CHECKED_OK")
    }
    const onError = e => errors.push(e)
    await withFormatSession({ route, respond, onError }, async ({ app, page, chat, editor, models }) => {
      await pickFile(app, chat, room, file)
      await chat.getByRole("button", { name: "移除附件 synthetic.pdf", exact: true }).waitFor()
      await editor.fill(question)
      if (route === "private")
        await chat.locator('button[type="submit"][aria-label="发送消息"]:enabled').waitFor()
      await editor.press("Enter")
      const confirm = page.getByRole("button", { name: "确认发送", exact: true }).first()
      const end = Date.now() + 30000
      while (!errors.length && finished.size < models.length && Date.now() < end) {
        if (await confirm.isVisible()) await confirm.click()
        await page.waitForTimeout(100)
      }
      if (errors.length) throw errors[0]
      assert.deepEqual(finished, new Set(models))
      console.log(route, [...finished])
    })
  }
} finally {
  await rm(folder, { recursive: true, force: true, maxRetries: 5 })
}
