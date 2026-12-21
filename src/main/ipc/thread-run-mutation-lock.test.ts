import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"

const dbState = vi.hoisted(() => ({
  row: null as { thread_id: string; created_at: number; metadata: string | null } | null
}))

vi.mock("../db", () => ({
  getThreadCore: () => dbState.row
}))

import {
  requireThreadMutationLease,
  withThreadMutationLeaseLock,
  withThreadRunMutationLock
} from "./thread-run-mutation-lock"

describe("thread mutation incarnation lease", () => {
  it("rejects a queued old request after a same-ms same-id replacement", async () => {
    dbState.row = {
      thread_id: "fixed-id",
      created_at: 123,
      metadata: JSON.stringify({ cmb_thread_incarnation: "old-token" })
    }
    const lease = requireThreadMutationLease("fixed-id")

    let acquired!: () => void
    let release!: () => void
    const acquiredPromise = new Promise<void>((resolve) => {
      acquired = resolve
    })
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve
    })
    const holder = withThreadRunMutationLock("fixed-id", async () => {
      acquired()
      await releasePromise
    })
    await acquiredPromise

    let committed = false
    const queued = withThreadMutationLeaseLock(lease, () => {
      committed = true
    })
    dbState.row = {
      thread_id: "fixed-id",
      created_at: 123,
      metadata: JSON.stringify({ cmb_thread_incarnation: "replacement-token" })
    }
    release()
    await holder

    await expect(queued).rejects.toThrow(/Thread changed while the request was queued/)
    expect(committed).toBe(false)
  })

  it("routes every source-sensitive queued thread operation through the lease helper", () => {
    const source = readFileSync(
      fileURLToPath(new URL("./threads.ts", import.meta.url)),
      "utf8"
    )

    for (const pattern of [
      /export async function forkThread[\s\S]{0,700}requireThreadMutationLease[\s\S]{0,500}withThreadMutationLeaseLock/,
      /async function listForkableCheckpoints[\s\S]{0,500}requireThreadMutationLease[\s\S]{0,300}withThreadMutationLeaseLock/,
      /export async function resolveForkCheckpointForMessage[\s\S]{0,700}requireThreadMutationLease[\s\S]{0,300}withThreadMutationLeaseLock/,
      /"threads:appendMessages"[\s\S]{0,500}captureThreadMutationLease[\s\S]{0,300}withThreadMutationLeaseLock/,
      /"threads:replaceMessageId"[\s\S]{0,700}requireThreadMutationLease[\s\S]{0,300}withThreadMutationLeaseLock/,
      /"threads:mergeThreadValues"[\s\S]{0,500}requireThreadMutationLease[\s\S]{0,300}withThreadMutationLeaseLock/,
      /"threads:persistSubagentTranscripts"[\s\S]{0,500}requireThreadMutationLease[\s\S]{0,300}withThreadMutationLeaseLock/
    ]) {
      expect(source).toMatch(pattern)
    }

    // The Bot rename path sits between lease capture and ordinary updates.
    // Both branches must use the lease acquired by this handler.
    const start = source.indexOf('"threads:update"')
    const update = source.slice(start, source.indexOf("ipcMain.handle(", start))
    expect(update).toContain("const lease = requireThreadMutationLease(threadId)")
    expect(update).toContain("host.renameWorkFromDesktop(work, updates.title, lease")
    expect(update).toContain("withThreadMutationLeaseLock(lease,")
  })

  it("marks interrupted forks after committing buffered output and before releasing the run", () => {
    const agent = readFileSync(fileURLToPath(new URL("./agent.ts", import.meta.url)), "utf8")
    const start = agent.indexOf("async function settlePhysicalAgentRun({")
    const settlement = agent.slice(start, start + 8_000)
    const flush = settlement.indexOf('name: "flush-stream-transcript"')
    const mark = settlement.indexOf('name: "persist-interrupted-fork-boundary"')
    const release = settlement.indexOf('name: "release-active-controller"')
    expect(flush).toBeGreaterThanOrEqual(0)
    expect(mark).toBeGreaterThan(flush)
    expect(release).toBeGreaterThan(mark)
    expect(settlement.slice(flush, mark)).toContain("...(interruptedForkBoundary ?")
    expect(settlement.slice(mark, release)).toContain('source: "agent_run_interrupted"')
    for (const kind of ["invoke", "resume", "interrupt"]) {
      expect(agent).toMatch(new RegExp(`kind: "${kind}",[\\s\\S]{0,220}interruptedForkBoundary,`))
    }
  })
})
