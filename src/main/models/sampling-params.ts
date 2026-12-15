/** Translate optional model settings to the LangChain constructor and provider kwargs. */
export function samplingFields(params: { temperature?: number; topP?: number }) {
  return {
    ...(params.temperature === undefined ? {} : { temperature: params.temperature }),
    ...(params.topP === undefined ? {} : { topP: params.topP })
  }
}

export function topKModelKwargs(topK?: number): { top_k?: number } {
  return topK === undefined ? {} : { top_k: topK }
}
