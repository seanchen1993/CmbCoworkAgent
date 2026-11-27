import type { AgentAutoCommitRepoResult } from "../../shared/auto-commit-types"
import { withoutGitRepositoryOverrides } from "./git-environment"
import { runRecoverableGitPush } from "./git-push-recovery"

export function backgroundGitPushOwner(threadId: string): string {
  return `auto-commit:${threadId}`
}

export async function pushAutoCommit(
  threadId: string,
  repoPath: string,
  env: NodeJS.ProcessEnv
): Promise<Pick<AgentAutoCommitRepoResult, "pushed" | "pushError" | "pushRecovery">> {
  try {
    const result = await runRecoverableGitPush({
      cwd: repoPath,
      args: ["push"],
      env: withoutGitRepositoryOverrides(env, "workspace"),
      owner: backgroundGitPushOwner(threadId)
    })
    if (result.success) return { pushed: true }
    return {
      pushed: false,
      pushError: result.error || "推送失败",
      ...(result.retryId && {
        pushRecovery: { repoPath, retryId: result.retryId, kind: result.kind }
      })
    }
  } catch {
    // The commit is already durable even if setting up its push failed.
    return { pushed: false, pushError: "无法启动推送，请在 Git 面板重试" }
  }
}
