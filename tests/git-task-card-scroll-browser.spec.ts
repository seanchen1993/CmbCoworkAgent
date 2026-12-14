import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"
import { build } from "esbuild"
import { chromium } from "playwright"

async function main(): Promise<void> {
  const root = resolve(import.meta.dirname, "..")
  const renderer = join(root, "src/renderer/src")
  const stylesheet = readFileSync(join(renderer, "index.css"), "utf8").replace(
    /^@import "@fontsource[^\n]+\n/gm,
    ""
  )
  const styles = await compile(stylesheet, { base: renderer, onDependency: () => undefined })
  const scanner = new Scanner({
    sources: [{ base: renderer, pattern: "**/*.{ts,tsx}", negated: false }]
  })
  const css = styles.build(scanner.scan())
  const bundle = await build({
    entryPoints: [join(root, "tests/support/git-task-card-scroll-fixture.tsx")],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    alias: { "@": renderer },
    define: { "process.env.NODE_ENV": '"production"' }
  })
  const browser = await chromium.launch({
    ...(existsSync(chromium.executablePath()) ? {} : { channel: "msedge" }),
    headless: true
  })
  try {
    for (const mode of ["manual", "agent"]) {
      const page = await browser.newPage({ viewport: { width: 1024, height: 680 } })
      try {
        const errors: string[] = []
        page.on("pageerror", (error) => errors.push(error.message))
        await page.setContent(`<div id="root" data-commit-mode="${mode}"></div>`)
        await page.addStyleTag({ content: css })
        await page.addScriptTag({ content: bundle.outputFiles[0].text })

        await page.getByRole("button", { name: "选择任务卡片" }).click()
        await page.getByText("40 张可选", { exact: true }).waitFor()
        const popover = page.locator('[data-slot="popover-content"]')
        const list = popover.locator(".overflow-y-auto")
        const rows = list.getByRole("button")
        const first = rows.first()
        assert.match(await first.innerText(), /^TASK-40/)
        for (const label of ["投产-投产-doing", "特性功能", "未归档", "陈晨", "未点亮"]) {
          assert.equal(await first.getByText(label, { exact: true }).count(), 1)
        }
        const second = rows.nth(1)
        assert.doesNotMatch(await second.innerText(), /归档|点亮/)
        const priorityColor = (row: typeof first) =>
          row
            .getByTitle("优先级")
            .locator('[aria-hidden="true"]')
            .evaluate((dot) => getComputedStyle(dot).backgroundColor)
        assert.equal(await priorityColor(first), await priorityColor(second))

        assert(await list.evaluate((node) => node.scrollHeight > node.clientHeight))

        await list.hover()
        await page.mouse.wheel(0, 500)
        const listHandle = await list.elementHandle()
        await page.waitForFunction((node) => node.scrollTop > 0, listHandle, { timeout: 3000 })

        await page.mouse.wheel(0, -500)
        await page.waitForFunction((node) => node.scrollTop === 0, listHandle, { timeout: 3000 })

        await page.mouse.wheel(0, await list.evaluate((node) => node.scrollHeight))
        await page.waitForFunction(
          (node) => node.scrollTop + node.clientHeight >= node.scrollHeight - 1,
          listHandle,
          { timeout: 3000 }
        )
        await rows.last().click()
        await page.getByRole("button", { name: /^TASK-01 ·/ }).waitFor()
        await page.getByRole("button", { name: /^TASK-01 ·/ }).click()
        await popover.getByRole("button", { name: "含归档" }).click()
        const archived = rows.filter({ hasText: "ARCH-01" })
        await archived.getByText("已点亮", { exact: true }).waitFor()
        await archived.getByText("已完成", { exact: true }).waitFor()
        assert.match(await rows.first().innerText(), /^ARCH-01/)
        assert.match(await rows.nth(1).innerText(), /^TASK-40/)
        await archived.focus()
        await page.keyboard.press("Enter")
        await page.getByRole("button", { name: /^ARCH-01 ·/ }).click()
        assert.equal(await archived.getAttribute("aria-pressed"), "true")
        assert.match(await archived.innerText(), /已归档/)
        // Keep the excluded list in flight while the user switches back to including archives.
        await page.evaluate(() => {
          const list = window.api.taskCards.list
          window.api.taskCards.list = async (query) => {
            if (!query?.includeArchived) {
              window.api.taskCards.list = list
              await new Promise<void>((resolve) =>
                window.addEventListener("resume-card-list", () => resolve(), { once: true })
              )
            }
            return list(query)
          }
        })
        await popover.getByRole("button", { name: "含归档" }).click()
        await page.getByText("正在加载", { exact: true }).waitFor()
        assert.equal(await archived.count(), 0, "archived cards must disappear when excluded")
        assert.equal(await page.getByRole("button", { name: /^ARCH-01 ·/ }).count(), 1)
        await popover.getByRole("button", { name: "含归档" }).click()
        await page.getByText("41 张可选", { exact: true }).waitFor()
        await page.evaluate(async () => {
          window.dispatchEvent(new Event("resume-card-list"))
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
          )
        })
        assert.match(await first.innerText(), /ARCH-01/)
        await popover.getByRole("button", { name: "含归档" }).click()
        await page.getByText("40 张可选", { exact: true }).waitFor()
        assert.equal(await first.getByText("高优先级", { exact: true }).count(), 1)
        assert.deepEqual(errors, [])
        console.log(
          `PASS ${mode} Git commit task cards scroll with the wheel and remain selectable`
        )
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
