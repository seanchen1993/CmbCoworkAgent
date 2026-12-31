import { PageObservation } from "./page-observation"
import { executePageAction } from "./page-actions"
import { pageTools } from "./page-tools"

export { PageChangedDuringObservation } from "./page-observation"

/** Bot callers can supply only references issued for their current page and
 * ownership generation. Workbench selectors, tabs and file outputs are not grants. */
export class OwnedPageAutomation extends PageObservation {
  async run(name: string, input: Record<string, unknown>, check: () => void): Promise<string[]> {
    const tool = pageTools.find((item) => item.name === name)
    if (!tool) throw new Error("不支持的浏览器动作：" + name)
    check()
    if (input.filename !== undefined)
      throw new Error("浏览器输出文件必须经过当前工作目录的文件工具")
    const { ref, startRef, endRef, fields, ...params } = input
    if (name === "browser_drag") {
      params.startTarget = startRef
      params.endTarget = endRef
    } else if (name === "browser_fill_form") {
      params.fields = Array.isArray(fields)
        ? fields.map(({ ref, ...field }) => ({ ...field, target: ref }))
        : fields
    } else if (ref !== undefined || "target" in params) {
      params.target = ref
    }
    const action = tool.parse(params)
    if (action.name !== "browser_wait_for") this.markChanged()
    const result = await executePageAction(
      this.page,
      action,
      (target) => this.locator(target),
      check
    )
    return result === undefined ? [] : [result]
  }
}
