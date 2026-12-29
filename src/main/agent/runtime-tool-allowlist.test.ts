import { readFileSync } from "node:fs"
import ts from "typescript"
import { describe, expect, it, vi } from "vitest"
import {
  blockedToolNamesForAccess,
  filterCoordinatorWorkerFinalTools
} from "./coordinator-worker-access"
import type { CreateAgentRuntimeOptions } from "./runtime"
import { createRuntimeToolAllowlistMiddleware } from "./runtime-tool-allowlist"
import { filterTaskSubagentTools } from "./runtime-tool-catalog"
import { DESIGN_CAPABILITY_TOOL_NAMES } from "./tools/design-capability-tools"

describe("trusted runtime tool ceiling", () => {
  it("filters model-visible tools and rejects blocked invocations before dispatch", async () => {
    const model = vi.fn((request) => request)
    const execute = vi.fn(() => "executed")
    const blockedNames = ["read_file", "dynamic_private", ...DESIGN_CAPABILITY_TOOL_NAMES]
    const request = {
      tools: [...blockedNames.map((name) => ({ name })), { name: "bot_work_list" }, { description: "unnamed" }]
    }
    const middleware = createRuntimeToolAllowlistMiddleware(["bot_work_list"]) as unknown as {
      wrapModelCall(input: typeof request, handler: typeof model): typeof request
      wrapToolCall(
        input: { toolCall: { name: string | undefined; id: string } },
        handler: typeof execute
      ): { status: string } | string
    }
    expect(middleware.wrapModelCall(request, model).tools).toEqual([{ name: "bot_work_list" }])
    for (const name of [...blockedNames, undefined]) {
      const result = await middleware.wrapToolCall({ toolCall: { name, id: "tool" } }, execute)
      expect(result).toMatchObject({ status: "error" })
      expect(execute).not.toHaveBeenCalled()
    }
    expect(
      await middleware.wrapToolCall({ toolCall: { name: "bot_work_list", id: "allowed" } }, execute)
    ).toBe("executed")
    expect(execute).toHaveBeenCalledTimes(1)
  })
})

const runtimeSource = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8")
const designAccess = {
  service: {},
  caller: { threadId: "parent", incarnation: { token: null, legacyCreatedAt: 123 } }
}
type NamedTool = { name: string }
type RuntimePolicy = Pick<
  CreateAgentRuntimeOptions,
  "allowedToolNames" | "blockedToolNames" | "filesystemAccess" | "noDesignCapabilityTools"
> & {
  designAccess?: typeof designAccess
  additionalTools?: NamedTool[]
}

function createDesignToolHarness(directMcpTools: NamedTool[] = []) {
  // Exercise the production catalog and inheritance policy without starting a model or loading Electron.
  function section(startMarker: string, endMarker: string) {
    const start = runtimeSource.indexOf(startMarker)
    const end = runtimeSource.indexOf(endMarker, start)
    expect(start).toBeGreaterThanOrEqual(0)
    expect(end).toBeGreaterThan(start)
    return runtimeSource.slice(start, end)
  }
  const source = [
    section("  if (!options.noDesignCapabilityTools", "  if (hasWorkflowTool)"),
    section("  const finalTools =", "  const hasNamedTool ="),
    section("  const workerTools =", "  const coordinatorSubagents:"),
    "const subagentDefaultTools = workerTools, tools = finalTools",
    section("  const taskDefaultTools =", "  const registrySubagents =")
  ].join("\n")
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None }
  })
  const createTools = vi.fn(() => DESIGN_CAPABILITY_TOOL_NAMES.map((name) => ({ name })))
  const load = new Function(
    "createDesignCapabilityTools",
    "DESIGN_CAPABILITY_TOOL_NAMES",
    "blockedToolNamesForAccess",
    "filterCoordinatorWorkerFinalTools",
    "filterTaskSubagentTools",
    "directMcpTools",
    `return (options) => {
      const extraTools = [], mcpTools = [], memoryTools = [], toolSearchTools = []
      const sideConversationSignal = undefined
      const runtimeBlockedToolNames = new Set(options.blockedToolNames)
      ${outputText}
      return { finalTools, taskDefaultTools, inheritedDesignOptions }
    }`
  )
  const build = load(
    createTools,
    DESIGN_CAPABILITY_TOOL_NAMES,
    blockedToolNamesForAccess,
    filterCoordinatorWorkerFinalTools,
    filterTaskSubagentTools,
    directMcpTools
  ) as (options: RuntimePolicy) => {
    finalTools: NamedTool[]
    taskDefaultTools: NamedTool[]
    inheritedDesignOptions?: RuntimePolicy
  }
  return { build, createTools }
}

it("keeps role-bound MCP tools out of the inherited task catalog", () => {
  const direct = { name: "mcp_server_files" }
  const shared = { name: "fixture_tool" }
  const { build } = createDesignToolHarness([direct])
  const parent = build({ additionalTools: [shared] })
  expect(parent.finalTools).toEqual([direct, shared])
  expect(parent.taskDefaultTools).toEqual([shared])
  const restricted = build({ additionalTools: [shared], allowedToolNames: [shared.name] })
  expect(restricted.finalTools).toEqual([shared])
  expect(restricted.taskDefaultTools).toEqual([shared])
})

describe("design capability runtime policy", () => {
  it("inherits all seven design tools when the host grant has no additional tool restrictions", () => {
    const { build } = createDesignToolHarness()
    const parent = build({ designAccess })
    const expected = DESIGN_CAPABILITY_TOOL_NAMES.map((name) => ({ name }))
    expect(parent.finalTools).toEqual(expected)
    expect(parent.taskDefaultTools).toEqual(expected)
    expect(build(parent.inheritedDesignOptions!).finalTools).toEqual(expected)
  })

  it("gates the parent and task catalogs and retains the same ceiling for detached children", () => {
    const { build, createTools } = createDesignToolHarness()
    const parent = build({
      designAccess,
      allowedToolNames: [
        "design_list_sessions",
        "design_list_artboards",
        "design_pin_snapshot",
        "design_get_context"
      ],
      blockedToolNames: ["design_list_artboards"],
      filesystemAccess: { disallowedTools: ["design_pin_snapshot"] }
    })
    const expected = [{ name: "design_list_sessions" }, { name: "design_get_context" }]
    expect(parent.finalTools).toEqual(expected)
    expect(parent.taskDefaultTools).toEqual(expected)

    expect(parent.inheritedDesignOptions?.designAccess).toBe(designAccess)
    const child = build(parent.inheritedDesignOptions!)
    expect(child.finalTools).toEqual(expected)
    expect(createTools).toHaveBeenCalledTimes(2)
    expect(createTools).toHaveBeenNthCalledWith(2, { ...designAccess, abortSignal: undefined })
  })

  it("omits the built-in tools when opted out, including in subagents", () => {
    const { build, createTools } = createDesignToolHarness()
    const additionalTool = { name: "fixture_tool" }
    const parent = build({
      designAccess,
      noDesignCapabilityTools: true,
      additionalTools: [additionalTool]
    })
    expect(parent.finalTools).toEqual([additionalTool])
    expect(parent.taskDefaultTools).toEqual([additionalTool])
    expect(parent.inheritedDesignOptions?.noDesignCapabilityTools).toBe(true)
    expect(build(parent.inheritedDesignOptions!).finalTools).toEqual([])
    expect(createTools).not.toHaveBeenCalled()
  })

  it("passes the filtered catalog to task subagents and design options to detached runtime launches", () => {
    expect(runtimeSource).toMatch(/\bsubagentDefaultTools:\s*workerTools\b/)
    expect(runtimeSource).toMatch(/\bdefaultTools:\s*taskDefaultTools\b/)

    const source = ts.createSourceFile("runtime.ts", runtimeSource, ts.ScriptTarget.Latest, true)
    const childOptions: ts.ObjectLiteralExpression[] = []
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(source) === "createAgentRuntime") {
        const options = node.arguments[0]
        if (options && ts.isObjectLiteralExpression(options)) childOptions.push(options)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
    const inheritsDesign = (options: ts.ObjectLiteralExpression) => options.properties.some(
      (property) => ts.isSpreadAssignment(property) &&
        property.expression.getText(source) === "inheritedDesignOptions"
    )
    // Workflow leaf, coordinator worker, worker failover, and final handoff.
    expect(childOptions.map(inheritsDesign)).toEqual([true, true, true, false])
  })
})
