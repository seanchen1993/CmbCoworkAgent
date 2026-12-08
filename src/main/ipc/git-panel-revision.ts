import { realpath } from "node:fs/promises"

type RunGit = (scope: string, args: string[], options: { silent: boolean }) => Promise<string>

export async function readGitPanelRevision(scope: string, runGit: RunGit): Promise<string> {
  const missingRef = (error: unknown): string => {
    if ((error as { code?: unknown }).code === 1) return ""
    throw error
  }
  const [branch, head, gitDir] = await Promise.all([
    runGit(scope, ["symbolic-ref", "-q", "HEAD"], { silent: true }).catch(missingRef),
    runGit(scope, ["rev-parse", "--verify", "--quiet", "HEAD"], { silent: true }).catch(missingRef),
    runGit(scope, ["rev-parse", "--absolute-git-dir"], { silent: true })
  ])
  if (!branch.trim() && !head.trim()) throw new Error("无法确认当前提交分支")
  return JSON.stringify([await realpath(gitDir.trimEnd()), branch.trimEnd(), head.trimEnd()])
}

// Workspace rows are relative to the physical directory displayed in the panel.
export function workspacePanelRevision(scope: string, revision: string): string {
  return JSON.stringify([scope, revision])
}
