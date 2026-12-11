import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

async function main(): Promise<void> {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: resolve("."),
      loader: "tsx",
      contents: `
import { createRoot } from "react-dom/client"
import { GitRejectDialog } from "./src/renderer/src/components/panels/GitRejectDialog"

const files = [
  { path: "conflict.txt", status: "added", xy: "AA", additions: 1, deletions: 1 },
  { path: "source.txt", status: "modified", additions: 1, deletions: 1 },
  { path: "copy.txt", previousPath: "source.txt", status: "copied", additions: 1, deletions: 0 },
  { path: "new.txt", previousPath: "old.txt", status: "renamed", additions: 0, deletions: 0 }
]
createRoot(document.getElementById("root")).render(
  <GitRejectDialog open running={false} files={files} onOpenChange={() => {}}
    onSubmit={paths => { document.getElementById("submitted").textContent = JSON.stringify(paths) }}
  />
)
`
    },
    alias: { "@": resolve("src/renderer/src") },
    bundle: true,
    write: false,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' }
  })

  const browser = await chromium.launch({
    headless: true,
    ...(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" })
  })
  try {
    const page = await browser.newPage()
    page.setDefaultTimeout(5000)
    await page.setContent('<main id="root"></main><output id="submitted"></output>')
    await page.addScriptTag({ content: outputFiles[0].text })
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("checkbox", { name: /冲突.*conflict\.txt/ }).waitFor()
    const allSelected = dialog.getByRole("checkbox", { name: "全选", checked: true })
    await allSelected.uncheck()
    const copy = dialog.getByRole("checkbox", { name: /copy\.txt/ })
    const rename = dialog.getByRole("checkbox", { name: /new\.txt/ })
    const submit = dialog.getByRole("button", { name: "确认回退" })
    await copy.check()
    await submit.click()
    assert.deepEqual(JSON.parse(await page.locator("#submitted").innerText()), ["copy.txt"])
    await copy.uncheck()
    await rename.check()
    await submit.click()
    assert.deepEqual(JSON.parse(await page.locator("#submitted").innerText()), ["old.txt", "new.txt"])
  } finally {
    await browser.close()
  }
  console.log("PASS git reject dialog copy and rename path selections")
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
