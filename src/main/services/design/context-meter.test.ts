import { expect, it } from "vitest"
import {
  classifyDesignContextError,
  createDesignContextMeter,
  DesignContextError,
  measureDesignRequest
} from "./context-meter"

it("reports wire sections and records only counts for both Design modes", () => {
  const body = JSON.stringify({
    tools: [{ test: "private-schema" }],
    messages: [
      { role: "system", content: "system-secret" },
      { role: "user", content: "user-secret\n\n[Canvas document manifest]\nattachment-secret" },
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: "data:image/webp;base64,private" } }]
      },
      {
        role: "assistant",
        content: "draft",
        reasoning_content: "private",
        tool_calls: [{ function: { arguments: "{}" } }]
      },
      { role: "tool", content: "receipt" },
      { role: "user", content: "<summary>private</summary>" }
    ]
  })
  expect(measureDesignRequest(body)).toMatchObject({
    requestBytes: Buffer.byteLength(body),
    system: 13,
    user: 11,
    imageCount: 1,
    toolArguments: 2,
    toolResults: 7,
    assistant: 5,
    reasoning: 7,
    summary: 26,
    attachments: expect.any(Number)
  })
  const records: object[] = []
  for (const mode of ["canvas", "html"] as const) {
    const meter = createDesignContextMeter(
      "run",
      mode,
      "mock",
      () => ({
        runId: "run",
        startRevision: 0,
        latestRevision: 5,
        committedBatches: 5,
        completedSections: ["nav"]
      }),
      (data) => records.push(data)
    )
    meter.http({ body, attempt: 1, status: 200, elapsedMs: 3 })
  }
  expect(records).toMatchObject([
    { mode: "canvas", revision: 5, committedSections: 1, round: 1 },
    { mode: "html", round: 1 }
  ])
  expect(JSON.stringify(records)).not.toMatch(/secret|private|base64/)
})

it.each([
  [new DesignContextError("entry_validation", "too long"), "entry_validation"],
  [{ code: "context_length_exceeded" }, "context_overflow"],
  [{ finish_reason: "length" }, "output_truncated"],
  [new Error("Invalid tool arguments"), "tool_arguments"],
  [{ status: "conflict" }, "cas_conflict"],
  [new Error("Canvas command timed out: inspect_canvas"), "editor_timeout"],
  [{ lc_error_code: "GRAPH_RECURSION_LIMIT" }, "graph_recursion"],
  [{ code: "image_request_failed" }, "image_request"]
])("classifies %o as %s", (error, code) => expect(classifyDesignContextError(error)).toBe(code))
