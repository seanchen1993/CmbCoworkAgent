import { samplingFields, topKModelKwargs } from "../../models/sampling-params"
import { ChatOpenAI } from "@langchain/openai"
import { ReasoningDisplayChatOpenAICompletions } from "../../agent/interleaved-thinking-completions"
import { getModelConnection } from "../../models/connection"
import { MODEL_RETRY_SDK_TIMEOUT_MS } from "../../../shared/model-retry-settings"
import type { CustomModelConfig } from "../../storage"

/** Preserve provider-visible reasoning for Design's direct model calls. */
export function createDesignModel(
  config: Pick<CustomModelConfig, "model" | "baseUrl" | "transport" | "idleModelEnvironment" | "temperature" | "topP" | "topK"> & {
    apiKey: string
  },
  fetch?: typeof globalThis.fetch,
  sessionId?: string
): ChatOpenAI {
  const fields = {
    model: config.model,
    apiKey: config.apiKey,
    configuration: getModelConnection(config, {
      fetch,
      sessionId: config.transport === "idle-gateway" ? undefined : sessionId
    }),
    maxRetries: 0,
    ...(fetch ? { timeout: MODEL_RETRY_SDK_TIMEOUT_MS } : {}),
    maxTokens: 8192,
    ...samplingFields(config),
    modelKwargs: topKModelKwargs(config.topK),
    streaming: true
  }
  return new ChatOpenAI({
    ...fields,
    completions: new ReasoningDisplayChatOpenAICompletions(fields)
  } as never)
}
