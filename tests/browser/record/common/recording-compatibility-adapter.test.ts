import { describe, expect, it } from "vitest"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { adaptRecordedScriptForPlayback, resolveRecordedFileUploads } from "../../../../src/main/browser/record/common/recording-compatibility-adapter"

describe("recording compatibility adapter", () => {
  it("clicks a label when a recorded choice input is hidden", () => {
    const script = "  await page.getByRole('radio', { name: '设计师' }).check();\n  await page.locator('input[name=\"emailNotif\"]').click();"
    const result = adaptRecordedScriptForPlayback(script)
    expect(result).toContain("getByRole('radio', { name: '设计师' }).locator('xpath=ancestor::label[1]')")
    expect(result).toContain("locator('input[name=\"emailNotif\"]').locator('xpath=ancestor::label[1]')")
    expect(result).toContain("getAttribute('type')")
    expect(result).toContain(")).check();")
  })

  it("reports an unrecoverable browser fake file path immediately", () => {
    const result = adaptRecordedScriptForPlayback("await page.getByRole('button', { name: 'Choose File' }).fill('C:\\\\fakepath\\\\img.png');")
    expect(result).toContain("无法回放上传文件“img.png”")
    expect(result).toContain("请将该文件直接放在当前工作区的根目录，不要放在子文件夹中；保持文件名不变后重新回放")
  })

  it("resolves an existing upload beside the recorded file page", async () => {
    const directory = await mkdtemp(join(tmpdir(), "recorded-upload-"))
    try {
      const image = join(directory, "img.png")
      await writeFile(image, "image bytes")
      const script = `await page.goto(${JSON.stringify(pathToFileURL(join(directory, "register.html")).href)});\nawait page.getByRole('button', { name: 'Choose File' }).fill('C:\\\\fakepath\\\\img.png');`
      const resolved = await resolveRecordedFileUploads(script, {})
      expect(resolved).toContain(`.setInputFiles(${JSON.stringify(image)})`)
      expect(adaptRecordedScriptForPlayback(resolved)).not.toContain("throw new Error")
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
