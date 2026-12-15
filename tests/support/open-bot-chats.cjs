/** @param {import("playwright").Page} page */
async function openBotChats(page) {
  const chats = page.locator(".bots-sidebar .bots-list")
  const entry = page.getByRole("button", { name: "Bots 工作区", exact: true })
  // The hub can remember either view. An unread badge adds text to the Bots button.
  const switchToBots = page
    .getByRole("group", { name: "视图切换", exact: true })
    .getByRole("button", { name: /^Bots/, pressed: false })
  const hub = chats.or(switchToBots).filter({ visible: true }).first()

  await hub.or(entry).first().waitFor()
  if (!(await hub.isVisible())) {
    await entry.click()
    await hub.waitFor()
  }
  if (!(await chats.isVisible())) await switchToBots.click()
  await chats.waitFor()
  return chats
}

module.exports = { openBotChats }
