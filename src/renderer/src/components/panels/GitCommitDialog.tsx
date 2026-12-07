import { useEffect, useState, type ReactNode } from "react"
import { AlertTriangle, CheckCircle2, Loader2 } from "lucide-react"
import { Dialog, DialogContent } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from "@/components/ui/select"
import { TaskCardPicker } from "@/components/git/TaskCardPicker"
import { cn } from "@/lib/utils"
import type { GitCommitHistoryRecord } from "../../../../shared/git-commit-history"
import type { TaskCardItem } from "../../../../shared/task-card-types"

const COMMIT_TYPES = [
  { value: "fix", label: "fix" },
  { value: "feat", label: "feat" },
  { value: "refactor", label: "refactor" },
  { value: "docs", label: "docs" },
  { value: "style", label: "style" },
  { value: "test", label: "test" },
  { value: "chore", label: "chore" }
] as const

export type CommitType = (typeof COMMIT_TYPES)[number]["value"]

const NO_COMMIT_TYPE_VALUE = "__no_commit_type__"
const ALL_COMMIT_REPOSITORIES = "__all_commit_repositories__"
const CURRENT_COMMIT_REPOSITORY = "__current_commit_repository__"

export interface GitCommitDraft {
  cardNumber: string
  commitType: CommitType | ""
  commitMessage: string
}

export interface GitCommitRepositoryOption {
  path: string
  displayPath: string
  gitRoot: string
}

interface GitCommitDialogProps {
  open: boolean
  running: boolean
  submitDisabled?: boolean
  branch: string
  fileCount: number
  additions: number
  deletions: number
  cardNumber: string
  commitType: CommitType | ""
  commitMessage: string
  commitHistory: GitCommitHistoryRecord[]
  preferredTaskText?: string
  repositories?: GitCommitRepositoryOption[]
  repositoryPath?: string | null
  repositoryLoading?: boolean
  isWorktree?: boolean
  onOpenChange: (open: boolean) => void
  onRepositoryPathChange?: (value: string) => void
  onSelectAllRepositories?: () => void
  currentRepositoryLabel?: string
  repositoryGroups?: ReactNode
  complete?: boolean
  formLocked?: boolean
  onCardNumberChange: (value: string, card?: TaskCardItem | null) => void
  onCommitTypeChange: (value: CommitType | "") => void
  onCommitMessageChange: (value: string) => void
  onHistorySelect: (record: GitCommitHistoryRecord) => void
  onSubmit: () => void
}

export function GitCommitDialog({
  open,
  running,
  submitDisabled = false,
  branch,
  fileCount,
  additions,
  deletions,
  cardNumber,
  commitType,
  commitMessage,
  commitHistory,
  preferredTaskText,
  repositories = [],
  repositoryPath,
  repositoryLoading = false,
  isWorktree = false,
  onOpenChange,
  onRepositoryPathChange,
  onSelectAllRepositories,
  currentRepositoryLabel,
  repositoryGroups,
  complete = false,
  formLocked = false,
  onCardNumberChange,
  onCommitTypeChange,
  onCommitMessageChange,
  onHistorySelect,
  onSubmit
}: GitCommitDialogProps): React.JSX.Element {
  const [dialogContent, setDialogContent] = useState<HTMLDivElement | null>(null)
  const [selectedHistoryId, setSelectedHistoryId] = useState<string | undefined>(undefined)
  const [submitAttempted, setSubmitAttempted] = useState(false)
  const cardValue = cardNumber.trim()
  const messageValue = commitMessage.trim()
  const commitSubject = commitType
    ? `${commitType}:${messageValue || "<message>"}`
    : messageValue || "<message>"
  const finalMessagePreview = cardValue ? `${cardValue} #comment ${commitSubject} #CMBDevClaw` : ""
  const noSelectedFiles = fileCount <= 0
  const cardInvalid = !noSelectedFiles && !cardValue
  const messageInvalid = !noSelectedFiles && !messageValue
  const cardMissing = submitAttempted && cardInvalid
  const messageMissing = submitAttempted && messageInvalid
  const repositoryRequired = repositories.length > 1
  const repositoryInvalid = repositoryRequired && !repositoryPath
  const repositoryMissing = submitAttempted && repositoryInvalid
  const commitBlocked = repositoryInvalid || cardInvalid || messageInvalid || noSelectedFiles
  const historySelectValue =
    selectedHistoryId && commitHistory.some((record) => record.id === selectedHistoryId)
      ? selectedHistoryId
      : undefined

  useEffect(() => {
    if (open) return

    const timer = window.setTimeout(() => {
      setSelectedHistoryId(undefined)
      setSubmitAttempted(false)
    }, 0)

    return () => {
      window.clearTimeout(timer)
    }
  }, [open])

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!running) onOpenChange(next) }}>
      <DialogContent
        ref={setDialogContent}
        className={cn("sm:max-w-lg rounded-2xl border border-border bg-background p-0 shadow-xl overflow-visible",
          repositoryGroups && "max-h-[92vh] sm:max-w-2xl overflow-y-auto")}
        aria-label={repositoryGroups ? "全部仓库提交" : "Git Commit"}
      >
        <div className="px-5 py-4 border-b border-border/70">
          <div className="text-[16px] font-semibold">Git Commit</div>
        </div>

        {repositoryGroups ?? <div className="rounded-xl border border-border/70 bg-muted/25 p-3 mx-4 space-y-2">
          {(repositoryRequired || onSelectAllRepositories) && (
            <div className="space-y-1.5 pb-2 border-b border-border/60">
              <div className="flex items-center justify-between text-xs">
                <label htmlFor="git-commit-repository" className="font-medium text-foreground">
                  提交仓库
                </label>
                <span
                  className={cn(
                    "text-[11px]",
                    repositoryMissing ? "text-destructive" : "text-muted-foreground"
                  )}
                >
                  必填
                </span>
              </div>
              <Select
                value={repositoryRequired ? repositoryPath ?? undefined : CURRENT_COMMIT_REPOSITORY}
                onValueChange={(value) => {
                  if (value === ALL_COMMIT_REPOSITORIES) onSelectAllRepositories?.()
                  else if (value !== CURRENT_COMMIT_REPOSITORY) onRepositoryPathChange?.(value)
                }}
                disabled={running}
              >
                <SelectTrigger
                  id="git-commit-repository"
                  className={cn(
                    "w-full bg-background",
                    repositoryMissing && "border-destructive/50 focus-visible:ring-destructive/40"
                  )}
                >
                  <SelectValue placeholder="选择本次 Commit 的目标仓库" />
                </SelectTrigger>
                <SelectContent>
                  {onSelectAllRepositories && (
                    <SelectItem value={ALL_COMMIT_REPOSITORIES}>全部仓库</SelectItem>
                  )}
                  {!repositoryRequired && (
                    <SelectItem value={CURRENT_COMMIT_REPOSITORY}>{currentRepositoryLabel || "当前仓库"}</SelectItem>
                  )}
                  {repositoryRequired && repositories.map((repository) => (
                    <SelectItem key={repository.path} value={repository.path}>
                      {repository.displayPath}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {repositoryMissing && (
                <div className="text-[11px] leading-5 text-muted-foreground">
                  请选择提交范围。
                </div>
              )}
            </div>
          )}
          <div className="flex items-center justify-between gap-3 text-xs">
            <span className="text-muted-foreground">分支</span>
            <span
              className="font-mono text-foreground truncate max-w-[300px]"
              title={branch || "-"}
            >
              {repositoryLoading ? "读取中..." : branch || "-"}
            </span>
          </div>
          {isWorktree && (
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="text-muted-foreground">工作区类型</span>
              <span className="font-medium text-blue-600 dark:text-blue-400">Git Worktree</span>
            </div>
          )}
          <div className="flex items-center justify-between gap-3 text-xs">
            <span className="text-muted-foreground">变更</span>
            <span className="font-medium">
              <span>{fileCount} 文件</span>
              <span className="ml-2 text-emerald-600 dark:text-emerald-400">+{additions}</span>
              <span className="ml-1 text-rose-600 dark:text-rose-400">-{deletions}</span>
            </span>
          </div>
        </div>}

        <form
          className="px-5 py-4 space-y-4"
          onSubmit={(e) => {
            e.preventDefault()
          }}
        >
          {commitHistory.length > 0 && (
            <div className="space-y-1.5 mb-6 border-b pb-4">
              <div className={"flex items-center"}>
                <label htmlFor="git-commit-history" className="text-xs font-medium text-foreground">
                  选择复用 历史 commit
                </label>
              </div>
              <Select
                disabled={running || formLocked}
                value={historySelectValue}
                onValueChange={(recordId) => {
                  setSelectedHistoryId(recordId)
                  const record = commitHistory.find((item) => item.id === recordId)
                  if (record) onHistorySelect(record)
                }}
              >
                <SelectTrigger id="git-commit-history" className="w-full">
                  <SelectValue placeholder="选择历史 commit" />
                </SelectTrigger>
                <SelectContent className="w-[var(--radix-select-trigger-width)] max-w-[min(32rem,calc(100vw-2rem))]">
                  {commitHistory.map((record) => (
                    <SelectItem
                      key={record.id}
                      value={record.id}
                      className="whitespace-normal break-words pr-8"
                    >
                      {record.fullMessage}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="git-card-number" className="font-medium text-foreground">
                任务卡片
              </label>
              <span
                className={cn(
                  "text-[11px]",
                  cardMissing ? "text-destructive" : "text-muted-foreground"
                )}
              >
                必填
              </span>
            </div>
            <TaskCardPicker
              portalContainer={dialogContent}
              value={cardNumber}
              onValueChange={(nextValue, card) => onCardNumberChange(nextValue, card)}
              preferredText={preferredTaskText}
              autoSelect={false}
              disabled={running || formLocked}
              placeholder="选择任务卡片"
              className={cn(
                cardMissing && "border-destructive/50 focus-visible:ring-destructive/40"
              )}
            />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="git-commit-type" className="font-medium text-foreground">
                提交类型
              </label>
              <span className="text-[11px] text-muted-foreground">可选</span>
            </div>
            <Select
              disabled={running || formLocked}
              value={commitType || NO_COMMIT_TYPE_VALUE}
              onValueChange={(value) => {
                onCommitTypeChange(value === NO_COMMIT_TYPE_VALUE ? "" : (value as CommitType))
              }}
            >
              <SelectTrigger id="git-commit-type" className="w-full">
                <SelectValue placeholder="选择提交类型" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_COMMIT_TYPE_VALUE}>不填写</SelectItem>
                {COMMIT_TYPES.map((type) => (
                  <SelectItem key={type.value} value={type.value}>
                    {type.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <label htmlFor="git-message" className="font-medium text-foreground">
                提交消息
              </label>
              <span
                className={cn(
                  "text-[11px]",
                  messageMissing ? "text-destructive" : "text-muted-foreground"
                )}
              >
                必填
              </span>
            </div>
            <textarea
              id="git-message"
              disabled={running || formLocked}
              value={commitMessage}
              onChange={(e) => onCommitMessageChange(e.target.value)}
              placeholder="请输入本次修改说明"
              rows={4}
              className={cn(
                "flex min-h-[96px] w-full rounded-md border border-input bg-background px-3 py-2 text-sm shadow-sm transition-colors placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 resize-y",
                messageMissing && "border-destructive/50 focus-visible:ring-destructive/40"
              )}
            />
          </div>
          {cardValue && (
            <div className="rounded-lg border border-border/70 bg-background-secondary p-2.5">
              <div className="text-[11px] text-muted-foreground mb-1">最终 commit message 预览</div>
              <code className="block text-[11px] leading-5 break-all text-foreground">
                {finalMessagePreview}
              </code>
            </div>
          )}
          {noSelectedFiles && !repositoryGroups && (
            <div className="rounded-lg border border-amber-500/45 bg-amber-500/10 p-3 text-sm text-amber-800 dark:text-amber-200">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                <div>
                  <div className="font-semibold">没有可 Commit 的文件变更</div>
                  <div className="mt-1 text-xs leading-5">
                    当前选择为 0 文件，请先在文件列表中选择要提交的变更。
                  </div>
                </div>
              </div>
            </div>
          )}
        </form>
        <div className="px-5 pb-5 pt-2 flex flex-col gap-2">
          {!complete && <Button
            id="git-commit-button"
            type="button"
            className="w-full h-9"
            disabled={running || submitDisabled || noSelectedFiles}
            onClick={() => {
              setSubmitAttempted(true)
              if (commitBlocked) return
              onSubmit()
            }}
          >
            {running ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                提交中...
              </>
            ) : (
              <>
                <CheckCircle2 className="size-4" />
                Commit 提交
              </>
            )}
          </Button>}
          <Button
            id="git-cancel-button"
            type="button"
            variant="ghost"
            className="w-full h-9"
            disabled={running}
            onClick={() => onOpenChange(false)}
          >
            {repositoryGroups ? "关闭" : "取消"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
