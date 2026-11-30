import { beforeEach, describe, expect, it, vi } from "vitest"
import { pushAutoCommit } from "./background-git-push"
import { runRecoverableGitPush } from "./git-push-recovery"

vi.mock("./git-push-recovery", () => ({ runRecoverableGitPush: vi.fn() }))

describe("background push after a successful commit", () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it("keeps Git's configured destination and returns the failing repository's recovery", async () => {
    vi.mocked(runRecoverableGitPush).mockResolvedValue({
      success: false,
      error: "需要登录",
      kind: "auth-required",
      retryId: "retry-1"
    })
    const result = await pushAutoCommit("thread", "/workspace/child", { GIT_DIR: "/another/repo" })
    expect(runRecoverableGitPush).toHaveBeenCalledWith({
      cwd: "/workspace/child",
      args: ["push"],
      env: {},
      owner: "auto-commit:thread"
    })
    expect(result).toEqual({
      pushed: false,
      pushError: "需要登录",
      pushRecovery: { repoPath: "/workspace/child", retryId: "retry-1", kind: "auth-required" }
    })
  })

  it("preserves partial success and keeps unexpected command output out of the result", async () => {
    vi.mocked(runRecoverableGitPush).mockRejectedValue(new Error("sensitive command output"))
    await expect(pushAutoCommit("thread", "/repo", {})).resolves.toEqual({
      pushed: false,
      pushError: "无法启动推送，请在 Git 面板重试"
    })
    vi.mocked(runRecoverableGitPush).mockResolvedValue({ success: true })
    await expect(pushAutoCommit("thread", "/repo", {})).resolves.toEqual({ pushed: true })
  })
})
