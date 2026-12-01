import { describe, expect, it } from "vitest"
import { consumeShellExecutionPlan, runWithShellExecutionPlan } from "./shell-execution-plan"

describe("approved shell execution plan", () => {
  const plan = {
    command: "echo value",
    cwd: "/workspace",
    sandboxMode: "none",
    shellSyntax: "posix" as const
  }

  it("permits exactly one consumption of the approved command", async () => {
    await runWithShellExecutionPlan(plan, async () => {
      expect(
        consumeShellExecutionPlan(plan.command, plan.cwd, plan.sandboxMode, plan.shellSyntax)
      ).toBe("approved")
      expect(
        consumeShellExecutionPlan(plan.command, plan.cwd, plan.sandboxMode, plan.shellSyntax)
      ).toBe("changed")
    })
    expect(
      consumeShellExecutionPlan(plan.command, plan.cwd, plan.sandboxMode, plan.shellSyntax)
    ).toBe("absent")
  })

  it.each([
    { command: "echo different" },
    { cwd: "/other" },
    { sandboxMode: "readonly" },
    { shellSyntax: "powershell" as const }
  ])("rejects changed execution context %j", async (change) => {
    await runWithShellExecutionPlan(plan, async () => {
      const changed = { ...plan, ...change }
      expect(
        consumeShellExecutionPlan(
          changed.command,
          changed.cwd,
          changed.sandboxMode,
          changed.shellSyntax
        )
      ).toBe("changed")
    })
  })

  it("keeps concurrent approvals independent", async () => {
    await Promise.all(
      ["first", "second"].map((command) =>
        runWithShellExecutionPlan({ ...plan, command }, async () => {
          await Promise.resolve()
          expect(
            consumeShellExecutionPlan(command, plan.cwd, plan.sandboxMode, plan.shellSyntax)
          ).toBe("approved")
        })
      )
    )
  })
})
