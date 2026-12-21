import { expect, it } from "vitest"
import { scheduledTaskModelSelection } from "./scheduled-task-models"

const pro = { id: "builtin:idle-ultra", name: "码豆模型PRO", available: true }
const ultra = {
  id: "builtin:maodou-ultra",
  name: "闲时模型 Ultra",
  available: false,
  selectable: true
}

it("offers Ultra before opening time and preserves it for existing schedules", () => {
  const configs = [pro, ultra]
  expect(scheduledTaskModelSelection(configs, pro.id)).toEqual({ models: configs, modelId: pro.id })
  expect(scheduledTaskModelSelection(configs, ultra.id).modelId).toBe(ultra.id)
  expect(scheduledTaskModelSelection(configs, pro.id, ultra.id).modelId).toBe(ultra.id)
})

it("excludes unconfigured models and supports catalogs without a selectable flag", () => {
  const configs = [
    { ...ultra, selectable: false },
    { ...pro, available: false }
  ]
  expect(scheduledTaskModelSelection(configs, pro.id, ultra.id)).toEqual({
    models: [],
    modelId: ""
  })
  expect(scheduledTaskModelSelection([configs[0], pro], ultra.id, ultra.id).modelId).toBe(pro.id)
})
