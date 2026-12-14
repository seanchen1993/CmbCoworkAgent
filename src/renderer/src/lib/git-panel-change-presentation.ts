import {
  isGitPanelConflictXY,
  type GitPanelFileSummary
} from "../../../shared/git-panel-change-metadata"

const legacyStatusLabels = {
  added: "新增",
  modified: "修改",
  deleted: "删除",
  renamed: "重命名",
  copied: "复制",
  untracked: "未跟踪"
} as const

const statusLabels = {
  ...legacyStatusLabels,
  typeChanged: "类型变化",
  conflicted: "冲突",
  unknown: "未知"
} as const

type ChangeKind = keyof typeof statusLabels

const sideKinds: Record<string, ChangeKind | undefined> = {
  A: "added",
  M: "modified",
  D: "deleted",
  R: "renamed",
  C: "copied",
  T: "typeChanged"
}

const conflictReasons: Record<string, string> = {
  DD: "双方删除",
  AU: "本方新增",
  UD: "对方删除",
  UA: "对方新增",
  DU: "本方删除",
  AA: "双方新增",
  UU: "双方修改"
}

export interface GitPanelChangePresentation {
  kind: ChangeKind
  label: string
  shortLabel?: string
  detail?: string
  pathChange?: "copied" | "renamed"
}

function parentPath(path: string): string {
  return path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1)
}

export function getGitPanelChangePresentation(
  file: GitPanelFileSummary
): GitPanelChangePresentation {
  const { xy, companionXY, previousPath } = file
  const renameLabel = previousPath
    ? parentPath(file.path) === parentPath(previousPath)
      ? "改名"
      : "移动"
    : "重命名"
  if (xy && isGitPanelConflictXY(xy)) {
    return { kind: "conflicted", label: "冲突", detail: conflictReasons[xy] }
  }
  if ((xy === "D " && companionXY === "??") || (xy === "??" && companionXY === "D ")) {
    return {
      kind: "deleted",
      label: "删除/未跟踪",
      shortLabel: "D/??",
      detail: "暂存区删除 · 工作区未跟踪"
    }
  }
  if (file.inferredMove) {
    return { kind: "renamed", label: renameLabel, detail: "根据内容推断", pathChange: "renamed" }
  }
  if (xy === "??") return { kind: "untracked", label: "未跟踪" }
  if (xy === undefined) {
    const status = file.status
    const kind =
      status && Object.prototype.hasOwnProperty.call(legacyStatusLabels, status) ? status : "unknown"
    return {
      kind,
      label: kind === "renamed" ? renameLabel : statusLabels[kind],
      pathChange: kind === "renamed" || kind === "copied" ? kind : undefined
    }
  }
  const indexKind = sideKinds[xy[0]]
  const worktreeKind = sideKinds[xy[1]]
  if (xy.length !== 2 || (!indexKind && xy[0] !== " ") || (!worktreeKind && xy[1] !== " ")) {
    return { kind: "unknown", label: "未知" }
  }
  const kind = indexKind ?? worktreeKind
  if (!kind) return { kind: "unknown", label: "未知" }
  const labelFor = (side: ChangeKind) => (side === "renamed" ? renameLabel : statusLabels[side])
  const compound = indexKind && worktreeKind && indexKind !== worktreeKind
  return {
    kind,
    label: compound ? `${labelFor(indexKind)}/${labelFor(worktreeKind)}` : labelFor(kind),
    shortLabel: compound ? xy : undefined,
    detail: [
      indexKind && `暂存区${labelFor(indexKind)}`,
      worktreeKind && `工作区${labelFor(worktreeKind)}`
    ]
      .filter(Boolean)
      .join(" · "),
    pathChange: xy.includes("R") ? "renamed" : xy.includes("C") ? "copied" : undefined
  }
}
