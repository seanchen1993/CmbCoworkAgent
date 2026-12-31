import { setTimeout as delay } from "node:timers/promises"
import type { Locator, Page } from "playwright"
import type { PageToolAction } from "./page-tools"

/** The caller owns page selection and authorization. Resolve each target again
 * before a second input, including Enter after typing and every form field. */
export async function executePageAction(
  page: Page,
  action: PageToolAction,
  locate: (target: string) => Locator,
  check: () => void,
  signal?: AbortSignal
): Promise<string | undefined> {
  const options = signal ? { signal } : {}
  const { name, args } = action
  check()
  switch (name) {
    case "browser_click": {
      const locator = locate(args.target)
      const click = { ...options, button: args.button, modifiers: args.modifiers }
      if (args.doubleClick) await locator.dblclick(click)
      else await locator.click(click)
      break
    }
    case "browser_hover":
      await locate(args.target).hover(options)
      break
    case "browser_drag":
      await locate(args.startTarget).dragTo(locate(args.endTarget), options)
      break
    case "browser_select_option":
      await locate(args.target).selectOption(args.values, options)
      break
    case "browser_type": {
      const target = locate(args.target)
      if (args.slowly) await target.pressSequentially(args.text, options)
      else await target.fill(args.text, options)
      if (args.submit) {
        check()
        await locate(args.target).press("Enter", options)
      }
      break
    }
    case "browser_fill_form":
      for (const field of args.fields) {
        check()
        const target = locate(field.target)
        switch (field.type) {
          case "checkbox":
          case "radio":
            await target.setChecked(field.value === "true", options)
            break
          case "combobox":
            await target.selectOption({ label: field.value }, options)
            break
          default:
            await target.fill(field.value, options)
        }
      }
      break
    case "browser_press_key":
      await page.keyboard.press(args.key)
      break
    case "browser_evaluate": {
      // These callbacks are serialized by Playwright and run only inside the
      // selected web page. Never evaluate the expression in the host process.
      const result = args.target
        ? await locate(args.target).evaluate((element, expression) => {
            const value = globalThis.eval("(" + expression + ")")
            return typeof value === "function" ? value(element) : value
          }, args.function)
        : await page.evaluate((expression) => {
            const value = globalThis.eval("(" + expression + ")")
            return typeof value === "function" ? value() : value
          }, args.function)
      return JSON.stringify(result, null, 2) ?? "undefined"
    }
    case "browser_wait_for": {
      const time = args.time ? Math.min(args.time, 30) * 1000 : undefined
      if (!args.text && !args.textGone) {
        if (!time) throw new Error("请提供等待时长或目标文本。")
        await delay(time, undefined, options)
        break
      }
      const wait = time ? { ...options, timeout: time } : options
      if (args.textGone)
        await page
          .getByText(args.textGone)
          .first()
          .waitFor({ state: "hidden", ...wait })
      if (args.text) {
        check()
        await page
          .getByText(args.text)
          .first()
          .waitFor({ state: "visible", ...wait })
      }
      break
    }
  }
  return undefined
}
