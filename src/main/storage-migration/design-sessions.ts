import { basename, dirname, isAbsolute, join, relative } from "node:path"
import {
  DESIGN_SYNCED_CONTEXT_HEADER,
  type DesignSessionSeed
} from "../../shared/managed-design-session"
import type { RequirementStorageMove } from "../../shared/requirement-storage-path"
import { isManagedWorkspace } from "../storage-management/managed-workspace"
import { isWithin } from "./filesystem"

type Relocate = (path: string, key: string) => string
type Row = Record<string, unknown>

function object(value: unknown): Row | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Row
  return undefined
}

function relocateSyncedContext(prompt: string, relocate: Relocate): string {
  const sections = prompt.split(DESIGN_SYNCED_CONTEXT_HEADER)
  for (let i = 1; i < sections.length; i++) {
    const lines = sections[i].split("\n")
    let dir: string | undefined
    for (let line = 0; line < lines.length; line++) {
      const value = lines[line]
      if (
        value === "[Workspace attachment directory]" ||
        value === "[Workspace code-context directory]"
      ) {
        const candidate = lines[++line]
        const kind = value === "[Workspace attachment directory]" ? "attachments" : "code"
        if (
          !candidate ||
          basename(candidate) !== kind ||
          basename(dirname(candidate)) !== "context" ||
          basename(dirname(dirname(dirname(candidate)))) !== ".cmb-design"
        )
          break
        dir = candidate
        lines[line] = relocate(candidate, "filePath")
      } else if (value.startsWith("参考页面：") && /^https?:\/\//i.test(value.slice(5))) {
        const prefix = "原始页面快照（含相邻资源）："
        const candidate = lines[line + 1]?.slice(prefix.length)
        if (
          !lines[line + 1]?.startsWith(prefix) ||
          !candidate ||
          basename(candidate) !== "index.html" ||
          basename(dirname(dirname(candidate))) !== ".cmb-design" ||
          lines[line + 2] !==
            "请结合用户需求使用此页面作为参考，页面资源相对于原始快照所在目录解析。"
        )
          break
        lines[line + 1] = prefix + relocate(candidate, "filePath")
        line += 2
        dir = undefined
      } else {
        const file = /^- ([^:]+): (.+)$/.exec(value)
        if (!dir || !file || relative(dir, file[2]) !== file[1] || basename(file[2]) !== file[1])
          break
        lines[line] = "- " + file[1] + ": " + relocate(file[2], "filePath")
      }
    }
    sections[i] = lines.join("\n")
  }
  return sections.join(DESIGN_SYNCED_CONTEXT_HEADER)
}

// DesignSessionStore reads these records to reopen, project or retry a design. Only its
// typed fields and the host's formatted context block carry operational paths.
export function designRecordConverter(table: string, column: string) {
  const field = table + "." + column
  if (
    ![
      "design_sessions.state",
      "design_sessions.meta",
      "design_runs.request",
      "design_messages.payload"
    ].includes(field)
  )
    return undefined
  return (raw: string, relocate: Relocate): string => {
    const record = object(JSON.parse(raw))
    if (!record) throw new Error("设计会话的历史记录格式无效")
    return relocateRecord(field, record, relocate) ? JSON.stringify(record) : raw
  }
}

function relocateRecord(field: string, value: unknown, relocate: Relocate): boolean {
  const record = object(value)
  if (!record) return false
  let changed = false
  const move = (value: unknown, key: string) => {
    const row = object(value)
    if (!row || typeof row[key] !== "string") return
    const before = row[key]
    const after = relocate(before, key)
    if (after !== before) {
      row[key] = after
      changed = true
    }
  }
  const state = (value: unknown) => {
    const row = object(value)
    if (!row) return
    move(row, "artifactPath")
    move(row.draftPreview, "draftPath")
    move(row.artifactMetadata, "htmlPath")
    move(row.artifactMetadata, "skillPath")
    move(row.selectedSkill, "path")
    move(row.retrySkill, "path")
    if (Array.isArray(row.attachedFiles))
      for (const item of row.attachedFiles) move(item, "filePath")
    if (Array.isArray(row.codeContext)) for (const item of row.codeContext) move(item, "filename")
    for (const key of ["originalPrompt", "retryPrompt"]) movePrompt(row, key)
    const selection = object(row.creationSelection)
    if (selection) {
      move(selection, "workspacePath")
      move(selection.template, "path")
      move(selection.template, "builtinPath")
      move(selection.requirement, "path")
      move(object(selection.requirement)?.attachment, "filePath")
    }
  }
  const movePrompt = (row: Row, key: string) => {
    if (typeof row[key] !== "string" || !row[key].includes(DESIGN_SYNCED_CONTEXT_HEADER)) return
    const next = relocateSyncedContext(row[key], relocate)
    if (next !== row[key]) {
      row[key] = next
      changed = true
    }
  }
  if (field === "design_sessions.state") state(record)
  if (field === "design_sessions.meta") move(record, "artifactPath")
  if (field === "design_runs.request") {
    move(record, "sourceArtifactPath")
    move(record.skill, "path")
    for (const key of ["prompt", "resumeGoal", "resumeInstruction"]) movePrompt(record, key)
    state(record.rollback)
  }
  if (field === "design_messages.payload" && Array.isArray(record.executionEvents)) {
    // recoverDesignDraftCheckpoint uses only write/edit receipts naming a draft.
    for (const value of record.executionEvents) {
      const event = object(value),
        args = object(event?.args)
      if (
        event?.kind === "tool_call" &&
        (event.name === "write_file" || event.name === "edit_file") &&
        typeof args?.file_path === "string" &&
        /^\.draft-[\w.-]+\.html$/.test(basename(args.file_path))
      ) {
        move(args, "file_path")
      }
    }
  }
  return changed
}

export function isManagedDesignPath(name: string, key: string): boolean {
  return (
    isManagedWorkspace(name) ||
    (key !== "workspacePath" &&
      /^(?:skills|plugins|design-system-library|design-template-packages)(?:\/|$)/i.test(
        name.replace(/\\/g, "/")
      ))
  )
}

/** A renderer can deliver its legacy seed after the filesystem and SQLite migration have finished. */
export function relocateLegacyDesignSeed(
  seed: DesignSessionSeed,
  profile: string,
  moves: readonly RequirementStorageMove[]
): DesignSessionSeed {
  if (!moves.length) return seed
  const relocate: Relocate = (value, key) => {
    if (!isAbsolute(value) || isWithin(profile, value)) return value
    let origin: RequirementStorageMove | undefined
    for (const move of moves) {
      if ((!origin || move.source.length > origin.source.length) && isWithin(move.source, value))
        origin = move
    }
    if (!origin || (origin.target.length >= origin.source.length && isWithin(origin.target, value)))
      return value
    let name = relative(origin.source, value)
    if (!isManagedDesignPath(name, key)) return value
    if (origin.legacyRequirementsPromoted)
      name = name.replace(/^designworkbench[\\/](?=requirements(?:[\\/]|$))/i, "")
    return join(origin.target, name)
  }
  const state = seed.state
  relocateRecord("design_sessions.state", state, relocate)
  relocateRecord("design_sessions.meta", seed.meta, relocate)
  for (const message of state.messages ?? [])
    relocateRecord("design_messages.payload", message, relocate)
  // The old renderer's workspace is the current global setting. A saved artifact (or
  // an unfinished draft) identifies the actual workspace even if that setting changed.
  const entry = state.artifactPath || seed.meta.artifactPath || state.draftPreview?.draftPath
  if (entry && isAbsolute(entry)) {
    for (let dir = dirname(dirname(entry)); dirname(dir) !== dir; dir = dirname(dir)) {
      if (basename(dir).toLowerCase() !== ".cmb-design") continue
      seed.workspacePath = dirname(dir)
      return seed
    }
  }
  const workspace = state.creationSelection?.workspacePath || seed.workspacePath
  if (workspace) seed.workspacePath = relocate(workspace, "workspacePath")
  return seed
}
