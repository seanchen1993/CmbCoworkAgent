// Run against an isolated Electron dev build with a verified local runtime.
// After npm run dev has prepared B/C, in a separate checkout run:
// npx electron-vite build --config electron.file-flow.config.mjs --outDir out3
// Set CMB_E2E_OUT to the absolute out3 directory. Run:
// node tests/support/file-program-flow.mjs [--yolo]
// Optional CMB_E2E_DOCX supplies an existing local DOCX for mixed reader/Python verification.
// TLS is scoped to this fixture. Local model responses only. The optional source is read-only.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { tmpdir } from "node:os"
import { withFormatSession, reply, pickFile } from "./format-session.mjs"
assert.ok(process.env.CMB_E2E_OUT)
const dir = await mkdtemp(join(tmpdir(), "local-file-flow-"))
try {
  const caPath = join(dir, "local.pem"),
    privatePath = join(dir, "private.pem")
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      privatePath,
      "-out",
      caPath,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1"
    ],
    { stdio: "ignore" }
  )
  const tls = { caPath, cert: await readFile(caPath), key: await readFile(privatePath) }
  const word = process.env.CMB_E2E_DOCX
  const file = word || join(dir, "fixture.csv"),
    dest = join(dir, "saved.json")
  if (!word) await writeFile(file, "amount\n4\n7\n")
  const guide = word ? "Word 附件核对" : "Excel 和 CSV 附件核对"
  let report
  const tag = word ? "FLOW_WORD 核对 Word XML 与媒体数量并导出 JSON" : "FLOW_11 合计并导出 JSON"
  const errors = []
  const yolo = process.argv.includes("--yolo")
  let sent = 0,
    step = 0,
    finished = false,
    approved = false
  async function respond(body, res) {
    const system = body.messages[0].content
    if (typeof system === "string" && system.startsWith("你在独立的文件处理会话中")) {
      assert.ok(system.includes(guide))
      const summary = JSON.parse(system.split("\n").at(-1))
      const i = step++
      console.log("private", i, summary.C)
      if (i === 0) {
        assert.equal(summary.C, "bundled")
        return reply(body, res, null, [
          { name: "load_workspace_dependencies", args: { skills: ["json"], modules: ["pandas"] } }
        ])
      }
      assert.equal(summary.C, "loaded")
      assert.match(system, /文本、代码和结构化数据/)
      if (i === 1)
        return reply(body, res, null, [
          {
            name: "run_file_program",
            args: {
              generation: summary.generation,
              inputs: [{ ref: "r1", as: "table" }],
              outputs: [{ key: "total", format: "json" }],
              source: word
                ? `import filekit as f, json, zipfile, xml.etree.ElementTree as ET
with zipfile.ZipFile(f.inputs['table']) as z:
    root = ET.fromstring(z.read('word/document.xml'))
    media = [s.lower() for s in z.namelist() if s.startswith('word/media/')]
    w = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'
    counts = {k:len(list(root.iter(w+k))) for k in ['p','tbl','b']}
    counts.update({k:sum(s.endswith('.'+k) for s in media) for k in ['png','emf']})
f.output('total').write_text(json.dumps(counts))
f.report(counts)`
                : "import pandas as pd, filekit as f, json\nn=int(pd.read_csv(f.inputs['table']).amount.sum())\nf.output('total').write_text(json.dumps({'sum':n}))\nf.report(n)"
            }
          }
        ])
      report = JSON.parse(body.messages.at(-1).content).report
      if (word) {
        assert.ok(report?.p > 0 && Number.isInteger(report.emf))
        console.log("Word counts", report)
      } else assert.equal(report, 11)
      return reply(body, res, "PRIVATE_SUM_11")
    }
    const question = body.messages.findLast(
      (m) => m.role === "user" && JSON.stringify(m.content).includes(tag)
    )
    if (!question || !body.tools?.some((t) => t.function.name === "read_attachment_text"))
      return reply(body, res, "Fixture ready")
    const raw = JSON.stringify(body)
    assert.ok(!/PRIVATE_SUM_11|pd\.read_csv|zipfile\.ZipFile/.test(raw))
    if (sent++ === 0) {
      console.log(
        "first turn",
        body.tools.map((t) => t.function.name).filter((n) => /attachment|dependencies/.test(n))
      )
      assert.ok(JSON.stringify(question).includes("无需先读文本"))
      assert.ok(JSON.stringify(question).includes(guide))
      assert.ok(body.tools.some((t) => t.function.name === "load_workspace_dependencies"))
      if (word)
        return reply(
          body,
          res,
          null,
          ["structure", "directory"].map((op) => ({
            name: "read_attachment_text",
            args: { position: 1, op }
          }))
        )
    }
    if ((!word && sent === 1) || (word && sent === 2)) {
      if (word)
        assert.ok(
          raw.includes("wordImages") && raw.includes("formatCounts"),
          "missing Word structure"
        )
      return reply(body, res, null, [
        { name: "load_workspace_dependencies", args: { positions: [1], start: true } }
      ])
    }
    assert.ok(raw.includes("已保存 1 份"), "expected a successful file receipt")
    finished = true
    reply(body, res, "FLOW_OK")
  }
  await withFormatSession(
    { route: "ordinary", respond, tls, onError: (e) => errors.push(e) },
    async ({ app, page, chat, editor }) => {
      await page.evaluate(async (value) => {
        await window.api.sandbox.setMode("none")
        await window.api.sandbox.setYoloMode(value)
      }, yolo)
      await app.evaluate(({ dialog }, path) => {
        const msg = dialog.showMessageBox
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: path })
        dialog.showMessageBox = async (...args) =>
          args.at(-1).detail === "PRIVATE_SUM_11" ? { response: 0 } : msg(...args)
      }, dest)
      await pickFile(app, chat, false, file)
      await chat.getByRole("button", { name: "移除附件 " + basename(file), exact: true }).waitFor()
      await editor.fill(tag)
      await editor.press("Enter")
      const end = Date.now() + 400000
      const startup = Date.now() + 60000
      const approve = page.getByRole("button", { name: "执行脚本", exact: true }).first()
      const confirm = page.getByRole("button", { name: "确认发送", exact: true }).first()
      while (!errors.length && !finished && Date.now() < end) {
        if (!sent && Date.now() > startup) throw Error("No model request for attachment")
        if (await confirm.isVisible()) await confirm.click()
        if (await approve.isVisible()) {
          assert.equal(yolo, false)
          if (!approved) {
            approved = true
            console.log("approval")
            await approve.click()
          }
        }
        await page.waitForTimeout(300)
      }
      if (errors.length) throw errors[0]
      assert.equal(
        await chat.getByRole("button", { name: "移除附件 " + basename(file), exact: true }).count(),
        0
      )
      assert.equal(await editor.evaluate((el) => el.value ?? el.innerText.trim()), "")
      assert.equal(approved, !yolo)
      assert.ok(finished)
      assert.equal(step, 3)
      assert.deepEqual(JSON.parse(await readFile(dest, "utf8")), word ? report : { sum: 11 })
      console.log("flow passed", { yolo, approved })
    }
  )
} finally {
  await rm(dir, { recursive: true, force: true, maxRetries: 4 })
}
