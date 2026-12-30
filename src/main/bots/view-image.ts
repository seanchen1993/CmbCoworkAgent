import { randomUUID } from "node:crypto"
import { basename, isAbsolute, relative, resolve, sep } from "node:path"
import { tool } from "langchain"
import { z } from "zod"
import { MAX_MODEL_REQUEST_IMAGE_BYTES, resolveImageInputLimits, type ImageInputLimits } from "../../shared/chat-image-budget"
import { isChatImagePath, MAX_ATTACHMENT_IMAGE_BYTES, type SubmittedChatImage } from "../../shared/file-attachment"
import { MAIN_TURN_ONLY_TOOL_METADATA_KEY } from "../agent/runtime-tool-catalog"
import { getChatImageSize, holdBotImageStage, stageChatImage } from "../chat-images"
import { getHookAgentIdFromRequest } from "../hooks/execution-context"
import { openStableFileHandle, readStableFileHandleBounded } from "../services/stable-file-handle"

// Reject both the supplied path and a redirection into a private snapshot directory.
function workspaceImage(root: string, path: string) {
  const local = relative(root, path)
  return !isAbsolute(local) && isChatImagePath(local) && local.split(sep).every(part => !part.startsWith("."))
}

async function readWorkspaceImage(root: string, path: string, signal: AbortSignal) {
  const candidate = resolve(root, path)
  if (!workspaceImage(root, candidate)) throw new Error("Invalid image path")
  const opened = await openStableFileHandle(root, candidate)
  try {
    if (opened.rootPath !== root || !workspaceImage(root, opened.filePath) || (await opened.handle.stat()).nlink !== 1)
      throw new Error("Invalid image target")
    const bytes = await readStableFileHandleBounded(opened, MAX_ATTACHMENT_IMAGE_BYTES, signal)
    return { path: opened.filePath, bytes: Uint8Array.from(bytes).buffer }
  } finally {
    await opened.close()
  }
}

/** Only the current run may project these refs. The tool receipt never contains pixels or paths. */
export function createBotImageViewer(options: {
  threadId: string
  workspace: string
  signal: AbortSignal
  releases: Set<() => Promise<void>>
  validate: () => void
  previous?: () => SubmittedChatImage[] | undefined
  submitted: () => SubmittedChatImage[] | undefined
}) {
  const { threadId, workspace, signal, validate } = options
  const files = new Map<string, { ref: SubmittedChatImage; release: () => Promise<void> }>()
  const fileRefs = () => Array.from(files.values(), file => file.ref)
  let previous: SubmittedChatImage[] = []
  let limits: ReturnType<typeof resolveImageInputLimits> | undefined

  function fits(refs: SubmittedChatImage[]) {
    if (!limits || refs.length > limits.maxImages) return false
    let total = 0, encoded = 0
    for (const ref of refs) {
      const bytes = getChatImageSize(threadId, ref.id)
      if (!bytes || bytes > limits.maxImageBytes) return false
      total += bytes
      encoded += 4 * Math.ceil(bytes / 3) + 256
    }
    return total <= MAX_MODEL_REQUEST_IMAGE_BYTES && encoded <= limits.maxRequestBytes
  }

  function requestPrevious() {
    if (!limits || !options.previous) return 0
    validate()
    const refs = options.previous()
    if (!refs?.length || !fits([...refs, ...fileRefs()])) return 0
    previous = refs
    return previous.length
  }

  async function requestFile(path: string) {
    validate()
    const { path: actual, bytes } = await readWorkspaceImage(workspace, path, signal)
    validate()
    const key = randomUUID()
    const release = holdBotImageStage(threadId, key)
    try {
      const staged = await stageChatImage(threadId, basename(actual), bytes, {
        deduplicationKey: key, beforePublish: validate, signal
      })
      validate()
      if (!staged.image) throw new Error("Invalid image")
      const ref: SubmittedChatImage = { id: staged.image.id, filename: staged.filename, slot: 0, layoutVersion: 2 }
      const old = files.get(actual)
      const others = fileRefs().filter(item => item !== old?.ref)
      if (!fits([...(options.submitted() ?? []), ...previous, ...others, ref])) return false
      files.set(actual, { ref, release })
      options.releases.add(release)
      if (old && options.releases.delete(old.release)) await old.release()
      return true
    } finally {
      if (!options.releases.has(release)) await release()
    }
  }

  return {
    requestPrevious: options.previous ? requestPrevious : undefined,
    requestedImages: () => [...previous, ...fileRefs()],
    createTool(declared?: ImageInputLimits) {
      limits = resolveImageInputLimits(declared)
      return tool(async ({ source, path }, config) => {
        signal.throwIfAborted()
        if (getHookAgentIdFromRequest(config) || !config.toolCall?.id)
          throw new Error("仅当前 Bot 可以查看图片")
        if (source && (source === "workspace") !== !!path)
          return JSON.stringify({ available: false, reason: "Only workspace images take a path. For an earlier chat attachment use source=previous alone." })
        try {
          const count = path ? Number(await requestFile(path)) : requestPrevious()
          if (count) return JSON.stringify({ available: true, count, source: path ? "workspace" : "previous_input",
            location: "Images accompany the current user message. Inspect them directly." })
        } catch {
          signal.throwIfAborted()
        }
        return JSON.stringify({ available: false, reason: path
          ? "Cannot view this workspace file. Chat attachments have no workspace path. Use source=previous for a past attachment."
          : "No authorized previous images available here. Ask for the original if needed." })
      }, {
        name: "view_image",
        metadata: { [MAIN_TURN_ONLY_TOOL_METADATA_KEY]: true },
        description: "View images. For earlier chat attachments call view_image with source=previous, without a path. Chat attachments are private to this conversation and cannot be found by searching the filesystem. Use source=workspace and path for local files. Inspect images already visible in the current message directly.",
        schema: z.object({
          source: z.enum(["previous", "workspace"]).optional().describe("previous: reopen the last user images in this conversation. workspace: load an image file."),
          path: z.string().trim().min(1).max(4096).optional().describe("Workspace PNG, JPEG or WebP path only.")
        }).strict()
      })
    }
  }
}

export type BotImageViewer = ReturnType<typeof createBotImageViewer>
