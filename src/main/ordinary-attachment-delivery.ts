import { legacyDocumentOptions } from "./file-attachment-parser/protocol"
import { randomUUID } from "node:crypto"
import { readBtwReferences } from "../shared/btw-references"
import { BUILTIN_BROWSER_PROMPT_PREFIX, BUILTIN_BROWSER_NO_SCREENSHOT_PROMPT_PREFIX } from "../shared/user-input-transport"
import { formatSkillUseBlock, parseSkillUseBlock } from "../shared/skill-use-block"
import { hasNarrowedAttachmentSelection } from "../shared/attachment-selection"
import { compileAttachmentMessageV2, orderedAttachmentFiles } from "../shared/attachment-message-v2"
import { basename, isAbsolute, relative } from "node:path"
import {
  compileTextAttachmentParts,
  planAttachmentDelivery,
  summarizeAttachmentFiles,
  type AttachmentDeliveryScope
} from "../shared/attachment-delivery"
import { buildAttachmentMessageParts } from "../shared/attachment-message-parts"
import {
  isVisualDocumentPath,
  submittedAttachmentImages,
  MAX_ATTACHMENT_DOCUMENT_BYTES,
  DEFAULT_ATTACHMENT_TOTAL_CHARS,
  type FileAttachment,
  type SubmittedChatImage
} from "../shared/file-attachment"
import {
  validateOrdinaryAttachmentInputs,
  type AttachmentPreflightRequest,
  type OrdinaryAttachmentInputs,
  type AttachmentPreflightResult
} from "../shared/ordinary-attachment-delivery"
import {
  assertImageInputOwner,
  chatImageSubmissionReceipt,
  type ChatImageReceipt
} from "./chat-images"
import { modelAttachmentTextBudget } from "./models/attachment-text-budget"
import { resolveAttachmentEndpoint } from "./models/image-candidates"
import { deliveryDomain, ordinaryDocumentSeal } from "./ordinary-attachment-provenance"
import { openStableFileHandle, readStableFileHandleBounded } from "./services/stable-file-handle"
import { getGlobalRoutingMode } from "./storage"
import type { AgentInvokeParams } from "./types"
import { captureOrdinaryImageDraft } from "./workspace-chat-image"
import { resolveWorkspacePreviewCandidate } from "./workspace-file-preview/reader"

const invalid = "附件来源或投递范围已变更，请重新选择附件"
type DraftScope = ReturnType<typeof captureOrdinaryImageDraft>

function manifestKey(refs: readonly SubmittedChatImage[]) {
  return JSON.stringify(
    refs.map((ref) => [
      ref.id,
      ref.filename,
      ref.slot,
      ref.group,
      ref.parentAttachmentId,
      ref.figureIndex,
      ref.layoutVersion
    ])
  )
}

async function readLegacySource(file: FileAttachment, scope: DraftScope) {
  const error = "旧附件缺少可核实的正文来源，请重新选择文档后发送"
  try {
    if (!scope.root || !isAbsolute(file.filePath) || basename(file.filePath) !== file.filename)
      throw new Error(error)
    const { candidate } = resolveWorkspacePreviewCandidate(
      relative(scope.root, file.filePath),
      scope.root,
      "relative"
    )
    const handle = await openStableFileHandle(scope.root, candidate)
    try {
      const bytes = await readStableFileHandleBounded(handle, MAX_ATTACHMENT_DOCUMENT_BYTES)
      scope.assertCurrent()
      const { getFileAttachmentParserClient } = await import("./file-attachment-parser/client")
      const parsed = await getFileAttachmentParserClient().parse(
        {
          kind: "bytes",
          fileName: file.filename,
          bytes: Uint8Array.from(bytes).buffer,
          allowHtmlSource: true,
          ...legacyDocumentOptions(file)
        },
        undefined,
        "legacy-document:" + randomUUID(),
        false
      )
      scope.assertCurrent()
      if (
        !parsed.textSource ||
        parsed.size !== file.size ||
        (parsed.embeddedImageCount ?? 0) !== (file.embeddedImages?.length ?? 0) ||
        (parsed.content !== file.content &&
          !(file.truncated && parsed.content.startsWith(file.content)))
      )
        throw new Error(error)
      const offset = parsed.textSource.firstAuthorOffset
      return {
        ...file,
        figureAnchors: parsed.figureAnchors?.filter(anchor => anchor.end <= file.content.length),
        textSource: {
          firstAuthorOffset: offset !== null && offset < file.content.length ? offset : null
        }
      }
    } finally {
      await handle.close()
    }
  } catch {
    throw new Error(error)
  }
}

export async function ordinaryAttachmentEndpoint(threadId: string, scope: DraftScope, requested?: string,
  frozen?: AttachmentDeliveryScope, managedExecution = false) {
  const metadata = JSON.parse(scope.assertCurrent().metadata || "{}") as {
    model?: string
    harnessFeature?: unknown
  }
  const managedModels = metadata.harnessFeature
    ? await import("./harness-board/managed-run-model")
    : undefined
  return (hasImages: boolean) => {
    const override = managedModels?.getManagedRunModelOverride(threadId, managedExecution)
    return resolveAttachmentEndpoint(
      override || frozen?.modelId || requested || metadata.model,
      Boolean(override || frozen) || getGlobalRoutingMode() === "pinned",
      hasImages
    )
  }
}

export async function ordinaryAttachmentTextBudget(
  threadId: string, scope: DraftScope,
  hints: { modelId?: string; userTextChars?: number; usedInputTokens?: number },
  images: number
) {
  const current = await ordinaryAttachmentEndpoint(threadId, scope, hints.modelId)
  scope.assertCurrent()
  let endpoint
  try {
    endpoint = current(images > 0)
  } catch {
    return { chars: DEFAULT_ATTACHMENT_TOTAL_CHARS, textOnly: true }
  }
  return { chars: modelAttachmentTextBudget(endpoint, images, hints.userTextChars, hints.usedInputTokens),
    modelId: endpoint.modelId, routeFingerprint: endpoint.routeFingerprint,
    textOnly: endpoint.capability !== "vision" }
}

async function prepare(
  request: AttachmentPreflightRequest,
  assertSender: () => void,
  frozen?: AttachmentDeliveryScope,
  recovered?: ChatImageReceipt,
  managedExecution = false
) {
  validateOrdinaryAttachmentInputs(request)
  if (request.files.some(file => file.deferredDocument))
    throw new Error("这份附件还未准备好发送。请保留草稿，稍后重试。")
  if (
    (request.workspacePath !== null && typeof request.workspacePath !== "string") ||
    (request.modelId !== undefined && typeof request.modelId !== "string") ||
    (request.usedInputTokens !== undefined &&
      (!Number.isSafeInteger(request.usedInputTokens) || request.usedInputTokens < 0))
  )
    throw new Error(invalid)
  const scope = captureOrdinaryImageDraft(request.threadId, request.workspacePath, assertSender)
  const currentEndpoint = await ordinaryAttachmentEndpoint(request.threadId, scope, request.modelId, frozen, managedExecution)
  const refs = request.partsV2
    ? submittedAttachmentImages(orderedAttachmentFiles(request.partsV2, request.files)).map(ref => ({ ...ref, layoutVersion: 2 as const }))
    : submittedAttachmentImages(request.files)
  if (new Set(refs.map((ref) => ref.id)).size !== refs.length) throw new Error(invalid)
  const endpoint = currentEndpoint(refs.length > 0)
  const allocated = request.files.filter(file => file.deferredDelivery)
  if (allocated.length) {
    const { isDeferredDocumentEnabled } = await import("./draft-excerpts")
    if (allocated.some(file => file.deferredRoute !== endpoint.routeFingerprint))
      throw new Error("附件接收端发生变化，请重新确认")
    if (!request.partsV2 || allocated.some(file => !isDeferredDocumentEnabled({
      kind: "thread", threadId: request.threadId, workspacePath: scope.root,
      entry: file.selectionEntry, fairText: true
    }))) throw new Error("附件发送方式已变更，请重新添加。")
    if (endpoint.capability !== "vision" && allocated.some(file => file.selection?.figures.length))
      throw new Error("当前模型无法接收所选图片，请移除图片或更换模型。")
  }
  const references = request.files.filter(file => file.onDemand)
  if (references.length) {
    const { documentToolsFor } = await import("./models/document-tools")
    if (!request.partsV2 || references.length > 8 || managedExecution ||
        hasNarrowedAttachmentSelection(request.files) ||
        documentToolsFor(endpoint.modelId) === "none")
      throw new Error("当前会话或模型无法按需读取这批文档，请重新确认附件。")
  }
  if (frozen && !recovered && (endpoint.capability === "catalog-unavailable" ||
      (!frozen.routeFingerprint && request.files.some(file => file.selection))))
    throw new Error("无法核实附件接收端，请重新确认")
  if ((request.routeFingerprint !== undefined && request.routeFingerprint !== endpoint.routeFingerprint) ||
      (frozen?.routeFingerprint !== undefined && frozen.routeFingerprint !== endpoint.routeFingerprint))
    throw new Error("附件接收端发生变化，请重新确认")
  const domain = allocated.length ? deliveryDomain(scope) : undefined
  const assertOwnership = () => {
    scope.assertCurrent()
    if (domain && domain !== deliveryDomain(scope))
      throw new Error("登录状态或项目已变化，请重新添加附件。")
    if (recovered) {
      const current =
        request.messageId && chatImageSubmissionReceipt(request.threadId, request.messageId)
      if (
        !current ||
        !current.attachmentDelivery ||
        current.submissionId !== recovered.submissionId ||
        manifestKey(current.previewImages ?? []) !== manifestKey(refs)
      )
        throw new Error(invalid)
    } else {
      for (const ref of refs) assertImageInputOwner(request.threadId, ref.id, request.messageId)
    }
  }
  assertOwnership()
  const files: FileAttachment[] = []
  for (const file of request.files) {
    if (file.selection && (!file.selectionLocation ||
        (frozen && (file.draftTextToken || !request.partsV2))))
      throw new Error("附件选区尚未核实，请重新确认")
    if (file.sourceSeal) {
      if (file.sourceSeal !== ordinaryDocumentSeal(request.threadId, scope, file))
        throw new Error(invalid)
      files.push(file)
    } else if (isVisualDocumentPath(file.filename) || /\.xls$/i.test(file.filename)) {
      // Pre-A2 imports carry no trustworthy source offset. Only an authorized original can restore one.
      files.push(
        endpoint.capability !== "vision" &&
          refs.length &&
          (file.embeddedImages?.length || file.content.trim())
          ? await readLegacySource(file, scope)
          : { ...file, figureAnchors: undefined, textSource: undefined }
      )
    } else {
      // Recompute the offset from literal text. A legacy draft keeps its original envelope.
      const first = file.content.search(/\S/u)
      files.push({ ...file, figureAnchors: undefined, textSource: file.textSource === undefined ? undefined :
        { firstAuthorOffset: first < 0 ? null : first } })
    }
  }
  assertOwnership()
  const delivery = planAttachmentDelivery(files, request.userText, endpoint, request.allowTextOnly)
  const chars = files.reduce((sum, file) => sum + file.content.length, 0)
  if (!frozen && !recovered && chars > 0 &&
      chars > modelAttachmentTextBudget(endpoint, refs.length, request.userText.length, request.usedInputTokens))
    throw new Error("附件正文超过当前模型的可用上下文，请调整模型、移除附件或重新选择以缩短摘录。")
  if (
    frozen &&
    (delivery.version !== frozen.version ||
      delivery.modelId !== frozen.modelId ||
      delivery.mode !== frozen.mode ||
      delivery.capability !== frozen.capability ||
      delivery.omittedImages !== frozen.omittedImages)
  )
    throw new Error("附件投递范围或模型能力已变更，请重新确认")
  const assertReady = () => {
    assertOwnership()
    const now = currentEndpoint(refs.length > 0)
    if (now.modelId !== endpoint.modelId || now.capability !== endpoint.capability ||
        now.routeFingerprint !== endpoint.routeFingerprint)
      throw new Error("附件投递范围或模型能力已变更，请重新确认")
  }
  return { delivery, files, refs, assertReady }
}

export async function preflightOrdinaryAttachmentDelivery(
  request: AttachmentPreflightRequest,
  assertSender: () => void
): Promise<AttachmentPreflightResult> {
  const recovered = request.messageId
    ? chatImageSubmissionReceipt(request.threadId, request.messageId)
    : undefined
  const { delivery, files } = await prepare(
    request,
    assertSender,
    undefined,
    recovered?.attachmentDelivery ? recovered : undefined
  )
  return {
    ...delivery,
    ...(request.partsV2 ? { compiledV2: compileAttachmentMessageV2(request.partsV2, files, delivery.mode === "text") } : {}),
    fileSummaries: summarizeAttachmentFiles(request.partsV2 ? orderedAttachmentFiles(request.partsV2, files) : files, delivery),
    ...(delivery.mode === "text" ? { textAttachmentBlocks: compileTextAttachmentParts(files) } : {})
  }
}

/** File contents cannot supply a command or an explicit skill selection. */
export interface AttachmentControls {
  browser?: boolean
  userText: string
  attachmentNames: string[]
  skillBlock?: string
}

function visibleAttachmentMessage(
  message: string,
  compiled: ReturnType<typeof compileAttachmentMessageV2>,
  inputs: OrdinaryAttachmentInputs,
  onControls?: (controls: AttachmentControls) => void
) {
  const body = compiled.message.trim()
  // References and skill metadata can quote the entire authored body. Only the
  // primary segment may supply the attachment layout. Try an exact match first
  // so a user-authored marker at the end of the body stays literal.
  if (!body) throw new Error(invalid)
  const start = message.indexOf(body)
  if (start < 0) throw new Error(invalid)
  const end = start + body.length
  let primary = message.trimEnd()
  // Parse only the outer suffix. A complete skill example inside the last
  // file (or split across the file boundary) belongs to the model body.
  const skill = end < primary.length ? parseSkillUseBlock(primary.slice(end)) : null
  if (hasNarrowedAttachmentSelection(inputs.files)) {
    // A detached Bot draft may still carry a reply. It is outside partsV2,
    // so clipping conversation history cannot remove it from the current turn.
    const prefix = message.slice(0, start).trimEnd()
    const knownPrefix = !prefix || [
      BUILTIN_BROWSER_PROMPT_PREFIX, BUILTIN_BROWSER_NO_SCREENSHOT_PROMPT_PREFIX
    ].some(value => prefix === value.trimEnd() && message.startsWith(value))
    if (!knownPrefix || (end < primary.length && (!skill || skill.rest)))
      throw new Error("选段消息中含有额外引用，请移除引用后重新发送。")
  }
  if (skill) primary = primary.slice(0, end) + skill.rest
  if (end < primary.length) primary = readBtwReferences(primary, { legacyAttachments: false }).body.trimEnd()
  if (end !== primary.length) throw new Error(invalid)
  onControls?.({
    userText: inputs.userText,
    attachmentNames: orderedAttachmentFiles(inputs.partsV2!, inputs.files)
      .map(file => file.filename.replace(/\s+/g, " ").trim()),
    ...([BUILTIN_BROWSER_PROMPT_PREFIX, BUILTIN_BROWSER_NO_SCREENSHOT_PROMPT_PREFIX]
      .some(prefix => message.slice(0, start).startsWith(prefix)) ? { browser: true } : {}),
    skillBlock: skill?.block
  })
  return message.slice(0, start) + compiled.displayMessage + message.slice(start + body.length)
}

export function plainAttachmentPresentation(message: string, inputs: OrdinaryAttachmentInputs,
  onControls?: (controls: AttachmentControls) => void) {
  if (Array.isArray(inputs?.files) && inputs.files.length === 0) {
    const parts = inputs.partsV2
    if (parts?.length !== 1 || parts[0]?.type !== "text" || typeof parts[0].text !== "string" ||
        parts[0].text !== inputs.userText) throw new Error(invalid)
    return visibleAttachmentMessage(message, compileAttachmentMessageV2(parts, []), inputs, onControls)
  }
  validateOrdinaryAttachmentInputs(inputs)
  if (inputs.files.some(file => file.selection && (!file.selectionLocation || file.draftTextToken)))
    throw new Error(invalid)
  if (!inputs.partsV2 || inputs.files.some(file => file.image || file.embeddedImages?.length || file.embeddedImageCount))
    throw new Error(invalid)
  return visibleAttachmentMessage(message, compileAttachmentMessageV2(inputs.partsV2, inputs.files), inputs, onControls)
}

/** The editor does not stage a visual outbox for text-only selections. Bind them
 * to the same durable receipt before hooks, preserving the original message id. */
export async function freezePlainAttachmentSubmission(
  request: AgentInvokeParams,
  workspacePath: string | undefined,
  assertSender: () => void
): Promise<AgentInvokeParams> {
  const { attachmentPresentationV2: inputs, ...rest } = request
  if (!inputs?.partsV2 || !request.userMessageId?.trim() || request.attachmentInputs ||
      request.attachmentDelivery || request.chatImages?.length || !inputs.files.some(file => file.selection))
    throw new Error(invalid)
  const { delivery } = await prepare({
    ...inputs, threadId: request.threadId, workspacePath: workspacePath ?? null, modelId: request.modelId
  }, assertSender, undefined, undefined, request.managedExecution)
  if (delivery.mode !== "text" || delivery.omittedImages || !delivery.routeFingerprint ||
      delivery.routeFingerprint !== inputs.routeFingerprint)
    throw new Error("附件投递范围或接收端不一致，请重新确认")
  return { ...rest, modelId: delivery.modelId, attachmentInputs: inputs, attachmentDelivery: delivery }
}

export async function verifyOrdinaryAttachmentDispatch(
  request: AgentInvokeParams,
  workspacePath: string | undefined,
  assertSender: () => void,
  recovered?: ChatImageReceipt,
  onDisplay?: (visible: string) => void,
  onControls?: (controls: AttachmentControls) => void
) {
  const frozen = request.attachmentDelivery,
    inputs = request.attachmentInputs
  if (!inputs && !frozen) return
  if (
    !inputs ||
    !frozen ||
    !request.userMessageId ||
    request.modelId !== frozen.modelId ||
    Object.keys(frozen).some(
      (key) => !["version", "mode", "modelId", "capability", "omittedImages", "routeFingerprint"].includes(key)
    )
  )
    throw new Error(invalid)
  const { delivery, files, refs, assertReady } = await prepare(
    {
      ...inputs,
      threadId: request.threadId,
      workspacePath: workspacePath ?? null,
      modelId: request.modelId,
      messageId: request.userMessageId
    },
    assertSender,
    frozen,
    recovered,
    request.managedExecution
  )
  if (manifestKey(refs) !== manifestKey(request.chatImages ?? [])) throw new Error(invalid)
  if (inputs.partsV2) {
    const compiled = compileAttachmentMessageV2(inputs.partsV2, files, delivery.mode === "text")
    let controls: AttachmentControls | undefined
    const visible = visibleAttachmentMessage(request.message, compiled, inputs, value => { controls = value })
    const block = controls?.skillBlock
    if (block && hasNarrowedAttachmentSelection(files)) {
      // A syntactically valid skill tag can still wrap a stale quote. Compare
      // the entire transport with the current catalog before exposing controls.
      const { listAllSkills, listPluginSkills } = await import("./ipc/skills")
      const catalogs = await Promise.all([listAllSkills(), listPluginSkills()])
      assertReady()
      if (!catalogs.some(skills => skills.some(skill => formatSkillUseBlock(skill) === block)))
        throw new Error("选段消息中的技能信息已变更，请重新选择技能。")
    }
    if (controls) onControls?.(controls)
    onDisplay?.(visible)
    return assertReady
  }
  const blocks = (
    delivery.mode === "text"
      ? compileTextAttachmentParts(files)
      : buildAttachmentMessageParts(files).attachmentModelBlocks
  ).trim()
  const start = request.message.indexOf(blocks)
  if (
    !blocks ||
    start < 0 ||
    !(request.message.slice(0, start) + request.message.slice(start + blocks.length)).includes(
      inputs.userText.trim()
    )
  )
    throw new Error(invalid)
  return assertReady
}
