import { useReducer } from "react"
import { normalizeDesignModelId } from "../../../../shared/design-model-selection"
import {
  isChatImagePath,
  skippedDocumentImagesNotice,
  MAX_DESIGN_PICKER_FILES,
  MAX_DESIGN_ATTACHMENT_CHARS
} from "../../../../shared/file-attachment"
import {
  createDesignState,
  DEFAULT_DESIGN_SESSION_SETTINGS,
  type DesignGroupMeta,
  type DesignSessionSettings,
  type DesignSessionSnapshot
} from "../../../../shared/managed-design-session"
import type { DesignCreationSelection, DesignSystemInfo, FileAttachment, TabState } from "./types"
import type { NamespaceTreeSelection } from "./RequirementCascadeSelector"
import { getDesignSessionClient, type DesignSessionClient } from "./session-client"

export const DESIGN_MAX_ATTACHMENTS_DISPLAY = MAX_DESIGN_PICKER_FILES
const DESIGN_MAX_TOTAL_ATTACHMENT_CHARS = MAX_DESIGN_ATTACHMENT_CHARS

export const DESIGN_LAST_MODEL_KEY = "design_last_model_id"
export function getLastModelId(): string | null {
  try {
    return normalizeDesignModelId(localStorage.getItem(DESIGN_LAST_MODEL_KEY))
  } catch {
    return null
  }
}

export interface DesignDraftState {
  draftId: string
  groupId: string | null
  state: TabState
  settings: DesignSessionSettings
  workspaceParentPath?: string
  selection: NamespaceTreeSelection | null
  dirty: boolean
  candidateId?: string
  creation?: Promise<DesignSessionSnapshot>
  canvasRequest?: { key: string; id: string }
}

export function emptySelection(): DesignCreationSelection {
  return {
    method: "prompt",
    workspacePath: null,
    designSystemId: null,
    template: { mode: "none", name: null, path: null, html: null },
    requirement: {
      mode: "none",
      requirement: null,
      namespaceId: null,
      pathName: null,
      implementationDetails: [],
      path: null
    }
  }
}

export function createDesignDraft(
  group?: DesignGroupMeta,
  systemId?: string | null
): DesignDraftState {
  const state = createDesignState()
  state.outputMode = group?.defaultOutputMode ?? "html"
  state.selectedDesignSystemId = systemId ?? group?.defaultDesignSystemId ?? null
  state.selectedModelId = group?.defaultModelId ?? getLastModelId()
  const context = group?.defaultRequirementContext
  if (context) {
    const selection = emptySelection()
    selection.requirement = {
      ...selection.requirement,
      mode: "select",
      requirement: { code: context.requirementId, title: context.title, summary: context.summary }
    }
    state.creationSelection = selection
  }
  return {
    draftId: crypto.randomUUID(),
    groupId: group?.id ?? null,
    state,
    workspaceParentPath: group?.defaultWorkspaceParentPath ?? undefined,
    settings: { ...DEFAULT_DESIGN_SESSION_SETTINGS },
    selection: null,
    dirty: !!systemId
  }
}

export function hasDraftContent({ state }: DesignDraftState) {
  return Boolean(
    state.inputValue.trim() ||
    state.attachedImage ||
    state.attachedFiles?.length ||
    state.codeContext?.length ||
    state.selectedSkill ||
    state.creationSelection?.requirement.requirement ||
    (state.creationSelection && state.creationSelection.template.mode !== "none")
  )
}

/** Drafts live in the window controller. Keystrokes can update them without rerendering the tree. */
export function useDesignDraft(draft: DesignDraftState | undefined) {
  const [, render] = useReducer((n: number) => n + 1, 0)
  const update = (patch: Partial<DesignDraftState>) => {
    if (!draft) return
    Object.assign(draft, patch, { dirty: true })
    render()
  }
  return {
    update,
    ensureDraftSession: (
      system: DesignSystemInfo | null,
      telemetryContext?: {
        entrySurface?: string
        requirementId?: string
        requirementAttribution?: "local_requirement" | "requirement_space" | "independent"
      }
    ) => ensureDraftSession(draft, system, getDesignSessionClient(), telemetryContext)
  }
}

/** Retry the same candidate after an ambiguous IPC error. Only Send may call this. */
export function ensureDraftSession(
  draft: DesignDraftState | undefined,
  system: DesignSystemInfo | null,
  client: Pick<DesignSessionClient, "create"> = getDesignSessionClient(),
  telemetryContext?: {
    entrySurface?: string
    requirementId?: string
    requirementAttribution?: "local_requirement" | "requirement_space" | "independent"
  }
) {
  if (!draft) throw new Error("草稿已切换")
  if (draft.creation) return draft.creation
  const id = (draft.candidateId ??= "ds_" + crypto.randomUUID().replaceAll("-", ""))
  const now = Date.now()
  const state = draft.state
  draft.creation = client
    .create({
      id,
      groupId: draft.groupId,
      workspaceParentPath: draft.workspaceParentPath,
      initialSettings: draft.settings,
      meta: {
        id,
        title: "新设计",
        kind: "prompt",
        createdAt: now,
        updatedAt: now,
        designSystemId: system?.id ?? null,
        designSystemName: system?.name ?? null,
        designSystemCategory: system?.category ?? null
      },
      state: {
        ...state,
        creationSelection: state.creationSelection && {
          ...state.creationSelection,
          outputMode: state.outputMode,
          designSystemId: state.selectedDesignSystemId ?? null
        }
      },
      ...(telemetryContext ? { telemetryContext } : {})
    })
    .catch((error) => {
      draft.creation = undefined
      throw error
    })
  return draft.creation
}

export async function selectDesignAttachments(
  referenceImage: boolean,
  files: () => FileAttachment[] | null,
  isCurrent: () => boolean,
  apply: (patch: (prev: TabState) => Partial<TabState>) => void,
  showToast: (message: string) => void
) {
  const result = await window.api.file.select(referenceImage ? "image" : "document")
  if (!isCurrent() || result.canceled) return
  const addedFiles: FileAttachment[] = []
  let attachedImage: NonNullable<TabState["attachedImage"]> | undefined
  let selectedImage = false
  const notices = new Set<string>()
  if (result.error) notices.add(result.error)

  for (const file of result.files) {
    try {
      if (isChatImagePath(file.filePath)) {
        if (!referenceImage) {
          notices.add("请在上传菜单中选择页面图片或参考截图")
          continue
        }
        if (selectedImage) {
          notices.add("每次只能附加一张参考图，已跳过其余图片")
          continue
        }
        selectedImage = true
        const res = await window.api.file.parseSelectedImage({
          filePath: file.filePath,
          grant: file.grant
        })
        if (!isCurrent()) return
        if (res.success && res.image) {
          const { base64, mimeType, previewUrl } = res.image
          attachedImage = { base64, mimeType, previewUrl }
          notices.add(`已附加：${res.image.filename}`)
        } else {
          notices.add(res.error ?? "图片解析失败")
        }
        continue
      }

      if (referenceImage) {
        notices.add("请选择图片文件作为参考截图")
        continue
      }
      const currentFiles = [...(files() ?? []), ...addedFiles]
      const remaining =
        DESIGN_MAX_TOTAL_ATTACHMENT_CHARS -
        currentFiles.reduce((total, attachment) => total + attachment.content.length, 0)
      if (currentFiles.length >= DESIGN_MAX_ATTACHMENTS_DISPLAY) {
        notices.add(`最多只能添加 ${DESIGN_MAX_ATTACHMENTS_DISPLAY} 个文档附件`)
        continue
      }
      if (remaining <= 0) {
        notices.add(
          `附件总内容已达上限（${DESIGN_MAX_TOTAL_ATTACHMENT_CHARS.toLocaleString()} 字符）`
        )
        continue
      }
      const res = await window.api.file.parseSelectedDocument({
        filePath: file.filePath,
        grant: file.grant,
        maxLength: remaining
      })
      if (!isCurrent()) return
      if (res.success && res.attachment) {
        if (!res.attachment.content.trim()) {
          notices.add(`"${res.attachment.filename}" 内容为空`)
        } else {
          addedFiles.push(res.attachment)
          notices.add(`已附加：${res.attachment.filename}`)
          const notice = skippedDocumentImagesNotice(res.attachment)
          if (notice) notices.add(notice)
        }
      } else {
        notices.add(res.error ?? "文件解析失败")
      }
    } catch (error) {
      if (!isCurrent()) return
      notices.add(`解析失败：${error instanceof Error ? error.message : file.filePath}`)
    }
  }
  if (attachedImage || addedFiles.length) {
    apply((prev) => ({
      ...(attachedImage && { attachedImage }),
      ...(addedFiles.length && { attachedFiles: [...(prev.attachedFiles ?? []), ...addedFiles] })
    }))
  }
  if (notices.size) showToast([...notices].join("；"))
}
