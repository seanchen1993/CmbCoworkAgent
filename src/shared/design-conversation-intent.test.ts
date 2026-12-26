import { describe, expect, it } from "vitest"
import { classifyDesignConversationIntent, isDesignContinuationEdit } from "./design-conversation-intent"

describe("classifyDesignConversationIntent", () => {
  it("routes change summaries and measurements to read-only", () => {
    expect(classifyDesignConversationIntent("都改了哪些地方")).toBe("read_only")
    expect(classifyDesignConversationIntent("请说明改了哪些地方")).toBe("read_only")
    expect(classifyDesignConversationIntent("修改了哪些地方")).toBe("read_only")
    expect(classifyDesignConversationIntent("左上角卡片的字号和色值是多少？")).toBe("read_only")
    expect(classifyDesignConversationIntent("为什么导航栏换行了？")).toBe("read_only")
    expect(classifyDesignConversationIntent("不要修改页面，只回答当前字号")).toBe("read_only")
    expect(classifyDesignConversationIntent("what did you change?")).toBe("read_only")
    expect(classifyDesignConversationIntent("where did you change?")).toBe("read_only")
    expect(classifyDesignConversationIntent("do not modify the page, just explain")).toBe("read_only")
    expect(classifyDesignConversationIntent("不要把按钮改成蓝色，我只想问它现在是什么颜色")).toBe("read_only")
    expect(classifyDesignConversationIntent("刚才加上了什么按钮？")).toBe("read_only")
    expect(classifyDesignConversationIntent("帮我说明一下为什么去掉了边框")).toBe("read_only")
  })

  it("lets explicit edit imperatives win over question wording", () => {
    expect(classifyDesignConversationIntent("请把导航栏改成不换行")).toBe("modify")
    expect(classifyDesignConversationIntent("修改一下标题文案")).toBe("modify")
    expect(classifyDesignConversationIntent("change the card color to blue")).toBe("modify")
    expect(classifyDesignConversationIntent("不要把按钮改蓝，请改成红色")).toBe("modify")
    expect(classifyDesignConversationIntent("don't make it blue, change it to red")).toBe("modify")
  })

  it("keeps ordinary unclear messages ambiguous", () => {
    expect(classifyDesignConversationIntent("继续看看")).toBe("ambiguous")
  })

  it("recognizes references to the preceding read-only answer as edits", () => {
    expect(isDesignContinuationEdit("按你刚才说的改")).toBe(true)
    expect(classifyDesignConversationIntent("就按方案 2 改")).toBe("modify")
    expect(classifyDesignConversationIntent("按方案 2")).toBe("ambiguous")
  })
})
