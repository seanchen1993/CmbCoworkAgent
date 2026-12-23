/**
 * 是“@文件专属”的逻辑。它负责把用户已经输入/选中的 @文件 解析成真正的附件，
 * 同时收口这类文件专用的去重、扩展名过滤、数量/字符上限控制和路径转换。
 */
import type { FileAttachment, FileInfo } from "@/types"
import { attachmentFileLimitError, attachmentImages, isChatImagePath, isVisualDocumentPath, MAX_ATTACHMENT_PICKER_FILES,
  MAX_ATTACHMENT_TOTAL_CHARS, attachmentSourceBudgetError, type WorkspaceMentionInspection } from "../../../../shared/file-attachment"
import type { WorkspaceFilePreviewReadResult } from "../../../../shared/workspace-file-preview"
import { normalizeGitWorkspacePathKey, normalizeWorkspacePathKey } from "../../../../shared/workspace-path"
import {
  isSupportedWorkspaceMentionFilePath,
  extractAtFileMentions,
  normalizeAtFileMentionPath,
  type AtFileSuggestion
} from "./useAtFileMentions"

// Only exact paths to supported files in the active workspace become attachments.
export function matchedWorkspaceMentions(text: string, files: readonly FileInfo[], allowImages = false): FileInfo[] {
  const paths = extractAtFileMentions(text).map(normalizeAtFileMentionPath).filter(Boolean)
  if (!paths.length) return []
  const wanted = new Set(paths)
  const matched = new Map<string, FileInfo>()
  for (const file of files) {
    if (file.is_dir) continue
    const key = normalizeAtFileMentionPath(file.path)
    if (wanted.has(key) && !matched.has(key) && isSupportedWorkspaceMentionFilePath(file.path, allowImages)) {
      matched.set(key, file)
      if (matched.size === wanted.size) break
    }
  }
  return paths.flatMap(path => matched.get(path) ?? [])
}

interface WorkspaceReadFileResult {
  success: boolean
  content?: string
  size?: number
  truncated?: boolean
}

const MENTION_READ_TIMEOUT_MS = 3000
const MENTION_MAX_PREVIEW_PAGES = 64

// 输入框里已经选中的 @文件项。相比 suggestion，多带一个绝对路径，
// 方便在“显式添加的 @文件”和“用户直接输入的 @路径”之间统一去重。
export type MentionedWorkspaceFile = AtFileSuggestion & {
  absolutePath: string
  /** Normalized identity of the workspace that produced this chip. */
  workspaceKey: string
  contentChars?: number
}

interface ResolveAtFileAttachmentsParams {
  rawMessage: string
  /** Explicit non-file identities must never be interpreted as workspace paths. */
  protectedRanges?: readonly { start: number; end: number }[]
  attachments: readonly FileAttachment[]
  mentionedFiles: readonly MentionedWorkspaceFile[]
  workspacePath?: string | null
  workspaceFiles: readonly FileInfo[]
  maxAttachments: number
  maxTotalChars: number
  readWorkspaceFile: (
    filePath: string,
    maxChars: number
  ) => Promise<WorkspaceReadFileResult>
  readWorkspaceAttachment?: (filePath: string, maxChars: number) => Promise<FileAttachment>
  readWorkspaceImage?: (filePath: string, maxLength: number) => Promise<FileAttachment>
  cancelWorkspaceFileReads?: () => void
}

export interface AtFileEdit {
  start: number
  tokenStart: number
  end: number
  text: string
  /** Index in the resolved list, before draft IDs become host receipt IDs. */
  attachmentIndex: number
}

interface ResolveAtFileAttachmentsResult {
  cleanedMessage: string
  textEdits: AtFileEdit[]
  attachments: FileAttachment[]
  mentionCountLimitHit: boolean
  mentionAttachmentLimitHit: boolean
  warningMessage?: string
}

export type ResolveAtFileSelectionResult =
  | { kind: "duplicate"; filename: string }
  | { kind: "limit" }
  | { kind: "unsupported"; filename: string }
  | { kind: "success"; mentionedFile: MentionedWorkspaceFile }

// workspace.readFile 读取的是工作区相对路径，这里统一补成绝对路径，
// 便于在 UI 展示、附件 payload 和去重集合中都使用同一种 key。
export function resolveWorkspaceMentionAbsolutePath(
  workspacePath: string,
  workspaceFilePath: string
): string {
  const workspaceRoot = workspacePath.replace(/\\/g, "/").replace(/\/+$/, "")
  const relativePath = workspaceFilePath.replace(/\\/g, "/").replace(/^\/+/, "")
  return `${workspaceRoot}/${relativePath}`
}

// 把弹窗候选项提升成输入框里真正选中的 mention 文件实体，
// 这样发送前和渲染 chip 都能复用同一种结构。
export function toMentionedWorkspaceFile(
  file: AtFileSuggestion,
  workspacePath: string
): MentionedWorkspaceFile {
  return {
    ...file,
    absolutePath: resolveWorkspaceMentionAbsolutePath(workspacePath, file.workspaceFilePath),
    workspaceKey: normalizeWorkspacePathKey(workspacePath)
  }
}

/**
 * A selected @file chip is meaningful only inside the workspace that produced it.
 * Check both the bound workspace identity and the derived absolute path so stale
 * state can never read a same-named relative file from a different workspace and
 * then label that content with the old absolute path.
 */
export function isMentionedWorkspaceFileForWorkspace(
  file: MentionedWorkspaceFile,
  workspacePath: string | null | undefined
): boolean {
  if (!workspacePath) return false
  const workspaceKey = normalizeWorkspacePathKey(workspacePath)
  if (!workspaceKey || file.workspaceKey !== workspaceKey) return false
  const expectedAbsolutePath = resolveWorkspaceMentionAbsolutePath(
    workspacePath,
    file.workspaceFilePath
  )
  return (
    normalizeWorkspacePathKey(file.absolutePath) ===
    normalizeWorkspacePathKey(expectedAbsolutePath)
  )
}

export function retainMentionedWorkspaceFilesForWorkspace(
  files: readonly MentionedWorkspaceFile[],
  workspacePath: string | null | undefined
): MentionedWorkspaceFile[] {
  if (!workspacePath) return []
  return files.filter((file) => isMentionedWorkspaceFileForWorkspace(file, workspacePath))
}

// 选择 @文件时的校验也统一放到这里：
// 1. 与已有附件/mention 做绝对路径去重；
// 2. 沿用统一的文件数量上限；
// 3. 成功时返回可直接写入 state 的 MentionedWorkspaceFile。
export function resolveAtFileSelection(params: {
  allowImages?: boolean
  file: AtFileSuggestion
  workspacePath: string
  attachments: readonly Pick<FileAttachment, "filePath">[]
  mentionedFiles: readonly MentionedWorkspaceFile[]
  maxAttachments: number
}): ResolveAtFileSelectionResult {
  const { file, workspacePath, attachments, mentionedFiles, maxAttachments } = params
  if (!isSupportedWorkspaceMentionFilePath(file.workspaceFilePath, params.allowImages)) {
    return { kind: "unsupported", filename: file.filename }
  }

  const mentionedFile = toMentionedWorkspaceFile(file, workspacePath)
  const existingPaths = new Set([
    ...attachments.map((item) => normalizeGitWorkspacePathKey(item.filePath)),
    ...mentionedFiles.map((item) => normalizeGitWorkspacePathKey(item.absolutePath))
  ])

  if (existingPaths.has(normalizeGitWorkspacePathKey(mentionedFile.absolutePath))) {
    return { kind: "duplicate", filename: file.filename }
  }
  if (attachments.length + mentionedFiles.length >= maxAttachments) {
    return { kind: "limit" }
  }

  return { kind: "success", mentionedFile }
}

function readWorkspaceFileWithTimeout(
  readWorkspaceFile: (
    filePath: string,
    maxChars: number
  ) => Promise<WorkspaceReadFileResult>,
  filePath: string,
  maxChars: number,
  cancelWorkspaceFileReads?: () => void
): Promise<WorkspaceReadFileResult> {
  // 超时时显式取消底层 worker 请求，不能只丢弃 renderer Promise。
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cancelWorkspaceFileReads?.()
      resolve({ success: false })
    }, MENTION_READ_TIMEOUT_MS)
    void readWorkspaceFile(filePath, maxChars).then(
      (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      },
      (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

export async function readBoundedWorkspaceMentionFile(params: {
  maxChars: number
  readPage: (offset: number) => Promise<WorkspaceFilePreviewReadResult>
}): Promise<WorkspaceReadFileResult> {
  const maxChars = Math.max(0, Math.floor(params.maxChars))
  if (maxChars === 0) return { success: false }
  let offset = 0
  let content = ""
  let size = 0
  let truncated = false
  let finished = false

  for (let page = 0; page < MENTION_MAX_PREVIEW_PAGES; page += 1) {
    const result = await params.readPage(offset)
    if (!result.success) return { success: false }
    size = result.size
    if (attachmentFileLimitError("", size)) return { success: false, size }
    const remaining = maxChars - content.length
    content += result.content.slice(0, remaining)
    if (result.content.length > remaining || content.length >= maxChars) {
      truncated = result.hasMore || result.content.length > remaining
      finished = true
      break
    }
    if (!result.hasMore || result.nextOffset === null) {
      finished = true
      break
    }
    if (result.nextOffset <= offset) return { success: false }
    offset = result.nextOffset
  }

  return { success: true, content, size, truncated: truncated || !finished }
}

// 发送前把 @文件语法替换回普通路径文本：
// 1. 只有真正被转换成附件（或已由现有附件覆盖）的 mention 才会被消费；
// 2. 失败/不支持/未命中的 @文本 会保留原样，避免功能异常时悄悄吞掉用户输入。
function stripHandledAtFileMentions(
  rawMessage: string, handledMentionPaths: ReadonlyMap<string, number>,
  protectedRanges: readonly { start: number; end: number }[]
) {
  const textEdits: AtFileEdit[] = []
  for (const match of rawMessage.matchAll(/(?:^|\s)@(?:"([^"]+)"|([^\s"]+))/gu)) {
    const start = match.index!, end = start + match[0].length
    const tokenStart = start + (/^\s/u.test(match[0]) ? 1 : 0)
    if (protectedRanges.some((range) => range.start < end && range.end > tokenStart)) continue
    const normalized = normalizeAtFileMentionPath(match[1] ?? match[2])
    const attachmentIndex = handledMentionPaths.get(normalized)
    if (!normalized || attachmentIndex === undefined) continue
    textEdits.push({ start, tokenStart, end, text: `${tokenStart > start ? " " : ""}${normalized}`, attachmentIndex })
  }
  let cleanedMessage = rawMessage
  for (const edit of [...textEdits].reverse())
    cleanedMessage = cleanedMessage.slice(0, edit.start) + edit.text + cleanedMessage.slice(edit.end)
  return { cleanedMessage, textEdits }
}

/** Photos need no excerpt. Reserve space for text files before sharing the rest with documents. */
export function botMentionTextBudgets(paths: readonly string[], initialRemaining: number) {
  const withText = paths.filter(path => !isChatImagePath(path))
  let pending = withText.length
  let required = withText.filter(path => !isVisualDocumentPath(path)).length
  if (required > initialRemaining) throw new Error("附件内容已达上限，请调整附件后重试。")
  return (path: string, remaining: number) => {
    if (isChatImagePath(path)) return 0
    const visualDocument = isVisualDocumentPath(path)
    if (!visualDocument) required--
    const fairShare = Math.floor(remaining / pending)
    pending--
    return Math.min(remaining - required, Math.max(visualDocument ? 0 : 1, fairShare))
  }
}

/** Only facts enter the draft notice. Submission rereads every original under its own current grant. */
export async function inspectDraftWorkspaceMentions(files: readonly FileAttachment[], paths: readonly string[], bot: boolean,
  inspect: (path: string, maxChars: number, existingBytes: number) => Promise<WorkspaceMentionInspection>,
  fairText = false) {
  if (paths.length + files.length > MAX_ATTACHMENT_PICKER_FILES) throw new Error("附件超过客户端处理上限")
  const inspections: WorkspaceMentionInspection[] = []
  let existingBytes = files.reduce((sum, file) => sum + file.size, 0)
  let remaining = MAX_ATTACHMENT_TOTAL_CHARS - files.reduce((sum, file) => sum + file.content.length, 0)
  const budgetFor = bot && !fairText ? botMentionTextBudgets(paths, remaining) : undefined
  for (const path of paths) {
    const visual = isChatImagePath(path) || isVisualDocumentPath(path)
    if (!fairText && !bot && remaining <= 0 && !visual) continue
    const budget = fairText ? MAX_ATTACHMENT_TOTAL_CHARS : budgetFor?.(path, remaining) ?? Math.max(0, remaining)
    const result = await inspect(path, budget, existingBytes)
    const error = attachmentSourceBudgetError([result], existingBytes)
    if (error) throw new Error(error)
    existingBytes += result.size
    if (!bot && !visual && result.firstAuthorOffset === null && !result.deferredDocument) continue
    if (visual && budget === 0 && !result.imageCount) throw new Error("附件内容已达上限，请调整附件后重试。")
    inspections.push(result)
    remaining -= result.chars
  }
  return inspections
}

/** Picked Bot originals and desktop images may use an opaque or empty filePath. */
function selectedWorkspacePaths(files: readonly FileAttachment[]) {
  const paths = new Map<string, number>()
  files.forEach((file, index) => {
    const source = (file as FileAttachment & { draftWorkspaceJob?: string }).draftWorkspaceJob
    const path = normalizeGitWorkspacePathKey(source || file.filePath)
    if (path && !paths.has(path)) paths.set(path, index)
  })
  return paths
}

/** Removing display atoms must never manufacture a path from separate text runs. */
export function splitWorkspaceTokens(text: string, boundaries: readonly number[]) {
  const ranges: { start: number; end: number }[] = []
  if (!boundaries.length) return ranges
  for (const match of text.matchAll(/(?:^|\s)@(?:"([^"]+)"|([^\s"]+))/gu)) {
    const start = match.index! + (/^\s/u.test(match[0]) ? 1 : 0)
    const end = match.index! + match[0].length
    if (boundaries.some(offset => offset > start && offset < end)) ranges.push({ start, end })
  }
  return ranges
}

/** Use the same selected chips, exact typed paths and non-file mention ranges as submission. */
export function workspaceMentionDraftView(
  input: string, protectedRanges: readonly { start: number; end: number }[],
  selected: readonly MentionedWorkspaceFile[], workspace: string,
  files: readonly FileInfo[], attachments: readonly FileAttachment[], allowImages = true
) {
  let fileText = input
  for (const range of [...protectedRanges].sort((a, b) => b.start - a.start))
    fileText = fileText.slice(0, range.start) + " ".repeat(range.end - range.start) + fileText.slice(range.end)
  // A text-only workspace mention must not acquire pixels during job admission.
  // Leave HTML to the plain source reader when visual documents are disabled.
  const eligible = (path: string) => allowImages || (!isChatImagePath(path) && !isVisualDocumentPath(path))
  const matches = matchedWorkspaceMentions(fileText, files, allowImages).filter(file => eligible(file.path))
  const paths = new Map<string, string>()
  const existing = selectedWorkspacePaths(attachments)
  const add = (path: string) => {
    const key = normalizeGitWorkspacePathKey(resolveWorkspaceMentionAbsolutePath(workspace, path))
    if (!existing.has(key)) {
      existing.set(key, attachments.length + paths.size)
      paths.set(key, path)
    }
    return existing.get(key)!
  }
  for (const chip of selected)
    if (eligible(chip.workspaceFilePath) && isMentionedWorkspaceFileForWorkspace(chip, workspace))
      add(chip.workspaceFilePath)
  const { textEdits } = stripHandledAtFileMentions(input,
    new Map(matches.map(file => [normalizeAtFileMentionPath(file.path), add(file.path)])), protectedRanges)
  const replacing = selected.filter(file => isMentionedWorkspaceFileForWorkspace(file, workspace) &&
    paths.has(normalizeGitWorkspacePathKey(file.absolutePath)))
  return { paths: [...paths.values()], textEdits, replacing }
}

// 这里把“用户输入的 @文件”统一折算成最终附件列表：
// 先合并显式添加的 mentionedFiles，再补充 rawMessage 中手打的 @path，
// 然后做去重、扩展名过滤、数量/字符上限控制，最后才真正读文件。
export async function resolveAtFileAttachments(
  params: ResolveAtFileAttachmentsParams
): Promise<ResolveAtFileAttachmentsResult> {
  const {
    rawMessage,
    protectedRanges = [],
    attachments,
    mentionedFiles,
    workspacePath,
    workspaceFiles,
    maxAttachments,
    maxTotalChars,
    readWorkspaceFile,
    readWorkspaceAttachment,
    readWorkspaceImage,
    cancelWorkspaceFileReads
  } = params
  const fallbackAttachments = attachments.length > 0 ? [...attachments] : []
  const allowImages = Boolean(readWorkspaceImage && !readWorkspaceAttachment)
  let hasImageMention = false

  try {
    // 以当前附件列表为基线继续累加 @文件带入的内容，这样显式上传的附件
    // 和 @文件解析出的附件会共用同一套数量/字符预算。
    let fileText = rawMessage
    for (const range of [...protectedRanges].sort((a, b) => b.start - a.start))
      fileText = fileText.slice(0, range.start) + " ".repeat(range.end - range.start) + fileText.slice(range.end)
    const matchedMentions = workspacePath ? matchedWorkspaceMentions(fileText, workspaceFiles, allowImages || Boolean(readWorkspaceAttachment)) : []
    const currentAttachments = attachments.length > 0 ? [...attachments] : []
    const existingAttachmentPaths = selectedWorkspacePaths(currentAttachments)
    let currentAttachmentChars = currentAttachments.reduce(
      (sum, item) => sum + item.content.length,
      0
    )
    let mentionCountLimitHit = false
    let mentionAttachmentLimitHit = false
    // warningMessage 只做“非致命提醒”，不影响最终发送。
    let warningMessage: string | undefined
    const handledMentionPaths = new Map<string, number>()
    // 用绝对路径做 key，可以把“手选的 mention”和“手打的 @path”合并成一份最终附件。
    const mentionCandidates = new Map<
      string,
      {
        mentionFile: MentionedWorkspaceFile
        sourcePaths: Set<string>
      }
    >()

    const addMentionCandidate = (
      mentionFile: MentionedWorkspaceFile,
      sourcePath?: string
    ): void => {
      const pathKey = normalizeGitWorkspacePathKey(mentionFile.absolutePath)
      const existing = mentionCandidates.get(pathKey)
      if (existing) {
        // 同一个文件如果同时来自 popover 选择和 rawMessage 解析，只记录一份，来源继续累加。
        if (sourcePath) existing.sourcePaths.add(sourcePath)
        return
      }
      mentionCandidates.set(pathKey, {
        mentionFile,
        sourcePaths: sourcePath ? new Set([sourcePath]) : new Set<string>()
      })
    }

    // 先纳入输入框里已经通过 popover 选中过的 @文件，保证它们优先参与去重和带入。
    for (const mentionFile of mentionedFiles) {
      if (isChatImagePath(mentionFile.workspaceFilePath) || (allowImages && isVisualDocumentPath(mentionFile.workspaceFilePath))) {
        if (!allowImages && !readWorkspaceAttachment) throw new Error("@图片不适用于当前会话，请重新选择附件。")
        hasImageMention = true
      }
      if (!isMentionedWorkspaceFileForWorkspace(mentionFile, workspacePath)) {
        if (readWorkspaceAttachment || hasImageMention) throw new Error("@文件所属工作区已变更，请重新选择。")
        warningMessage = "@文件所属工作区已变更，旧工作区引用未被发送。"
        continue
      }
      addMentionCandidate(mentionFile)
    }

    // 再解析用户仍保留在 rawMessage 里的 @路径，把“手选”和“手打”两种来源合并。
    if (workspacePath) {
      for (const workspaceFile of matchedMentions) {
        if (allowImages && (isChatImagePath(workspaceFile.path) || isVisualDocumentPath(workspaceFile.path)))
          hasImageMention = true
        addMentionCandidate(
          toMentionedWorkspaceFile(
            {
              id: workspaceFile.path,
              displayPath: normalizeAtFileMentionPath(workspaceFile.path),
              workspaceFilePath: workspaceFile.path.startsWith("/")
                ? workspaceFile.path
                : `/${normalizeAtFileMentionPath(workspaceFile.path)}`,
              filename: workspaceFile.path.split("/").pop() || workspaceFile.path,
              size: workspaceFile.size
            },
            workspacePath
          ),
          normalizeAtFileMentionPath(workspaceFile.path)
        )
      }
    }

    if (mentionCandidates.size > 0) {
      const retainedPaths = readWorkspaceAttachment ? [...mentionCandidates.entries()]
        .filter(([key]) => !existingAttachmentPaths.has(key))
        .map(([, candidate]) => candidate.mentionFile.workspaceFilePath) : []
      if (retainedPaths.length > maxAttachments - currentAttachments.length)
        throw new Error(`最多只能发送 ${maxAttachments} 个附件，请调整附件后重试。`)
      const budgetFor = readWorkspaceAttachment ? botMentionTextBudgets(retainedPaths, maxTotalChars - currentAttachmentChars) : undefined
      for (const [pathKey, { mentionFile, sourcePaths }] of mentionCandidates) {
        // 已经作为显式附件或前序 mention 带入的文件不再重复追加。
        const existingIndex = existingAttachmentPaths.get(pathKey)
        if (existingIndex !== undefined) {
          // 这个路径已经在附件列表里了，说明对应的 mention 文本可以安全消费掉。
          sourcePaths.forEach(path => handledMentionPaths.set(path, existingIndex))
          continue
        }

        // 数量上限命中后直接停止，和普通附件的 UX 保持一致。
        if (!readWorkspaceAttachment && currentAttachments.length >= maxAttachments) {
          if (hasImageMention) throw new Error(`最多只能发送 ${maxAttachments} 个附件，请调整附件后重试。`)
          mentionCountLimitHit = true
          break
        }

        const visualDocument = isVisualDocumentPath(mentionFile.workspaceFilePath)
        if (allowImages && readWorkspaceImage && (isChatImagePath(mentionFile.workspaceFilePath) || visualDocument)) {
          const remaining = maxTotalChars - currentAttachmentChars
          const parsed = await readWorkspaceImage(mentionFile.workspaceFilePath, Math.max(0, remaining))
          if (remaining <= 0 && visualDocument && !attachmentImages(parsed).length)
            throw new Error("附件内容已达上限，请调整附件后重试。")
          const attachment = parsed
          if (!visualDocument && !attachment.image) throw new Error("@图片读取失败，请重新选择。")
          currentAttachmentChars += attachment.content.length
          if (attachment.visualNotice) warningMessage = attachment.visualNotice
          currentAttachments.push(attachment)
          sourcePaths.forEach(path => handledMentionPaths.set(path, currentAttachments.length - 1))
          continue
        }

        const remaining = maxTotalChars - currentAttachmentChars
        if (readWorkspaceAttachment && budgetFor) {
          const budget = budgetFor(mentionFile.workspaceFilePath, remaining)
          const attachment = await readWorkspaceAttachment(mentionFile.workspaceFilePath, budget)
          if (!attachment.botInputId || attachment.content.length > budget)
            throw new Error("@文件未能保存为 Bot 输入附件，请重新选择。")
          currentAttachments.push(attachment)
          sourcePaths.forEach(path => handledMentionPaths.set(path, currentAttachments.length - 1))
          currentAttachmentChars += attachment.content.length
          continue
        }
        if (remaining <= 0) {
          mentionAttachmentLimitHit = true
          if (hasImageMention) continue
          break
        }

        // 真正读取文件内容时才触发异步 IO，前面先把过滤/去重做完，尽量减少无效读取。
        let readResult: WorkspaceReadFileResult
        try {
          readResult = await readWorkspaceFileWithTimeout(
            readWorkspaceFile,
            mentionFile.workspaceFilePath,
            remaining,
            cancelWorkspaceFileReads
          )
        } catch {
          // 任何异常都只降级成提示，不让 @文件 阻塞正常发送。
          warningMessage = "@文件部分处理失败，已按普通消息继续发送。"
          continue
        }
        if (readResult.size !== undefined) {
          const limit = attachmentFileLimitError(mentionFile.filename, readResult.size)
          if (limit) throw new RangeError(`@文件“${mentionFile.filename}”${limit}`)
        }
        if (!readResult.success || typeof readResult.content !== "string") {
          // 失败文件不带入附件，但也不影响其它消息/附件继续发送。
          warningMessage = "@文件部分处理失败，已按普通消息继续发送。"
          continue
        }
        if (!readResult.content.trim()) continue

        // 超过剩余额度时只截断内容，不丢掉这个附件，尽量保留用户意图。
        const truncated = Boolean(readResult.truncated) || readResult.content.length > remaining
        const content = readResult.content.slice(0, remaining)

        currentAttachments.push({
          filename: mentionFile.filename,
          filePath: mentionFile.absolutePath,
          content,
          textSource: { firstAuthorOffset: /\S/.exec(content)?.index ?? null },
          mimeType: "text/plain",
          size: readResult.size ?? content.length,
          truncated
        })
        sourcePaths.forEach(path => handledMentionPaths.set(path, currentAttachments.length - 1))
        currentAttachmentChars += content.length
      }
    }

    return {
      // 返回清洗后的文本给调用方继续构造最终消息，避免 ChatContainer 再重复理解 @语法细节。
      ...stripHandledAtFileMentions(rawMessage, handledMentionPaths, protectedRanges),
      attachments: currentAttachments,
      mentionCountLimitHit,
      mentionAttachmentLimitHit,
      warningMessage
    }
  } catch (error) {
    if (error instanceof RangeError || readWorkspaceAttachment || hasImageMention) throw error
    return {
      cleanedMessage: rawMessage,
      textEdits: [],
      attachments: fallbackAttachments,
      mentionCountLimitHit: false,
      mentionAttachmentLimitHit: false,
      warningMessage: "@文件处理失败，已按普通消息继续发送。"
    }
  }
}
