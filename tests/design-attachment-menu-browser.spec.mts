import assert from "node:assert/strict"
import { createServer } from "node:http"
import { resolve } from "node:path"
import { build } from "esbuild"
import { chromium } from "playwright"

interface UploadEvent {
  kind: string
  menuMounted: boolean
  userActivation: boolean
}

const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    loader: "tsx",
    contents: `
      import React, { useState } from "react";
      import { createRoot } from "react-dom/client";
      import { DesignAttachmentMenu } from "./src/renderer/src/components/design/DesignAttachmentMenu";

      window.uploadEvents = [];
      function Fixture() {
        const [mode, setMode] = useState("html");
        const [disabled, setDisabled] = useState(false);
        const record = (kind) => window.uploadEvents.push({
          kind,
          menuMounted: Boolean(document.querySelector('[role="menu"]')),
          userActivation: navigator.userActivation.isActive
        });
        return <>
          <DesignAttachmentMenu attachmentLoading={false} importDisabled={disabled}
            mode={mode} showContextActions={true}
            onImportFig={() => record("fig")}
            onAssociateTemplate={() => record("template")}
            pageAssetsDisabled={false}
            onPageAssets={() => record("page-image")}
            onCanvasImages={mode === "vector" ? () => record("canvas-image") : undefined}
            onUploadFile={() => record("file")}
            onImportPrototypeZip={() => { record("zip"); document.getElementById("native-focus").focus(); }}
            onImportHtml={() => record("html")}
            onImportUrl={() => record("url")}
            onAttachCode={() => record("code")} />
          <button onClick={() => setMode(mode === "html" ? "vector" : "html")}>切换格式</button>
          <input id="native-focus" aria-label="文件窗口焦点" />
          <button onClick={() => setDisabled(!disabled)}>切换禁用</button>
        </>;
      }
      createRoot(document.getElementById("root")).render(<Fixture />);
    `
  },
  bundle: true,
  write: false,
  format: "iife",
  platform: "browser",
  jsx: "automatic",
  alias: { "@": resolve("src/renderer/src") },
  define: { "process.env.NODE_ENV": '"test"' }
})
const server = createServer((request, response) => {
  response.setHeader("Content-Type", request.url === "/app.js" ? "text/javascript" : "text/html")
  response.end(
    request.url === "/app.js"
      ? bundle.outputFiles[0].contents
      : `
    <!doctype html><meta charset="utf-8">
    <style>
      @keyframes close-menu { from { opacity: 1 } to { opacity: 0 } }
      [role="menu"][data-state="closed"] { animation: close-menu 120ms; }
    </style>
    <div id="root"></div><script src="/app.js"></script>
  `
  )
})
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined
  })
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
  const trigger = page.getByRole("button", { name: "更多上传选项", exact: true })
  const menu = page.getByRole("menu")
  const events = (): Promise<UploadEvent[]> =>
    page.evaluate(
      () =>
        (
          window as unknown as {
            uploadEvents: UploadEvent[]
          }
        ).uploadEvents
    )

  // Escape should restore keyboard focus without starting an upload.
  await trigger.click()
  assert.equal(await menu.getByRole("menuitem", { name: "上传截图", exact: true }).count(), 0)
  assert.equal(await menu.getByRole("menuitem", { name: /参考截图（视觉参考）/ }).count(), 0)
  assert.equal(await menu.getByRole("menuitem", { name: "页面图片（插入 / 替换）", exact: true }).count(), 1)
  await page.keyboard.press("Escape")
  await menu.waitFor({ state: "detached" })
  await page.waitForFunction(
    () => document.activeElement?.getAttribute("aria-label") === "更多上传选项"
  )
  assert.deepEqual(await events(), [])

  const upload = page.getByRole("button", { name: "添加附件", exact: true })
  assert.equal(await upload.getAttribute("title"), "添加文档、图片或粘贴内容")
  await upload.click()
  assert.deepEqual((await events()).at(-1), {
    kind: "file",
    menuMounted: false,
    userActivation: true
  })

  // Keyboard selection must open the ZIP picker after closing, without stealing its focus back.
  await trigger.focus()
  await page.keyboard.press("ArrowDown")
  await menu.waitFor()
  await page.waitForFunction(() => document.activeElement?.textContent?.includes("页面图片"))
  await page.keyboard.press("ArrowDown")
  await page.waitForFunction(() => document.activeElement?.textContent?.includes("关联页面模板"))
  await page.keyboard.press("ArrowDown")
  await page.waitForFunction(() => document.activeElement?.textContent?.includes("导入 Figma .fig"))
  await page.keyboard.press("ArrowDown")
  await page.waitForFunction(() =>
    document.activeElement?.textContent?.includes("导入 Pixso 到新画布")
  )
  await page.keyboard.press("Enter")
  await page.waitForFunction(() => document.activeElement?.id === "native-focus")
  assert.equal((await events()).at(-1)?.kind, "zip")
  assert.equal((await events()).at(-1)?.menuMounted, false)
  await menu.waitFor({ state: "detached" })
  // Wait past the close animation and Radix's deferred autofocus cleanup.
  await page.waitForTimeout(200)
  assert.equal(
    await page.getByLabel("文件窗口焦点").evaluate((element) => element === document.activeElement),
    true
  )

  // Pointer selection and disabled items should keep the same semantics.
  await trigger.click()
  await menu.getByRole("menuitem", { name: "导入 Pixso 到新画布", exact: true }).click()
  await menu.waitFor({ state: "detached" })
  await page.waitForFunction(() => document.activeElement?.id === "native-focus")
  assert.equal((await events()).filter((event) => event.kind === "zip").length, 2)
  assert.equal((await events()).at(-1)?.menuMounted, false)
  for (const [label, kind] of [
    ["页面图片（插入 / 替换）", "page-image"],
    ["导入 Figma .fig", "fig"],
    ["导入 HTML / ZIP", "html"],
    ["从网页导入", "url"]
  ]) {
    await trigger.click()
    await menu.getByRole("menuitem", { name: label, exact: true }).click()
    await menu.waitFor({ state: "detached" })
    await page.waitForFunction(
      (expected) =>
        (window as unknown as { uploadEvents: UploadEvent[] }).uploadEvents.at(-1)?.kind ===
        expected,
      kind
    )
    assert.equal((await events()).at(-1)?.menuMounted, false)
  }
  await trigger.click()
  await menu.getByRole("menuitem", { name: "关联代码" }).waitFor()
  await page.keyboard.press("Escape")
  await menu.waitFor({ state: "detached" })
  await page.getByRole("button", { name: "切换格式" }).click()
  await upload.click()
  assert.equal((await events()).at(-1)?.kind, "file")
  await trigger.click()
  assert.equal(await menu.getByRole("menuitem", { name: "导入 Figma .fig" }).count(), 0)
  assert.equal(await menu.getByRole("menuitem", { name: "导入 Pixso 到新画布" }).count(), 0)
  assert.equal(
    await menu.getByRole("menuitem", { name: /关联代码|关联页面模板|页面图片/ }).count(),
    0
  )
  assert.equal(await menu.getByRole("menuitem", { name: "画布图片（供 AI 插入）", exact: true }).count(), 1)
  assert.equal(await menu.getByRole("menuitem", { name: "页面图片（插入 / 替换）", exact: true }).count(), 0)
  assert.equal(await menu.getByRole("menuitem", { name: /参考截图（视觉参考）/ }).count(), 0)
  await menu.getByRole("menuitem", { name: "画布图片（供 AI 插入）", exact: true }).click()
  await menu.waitFor({ state: "detached" })
  await page.waitForFunction(
    () => Reflect.get(window, "uploadEvents").at(-1).kind === "canvas-image"
  )
  await page.getByRole("button", { name: "切换禁用", exact: true }).click()
  await page.getByRole("button", { name: "切换格式", exact: true }).click()
  await trigger.click()
  assert.equal(
    await menu
      .getByRole("menuitem", { name: "导入 Pixso 到新画布", exact: true })
      .getAttribute("aria-disabled"),
    "true"
  )
  await page.keyboard.press("Escape")
  assert.equal((await events()).filter((event) => event.kind === "zip").length, 2)
  assert.deepEqual(errors, [])
  console.log(
    "PASS unified attachment, page/canvas image uploads, Pixso mouse/keyboard focus, Escape and disabled imports"
  )
} finally {
  await browser?.close()
  await new Promise<void>((done, reject) =>
    server.close((error) => (error ? reject(error) : done()))
  )
}
