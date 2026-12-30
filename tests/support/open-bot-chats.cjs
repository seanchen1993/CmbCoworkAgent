/** @param {import("playwright").Page} page */
async function openBotChats(page) {
  const chats = page.locator(".bots-sidebar .bots-list")
  const entry = page.getByRole("button", { name: "Bots 工作区", exact: true })
  // The hub can remember either view. An unread badge adds text to the Bots button.
  const switchToBots = page
    .getByRole("group", { name: "视图切换", exact: true })
    .getByRole("button", { name: /^Bots/, pressed: false })
  // A fresh profile opens a modal over the view switcher.
  const guide = page.getByRole("dialog", { name: "了解 Bot 与项目", exact: true })
  const hub = guide.or(chats).or(switchToBots).filter({ visible: true }).first()

  await hub.or(entry).filter({ visible: true }).first().waitFor()
  if (!(await hub.isVisible())) {
    await entry.click()
    await hub.waitFor()
  }
  if (await guide.isVisible()) {
    await guide.getByRole("button", { name: "我知道了", exact: true }).click()
    await guide.waitFor({ state: "hidden" })
  }
  if (!(await chats.isVisible())) await switchToBots.click()
  await chats.waitFor()
  return chats
}

module.exports = { openBotChats }
