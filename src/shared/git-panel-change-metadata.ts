/** Read-only snapshot metadata. Git operations use their existing status and path rules. */
export interface GitPanelChangeMetadata {
  /** Raw porcelain index/worktree columns, including their spaces. */
  xy?: string
  /** Another porcelain record at this path, such as a staged deletion under an untracked file. */
  companionXY?: string
  /** The displayed move pairs two entries by content rather than a Git rename record. */
  inferredMove?: boolean
}

export type GitPanelFileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "untracked"

export interface GitPanelFileSummary extends GitPanelChangeMetadata {
  path: string
  previousPath?: string
  status?: GitPanelFileStatus
}

export interface GitPanelFileDiffSummary extends GitPanelFileSummary {
  diff: string
  diffLoaded?: boolean
  additions: number
  deletions: number
}

const unmergedStatuses = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"])

export function isGitPanelConflictXY(xy?: string): boolean {
  return xy !== undefined && unmergedStatuses.has(xy)
}

export function getGitPanelFileOperationPaths(file: GitPanelFileSummary): string[] {
  return file.status === "renamed" && file.previousPath
    ? [file.previousPath, file.path]
    : [file.path]
}
