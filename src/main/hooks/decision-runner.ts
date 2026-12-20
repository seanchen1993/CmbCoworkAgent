import micromatch from "micromatch"
import type { Questions } from "../decision/client"
import { getJevConfig } from "../decision/config"
import { recordDecision, runDecisionPolicy } from "../decision/policy"
import { clipContext, collectDiff, workspaceFile } from "./changed-files"
import type { HookContext } from "./runner"
import type { HookConfig, HookResult } from "./types"

function outcome(reason?: string, evaluationStatus?: HookResult["evaluationStatus"]): HookResult {
  return {
    exitCode: reason ? 1 : 0,
    stdout: reason ?? "",
    stderr: "",
    blocked: Boolean(reason),
    decision: reason ? "block" : "approve",
    reason,
    evaluationStatus
  }
}

export async function executeDecisionHook(
  hook: HookConfig,
  context: HookContext,
  buildState: () => Record<string, unknown>,
  collect: (signal: AbortSignal) => Promise<string | undefined>,
  timeout: number
): Promise<HookResult> {
  const config = getJevConfig()
  const input = { policyId: "hook." + hook.event, mode: config.mode, chars: 0 }
  const shadow = config.mode === "shadow"
  const fallback = (reason: string) =>
    outcome(!shadow && hook.fallback === "block" ? "[Decision] " + reason : undefined, "fallback")
  const skip = (reason: string, failed = false) => {
    recordDecision(input, failed ? "fallback" : "skipped", {
      verdict: "unknown",
      confidence: null,
      action: failed && hook.fallback === "block" ? "abort" : "allow",
      reason
    })
    return failed ? fallback(reason) : outcome(undefined, "skipped")
  }
  const root = context.workspaceHookCwd ?? context.workspacePath
  const deadline = AbortSignal.timeout(Math.min(2_147_483_647, Math.max(1, Math.round(timeout))))
  const signal = context.abortSignal ? AbortSignal.any([context.abortSignal, deadline]) : deadline
  try {
    let files = context.changedFiles ?? []
    if (hook.files && !hook.includeDiff) {
      const target = context.toolArgs?.file_path ?? context.toolArgs?.path
      const path = root && typeof target === "string" && workspaceFile(root, target)
      if (path) files = [...files, path]
    }
    if (hook.files) files = micromatch(files, hook.files, { dot: true })
    if ((hook.includeDiff || hook.files) && !files.length) return skip("no_matching_files")
    if (config.mode === "off") return skip("off", true)
    if (!config.baseUrl || !config.apiKey) return skip("unconfigured", true)
    signal.throwIfAborted()
    const collected = await collect(signal)
    if (collected === "") return skip("empty_context")
    const diff = hook.includeDiff && root ? await collectDiff(root, files, signal) : undefined
    signal.throwIfAborted()
    const state = {
      diff,
      collected_context: collected && clipContext(collected, diff ? 3000 : 8000),
      ...buildState()
    }
    input.chars =
      (diff?.length ?? 0) +
      (state.collected_context?.length ?? 0) +
      (hook.prompt?.length ?? 0) +
      (context.userPrompt?.length ?? 0) +
      (context.stopContext?.assistantResponse?.length ?? 0)
    const questions: Questions = hook.questions ?? {
      violation: {
        type: "noul",
        instructions: "Does the event violate this policy?\n" + hook.prompt
      }
    }
    const result = await runDecisionPolicy(
      config,
      input,
      state,
      questions,
      (answers) => {
        let confidence = 0
        for (const key of Object.keys(questions)) {
          const answer = answers[key]
          if ("noul" in answer && questions[key].type === "noul") {
            confidence = Math.max(confidence, answer.noul)
          } else if (
            "choice" in answer &&
            questions[key].type === "choice" &&
            answer.choice === "violation"
          ) {
            confidence = Math.max(confidence, answer.confidence)
          }
        }
        const block = confidence >= (hook.minConfidence ?? 0.85)
        return {
          confidence,
          verdict: block ? "violation" : "allow",
          action: block ? "abort" : "allow",
          reason: block ? "threshold_met" : "below_threshold"
        }
      },
      signal,
      { timeoutMs: timeout, fallbackAction: hook.fallback === "block" ? "abort" : "allow" }
    )
    if (result.source !== "jev") return fallback(result.reason)
    if (shadow) return outcome(undefined, "observed")
    if (!result.enforced) return outcome()
    return {
      ...outcome(hook.onBlock?.reason || "检测到违反钩子规则的操作，请修正后重试。"),
      additionalContext: clipContext(
        hook.prompt ||
          Object.values(questions)
            .map((q) => q.instructions)
            .join("\n"),
        1000
      )
    }
  } catch {
    return skip(signal.aborted ? "cancelled_or_timeout" : "context_failed", true)
  }
}
