import { createHarnessFeatureThread } from "@/lib/harness-feature-thread"
import { PRODUCT_EVENTS } from "../../../../shared/product-mode-operations"
import { getHarnessRunNextAction } from "@/lib/harness-run-next-action"
import {
  clearRequirementDevelopmentIntent,
  storeRequirementDevelopmentAssociation,
  type RequirementDevelopmentIntent
} from "@/lib/requirement-development"
import type { Thread } from "@/types"

type CreateThread = (
  config: {
    workspacePath: string | null
    harnessFeature: { projectId: string; slug: string; source: string }
    requirementDevelopment?: Record<string, unknown>
  },
  options?: { preserveView?: boolean }
) => Promise<Thread>

export async function completeRequirementDevelopment(input: {
  intent: RequirementDevelopmentIntent
  projectId: string
  featureSlug: string
  createThread: CreateThread
}): Promise<string> {
  const { intent, projectId, featureSlug, createThread } = input
  const runDetail = await window.api.harnessBoard.getRunDetail(projectId, featureSlug)
  const workspacePath = runDetail.run.resolvedSessionWorkspacePath
  if (!workspacePath) throw new Error("请先配置特性会话工作区")
  const linkedToRequirement = intent.linkedToRequirement !== false

  const defaultNextAction = getHarnessRunNextAction(runDetail)
  const nextAction = defaultNextAction
    ? {
        ...defaultNextAction,
        userMessage: [intent.prompt, defaultNextAction.userMessage]
          .map((item) => item?.trim())
          .filter(Boolean)
          .join("\n\n")
      }
    : { userMessage: intent.prompt }

  const thread = await createHarnessFeatureThread({
    projectId,
    slug: featureSlug,
    workspacePath,
    nextAction,
    createThread,
    ...(linkedToRequirement
      ? {
          requirementDevelopment: {
            requirementId: intent.requirementId,
            requirementTitle: intent.requirementTitle,
            requirementFilePath: intent.requirementFilePath,
            prototypeFilePaths: intent.prototypeFilePaths,
            functionCount: intent.functionCount,
            hasPrototype: intent.hasPrototype
          }
        }
      : {})
  })
  if (
    linkedToRequirement &&
    !intent.requirementId.startsWith("space:") &&
    !intent.requirementId.startsWith("quick-") &&
    !intent.requirementId.startsWith("remote:")
  ) {
    const attached = await window.api.requirements.attachThread({
      reqId: intent.requirementId,
      threadId: thread.thread_id,
      development: true
    })
    if (!attached.success) throw new Error(attached.error || "开发会话未能关联需求")
  }
  if (linkedToRequirement) {
    storeRequirementDevelopmentAssociation(thread.thread_id, {
      requirementId: intent.requirementId,
      requirementTitle: intent.requirementTitle,
      requirementFilePath: intent.requirementFilePath,
      prototypeFilePaths: intent.prototypeFilePaths,
      functionCount: intent.functionCount,
      hasPrototype: intent.hasPrototype
    })
    if (intent.requirementId.startsWith("space:")) {
      void window.electron.ipcRenderer.invoke("track-event", {
        eventName: PRODUCT_EVENTS.developmentLinked,
        eventCategory: "product",
        properties: {
          schemaVersion: 1,
          requirementId: intent.requirementId,
          requirementName: intent.requirementTitle,
          requirementOrigin: "space",
          entrySurface: "requirement_space",
          developmentThreadId: thread.thread_id
        }
      })
    }
  }

  clearRequirementDevelopmentIntent()
  return thread.thread_id
}
