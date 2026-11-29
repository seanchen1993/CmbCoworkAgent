import path from "node:path"
import { mkdir, opendir, unlink, writeFile } from "node:fs/promises"
import { createHash, randomUUID } from "node:crypto"
import type { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { getDbPath } from "../storage"
import { threadIncarnationSql } from "./turn-file-schema"
import { runTurnFileRecoveryScan, verifyTurnFileCapture, verifyTurnFileReads } from "./turn-file-store"

/** Keep this connection's ordinary busy policy, but never wait on a history write. */
export function tryHistoryWrite<T>(database: NativeSqliteAdapter, write: () => T): T {
  const timeout = Number(database.exec("PRAGMA busy_timeout")[0]?.values[0]?.[0] ?? 0)
  if (!timeout) return write()
  database.exec("PRAGMA busy_timeout=0")
  try {
    return write()
  } finally {
    database.exec(`PRAGMA busy_timeout=${timeout}`)
  }
}

type CaptureSidecar = { name: string; inFlight: boolean }
type ScanRemovals = { names: Set<string>; scopes: Set<string> }
type CaptureSidecars = {
  directory: string
  turns: Map<string, Set<CaptureSidecar>>
  ready: boolean
  scan?: { promise: Promise<void>; removed: ScanRemovals }
}
export type FallbackCapture = { keep(): void; remove(): Promise<void> }
let captureSidecars: CaptureSidecars | undefined
const recoveryListeners = new Set<() => void>()

export function onTurnFileCapturesRecovered(listener: () => void): () => void {
  recoveryListeners.add(listener)
  return () => recoveryListeners.delete(listener)
}

function unlinkMarker(directory: string, marker: string) {
  return verifyTurnFileCapture(directory, ({ read }) => read(async () => {
    await unlink(path.join(directory, marker)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
    // opendir can buffer a name even after the file is gone.
    if (!captureSidecars?.ready) captureSidecars?.scan?.removed.names.add(marker)
  }))
}

async function loadCaptureSidecars(state: CaptureSidecars, removed: ScanRemovals): Promise<void> {
  const recovered = new Map<string, string>()
  try {
    const directory = await opendir(state.directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null
      throw error
    })
    if (directory) for await (const { name } of directory) {
      // Read both the original turn-only names and the deletable thread-scoped names.
      const key = /^([a-f0-9]{64}(?:-[a-f0-9]{64})?)(?:-[a-f0-9-]{36})?$/.exec(name)?.[1]
      if (key) recovered.set(name, key)
    }
  } catch (error) {
    console.warn("[TurnFiles] Could not read fallback capture markers", error)
    return
  }
  // Preserve ownership of captures that created their own marker during recovery.
  const live = new Set([...state.turns.values()].flatMap(markers => [...markers].map(({ name }) => name)))
  const retiring: string[] = []
  let restored = false
  for (const [name, key] of recovered) {
    if (live.has(name) || removed.names.has(name)) continue
    if (key.length > 64 && removed.scopes.has(key.slice(0, 64))) {
      retiring.push(name)
      continue
    }
    let sidecars = state.turns.get(key)
    if (!sidecars) state.turns.set(key, (sidecars = new Set()))
    sidecars.add({ name, inFlight: false })
    restored = true
  }
  state.ready = true
  if (restored) for (const notify of recoveryListeners) {
    try {
      notify()
    } catch (error) {
      console.warn("[TurnFiles] Could not notify file capture recovery", error)
    }
  }
  // The scan already owns an evidence disk permit. History is available while it cleans up.
  for (const name of retiring) await unlink(path.join(state.directory, name)).catch(() => undefined)
}

function sidecarState(databasePath?: string): CaptureSidecars {
  return captureSidecars ??= {
    directory: path.join(path.dirname(databasePath ?? getDbPath()), "turn-file-incomplete"),
    turns: new Map(),
    ready: false
  }
}

/** Start one optional recovery scan without waiting for it during app startup. */
export function initializeTurnFileCaptureSidecars(databasePath?: string): Promise<void> {
  const state = sidecarState(databasePath)
  if (state.ready) return Promise.resolve()
  if (!state.scan) {
    const removed = { names: new Set<string>(), scopes: new Set<string>() }
    const promise = runTurnFileRecoveryScan(() => loadCaptureSidecars(state, removed)).finally(() => {
      state.scan = undefined
    })
    state.scan = { promise, removed }
  }
  return state.scan.promise
}

/** An explicit rewind can retry failed recovery without blocking ordinary history reads. */
export function waitForTurnFileCaptureSidecars(): Promise<boolean> | undefined {
  const state = captureSidecars
  if (!state || state.ready) return undefined
  return verifyTurnFileReads(async ({ signal }) => {
    await initializeTurnFileCaptureSidecars()
    signal.throwIfAborted()
    return state.ready
  }).catch(() => false)
}

function captureSidecarKey(thread: string, turn: string, incarnation: string): string {
  return createHash("sha256").update(JSON.stringify([thread, turn, incarnation])).digest("hex")
}

function captureSidecarScope(thread: string, incarnation: string): string {
  return createHash("sha256").update(JSON.stringify([thread, incarnation])).digest("hex")
}

export function readIncarnation(database: NativeSqliteAdapter, thread: string): string | undefined {
  return database.exec(`SELECT ${threadIncarnationSql} FROM threads WHERE thread_id=?`, [
    thread
  ])[0]?.values[0]?.[0] as string | undefined
}

/** Collect the paths before deletion and retire them only once the transaction commits. */
export function prepareTurnFileCaptureCleanup(
  database: NativeSqliteAdapter,
  thread: string
): (() => void) | undefined {
  // An unavailable directory must not make ordinary deletion retain transcript IDs.
  if (!captureSidecars) return
  const { directory, turns } = captureSidecars
  const scan = captureSidecars.ready ? undefined : captureSidecars.scan
  if (!turns.size && !scan) return
  const owner = readIncarnation(database, thread)
  if (!owner) return
  const scope = captureSidecarScope(thread, owner)
  const prefix = `${scope}-`
  const keys: string[] = []
  let hasLegacyMarkers = false
  for (const key of turns.keys()) {
    if (key.startsWith(prefix)) keys.push(key)
    if (key.length === 64) hasLegacyMarkers = true
  }
  if (hasLegacyMarkers) {
    const userIds = database.exec(
      "SELECT message_id FROM thread_messages WHERE thread_id=? AND role='user'",
      [thread]
    )[0]?.values ?? []
    for (const [id] of userIds) {
      const key = captureSidecarKey(thread, String(id), owner)
      if (turns.has(key)) keys.push(key)
    }
  }
  return () => {
    scan?.removed.scopes.add(scope)
    for (const key of keys) {
      const markers = turns.get(key)
      turns.delete(key)
      for (const marker of markers ?? []) {
        void unlinkMarker(directory, marker.name).catch(() => undefined)
      }
    }
  }
}

export async function reserveIncompleteCapture(
  thread: string,
  turn: string,
  owner: string,
  event = randomUUID()
): Promise<FallbackCapture> {
  if (!captureSidecars) void initializeTurnFileCaptureSidecars()
  const { directory, turns } = sidecarState()
  const key = `${captureSidecarScope(thread, owner)}-${captureSidecarKey(thread, turn, owner)}`
  let sidecars = turns.get(key)
  if (!sidecars) turns.set(key, (sidecars = new Set()))
  const marker = { name: `${key}-${event}`, inFlight: true }
  const markerPath = path.join(directory, marker.name)
  sidecars.add(marker)
  try {
    await verifyTurnFileCapture(directory, async ({ read, signal }) => {
      await read(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 })
        signal.throwIfAborted()
        await writeFile(markerPath, "", { flag: "wx", mode: 0o600 })
        // Deletion can finish while the marker is still being published.
        if (!sidecars.has(marker) || turns.get(key) !== sidecars) {
          await unlink(markerPath).catch(() => undefined)
        }
      })
    })
  } catch (error) {
    // The file tool still runs if both history stores are unavailable.
    console.warn("[TurnFiles] Fallback capture marker is only available in this process", error)
  }
  return {
    keep() {
      marker.inFlight = false
    },
    async remove() {
      try {
        await unlinkMarker(directory, marker.name)
        sidecars.delete(marker)
      } catch (error) {
        marker.inFlight = false
        console.warn("[TurnFiles] Could not clear fallback capture marker", error)
      } finally {
        if (!sidecars.size && turns.get(key) === sidecars) turns.delete(key)
      }
    }
  }
}

const UNKNOWN_CAPTURE_EVENT = "capture-incomplete"

function captureEvent(name: string) {
  return /-([a-f0-9-]{36})$/.exec(name)?.[1] ?? UNKNOWN_CAPTURE_EVENT
}

function retireRecoveredMarkers(directory: string, names: string[]) {
  const scan = captureSidecars?.scan
  if (!captureSidecars?.ready && scan) {
    // A startup scan may have buffered these names before the durable write.
    for (const name of names) scan.removed.names.add(name)
  }
  void runTurnFileRecoveryScan(async () => {
    for (const name of names) await unlink(path.join(directory, name)).catch(() => undefined)
  })
}

/** Promote matching sidecars on repaint with no filesystem scan or SQLite wait. */
export function fallbackIncompleteTurns(
  getDatabase: () => NativeSqliteAdapter,
  thread: string,
  turns: readonly string[],
  promote = false
): string[] {
  if (!captureSidecars?.turns.size) return []
  const { directory, turns: storedTurns } = captureSidecars
  const database = getDatabase()
  const owner = readIncarnation(database, thread)
  if (!owner) return []
  const scope = captureSidecarScope(thread, owner)
  return turns.filter((turn) => {
    const key = captureSidecarKey(thread, turn, owner)
    const keys = [`${scope}-${key}`, key]
    if (!keys.some((key) => storedTurns.has(key))) return false

    let states: Map<string, unknown>
    try {
      const rows = database.exec(
        "SELECT event,state FROM turn_file_capture_events WHERE thread=? AND turn=?",
        [thread, turn]
      )[0]?.values ?? []
      states = new Map(rows.map(([event, state]) => [String(event), state]))
    } catch {
      return true
    }

    let incomplete = false
    let needsMarker = false
    for (const key of keys) {
      for (const marker of storedTurns.get(key) ?? []) {
        const state = states.get(captureEvent(marker.name))
        if (state !== "recorded") incomplete = true
        if (!state && !marker.inFlight) needsMarker = true
      }
    }
    if (!promote) return incomplete

    let hasMarker = states.get(UNKNOWN_CAPTURE_EVENT) === "pending"
    if (needsMarker && !hasMarker) {
      try {
        // Settled gaps carry no recoverable preimage. One permanent record
        // per turn is enough to block rewind and survives a failed cleanup.
        hasMarker = tryHistoryWrite(database, () => Boolean(database.exec(
          `INSERT INTO turn_file_capture_events(thread,turn,event,state)
           SELECT ?,?,?,'pending'
           WHERE EXISTS(SELECT 1 FROM threads WHERE thread_id=? AND ${threadIncarnationSql}=?)
           ON CONFLICT(thread,turn,event) DO UPDATE SET state='pending'
           RETURNING event`,
          [thread, turn, UNKNOWN_CAPTURE_EVENT, thread, owner]
        )[0]?.values.length))
      } catch {
        // Retain the unknown marker files until SQLite owns the gap.
      }
    }

    const retired: string[] = []
    for (const key of keys) {
      const markers = storedTurns.get(key)
      if (!markers) continue
      for (const marker of markers) {
        if (!marker.inFlight && (hasMarker || states.has(captureEvent(marker.name)))) {
          markers.delete(marker)
          retired.push(marker.name)
        }
      }
      if (!markers.size) storedTurns.delete(key)
    }
    if (retired.length) retireRecoveredMarkers(directory, retired)
    return incomplete
  })
}
