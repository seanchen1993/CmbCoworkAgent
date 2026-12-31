import { describe, expect, it, vi } from "vitest"
import { getSystemPrompt } from "./runtime"
import { BOT_COMMUNICATION_PROMPT } from "./bot-communication-prompt"
import { renderBaseSystemPrompt } from "./system-prompt"
import { withBotTemplate } from "../bots/template-scope"
import type { BotDefinition } from "../../shared/bots/contracts"

describe("Bot communication role selection", () => {
  it.each(["standard", "shell-first", "shell-first-relaxed"] as const)(
    "keeps the workbench browser priority out of Bot turns (%s)",
    (toolStrategy) => {
      const options = { toolStrategy, includeCurrentTime: false, includeSubagents: false }
      const prompt = () => getSystemPrompt("/workspace", "none", options)
      const workbench = prompt()
      const heading = "### Browser Operation Priority"
      expect(workbench).toContain(heading)
      const expected = workbench.replace(/### Browser Operation Priority[\s\S]*?(?=### File Tools)/, "")
      expect(getSystemPrompt("/workspace", "none", { ...options, botTaskExecution: true })).toBe(expected)
      // Group and routine execution may have a Bot scope without a task_execution event.
      expect(withBotTemplate({ id: "bot" } as BotDefinition, prompt)).toBe(expected)
      const main = getSystemPrompt("/workspace", "none", { ...options, botCommunication: true })
      expect(main).not.toContain(heading)
      expect(main).toContain("Browser operations always belong to the executing task")
      expect(prompt()).toBe(workbench)
    }
  )
  it("keeps the main Bot prefix stable across turns without changing ordinary runtime time policy", () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date("2026-11-17T01:00:00Z"))
      const main = getSystemPrompt("/workspace", "none", { botCommunication: true })
      const ordinary = getSystemPrompt("/workspace", "none")
      const project = getSystemPrompt("/workspace", "none", { includeCurrentTime: false })
      vi.setSystemTime(new Date("2026-11-17T02:00:00Z"))
      expect(getSystemPrompt("/workspace", "none", { botCommunication: true })).toBe(main)
      expect(main).not.toContain("- Current time:")
      expect(getSystemPrompt("/workspace", "none")).not.toBe(ordinary)
      expect(ordinary).toContain("- Current time:")
      expect(getSystemPrompt("/workspace", "none", { includeCurrentTime: false })).toBe(project)
      expect(project).not.toContain(BOT_COMMUNICATION_PROMPT)
    } finally { vi.useRealTimers() }
  })
  it("replaces the execution persona while retaining the environment and Shell contract", () => {
    const shared = { includeCurrentTime: false, includeMemory: false, includeSubagents: false }
    const main = getSystemPrompt("/workspace", "none", { ...shared, botCommunication: true })
    const executor = getSystemPrompt("/workspace", "none", shared)
    expect(main).toContain(BOT_COMMUNICATION_PROMPT)
    expect(executor).not.toContain(BOT_COMMUNICATION_PROMPT)
    expect(executor).toContain(renderBaseSystemPrompt({ includeSubagents: false }))
    expect(main).not.toContain(renderBaseSystemPrompt({ includeSubagents: false }))
    expect(main).toBe(getSystemPrompt("/another-task", "none", { ...shared, botCommunication: true }))
    expect(main).toContain("Host environment:")
    expect(main).toContain("run_in_background")
    expect(main).toContain("short Shell query")
    expect(main).toContain("Judge the scope of attachment work")
    expect(main).toContain("inputFileIds")
    expect(main).not.toContain("even when several file program or image calls are needed")
    expect(main).toContain("Honor an explicit request to work inline within these capabilities")
    expect(main).toContain("bot_work_result_select_files")
  })
})
