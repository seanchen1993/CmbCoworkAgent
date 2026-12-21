import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { compile } from "@tailwindcss/node"
import { Scanner } from "@tailwindcss/oxide"
import type { Page } from "playwright"
import type { DesignRunManager } from "../../src/main/services/design/run-manager"
import { createDesignState } from "../../src/shared/managed-design-session"

export async function verifyDesignGallery(page: Page, manager: DesignRunManager) {
  // The session harness normally serves only design-chrome.css. Use the production
  // utilities for measurements, including the gallery's container breakpoints.
  const renderer = resolve("src/renderer/src")
  const compiler = await compile(readFileSync(resolve(renderer, "index.css"), "utf8"), {
    base: renderer,
    onDependency: () => {}
  })
  const css = compiler.build(
    new Scanner({ sources: [{ base: renderer, pattern: "**/*.{ts,tsx}", negated: false }] }).scan()
  )
  await page.addStyleTag({ content: css })
  await page.evaluate(() => {
    window.applyDesignTestTheme(true)
    const image = document.createElement("canvas")
    image.width = 280
    image.height = 1450
    const ctx = image.getContext("2d")!
    ctx.fillStyle = "#e3eafb"
    ctx.fillRect(0, 0, 280, 1450)
    ctx.fillStyle = "#255cbd"
    ctx.fillRect(0, 0, 280, 150)
    const png = Uint8Array.from(atob(image.toDataURL().split(",")[1]), (char) => char.charCodeAt(0))
    window.api.design.canvas.getPreview = async () => png
  })
  const count = 32
  const longTitle = "登录 · " + "产品经理工作台与后台权限管理".repeat(5) + "GitHub [V2]"
  const id = (i: number) => "ds_gallery_" + i
  for (let i = 0; i < count; i++) {
    const title = i === count - 1 ? longTitle : (i === count - 2 ? "登录页面\n" : "登录页面 ") + i
    const canvas =
      i === count - 1 ? { source: "blank" as const, revision: 0, previewRevision: 0 } : undefined
    const state = createDesignState()
    if (i === count - 2) {
      state.artifactMetadata = {
        artifactId: "long-text",
        createdAt: "",
        updatedAt: "",
        preview: { thumbnailText: "只在预览中出现".repeat(60) }
      }
      state.generationState = "error"
    }
    manager.create(
      {
        id: id(i),
        workspacePath: "/workspace",
        meta: {
          id: id(i),
          title,
          createdAt: i,
          updatedAt: i,
          kind: canvas ? "canvas" : "prompt",
          canvas
        },
        state: { ...state, canvas, selectedModelId: "builtin:test" }
      },
      false,
      canvas && { ...canvas, baseRevision: null, sha256: "gallery", cursor: 0, tip: 0 }
    )
  }
  const gallery = page.getByRole("region", { name: "设计对话" })
  const search = page.getByRole("textbox", { name: "搜索设计或需求" })
  const grid = page.getByRole("button", { name: "卡片视图" })
  const list = page.getByRole("button", { name: "列表视图" })
  const results = gallery.locator("[data-design-session-id]")
  const first = gallery.locator('[data-design-session-id="ds_gallery_31"]')
  await first.getByRole("img", { name: "矢量画布预览" }).waitFor()
  await first.locator("img").evaluate((image: HTMLImageElement) => image.decode())
  assert.equal(await grid.getAttribute("aria-pressed"), "true")
  assert.equal(await first.getByTitle(longTitle).innerText(), longTitle)
  assert.ok(await first.getByTitle(longTitle).evaluate((el) => el.scrollWidth > el.clientWidth))
  assert.equal(await page.getByRole("button", { name: "新建设计" }).count(), 1)
  const relationsKey = "requirement:relations"
  const originalRelations = await page.evaluate((key) => localStorage.getItem(key), relationsKey)
  await page.evaluate(({ key, designId }) => {
    const oldValue = localStorage.getItem(key)
    const relations = oldValue ? JSON.parse(oldValue) : { version: 1, requirements: {} }
    relations.requirements["remote:gallery-01"] = { developmentThreads: {}, designSessions: {
      [designId]: { source: "remote", requirementId: "remote:gallery-01", requirementName: "审批流程需求",
        requirementFilePath: "https://example.com/gallery", functionName: "审批流", prompt: "设计审批", htmlId: designId }
    } }
    const newValue = JSON.stringify(relations)
    localStorage.setItem(key, newValue)
    window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue, storageArea: localStorage }))
  }, { key: relationsKey, designId: id(count - 1) })
  await first.getByText("已绑定 · 审批流程需求", { exact: true }).waitFor()
  await search.fill("审批流程需求")
  assert.equal(await results.count(), 1)
  await list.click()
  await first.getByText("已绑定 · 审批流程需求", { exact: true }).waitFor()
  await search.fill("remote:gallery-01")
  assert.equal(await results.count(), 1)
  await grid.click()
  await page.evaluate(({ key, original }) => {
    const oldValue = localStorage.getItem(key)
    if (original === null) localStorage.removeItem(key)
    else localStorage.setItem(key, original)
    window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue: original, storageArea: localStorage }))
  }, { key: relationsKey, original: originalRelations })
  await page.getByText("没有找到匹配的设计", { exact: true }).waitFor()
  await gallery.getByRole("button", { name: "清空搜索" }).click()
  await first.getByText("未绑定需求", { exact: true }).waitFor()
  await search.fill("登录")
  await page.getByText("找到 32 个对话", { exact: true }).waitFor()
  const viewport = page.viewportSize()!
  for (const width of [1340, 730, 360, 320]) {
    await page.setViewportSize({ ...viewport, width })
    assert.equal(await gallery.evaluate((el) => el.scrollWidth === el.clientWidth), true)
    const heights = await results.evaluateAll((items) =>
      items.map((item) => {
        const card = item.getBoundingClientRect()
        const title = item.querySelector("span[title]:has(mark)")!.getBoundingClientRect()
        const time = item.querySelector("time")!.getBoundingClientRect()
        const img = item.querySelector("img")
        if (
          title.height <= 0 ||
          title.bottom > card.bottom ||
          time.bottom > card.bottom ||
          (img && img.getBoundingClientRect().bottom > title.top)
        )
          return -1
        return Math.round(card.height)
      })
    )
    assert.ok(
      Math.min(...heights) > 0 && Math.max(...heights) - Math.min(...heights) <= 1,
      "metadata must fit all cards independently of thumbnail size: " + heights.join(",")
    )
  }
  await search.fill(" gIthUb [V2] ")
  assert.equal(await results.count(), 1)
  const hit = first.locator("mark")
  assert.equal(await hit.innerText(), "GitHub [V2]")
  assert.ok(
    await hit.evaluate(
      (mark) =>
        mark.getBoundingClientRect().right <= mark.closest("button")!.getBoundingClientRect().right
    )
  )
  await search.fill("只在预览中出现")
  await page.getByText("没有找到匹配的设计").waitFor()
  await gallery.getByRole("button", { name: "清空搜索" }).click()
  assert.equal(await search.inputValue(), "")
  await search.fill("登录")
  await list.click()
  assert.equal(await list.getAttribute("aria-pressed"), "true")
  assert.equal(await gallery.evaluate((el) => el.scrollWidth === el.clientWidth), true)
  await page.setViewportSize(viewport)
  await page.evaluate(() => window.applyDesignTestTheme(false))
  const target = gallery.locator('[data-design-session-id="ds_gallery_4"]')
  await target.scrollIntoViewIfNeeded()
  const top = await gallery.evaluate((el) => el.scrollTop)
  assert.ok(top > 0)
  await target.click()
  await page.getByRole("button", { name: "重命名设计稿：登录页面 4", exact: true }).waitFor()
  await page.getByTitle("返回历史记录").click()
  await target.waitFor()
  assert.equal(await search.inputValue(), "登录")
  assert.equal(await gallery.evaluate((el) => el.scrollTop), top)
  assert.equal(await list.getAttribute("aria-pressed"), "true")

  const menu = (title: string) =>
    gallery.getByRole("button", { name: "更多操作：" + title, exact: true })
  await menu("登录页面 4").click()
  await page.getByRole("menuitem", { name: "重命名" }).click()
  const dialog = page.getByRole("dialog")
  const name = dialog.getByRole("textbox", { name: "设计稿名称" })
  await name.fill("本地改动")
  manager.rename({ id: id(4), title: "登录页面 4（已更新）" })
  await name.press("Enter")
  await dialog.getByRole("alert").filter({ hasText: "名称已变更" }).waitFor()
  assert.equal(manager.get(id(4)).meta.title, "登录页面 4（已更新）")
  await dialog.getByRole("button", { name: "取消" }).click()
  await menu("登录页面 4（已更新）").click()
  await page.getByRole("menuitem", { name: "重命名" }).click()
  await name.fill("  ")
  await name.press("Enter")
  await dialog.getByRole("alert").waitFor()
  await name.fill("  新的结算页  ")
  await name.press("Enter")
  await dialog.waitFor({ state: "hidden" })
  await target.waitFor({ state: "detached" })
  assert.equal(manager.get(id(4)).meta.title, "新的结算页")
  await search.fill("结算页")
  await search.press("Enter")
  await page.getByRole("button", { name: "重命名设计稿：新的结算页" }).waitFor()
  await page.getByTitle("返回历史记录").click()
  await menu("新的结算页").click()
  await page.getByRole("menuitem", { name: "删除" }).click()
  await dialog.getByRole("button", { name: "取消" }).click()
  await target.waitFor()
  await menu("新的结算页").click()
  await page.getByRole("menuitem", { name: "删除" }).click()
  await dialog.getByRole("button", { name: "删除", exact: true }).click()
  await page.getByText("没有找到匹配的设计").waitFor()
  await search.press("Escape")
  assert.equal(await search.inputValue(), "")
  assert.ok(!manager.list().some((meta) => meta.id === id(4)))

  const select = page.getByRole("button", { name: "批量选择" })
  const remove = page.getByRole("button", { name: "批量删除" })
  const selectAll = page.getByRole("checkbox", { name: "全选搜索结果" })
  const confirm = dialog.getByRole("button", { name: "删除", exact: true })
  await select.click()
  assert.ok(await remove.isDisabled())
  await first.click()
  assert.ok(await first.isChecked())
  await grid.click()
  assert.ok(await first.isChecked())
  const second = gallery.getByRole("checkbox", { name: "登录页面 30", exact: true })
  await second.press("Space")
  await page.getByText("已选 2 项", { exact: true }).waitFor()
  assert.equal(await gallery.getByRole("button", { name: /更多操作/ }).count(), 0)
  await remove.click()
  await dialog.getByRole("heading", { name: "删除选中的 2 个设计？" }).waitFor()
  assert.deepEqual(await dialog.getByRole("listitem").allTextContents(), [longTitle, "登录页面 30"])
  await dialog.getByRole("button", { name: "取消" }).click()
  assert.ok(await first.isChecked())
  assert.ok(await second.isChecked())
  await second.click()
  await page.getByText("已选 1 项", { exact: true }).waitFor()
  await search.fill("GitHub")
  await search.press("Enter")
  assert.ok(await remove.isDisabled())
  assert.equal(await first.isChecked(), false)
  await search.press("Escape")
  await select.waitFor()
  assert.equal(await search.inputValue(), "GitHub")

  await search.fill("登录页面 2")
  await list.click()
  await select.click()
  await page.setViewportSize({ ...viewport, width: 320 })
  await selectAll.check()
  await page.getByText("已选 11 项", { exact: true }).waitFor()
  const checkbox = (await selectAll.boundingBox())!
  const deleteButton = (await remove.boundingBox())!
  assert.ok(checkbox.y >= deleteButton.y && checkbox.y < deleteButton.y + deleteButton.height)
  assert.ok(await gallery.evaluate((el) => el.scrollWidth === el.clientWidth))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await selectAll.uncheck()
  assert.ok(await remove.isDisabled())
  await selectAll.check()
  await remove.click()
  assert.equal(await dialog.getByRole("listitem").count(), 11)
  await page.setViewportSize(viewport)
  // Fail one deletion in the middle, then let the retry use the real manager.
  await page.evaluate((failId) => {
    const sessions = window.api.design.sessions
    const original = sessions.delete
    sessions.delete = async (id) => {
      if (id === failId) {
        sessions.delete = original
        throw new Error("设计正在使用中")
      }
      return original(id)
    }
  }, id(25))
  await confirm.click()
  await dialog
    .getByRole("alert")
    .filter({ hasText: "已删除 10 个，1 个删除失败。设计正在使用中" })
    .waitFor()
  assert.deepEqual(await dialog.getByRole("listitem").allTextContents(), ["登录页面 25"])
  assert.equal(manager.list().filter((meta) => meta.title.startsWith("登录页面 2")).length, 1)
  assert.equal(manager.get(id(25)).meta.title, "登录页面 25")
  await dialog.getByRole("button", { name: "重试删除" }).click()
  await dialog.waitFor({ state: "hidden" })
  await page.getByText("已删除 11 个设计", { exact: true }).waitFor()
  await page.getByText("没有找到匹配的设计").waitFor()
  assert.ok(await select.isDisabled())
  await search.press("Escape")
  await first.waitFor()
  const remaining = manager.list().filter((meta) => meta.id.startsWith("ds_gallery_"))
  assert.equal(remaining.length, count - 12)
  assert.ok(remaining.every((meta) => !meta.title.includes("登录页面 2")))
  for (const meta of remaining) manager.remove(meta.id)
  await page.reload()
  await page.getByRole("button", { name: "返回设计历史", exact: true }).click()
  await list.waitFor()
  assert.equal(await list.getAttribute("aria-pressed"), "true")
  await grid.click()
  console.log(
    "PASS: gallery thumbnails, responsive layouts, search, navigation, rename, single and batch deletion with retry"
  )
}
