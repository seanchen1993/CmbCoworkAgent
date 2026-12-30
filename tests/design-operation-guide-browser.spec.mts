import assert from "node:assert/strict"
import fs from "node:fs"
import { chromium } from "playwright"

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROMIUM_EXECUTABLE_PATH ||
    (fs.existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : undefined)
})

try {
  const page = await browser.newPage()
  await page.setContent(`<!doctype html>
    <main aria-label="设计组页面">
      <nav aria-label="页面切换">
        <button data-page-role="screen" aria-selected="true">主页面</button>
        <button data-page-role="guide" aria-selected="false">操作说明</button>
        <button data-page-role="insight" aria-selected="false">设计洞察</button>
      </nav>
      <section data-page-panel="screen"><iframe title="主页面预览" srcdoc="<main data-design-page-role='screen'><h1>产品页面</h1></main>"></iframe></section>
      <section data-page-panel="guide" hidden><iframe title="操作说明预览" srcdoc="<main data-design-page-role='guide'><h1>操作说明</h1><p>点击保存完成操作</p></main>"></iframe></section>
      <section data-page-panel="insight" hidden><iframe title="设计洞察预览" srcdoc="<main data-design-page-role='insight'><h1>设计洞察</h1></main>"></iframe></section>
    </main>
    <script>
      for (const button of document.querySelectorAll('[data-page-role]')) button.addEventListener('click', () => {
        const role = button.getAttribute('data-page-role')
        for (const item of document.querySelectorAll('[data-page-role]')) item.setAttribute('aria-selected', String(item === button))
        for (const panel of document.querySelectorAll('[data-page-panel]')) panel.hidden = panel.getAttribute('data-page-panel') !== role
      })
    </script>`)

  await page.getByRole("button", { name: "操作说明", exact: true }).click()
  assert.equal(await page.locator('[data-page-panel="screen"]').isVisible(), false)
  assert.equal(await page.locator('[data-page-panel="guide"]').isVisible(), true)
  assert.equal(
    await page.frameLocator('iframe[title="操作说明预览"]').locator('[data-design-page-role="guide"]').innerText(),
    "操作说明\n点击保存完成操作"
  )
  assert.equal(
    await page.frameLocator('iframe[title="主页面预览"]').locator('[data-design-page-role="screen"]').innerText(),
    "产品页面"
  )

  await page.getByRole("button", { name: "设计洞察", exact: true }).click()
  assert.equal(await page.locator('[data-page-panel="guide"]').isVisible(), false)
  assert.equal(await page.locator('[data-page-panel="insight"]').isVisible(), true)
  assert.equal(
    await page.frameLocator('iframe[title="设计洞察预览"]').locator('[data-design-page-role="insight"]').innerText(),
    "设计洞察"
  )
} finally {
  await browser.close()
}
