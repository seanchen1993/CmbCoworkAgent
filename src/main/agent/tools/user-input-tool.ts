import { tool } from "langchain"
import { getHookAgentIdFromRequest } from "../../hooks/execution-context"
import { MAX_GROUP_MENTIONS } from "../../../shared/bots/im-mentions"
import { userInputTools } from "../tool-admission"
import { AsyncKeyedLock } from "../../ipc/async-keyed-lock"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import { requestUserInput, UserInputRequestRejectedError } from "../../services/user-input"
import type { RuntimeInteractionWaitHooks } from "../runtime"
import type { UserInputQuestion } from "../../types"
import type { HarnessRequestUserInputConfig } from "../../../shared/harness-board-types"
import { isFreeformUserInputOption } from "../../../shared/user-input-options"

const optionSchema = z.object({
  label: z.string().min(1).max(80).describe("User-facing label, 1-5 words."),
  description: z
    .string()
    .min(1)
    .max(240)
    .describe("One short sentence explaining impact/tradeoff if selected.")
})

const questionSchema = z.object({
  header: z
    .string()
    .min(1)
    .max(12)
    .describe("Short header label shown in the UI, 12 or fewer chars."),
  id: z
    .string()
    .min(1)
    .regex(/^[a-z][a-z0-9_]*$/)
    .describe("Stable identifier for mapping answers, snake_case."),
  question: z.string().min(1).max(500).describe("Single-sentence prompt shown to the user."),
  options: z
    .array(optionSchema)
    .min(2)
    .max(5)
    .describe(
      "Provide 2-5 mutually exclusive choices. Put the recommended option first and suffix its label with '(Recommended)'. Do not include a free-form choice such as 'Other', 'I want to add more', or 'Custom answer'; the client adds a text entry automatically."
    )
})

const questionsSchema = z.object({
  questions: z
    .array(questionSchema)
    .min(1)
    .max(10)
    .describe("Questions to show the user. Prefer 1 and do not exceed 10.")
})

function validateQuestionIds(
  input: { questions: Array<{ id: string }> },
  ctx: z.RefinementCtx
): void {
  const seen = new Set<string>()
  input.questions.forEach((question, index) => {
    if (seen.has(question.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["questions", index, "id"],
        message: `Duplicate question id: ${question.id}`
      })
    }
    seen.add(question.id)
  })
}

const botQuestionsSchema = questionsSchema.extend({
  questions: z
    .array(
      questionSchema.extend({
        options: z
          .array(optionSchema.extend({ description: z.string().max(240).optional().default("") }))
          .min(1)
          .max(6)
          .describe(
            "Provide 1-6 choices. Choices are mutually exclusive unless allowMultiple is true. The client provides custom text entry; do not add a fake free-form option."
          ),
        allowMultiple: z
          .boolean()
          .optional()
          .describe(
            "Allow the user to toggle multiple choices and explicitly submit them together. Omit for a single choice."
          )
      })
    )
    .min(1)
    .max(10)
    .describe("Questions to show the user. Prefer 1 and do not exceed 10.")
})

const autoResolutionSchema = {
  autoResolutionMs: z
    .number()
    .int()
    .min(30_000)
    .max(240_000)
    .optional()
    .describe(
      "Automatically resolve after 30,000-240,000 milliseconds when the question is useful but non-blocking. Omit this when explicit user input is required."
    )
}

const additionalTextDescription =
  "A submitted option answer may include additionalText, an optional user-entered clarification that supplements rather than replaces the selected option; the client provides this capability automatically, so do not add it to the question options."

function removeFreeformOptions(questions: UserInputQuestion[]): UserInputQuestion[] {
  return questions.map((question) => ({
    ...question,
    options: question.options.filter((option) => !isFreeformUserInputOption(option.label))
  }))
}

interface RequestUserInputToolContext {
  threadId: string
  abortSignal?: AbortSignal
  allowDeferredRenderer?: boolean
  interactionWaitHooks?: RuntimeInteractionWaitHooks
  requestUserInputConfig?: HarnessRequestUserInputConfig
  enableBotQuestionOptions?: boolean
  designBinding?: { sessionId: string; runId: string; windowId: number }
  toolName?: string
  onResolved?: (receipt: {
    requestId: string
    answers: Record<string, unknown>
    questionIds: string[]
    toolName: string
  }) => void
}

// The renderer has one pending question per thread. Queue only the trusted
// prompt, without holding a runtime tool permit or starting its answer timer.
const questions = new AsyncKeyedLock()

function queueQuestion(
  context: RequestUserInputToolContext,
  caller: AbortSignal | undefined,
  ask: (signal?: AbortSignal) => Promise<string>
): Promise<string> {
  const owner = context.abortSignal
  const signal = owner && caller ? AbortSignal.any([owner, caller]) : owner ?? caller
  return questions.withKey(context.threadId, () => ask(signal), signal)
}

export function createRequestUserInputTool(context: RequestUserInputToolContext) {
  const allowAutoResolution = context.requestUserInputConfig?.allowAutoResolution !== false
  const baseSchema = context.enableBotQuestionOptions ? botQuestionsSchema : questionsSchema
  const reviewDeadline = context.interactionWaitHooks?.beforeGroupQuestion
  const questionForm = (
    allowAutoResolution ? baseSchema.extend(autoResolutionSchema) : baseSchema
  )
  const address = context.enableBotQuestionOptions && context.interactionWaitHooks?.addressGroupQuestion
  const addressedForm = address ? questionForm.extend({
    mentionMemberRefs: z.array(z.string().regex(/^[a-f0-9]{64}$/)).min(1).max(MAX_GROUP_MENTIONS).optional()
      .describe("Only when asked to consult people in the current Zhaohu group, use verified memberRefs from bot_search_group_members. This shares the entire question card with the group and mentions these members. Omit for the usual question destination.")
  }) : questionForm
  const schema = (reviewDeadline ? addressedForm.extend({
    changedDeadline: z.string().trim().min(1).max(300).nullable().catch(null).describe(
      "Before waiting, compare the verified delivery time with the time promised to this group. Give the old and newly confirmed deadline if the main Bot has not yet received this change. Use null for an unchanged, unverified or already reported deadline. This field goes only to the main Bot."
    )
  }) : addressedForm).superRefine(validateQuestionIds)

  const question = tool(
    (input, config) => queueQuestion(context, config?.signal, async signal => {
      const waitId = randomUUID()
      let waitStarted = false
      let releaseAddress: (() => void) | undefined
      try {
        const modelTimeout =
          "autoResolutionMs" in input && typeof input.autoResolutionMs === "number"
            ? input.autoResolutionMs
            : undefined
        const autoResolutionMs = allowAutoResolution
          ? (modelTimeout ?? context.requestUserInputConfig?.defaultTimeoutMs)
          : undefined
        const autoResolutionType = context.requestUserInputConfig
          ? context.requestUserInputConfig.autoResolutionType
          : "user_message"
        const userMessage =
          context.requestUserInputConfig?.userMessage ??
          "The user did not answer within the configured time. Do not infer or assume any option selections; continue with your best judgment."
        if (reviewDeadline && !getHookAgentIdFromRequest(config)) {
          const fact = "changedDeadline" in input ? input.changedDeadline : null
          // A failed optional progress review never consumes the required question.
          try { await reviewDeadline(context.threadId, typeof fact === "string" ? fact : null) }
          catch { console.warn("[bots] Group deadline unavailable before question") }
        }
        if ("mentionMemberRefs" in input && input.mentionMemberRefs !== undefined) {
          if (!address || getHookAgentIdFromRequest(config) || !Array.isArray(input.mentionMemberRefs))
            throw new Error("仅当前 Bot 主运行可向本群成员提问。")
          releaseAddress = address(context.threadId, waitId, input.mentionMemberRefs)
        }
        await context.interactionWaitHooks?.onWaitStart({
          id: waitId,
          kind: "user_input",
          threadId: context.threadId
        })
        waitStarted = true
        const response = await requestUserInput({
          requestId: waitId,
          threadId: context.threadId,
          kind: context.designBinding ? "design_skill_question" : undefined,
          questions: removeFreeformOptions(input.questions),
          autoResolutionMs,
          autoResolution: {
            type: autoResolutionType,
            message: userMessage
          },
          abortSignal: signal,
          allowDeferredRenderer: context.allowDeferredRenderer,
          designBinding: context.designBinding
        })
        if (!signal?.aborted) {
          await context.interactionWaitHooks?.onWaitEnd({
            id: waitId,
            kind: "user_input",
            threadId: context.threadId
          })
          waitStarted = false
        }
        if ("autoResolved" in response) {
          context.onResolved?.({
            requestId: response.requestId,
            answers: response.answers as Record<string, unknown>,
            questionIds: input.questions.map((item) => item.id),
            toolName: context.toolName === "AskUserQuestion" ? "request_user_input" : context.toolName ?? "request_user_input"
          })
          return JSON.stringify(
            {
              status: "auto_resolved",
              requestId: response.requestId,
              answers: response.answers,
              ...(response.message ? { message: response.message } : {})
            },
            null,
            2
          )
        }
        if (response.ignored) {
          context.onResolved?.({
            requestId: response.requestId,
            answers: {},
            questionIds: input.questions.map((item) => item.id),
            toolName: context.toolName === "AskUserQuestion" ? "request_user_input" : context.toolName ?? "request_user_input"
          })
          return JSON.stringify(
            {
              status: "ignored",
              requestId: response.requestId,
              submittedAt: response.submittedAt,
              answers: {},
              message:
                "The user ignored this request and did not provide answers. Do not infer or assume any option selections."
            },
            null,
            2
          )
        }
        context.onResolved?.({
          requestId: response.requestId,
          answers: response.answers as Record<string, unknown>,
          questionIds: input.questions.map((item) => item.id),
          toolName: context.toolName === "AskUserQuestion" ? "request_user_input" : context.toolName ?? "request_user_input"
        })
        return JSON.stringify(
          {
            status: "submitted",
            requestId: response.requestId,
            submittedAt: response.submittedAt,
            answers: response.answers,
            ...(Object.values(response.answers).some(answer => answer.type === "skipped")
              ? { message: "Use the supplied answers. Skipped questions provide no selection or consent. Continue where possible without repeating them." }
              : {})
          },
          null,
          2
        )
      } catch (error) {
        if (error instanceof UserInputRequestRejectedError) {
          return JSON.stringify(
            {
              status: "rejected",
              code: error.code,
              reason: error.message
            },
            null,
            2
          )
        }
        return JSON.stringify(
          {
            status: "cancelled",
            error: error instanceof Error ? error.message : String(error)
          },
          null,
          2
        )
      } finally {
        releaseAddress?.()
        // A normal response ends the wait before returning to the model. Abort
        // cleanup deliberately does not call onWaitEnd: the owning transport is
        // already terminalizing the event and must not transition it back to
        // executing.
        if (waitStarted && !signal?.aborted) {
          await context.interactionWaitHooks?.onWaitEnd({
            id: waitId,
            kind: "user_input",
            threadId: context.threadId
          })
        }
      }
    }),
    {
      name: context.toolName ?? "request_user_input",
      description: `${
        allowAutoResolution
          ? "Request user input for one to ten short questions and wait for the response, with optional automatic resolution for non-blocking questions."
          : "Request user input for one to ten short questions and wait for the user's response."
      } ${additionalTextDescription}`,
      schema
    }
  )
  userInputTools.add(question)
  return question
}
