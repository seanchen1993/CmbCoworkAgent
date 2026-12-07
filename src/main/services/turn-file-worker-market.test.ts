import { once } from "node:events"
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import { MessageChannel, Worker } from "node:worker_threads"
import { expect, it } from "vitest"
import { MARKET_CONTENT_MARKER } from "./market-content"
import { evidenceIdentity, TURN_FILES_SCHEMA } from "./turn-file-schema"
import { filePathGuard, type FileObservation } from "./turn-file-store"

it.each(["absent", "present", "stalled", "over-budget"])("checks Windows market lookups for the %s case", async (markerState) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "delayed-windows-market-")))
  const dbPath = path.join(root, "turn-files.sqlite")
  const db = new DatabaseSync(dbPath)
  let worker: Worker | undefined
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE threads(thread_id TEXT PRIMARY KEY,created_at INTEGER,metadata TEXT);
      INSERT INTO threads VALUES ('main',1,'{}');
      ${TURN_FILES_SCHEMA}
      INSERT INTO turn_file_capture_events(thread,turn,event,state) VALUES ('main','turn','write','pending');`)
    const relative = path.join("one", "two", "three", "four", "five", "six", "note.txt")
    const file = path.join(root, relative)
    await mkdir(path.dirname(file), { recursive: true })
    const baseline = await filePathGuard(root, relative, true)
    const content = Buffer.from("saved text\n")
    await writeFile(file, content)
    const identity = evidenceIdentity(await stat(file, { bigint: true }))
    const markers: string[] = []
    for (let directory = file; directory !== root; directory = path.dirname(directory)) {
      markers.push(path.join(directory, MARKET_CONTENT_MARKER))
    }
    expect(markers).toHaveLength(7)
    const lastMarker = markers.at(-1)!
    if (markerState === "present") await writeFile(lastMarker, "{}")
    const probeDelay = markerState === "over-budget" ? 325 : 85

    const target = fileURLToPath(new URL("./turn-file-worker.ts", import.meta.url))
    worker = new Worker(`
      const files = require("node:fs/promises");
      const access = files.access.bind(files);
      const markers = new Set(${JSON.stringify(markers)});
      files.access = async (file, mode) => {
        if (file === ${JSON.stringify(markerState === "stalled" ? lastMarker : undefined)}) {
          return new Promise(() => {});
        }
        if (markers.has(file)) await new Promise(resolve => setTimeout(resolve, ${probeDelay}));
        return access(file, mode);
      };
      require("node:module").syncBuiltinESMExports();
      require("tsx/cjs");
      require(${JSON.stringify(target)});
    `, { eval: true, workerData: dbPath })
    expect(await once(worker, "message", { signal: AbortSignal.timeout(8000) })).toEqual([{ ready: true }])

    const change: FileObservation = {
      thread: "main", turn: "turn", incarnation: "1", root, path: relative, event: "write",
      before: null, after: content, baseline, target: null, identity, verifyDelayedIdentity: true
    }
    const { port1, port2 } = new MessageChannel()
    try {
      const signal = AbortSignal.timeout(5000)
      const identity = once(port1, "message", { signal })
      worker.postMessage({ change, deadline: Date.now() + 4000, port: port2 }, [port2])
      expect(await identity).toEqual([{ identityChecked: true }])
      expect(await once(port1, "message", { signal })).toEqual([{ value: true }])
    } finally {
      port1.close()
    }
    const saved = db.prepare("SELECT result, added, removed, note FROM turn_file_changes").get()
    const note = markerState === "present" ? "文件受市场资源保护" : "无法验证文件的市场资源保护状态"
    expect(saved).toEqual(markerState === "absent"
      ? { result: new Uint8Array(content), added: 1, removed: 0, note: "" }
      : { result: null, added: null, removed: null, note })
  } finally {
    await worker?.terminate()
    db.close()
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)
