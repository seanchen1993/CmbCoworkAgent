import { randomUUID } from "node:crypto"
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
  MAX_ATTACHMENT_FILE_BYTES,
  type FileAttachment,
  type SubmittedChatImage
} from "../shared/file-attachment"
import {
  validateOrdinaryAttachmentInputs,
  type AttachmentPreflightRequest,
  type AttachmentPreflightResult
} from "../shared/ordinary-attachment-delivery"
import {
  assertImageInputOwner,
  chatImageSubmissionReceipt,
  type ChatImageReceipt
} from "./chat-images"
import { resolveAttachmentEndpoint } from "./models/image-candidates"
import { ordinaryDocumentSeal } from "./ordinary-attachment-provenance"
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
      ref.figureIndex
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
      const bytes = await readStableFileHandleBounded(handle, MAX_ATTACHMENT_FILE_BYTES)
      scope.assertCurrent()
      const { getFileAttachmentParserClient } = await import("./file-attachment-parser/client")
      const parsed = await getFileAttachmentParserClient().parse(
        {
          kind: "bytes",
          fileName: file.filename,
          bytes: Uint8Array.from(bytes).buffer,
          allowHtmlSource: true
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
  return () => {
    const override = managedModels?.getManagedRunModelOverride(threadId, managedExecution)
    return resolveAttachmentEndpoint(
      override || frozen?.modelId || requested || metadata.model,
      Boolean(override || frozen) || getGlobalRoutingMode() === "pinned"
    )
  }
}

async function prepare(
  request: AttachmentPreflightRequest,
  assertSender: () => void,
  frozen?: AttachmentDeliveryScope,
  recovered?: ChatImageReceipt,
  managedExecution = false
) {
  validateOrdinaryAttachmentInputs(request)
  if (
    (request.workspacePath !== null && typeof request.workspacePath !== "string") ||
    (request.modelId !== undefined && typeof request.modelId !== "string")
  )
    throw new Error(invalid)
  const scope = captureOrdinaryImageDraft(request.threadId, request.workspacePath, assertSender)
  const currentEndpoint = await ordinaryAttachmentEndpoint(request.threadId, scope, request.modelId, frozen, managedExecution)
  const endpoint = currentEndpoint()
  const refs = submittedAttachmentImages(request.files)
  if (new Set(refs.map((ref) => ref.id)).size !== refs.length) throw new Error(invalid)
  const assertOwnership = () => {
    scope.assertCurrent()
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
          : { ...file, textSource: undefined }
      )
    } else {
      // Recompute the offset from literal text. A legacy draft keeps its original envelope.
      const first = file.content.search(/\S/u)
      files.push({ ...file, textSource: file.textSource === undefined ? undefined :
        { firstAuthorOffset: first < 0 ? null : first } })
    }
  }
  assertOwnership()
  const delivery = planAttachmentDelivery(files, request.userText, endpoint, request.allowTextOnly)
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
    const now = currentEndpoint()
    if (now.modelId !== endpoint.modelId || now.capability !== endpoint.capability)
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
    fileSummaries: summarizeAttachmentFiles(files, delivery),
    ...(delivery.mode === "text" ? { textAttachmentBlocks: compileTextAttachmentParts(files) } : {})
  }
}

export async function verifyOrdinaryAttachmentDispatch(
  request: AgentInvokeParams,
  workspacePath: string | undefined,
  assertSender: () => void,
  recovered?: ChatImageReceipt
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
      (key) => !["version", "mode", "modelId", "capability", "omittedImages"].includes(key)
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
