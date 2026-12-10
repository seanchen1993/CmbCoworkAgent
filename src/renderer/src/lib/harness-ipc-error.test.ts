import { describe, expect, it } from "vitest"
import { getProjectLoadError } from "./harness-ipc-error"

const context = {
  operation: "加载特性详情",
  channel: "harnessBoard:getRunDetail",
  projectId: "project-1",
  featureSlug: "feature-1"
}

describe("project mode load errors", () => {
  it.each([
    new DOMException("This operation was aborted", "AbortError"),
    new Error(
      "Error invoking remote method 'harnessBoard:getRunDetail': AbortError: This operation was aborted"
    ),
    new Error(
      "Error invoking remote method 'harnessBoard:getRunDetail': AbortError: Harness detail request was superseded"
    ),
    new Error(
      "Error invoking remote method 'harnessBoard:catalogPage': HarnessCatalogCancelledError: Harness catalog request was superseded"
    ),
    new Error("Error: Harness run detail request was superseded"),
    new Error("Error: Harness adapter detail request was superseded")
  ])("does not show a failure notice for an expected cancellation (%s)", (error) => {
    expect(getProjectLoadError(error, context)).toBeNull()
  })

  it.each([
    ["TimeoutError", "项目查询超时"],
    ["AbortError", "Harness adapter timed out after 15s"],
    ["TypeError", "fetch failed"],
    ["Error", "读取项目配置失败"]
  ])("keeps a genuine %s failure and its diagnostic context", (name, reason) => {
    const rawMessage = `Error invoking remote method '${context.channel}': ${name}: ${reason}`
    expect(getProjectLoadError(new Error(rawMessage), context)).toEqual({
      ...context,
      message: name === "Error" ? reason : `${name}: ${reason}`,
      errorName: name,
      rawMessage
    })
  })
})
