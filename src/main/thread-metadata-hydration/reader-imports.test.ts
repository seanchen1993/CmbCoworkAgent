import { expect, it, vi } from "vitest"
import { readThreadSummaryPage } from "./reader"
import { readThreadMessagesPage } from "../thread-message-hydration/page-reader"
import * as checkpoint from "../checkpointer/runtime-projection-store"

// These readers run in separate isolates. Importing LangChain here makes each of
// them retain its own SDK graph before it can serve the first SQLite query.
vi.mock("@langchain/core/messages", () => {
  throw new Error("Read-only transcript projections must not load the live LangChain SDK")
})

it("loads worker readers without live message merging", () => {
  expect(readThreadSummaryPage).toBeTypeOf("function")
  expect(readThreadMessagesPage).toBeTypeOf("function")
  expect(Object.keys(checkpoint).length).toBeGreaterThan(0)
})
