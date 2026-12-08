import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import sharp from "sharp"
import { expect, it, vi } from "vitest"
const exec = promisify(execFile)
const vhd = process.env.CMB_SELECTIVE_TEST_VHD === "1"
const targetMount = process.env.CMB_STORAGE_TEST_TARGET_PARENT ?? ""
const image = process.env.CMB_STORAGE_TEST_VHD_PATH ?? ""

async function volume(action: "Dismount" | "Remount") {
  await exec(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      resolve("tests/storage-test-volume.ps1"),
      "-Action",
      action,
      "-ImagePath",
      image,
      "-MountRoot",
      targetMount
    ],
    { windowsHide: true, timeout: 120_000 }
  )
}

it.skipIf(process.platform !== "win32")(
  "routes real checkpoints, project files and historical pictures after a selective move and reconnect",
  async () => {
    const fixture = await realpath(await mkdtemp(join(tmpdir(), "cmb-session-volume-")))
    const external = await mkdtemp(join(vhd ? targetMount : fixture, "selective-"))
    let detached = false
    let closeDb: (() => Promise<void>) | undefined
    let closeRegistry: (() => void) | undefined
    try {
      vi.stubEnv("LOCALAPPDATA", join(fixture, "control"))
      vi.stubEnv("HOME", fixture)
      vi.stubEnv("USERPROFILE", fixture)
      vi.stubEnv("CMB_COWORK_AGENT_HOME", "")
      vi.stubEnv("CMB_STORAGE_RECOVERY_SESSION", "")
      // storage.ts captures its primary root at import time. Import business modules
      // only after setting the isolated profile and verify every writer before opening it.
      const { getDefaultStorageRoot, registerFirstStorageRoot } =
        await import("../storage-management/location")
      const { getDbPath, getThreadCheckpointPath, peekThreadCheckpointPath } =
        await import("../storage")
      const { getProjectThreadDataDirectorySync } = await import("../agent/context-history-path")
      const { readChatImage } = await import("../chat-images")
      const { closeDatabase, createThread, getThreadCore, initializeDatabase } =
        await import("../db")
      const { imageDirectoryName } = await import("./image-scope")
      const {
        closeThreadStorageRegistry,
        registerThreadLibrary,
        setDefaultThreadStorage,
        threadStorageRoot
      } = await import("./routes")
      const { prepareThreadTransfer, previewThreadTransfer, runPendingThreadTransfer } =
        await import("./transfer")
      const primary = getDefaultStorageRoot()
      expect(dirname(primary)).toBe(fixture)
      expect(getDbPath()).toBe(join(primary, "cmbcoworkagent.sqlite"))
      expect(peekThreadCheckpointPath("isolation-check")).toBe(
        join(primary, "threads", "isolation-check.sqlite")
      )
      closeDb = closeDatabase
      closeRegistry = closeThreadStorageRegistry
      await mkdir(primary, { recursive: true })
      const { initializeFirstSelectedDatabase } = await import("../db/native-sqlite-adapter")
      registerFirstStorageRoot(primary, initializeFirstSelectedDatabase)
      await initializeDatabase()
      const library = await registerThreadLibrary(primary, external)
      const [sourceDevice, targetDevice] = await Promise.all([stat(primary), stat(library)])
      if (vhd) expect(sourceDevice.dev).not.toBe(targetDevice.dev)

      const id = randomUUID(),
        stay = randomUUID(),
        fresh = randomUUID(),
        photo = randomUUID()
      const workspace = join(fixture, "work")
      await mkdir(workspace)
      createThread(id, { workspacePath: workspace })
      createThread(stay, { workspacePath: workspace })
      const project = () => getProjectThreadDataDirectorySync(workspace, id)
      const history = join("conversation_history", "turn.jsonl")
      await mkdir(join(project(), "conversation_history"), { recursive: true })
      await writeFile(join(project(), history), '{"message":"保存的历史会话"}\n')
      const projectDir = relative(primary, project())
      const imageDir = join("chat-images", imageDirectoryName(id, getThreadCore(id)!))
      const pixels = await sharp({
        create: { width: 2, height: 2, channels: 3, background: "green" }
      })
        .webp()
        .toBuffer()
      await mkdir(join(primary, imageDir), { recursive: true })
      await writeFile(join(primary, imageDir, photo + ".webp"), pixels)
      const checkpoint = getThreadCheckpointPath(id)
      const seed = new DatabaseSync(checkpoint)
      try {
        seed.exec("CREATE TABLE turns(message TEXT); INSERT INTO turns VALUES ('历史正文')")
      } finally {
        seed.close()
      }

      const readCheckpoint = () => {
        const db = new DatabaseSync(getThreadCheckpointPath(id), { readOnly: true })
        try {
          return db.prepare("SELECT message FROM turns").get()?.message
        } finally {
          db.close()
        }
      }
      const expectHistory = async () => {
        expect(readCheckpoint()).toBe("历史正文")
        expect(JSON.parse(await readFile(join(project(), history), "utf8")).message).toBe(
          "保存的历史会话"
        )
        expect((await readChatImage(id, photo)).image_url.url).toBe(
          "data:image/webp;base64," + pixels.toString("base64")
        )
      }
      await expectHistory()
      const payload = Buffer.alloc(4 * 1024 * 1024, 72)
      for (let i = 0; i < 8; i++) await writeFile(join(project(), "result-" + i), payload)
      const owner = { id, projectDirs: [projectDir], imageDir }
      const start = performance.now()
      const preview = await previewThreadTransfer(primary, [owner], library)
      const previewMs = performance.now() - start
      expect(preview.bytes).toBeGreaterThanOrEqual(32 * 1024 * 1024)
      await prepareThreadTransfer(primary, [owner], library)
      await closeDatabase()
      const copyStart = performance.now()
      await runPendingThreadTransfer(primary)
      const transferMs = performance.now() - copyStart
      closeThreadStorageRegistry()
      await initializeDatabase()
      await expectHistory()
      expect(existsSync(checkpoint)).toBe(false)
      expect(existsSync(join(primary, imageDir, photo + ".webp"))).toBe(false)
      expect(existsSync(join(primary, projectDir))).toBe(false)
      expect(threadStorageRoot(primary, stay)).toBe(primary)
      setDefaultThreadStorage(primary, library)
      createThread(fresh, { workspacePath: workspace })
      const freshCheckpoint = getThreadCheckpointPath(fresh)
      expect(dirname(freshCheckpoint)).toBe(join(library, "threads"))
      await writeFile(freshCheckpoint, "fresh")
      expect(existsSync(join(primary, "threads", fresh + ".sqlite"))).toBe(false)
      expect((await stat(join(project(), "result-7"))).size).toBe(payload.length)

      const detachedDir = library + "-detached-test"
      if (vhd) await volume("Dismount")
      else await rename(library, detachedDir)
      detached = true
      expect(() => getThreadCheckpointPath(id)).toThrow()
      expect(() => getThreadCheckpointPath(fresh)).toThrow()
      await expect(readChatImage(id, photo)).rejects.toThrow()
      expect(threadStorageRoot(primary, stay)).toBe(primary)
      expect(existsSync(checkpoint)).toBe(false)
      expect(existsSync(join(primary, "threads", fresh + ".sqlite"))).toBe(false)
      if (vhd) await volume("Remount")
      else await rename(detachedDir, library)
      detached = false
      await expectHistory()
      expect(await readFile(getThreadCheckpointPath(fresh), "utf8")).toBe("fresh")
      const metrics = {
        files: preview.files,
        bytes: preview.bytes,
        previewMs,
        transferMs,
        MiBPerSecond: preview.bytes / (1024 * 1024) / (transferMs / 1000),
        sourceDevice: sourceDevice.dev,
        targetDevice: targetDevice.dev,
        physicalDetach: vhd
      }
      console.log("[selective-storage-acceptance]", JSON.stringify(metrics))
      if (vhd) await writeFile(join(dirname(image), "selective.json"), JSON.stringify(metrics))
    } finally {
      try {
        if (detached && vhd) await volume("Remount")
        await closeDb?.()
        closeRegistry?.()
      } finally {
        vi.unstubAllEnvs()
        await rm(external, { recursive: true, force: true, maxRetries: 3 })
        await rm(fixture, { recursive: true, force: true, maxRetries: 3 })
      }
    }
  },
  240_000
)
