import assert from "node:assert/strict"
import type { Locator, Page } from "playwright"
import type { DesignRunManager } from "../../src/main/services/design/run-manager"
import { createDesignState } from "../../src/shared/managed-design-session"

export async function verifyDesignSidebar(page: Page, manager: DesignRunManager) {
  await page.evaluate(() => {
    window.applyDesignTestTheme(true)
    Reflect.set(window, "sidebarPreviewCount", 0)
    window.api.design.canvas.getPreview = async () => {
      Reflect.set(window, "sidebarPreviewCount", Reflect.get(window, "sidebarPreviewCount") + 1)
      return null
    }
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
  // The confirmation dialog temporarily hides the directory from the accessibility tree.
  // Keep checking the underlying rows while a cascade is pending or partially complete.
  const sidebar = page.locator('aside[aria-label="设计侧栏"]')
  const search = sidebar.getByRole("searchbox", { name: "搜索设计" })
  const results = sidebar.locator("[data-design-session-id]")
  const row = (i: number) => sidebar.locator(`[data-design-session-id="${id(i)}"]`)
  const first = row(count - 1)
  await first.getByTitle(longTitle).waitFor()
  const sessionHeader = sidebar.getByTestId("design-session-header")
  await sessionHeader.getByRole("button", { name: "收起设计会话" }).click()
  assert.equal(await results.count(), 0)
  await sessionHeader.getByRole("button", { name: "展开设计会话" }).click()
  await first.getByTitle(longTitle).waitFor()
  const headings = sidebar.getByRole("heading")
  assert.deepEqual(await headings.allTextContents(), [])
  const toolbar = sidebar.getByRole("group", { name: "设计操作" })
  const top = await first.boundingBox()
  const batch = sessionHeader.getByRole("button", { name: "批量选择" })
  assert.equal(await batch.getAttribute("aria-pressed"), "false")
  await batch.click()
  assert.equal(await toolbar.getByRole("button", { name: "新建设计" }).count(), 0)
  assert.equal(await sessionHeader.getByRole("button", { name: "删除 (0)" }).isDisabled(), true)
  assert.equal((await first.boundingBox())?.y, top?.y)
  const cancel = sessionHeader.getByRole("button", { name: "取消", exact: true })
  assert.equal(await cancel.getAttribute("aria-pressed"), "true")
  await cancel.click()
  assert.deepEqual(await first.boundingBox(), top)
  assert.equal(await sidebar.locator("img,iframe,canvas").count(), 0)
  assert.equal(await sidebar.getByText(/只在预览中出现/).count(), 0)
  assert.equal(
    await first
      .getByTitle(longTitle)
      .locator("span")
      .first()
      .evaluate((el) => el.scrollWidth > el.clientWidth),
    true
  )
  const relationsKey = "requirement:relations"
  const originalRelations = await page.evaluate((key) => localStorage.getItem(key), relationsKey)
  await page.evaluate(
    ({ key, designId }) => {
      const oldValue = localStorage.getItem(key)
      const relations = oldValue ? JSON.parse(oldValue) : { version: 1, requirements: {} }
      relations.requirements["remote:gallery-01"] = {
        developmentThreads: {},
        designSessions: {
          [designId]: {
            source: "remote",
            requirementId: "remote:gallery-01",
            requirementName: "审批流程需求",
            requirementFilePath: "https://example.com/gallery",
            functionName: "审批流",
            prompt: "设计审批",
            htmlId: designId
          }
        }
      }
      const newValue = JSON.stringify(relations)
      localStorage.setItem(key, newValue)
      window.dispatchEvent(
        new StorageEvent("storage", { key, oldValue, newValue, storageArea: localStorage })
      )
    },
    { key: relationsKey, designId: id(count - 1) }
  )
  await first.getByText("需求 · 审批流程需求", { exact: true }).waitFor()
  await first.getByTitle("审批流程需求", { exact: true }).waitFor()
  for (const text of ["审批流程需求", "remote:gallery-01", " gIthUb [V2] "]) {
    await search.fill(text)
    assert.equal(await results.count(), 1)
    await first.waitFor()
  }
  await page.evaluate(
    ({ key, original }) => {
      const oldValue = localStorage.getItem(key)
      if (original === null) localStorage.removeItem(key)
      else localStorage.setItem(key, original)
      window.dispatchEvent(
        new StorageEvent("storage", {
          key,
          oldValue,
          newValue: original,
          storageArea: localStorage
        })
      )
    },
    { key: relationsKey, original: originalRelations }
  )
  await search.fill("remote:gallery-01")
  await sidebar.getByText("没有匹配的设计").waitFor()
  await search.fill("登录")
  assert.equal(await results.count(), count)
  assert.equal(await page.evaluate(() => Reflect.get(window, "sidebarPreviewCount")), 0)
  await search.clear()

  const menu = async (item: Locator, name: string) => {
    await item.locator("[data-design-row]").first().hover()
    await item
      .getByRole("button", { name: /更多操作$/ })
      .first()
      .click()
    await page.getByRole("menuitem", { name, exact: true }).click()
    await page.getByRole("menu").waitFor({ state: "detached" })
  }
  const dialog = page.getByRole("dialog")
  const saveName = async (name: string) => {
    await dialog.getByLabel("名称", { exact: true }).fill(name)
    await dialog.getByRole("button", { name: "保存" }).click()
    await dialog.waitFor({ state: "detached" })
  }
  const group = (title: string) =>
    sidebar.locator("[data-design-group-id]").filter({
      has: page.getByTitle(title, { exact: true })
    })
  const overview = page.getByTestId("design-workspace")
  const checkMenus = async (item: Locator) => {
    const trigger = item.locator("[data-design-row]").first()
    await trigger.hover()
    await item
      .getByRole("button", { name: /更多操作$/ })
      .first()
      .click()
    await page.getByRole("menu").waitFor()
    const actions = await page.getByRole("menuitem").allTextContents()
    assert.ok(actions.includes("重命名"))
    await page.keyboard.press("Escape")
    await page.getByRole("menu").waitFor({ state: "detached" })
    await trigger.click({ button: "right" })
    await page.locator('[data-slot="context-menu-content"]').waitFor()
    assert.deepEqual(await page.getByRole("menuitem").allTextContents(), actions)
    await page.getByRole("menuitem", { name: "重命名" }).click()
  }
  await checkMenus(row(1))
  await saveName("搜索子项")
  await row(1).getByTitle("搜索子项", { exact: true }).waitFor()
  await menu(row(1), "置顶")
  await results.first().getByTitle("搜索子项").waitFor()
  assert.equal(manager.get(id(1)).meta.pinned, true)
  await menu(row(1), "取消置顶")
  await page.waitForFunction(
    () =>
      document.querySelector("[data-design-session-id]")?.getAttribute("data-design-session-id") !==
      "ds_gallery_1"
  )
  assert.equal(manager.get(id(1)).meta.pinned, false)
  await sidebar.getByRole("button", { name: "新建分组" }).click()
  await saveName("临时分组")
  await group("临时分组").waitFor()
  assert.deepEqual(await headings.allTextContents(), ["分组", "未分组"])
  await checkMenus(group("临时分组"))
  await saveName("工作台分组")
  const parent = group("工作台分组")
  await overview.getByText("分组中暂无设计").waitFor()
  await menu(row(1), "移入分组 · 工作台分组")
  await parent.getByTitle("搜索子项", { exact: true }).waitFor()
  await parent.getByRole("button", { name: "收起工作台分组" }).click()
  await row(1).waitFor({ state: "detached" })
  for (const term of ["搜索子项", "工作台分组"]) {
    await search.fill(term)
    await parent.getByTitle("搜索子项", { exact: true }).waitFor()
    assert.equal(await results.count(), 1)
    assert.deepEqual(await headings.allTextContents(), ["分组"])
    await row(1).hover()
    await row(1)
      .getByRole("button", { name: /更多操作/ })
      .click()
    assert.equal(
      await page.getByRole("menuitem", { name: "上移" }).getAttribute("aria-disabled"),
      "true"
    )
    await page.keyboard.press("Escape")
    await search.clear()
    await row(1).waitFor({ state: "detached" })
  }
  await parent.getByRole("button", { name: "展开工作台分组" }).click()
  const parentTitle = parent.getByTitle("工作台分组", { exact: true })
  await parentTitle.press("ArrowLeft")
  await row(1).waitFor({ state: "detached" })
  await parentTitle.press("ArrowRight")
  await row(1).waitFor()
  await parentTitle.press("ArrowDown")
  assert.equal(
    await row(1)
      .locator("[data-design-row]")
      .evaluate((el) => el === document.activeElement),
    true
  )
  await menu(row(1), "移出分组")
  await overview.getByText("分组中暂无设计").waitFor()
  await parent.waitFor()
  assert.equal(manager.get(id(1)).meta.groupId, null)
  await menu(row(1), "设为分组")
  await saveName("提升的分组")
  const promoted = group("提升的分组")
  await promoted.getByTitle("提升的分组", { exact: true }).click()
  await promoted.getByTitle("搜索子项", { exact: true }).waitFor()
  const firstGroup = sidebar.locator("[data-design-group-id]").first()
  await firstGroup.getByTitle("工作台分组", { exact: true }).waitFor()
  await menu(promoted, "置顶")
  await firstGroup.getByTitle("提升的分组", { exact: true }).waitFor()
  assert.equal(manager.listGroups().groups[0].pinned, true)
  await menu(promoted, "取消置顶")
  await firstGroup.getByTitle("工作台分组", { exact: true }).waitFor()
  await menu(promoted, "上移")
  await firstGroup.getByTitle("提升的分组", { exact: true }).waitFor()
  assert.equal(manager.listGroups().groups[0].pinned, false)
  await menu(row(1), "移入分组 · 工作台分组")
  await overview.getByText("分组中暂无设计").waitFor()
  await parent.getByTitle("工作台分组", { exact: true }).click()
  await overview.getByText(/1 项 ·/).waitFor()
  await overview.getByRole("button", { name: "解散分组", exact: true }).click()
  await dialog.getByText(/移至未分组，设计内容会保留/).waitFor()
  await dialog.getByRole("button", { name: "解散", exact: true }).click()
  await parent.waitFor({ state: "detached" })
  assert.equal(manager.get(id(1)).meta.groupId, null)
  await promoted.getByTitle("提升的分组", { exact: true }).click()
  for (const i of [1, 2]) {
    await menu(row(i), "移入分组 · 提升的分组")
    await promoted.locator(`[data-design-session-id="${id(i)}"]`).waitFor()
  }
  await overview.getByText(/2 项 ·/).waitFor()
  await menu(row(2), "上移")
  await promoted.locator("[data-design-session-id]").first().getByTitle("登录页面 2").waitFor()
  await overview.getByRole("button", { name: "删除分组及全部设计" }).click()
  await dialog.getByRole("button", { name: "继续删除" }).click()
  assert.equal(await promoted.locator("[data-design-session-id]").count(), 2)
  await dialog.getByRole("button", { name: "确认永久删除" }).click()
  await dialog
    .getByRole("alert")
    .filter({ hasText: /1 个删除失败.*模拟清理失败/ })
    .waitFor()
  assert.equal(await row(1).count(), 0)
  assert.equal(await row(2).count(), 1)
  await dialog.getByRole("button", { name: "重试" }).click()
  await promoted.waitFor({ state: "detached" })
  await dialog.waitFor({ state: "detached" })
  assert.equal(
    manager.list().some((item) => [id(1), id(2)].includes(item.id)),
    false
  )

  await sidebar.getByRole("button", { name: "新建分组" }).click()
  await saveName("测试解散")
  await menu(row(3), "移入分组 · 测试解散")
  await group("测试解散").getByTitle("登录页面 3", { exact: true }).waitFor()
  await overview.getByRole("button", { name: "解散分组", exact: true }).click()
  await dialog.getByRole("button", { name: "解散", exact: true }).click()
  await dialog.waitFor({ state: "detached" })
  await group("测试解散").waitFor({ state: "detached" })
  await row(3).waitFor()
  assert.deepEqual(await headings.allTextContents(), [])

  await sidebar.getByRole("button", { name: "批量选择" }).click()
  for (const i of [3, 4]) await row(i).getByRole("checkbox").check()
  await sidebar.getByRole("button", { name: "删除 (2)" }).click()
  await dialog.getByRole("button", { name: "删除", exact: true }).click()
  await dialog.waitFor({ state: "detached" })
  assert.equal((await row(3).count()) + (await row(4).count()), 0)
  assert.equal(await page.evaluate(() => Reflect.get(window, "sidebarPreviewCount")), 0)
  console.log(
    "PASS sidebar search, no previews, pin, move, promote, reorder, dissolve, cascade retry and batch delete"
  )
}
