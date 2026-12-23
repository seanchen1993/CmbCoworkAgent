import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { BotClient, BotDefinition } from "../../../shared/bots/contracts"
import type { CreateZhaohuGroupOptions } from "../../../shared/bots/im-create-group"
import { ZhaohuGroupForm } from "../components/bots/ZhaohuGroupDialog"
import {
  openCreateZhaohuGroup,
  prepareCandidates,
  useZhaohuGroupRequest
} from "./create-zhaohu-group"

vi.mock("../components/bots/BotAvatar", () => ({ BotAvatar: () => null }))

const bot = { id: "bot", name: "客户经营助手", threadId: "bot-thread" } as BotDefinition
const form = (options: CreateZhaohuGroupOptions) =>
  renderToStaticMarkup(
    createElement(ZhaohuGroupForm, {
      options,
      ready: { bots: [bot], scope: "owner" },
      client: {} as BotClient,
      busy: false,
      onBusy: vi.fn(),
      onResult: vi.fn(),
      onCancel: vi.fn()
    })
  )

afterEach(() => useZhaohuGroupRequest.getState().pending?.finish({ status: "cancelled" }))

describe("创建招乎协作群", () => {
  it("keeps the first request stable and discards candidates after finishing", async () => {
    const options = { groupName: "需求群", candidates: [{ openId: "o_1", name: "张三" }] }
    const first = openCreateZhaohuGroup(options)
    options.candidates[0].name = "王五"
    const dialog = useZhaohuGroupRequest.getState().pending!
    expect(dialog.options.candidates?.[0].name).toBe("张三")
    expect(await openCreateZhaohuGroup({ groupName: "另一个群" })).toMatchObject({
      status: "failed"
    })
    dialog.finish({ status: "pending", message: "群聊已创建，Bot 待接入" })
    expect((await first).status).toBe("pending")
    expect(useZhaohuGroupRequest.getState().pending).toBeNull()
    const next = openCreateZhaohuGroup({})
    dialog.finish({ status: "failed" })
    useZhaohuGroupRequest.getState().pending!.finish({ status: "cancelled" })
    expect((await next).status).toBe("cancelled")
  })
  it("deduplicates by OpenID and never resolves users by an employee number or name", () => {
    const { candidates, invalid } = prepareCandidates([
      { openId: "o_1", name: "同名" },
      { openId: "o_2", name: "同名" },
      { openId: " o_1 ", name: "同名", selected: true },
      { openId: "", name: "李四", employeeId: "o_3" },
      { openId: "o_4,o_5", name: "王五" }
    ])
    expect(candidates).toEqual([
      { openId: "o_1", name: "同名", selected: true },
      { openId: "o_2", name: "同名" }
    ])
    expect(invalid).toHaveLength(2)
  })
  it("keeps the default welcome separate from the private background and preselects one of three modes", () => {
    const html = form({
      groupName: "新群",
      source: { type: "product_mode", id: "123" },
      businessContext: {
        title: "客户经营分析报表优化",
        description: "内部详情",
        links: ["https://example.com/private"]
      }
    })
    const preview = html.match(/<textarea[^>]*>([^<]*)<\/textarea>/)?.[1]
    expect(preview).toContain("大家好，我是客户经营助手 👋")
    expect(preview).toContain("本群用于协作推进「客户经营分析报表优化」需求。")
    expect(preview).not.toContain("内部详情")
    expect(preview).not.toContain("https://")
    expect(html.match(/type="radio"/g)).toHaveLength(3)
    expect(html).toMatch(/type="radio"[^>]*checked=""[^>]*value="blank"/)
    expect(form({ defaultContextMode: "current" })).toMatch(
      /type="radio"[^>]*checked=""[^>]*value="current"/
    )
    expect(html).toContain("带入业务背景")
    expect(html).toContain("内部详情")
  })
  it("supports a custom welcome or an explicit opt out and a bounded candidate page", () => {
    const html = form({
      groupName: "协作群",
      openingMessage: false,
      candidates: Array.from({ length: 80 }, (_, i) => ({
        name: "员工" + i,
        openId: "private_id_" + i,
        selected: i === 79
      }))
    })
    expect(html).not.toContain("带入业务背景")
    expect(html).not.toContain("<textarea")
    expect(html).toContain("只看已选 · 1")
    expect(html).toContain("员工19")
    expect(html).not.toContain("员工20")
    expect(html).not.toContain("private_id_")
    expect(form({ groupName: "测试群", openingMessage: "大家好" })).toContain("大家好</textarea>")
  })
})
