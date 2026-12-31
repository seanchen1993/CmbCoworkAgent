import { AIMessage, HumanMessage, ToolMessage, type BaseMessage } from "@langchain/core/messages"
import { expect, it } from "vitest"
import { projectCanvasHistory } from "./history-projection"

it("projects only older paired committed arguments and preserves IDs, receipts and raw state", () => {
  const messages: BaseMessage[] = [new HumanMessage("build")]
  for (let index = 0; index < 7; index++) {
    const id = "write-" + index
    messages.push(
      new AIMessage({
        content: "",
        tool_calls: [
          {
            id,
            name: "canvas_batch_edit",
            args: {
              operations: [{ type: "update_node", nodeId: "id-" + index }],
              commandId: id,
              baseRevision: index
            }
          }
        ]
      })
    )
    if (index < 6)
      messages.push(
        new ToolMessage({
          name: "canvas_batch_edit",
          tool_call_id: id,
          content: JSON.stringify({
            status: index === 1 ? "conflict" : "committed",
            revision: index + 1,
            bindings: { card: "id-" + index }
          })
        })
      )
  }
  const projected = projectCanvasHistory(messages)
  const calls = projected.filter(AIMessage.isInstance).flatMap((msg) => msg.tool_calls ?? [])
  expect(calls[0].args).toMatchObject({
    operations: [],
    committed: { count: 1, revision: 1, targets: ["id-0"] }
  })
  expect(calls[2].args.operations).toEqual([])
  for (const index of [1, 3, 4, 5, 6]) expect(calls[index].args.operations).toHaveLength(1)
  expect(projected.filter(ToolMessage.isInstance)).toEqual(messages.filter(ToolMessage.isInstance))
  expect(calls.map((call) => call.id)).toEqual(
    messages.filter(AIMessage.isInstance).flatMap((msg) => msg.tool_calls?.map((call) => call.id))
  )
  expect(messages.filter(AIMessage.isInstance)[0].tool_calls?.[0].args.operations).toHaveLength(1)
})

it("keeps a later failure intact when the provider reuses an ID between rounds", () => {
  const message = (nodeId: string) =>
    new AIMessage({
      content: "",
      tool_calls: [
        {
          name: "canvas_batch_edit",
          id: "call_0",
          args: { operations: [{ type: "update_node", nodeId }] }
        }
      ]
    })
  const reply = (status: "committed" | "conflict") =>
    new ToolMessage({ tool_call_id: "call_0", content: JSON.stringify({ status, revision: 5 }) })
  const projected = projectCanvasHistory(
    [message("saved"), reply("committed"), message("failed"), reply("conflict")],
    0
  )
  const calls = projected.filter(AIMessage.isInstance).map((ai) => ai.tool_calls?.[0])
  expect(calls[0]?.args).toMatchObject({ committed: { revision: 5, targets: ["saved"] } })
  expect(calls[1]?.args).toEqual({ operations: [{ type: "update_node", nodeId: "failed" }] })
})
