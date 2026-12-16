import { describe, expect, it } from "vitest"
import { adaptRecordedScriptForPlayback } from "../../../../src/main/browser/record/common/recording-compatibility-adapter"

describe("recording compatibility adapter", () => {
  it("clicks a label when a recorded choice input is hidden", () => {
    const script = "  await page.getByRole('radio', { name: '设计师' }).check();\n  await page.locator('input[name=\"emailNotif\"]').click();"
    const result = adaptRecordedScriptForPlayback(script)
    expect(result).toContain("getByRole('radio', { name: '设计师' }).locator('xpath=ancestor::label[1]')")
    expect(result).toContain("locator('input[name=\"emailNotif\"]').locator('xpath=ancestor::label[1]')")
    expect(result).toContain("getAttribute('type')")
    expect(result).toContain(")).check();")
  })

})
