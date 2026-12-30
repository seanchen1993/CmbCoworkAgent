import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

function readSource(path) {
  return readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n")
}

const execPolicySource = readSource("../src/main/agent/exec-policy.ts")
const runtimeSource = readSource("../src/main/agent/runtime.ts")
const localSandboxSource = readSource("../src/main/agent/local-sandbox.ts")

function sectionBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.notEqual(start, -1, `missing start marker: ${startMarker}`)
  const end = endMarker ? source.indexOf(endMarker, start) : -1
  return source.slice(start, end === -1 ? undefined : end)
}

test("command concurrency classification is stricter than command approval safety", () => {
  assert.match(
    execPolicySource,
    /export function classifyCommandConcurrency\(command: string\): CommandConcurrencyClassification/,
    "exec-policy should expose a dedicated concurrency classifier"
  )
  assert.match(
    execPolicySource,
    /const PARALLEL_SAFE_EXECUTABLES = new Set/,
    "parallel-safe command allowlist should be explicit and reviewable"
  )
  assert.match(
    execPolicySource,
    /isSafeGit\(tokens\).*return "parallel_safe"/s,
    "read-only git commands should be eligible for parallel execution"
  )
  assert.doesNotMatch(
    sectionBetween(execPolicySource, "const PARALLEL_SAFE_EXECUTABLES = new Set", "const UNSAFE_FIND_OPTIONS"),
    /"npm"|"pnpm"|"yarn"|"mvn"|"gradle"|"pytest"/,
    "build and package commands should not be considered parallel-safe just because they may be approvable"
  )
})

test("runtime only shares read-only execute calls", () => {
  const exclusiveSection = sectionBetween(runtimeSource, "const EXCLUSIVE_TOOL_NAMES = new Set", "const SHARED_TOOL_NAMES = new Set")
  const sharedSection = sectionBetween(runtimeSource, "const SHARED_TOOL_NAMES = new Set", "function isRecord")
  const classifierSection = sectionBetween(runtimeSource, "function classifyToolConcurrency", "/**")

  assert.doesNotMatch(
    exclusiveSection,
    /"write_file"|"edit_file"/,
    "file resources are locked in the backend"
  )
  assert.match(sharedSection, /"write_file"/, "different file writes can overlap")
  assert.match(sharedSection, /"edit_file"/, "different file edits can overlap")
  assert.match(
    classifierSection,
    /toolName === "execute"[\s\S]*classifyCommandConcurrency\(command\) === "parallel_safe"[\s\S]*\? "shared"[\s\S]*: "exclusive"/,
    "execute should be shared only for commands classified as parallel_safe"
  )
})

test("runtime allows parallel task subagent spawns", () => {
  const exclusiveSection = sectionBetween(runtimeSource, "const EXCLUSIVE_TOOL_NAMES = new Set", "const SHARED_TOOL_NAMES = new Set")
  const sharedSection = sectionBetween(runtimeSource, "const SHARED_TOOL_NAMES = new Set", "function isRecord")

  assert.doesNotMatch(exclusiveSection, /"task"/, "task should not serialize subagent spawns")
  assert.doesNotMatch(sharedSection, /"task"/, "task must not hold a resource read lock")
  assert.match(
    runtimeSource,
    /const MAX_PARALLEL_TASK_SUBAGENTS = 3/,
    "parallel task subagent spawns should have a hard limit"
  )
  assert.match(
    runtimeSource,
    /tier === "bypass"[\s\S]*taskLimiter\.run\(async \(\) => handler\(request\), signal\)/,
    "task tool calls should pass through the task-specific limiter"
  )
})

test("subagents share resource admission after task orchestration bypasses the gate", () => {
  const subagentSection = sectionBetween(runtimeSource, "const createSubagentMiddleware = (): any[] => [", "const generalPurposeSubagent =")
  const mainAgentSection = runtimeSource.includes("const agentOptions = {")
    ? sectionBetween(runtimeSource, "const agentOptions = {", "const agent = createAgent(")
    : sectionBetween(runtimeSource, "return createAgent({", "createSubAgentMiddleware({")

  assert.match(
    runtimeSource,
    /const subagentToolConcurrencyMiddleware =\s*createGradedToolConcurrencyMiddleware\(\s*toolConcurrencyQueueId,\s*shellMonitors,\s*\{[^}]*botBrowserToolsOwnFileLock/,
    "parent and children must coordinate unknown writes in the same resource queue"
  )
  for (const middleware of ["gradedToolConcurrencyMiddleware", "subagentToolConcurrencyMiddleware"]) {
    const construction = sectionBetween(runtimeSource, `const ${middleware} = createGradedToolConcurrencyMiddleware(`, "\n  )")
    assert.match(construction, /\bbotTaskRunId\b/, "parent and child share the same Bot task budget")
  }
  assert.match(
    subagentSection,
    /subagentToolConcurrencyMiddleware/,
    "subagent middleware should use the subagent-specific concurrency gate"
  )
  assert.doesNotMatch(
    subagentSection,
    /^\s*gradedToolConcurrencyMiddleware,?$/m,
    "subagents must not reuse the parent concurrency middleware instance"
  )
  assert.match(
    mainAgentSection,
    /gradedToolConcurrencyMiddleware/,
    "the parent agent should keep its own concurrency gate"
  )
})

test("local sandbox keeps risky commands exclusive while limiting read-only command parallelism", () => {
  const executeRawSection = sectionBetween(localSandboxSource, "async executeRaw(", "/**\n   * Execute a command inside")
  const executeInSandboxSection = sectionBetween(
    localSandboxSource,
    "private async executeInWindowsSandbox(",
    "private executeOnce("
  )

  assert.match(
    localSandboxSource,
    /private static readonly PARALLEL_SAFE_EXECUTION_LIMIT = 2/,
    "parallel-safe shell commands should have a bounded per-workspace limit"
  )
  assert.match(
    localSandboxSource,
    /private static async runParallelSafeExecution/,
    "local sandbox should have a separate shared execution path for read-only commands"
  )
  assert.match(
    executeRawSection,
    /effectiveSandboxMode === "none" \|\|\s*\(backgroundExecution && !this\.worktreeIsolation\)[\s\S]*(?:executeRawUnserialized|runUnserialized\(\))/,
    "background commands outside isolated worktrees should bypass the foreground workspace gate"
  )
  assert.doesNotMatch(
    executeRawSection,
    /backgroundExecution \? "exclusive"/,
    "background commands must not hold the foreground exclusive gate until completion"
  )
  assert.match(
    executeRawSection,
    /const commandConcurrency = classifyCommandConcurrency\(command\)/,
    "foreground risky commands should still be classified in the sandbox layer"
  )
  assert.match(
    executeRawSection,
    /const sandboxWorkspaceRoot = path\.resolve\(this\.workingDir\)[\s\S]*buildSerializedExecutionKey\(\s*this\.runId,\s*sandboxWorkspaceRoot,\s*effectiveSandboxMode\s*\)/,
    "foreground Windows sandbox commands should serialize by workspace root, not by execution cwd"
  )
  assert.doesNotMatch(
    executeRawSection,
    /buildSerializedExecutionKey\(\s*this\.runId,\s*effectiveCwd,\s*effectiveSandboxMode\s*\)/,
    "skill execution cwd must not split the foreground exclusive queue"
  )
  assert.match(
    executeRawSection,
    /commandConcurrency === "parallel_safe"[\s\S]*runParallelSafeExecution[\s\S]*runSerializedExecution/,
    "executeRaw should route only parallel-safe commands around the exclusive queue"
  )
  assert.match(
    executeInSandboxSection,
    /sandboxCacheDirs = await LocalSandbox\.raceWithAbort\([\s\S]*LocalSandbox\.prepareSandboxCacheDirs/,
    "sandbox execution should wait for cache dirs before building ACL and writable roots"
  )
  assert.doesNotMatch(
    executeInSandboxSection,
    /void LocalSandbox\.prepareSandboxCacheDirs[\s\S]*getPreparedSandboxCacheDirs/,
    "sandbox execution must not fire-and-forget cache dir prep then immediately read partial results"
  )
})
