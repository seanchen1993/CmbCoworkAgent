/** Compatibility for recorder output that cannot be replayed as a direct locator action. */
export function adaptRecordedScriptForPlayback(script: string): string {
  return script.split(/\r?\n/u).map((line) => {
    const trimmed = line.trim()
    const indent = line.slice(0, line.length - line.trimStart().length)

    const choice = /^await\s+(page(?:\.\w+\([^;]*?\)|\.locator\([^;]*?\))+?)\.(click|check|uncheck)\(\);$/u.exec(trimmed)
    if (!choice) return line
    const locator = choice[1]!
    const isChoice = /\.getByRole\(\s*['"](?:radio|checkbox)['"]/u.test(locator)
      || /\.locator\(\s*['"]input(?:\[|\.)/u.test(locator)
    if (!isChoice) return line
    const hiddenChoice = /\.getByRole\(\s*['"](?:radio|checkbox)['"]/u.test(locator)
      ? `!await ${locator}.isVisible()`
      : `!await ${locator}.isVisible() && ['radio', 'checkbox'].includes(await ${locator}.getAttribute('type') || '')`
    return `${indent}await (${hiddenChoice} ? ${locator}.locator('xpath=ancestor::label[1]') : ${locator}).${choice[2]}();`
  }).join("\n")
}
