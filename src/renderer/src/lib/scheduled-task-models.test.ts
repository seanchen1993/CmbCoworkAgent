import { expect, it } from "vitest"
import {
  scheduledTaskModelChoices,
  scheduledTaskModelLabel,
  scheduledTaskModelSelection
} from "./scheduled-task-models"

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
  expect(scheduledTaskModelSelection([configs[0], pro], ultra.id).modelId).toBe(pro.id)
  expect(scheduledTaskModelSelection([configs[0], pro], ultra.id, ultra.id).modelId).toBe("")
})

it.each([null, "", "   "])("requires a choice for a task with no saved model (%j)", (modelId) => {
  const { selected, options } = scheduledTaskModelChoices([ultra], ultra.id, {
    modelId,
    modelSource: "conversation",
    imDeliveryContext: null
  })
  expect(selected).toBeUndefined()
  expect(options).toHaveLength(1)
  expect(options[0]).toMatchObject({ modelId: ultra.id, modelSource: "user" })
})

it.each([
  ["custom:deleted", undefined],
  ["custom:unavailable", "conversation"],
  ["custom:unavailable", "user"]
] as const)(
  "preserves %s and its source %s instead of pinning the default",
  (modelId, modelSource) => {
    const task = { modelId, modelSource, imDeliveryContext: null }
    const unavailable = {
      id: "custom:unavailable",
      name: "停用模型",
      available: false,
      selectable: false
    }
    const { selected, options } = scheduledTaskModelChoices([unavailable, ultra], ultra.id, task)
    expect(selected).toMatchObject({ modelId, modelSource })
    expect(selected?.label).toContain("当前不可用")
    expect(options).toHaveLength(2)
    expect(options[1]).toMatchObject({ modelId: ultra.id, modelSource: "user" })
    expect(scheduledTaskModelChoices([], ultra.id, task).selected).toMatchObject({
      modelId,
      modelSource
    })
  }
)

it.each([undefined, "conversation"] as const)(
  "keeps the original Ultra route distinct from a pin to the same model (source=%s)",
  (modelSource) => {
    const task = { modelId: ultra.id, modelSource, imDeliveryContext: null }
    const { options, selected } = scheduledTaskModelChoices([ultra], pro.id, task)
    expect(selected).toMatchObject({ modelId: ultra.id, modelSource })
    expect(selected?.label).toBe(scheduledTaskModelLabel(task))
    expect(selected?.label).toContain("跟随全局路由")
    const pin = options.find((option) => option.modelSource === "user")
    expect(pin).toMatchObject({ modelId: ultra.id, label: "固定使用闲时模型 Ultra" })
    expect(pin?.value).not.toBe(selected?.value)
    expect(scheduledTaskModelChoices([], pro.id, task).selected).toEqual(selected)
  }
)

it("pins Ultra for new tasks and keeps explicit pins on edit", () => {
  const created = scheduledTaskModelChoices([pro, ultra], ultra.id)
  expect(created.selected).toMatchObject({ modelId: ultra.id, modelSource: "user" })
  expect(
    scheduledTaskModelChoices([pro, ultra], pro.id, {
      modelId: ultra.id,
      modelSource: "user",
      imDeliveryContext: null
    })
  ).toEqual(created)
})

it("does not offer a disabled Ultra pin or apply local routing labels to inbox tasks", () => {
  const local = { modelId: ultra.id, modelSource: "conversation" as const, imDeliveryContext: null }
  const { options, selected } = scheduledTaskModelChoices(
    [{ ...ultra, selectable: false }],
    pro.id,
    local
  )
  expect(options).toEqual([selected])
  expect(selected?.modelSource).toBe("conversation")
  const inbox = scheduledTaskModelChoices([ultra], pro.id, {
    ...local,
    imDeliveryContext: {
      provider: "zhaohu",
      principalId: "p",
      conversationKey: "c",
      inboxThreadId: "t"
    }
  })
  expect(inbox.options).toHaveLength(1)
  expect(inbox.selected).toMatchObject({ label: ultra.name, modelSource: "conversation" })
})

it.each([pro, { ...pro, id: "custom:maodou-ultra", name: "自定义" }])(
  "leaves other model labels and saved sources unchanged for $id",
  (model) => {
    const { options, selected } = scheduledTaskModelChoices([model, ultra], ultra.id, {
      modelId: model.id,
      modelSource: "conversation",
      imDeliveryContext: null
    })
    expect(options).toHaveLength(2)
    expect(selected).toMatchObject({
      label: model.name,
      modelId: model.id,
      modelSource: "conversation"
    })
  }
)
