import { describe, expect, it } from "vitest"
import { extractApprovedGitPushArgs } from "./exec-policy"

describe("approved push arguments", () => {
  it.each(["posix", "powershell", "cmd"] as const)("preserves literal pushes in %s", (syntax) => {
    expect(extractApprovedGitPushArgs("git push", syntax)).toEqual(["push"])
    expect(
      extractApprovedGitPushArgs('git -C "nested repo" push -u fork HEAD:refs/heads/review', syntax)
    ).toEqual(["push", "-u", "fork", "HEAD:refs/heads/review"])
    expect(extractApprovedGitPushArgs("git push -u origin feat/登录", syntax)).toEqual([
      "push",
      "-u",
      "origin",
      "feat/登录"
    ])
    expect(extractApprovedGitPushArgs("git push 团队 HEAD:refs/heads/审核", syntax)).toEqual([
      "push",
      "团队",
      "HEAD:refs/heads/审核"
    ])
  })

  it.each([
    "git push --mirror",
    "git push origin +main",
    "git push --delete fork review",
    "git push origin :review",
    "git push $REMOTE main",
    "git -c remote.origin.mirror=true push",
    "git push https://host/project HEAD",
    "git push origin main && echo done"
  ])("does not silently reinterpret %s", (command) => {
    expect(extractApprovedGitPushArgs(command)).toBeNull()
  })
})
