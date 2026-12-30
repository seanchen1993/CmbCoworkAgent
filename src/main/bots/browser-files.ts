import { randomUUID } from "node:crypto"
import { link, lstat, mkdir, mkdtemp, open, realpath, rename, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import type { Download } from "playwright"
import { BotError } from "../../shared/bots/contracts"
import { withFileOperation } from "../agent/file-operation-lock"
import { waitForAbort } from "../utils/wait-for-abort"
import { copyBotFile, removeUncommittedSnapshotEntry } from "./file-copy"
import { resolveBotWorkspaceFile } from "./workspace-file"

export type BotBrowserFileLock = <T>(operation: () => Promise<T>, signal: AbortSignal) => Promise<T>

export interface BrowserFileAccess {
  signal: AbortSignal
  check(): void
  workspace(): Promise<string>
  withFiles: BotBrowserFileLock
}

export interface BrowserScreenshot {
  pageId: string
  image: Buffer
  alerts?: string[]
}

export interface BrowserUpload {
  path: string
  state: "prepared" | "attaching" | "attached"
  release(): Promise<void>
}

async function checkWorkspace(access: BrowserFileAccess, workspace: string) {
  access.check()
  if (await waitForAbort(access.workspace(), access.signal) !== workspace)
    throw new BotError("CONFLICT", "任务工作目录已改变，请重新确认文件。")
  access.check()
}

/** Chromium can open the path lazily when a form is submitted. Keep a private,
 * stable copy until the owning tab closes, never the mutable workspace path. */
export async function prepareBrowserUpload(
  access: BrowserFileAccess,
  reference: string,
  retained?: (id: string) => Promise<string | undefined>
): Promise<BrowserUpload> {
  return access.withFiles(async () => {
    access.check()
    const workspace = await waitForAbort(access.workspace(), access.signal)
    const resolve = async () => {
      const saved = await retained?.(reference)
      if (!saved) return { source: await resolveBotWorkspaceFile(workspace, reference, { allowAbsolute: true }), root: workspace }
      const [source, root, info] = await Promise.all([realpath(saved), realpath(dirname(saved)), lstat(saved)])
      if (!info.isFile() || dirname(source) !== root) throw new BotError("INVALID_INPUT", "原附件不再可用")
      return { source, root }
    }
    const { source, root } = await waitForAbort(resolve(), access.signal)
    return withFileOperation(workspace, source, "read", async (_, physical) => {
      await checkWorkspace(access, workspace)
      if (physical !== source || (await waitForAbort(resolve(), access.signal)).source !== source)
        throw new BotError("CONFLICT", "上传来源已变化，请重新选择文件。")
      access.check()
      const directory = await mkdtemp(join(tmpdir(), "devclaw-upload-"))
      const path = join(directory, basename(source))
      const release = () => rm(directory, { recursive: true, force: true }).catch(() => {
        console.warn("[BotBrowser] Could not remove temporary upload")
      })
      try {
        // Streams a size-bounded, identity-checked file descriptor, including for large uploads.
        await copyBotFile(root, source, path, access.signal)
        access.check()
        return { path, state: "prepared", release }
      } catch (error) {
        await release()
        throw error
      }
    }, access.signal)
  }, access.signal)
}

/** Access is acquired only after the browser has returned the image and released
 * its scope. A naming collision retries under the new target's own lock. */
export async function publishBrowserScreenshot(
  access: BrowserFileAccess,
  workspace: string,
  capture: BrowserScreenshot
): Promise<string> {
  const now = new Date()
  const stamp = [now.getMonth() + 1, now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds()]
    .map(value => String(value).padStart(2, "0")).join("")
  const name = `网页截图-${stamp.slice(0, 4)}-${stamp.slice(4)}`
  const unique = randomUUID()
  const temporary = join(workspace, `.${unique}.part`)
  const { signal, check } = access
  return access.withFiles(async () => {
    const publish = (file: string, useRename: boolean) => {
      const target = join(workspace, file)
      return withFileOperation(workspace, target, "write", async (_, physical) => {
        await checkWorkspace(access, workspace)
        if (physical !== target) throw new BotError("CONFLICT", "截图保存位置已变化")
        const handle = await open(temporary, "wx", 0o600)
        try {
          let identity
          try {
            check()
            await handle.writeFile(capture.image)
            identity = await handle.stat({ bigint: true })
          } finally {
            await handle.close()
          }
          await checkWorkspace(access, workspace)
          if (useRename) await rename(temporary, target)
          else await link(temporary, target)
          try {
            check()
          } catch (error) {
            // A cancellation may arrive during the atomic publish. Never remove a peer replacement.
            await removeUncommittedSnapshotEntry(target, identity).catch(() => {})
            throw error
          }
          return JSON.stringify({ pageId: capture.pageId, file, mimeType: "image/png", size: capture.image.length,
            deliveryInput: { files: [file] }, alerts: capture.alerts })
        } finally {
          await rm(temporary, { force: true }).catch(() => {})
        }
      }, signal)
    }
    try {
      return await publish(name + ".png", false)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "EEXIST") return publish(`${name}-${unique.slice(0, 8)}.png`, false)
      if (!["EPERM", "ENOTSUP", "ENOSYS", "EACCES"].includes(code ?? "")) throw error
      return publish(`${name}-${unique}.png`, true)
    }
  }, signal)
}

/** A cancelled download may still be producing bytes. Keep its destination
 * private until saveAs has returned and only then enter the publication gate. */
export async function saveBrowserDownload(
  download: Download,
  filename: string,
  resolveWorkspace: () => Promise<string>,
  signal: AbortSignal,
  withFiles: BotBrowserFileLock = operation => operation()
): Promise<void> {
  const workspace = await waitForAbort(resolveWorkspace(), signal)
  const directory = join(workspace, "downloads")
  const destination = join(directory, filename)
  const spool = await mkdtemp(join(tmpdir(), "devclaw-download-"))
  const temporary = join(spool, "download.part")
  const cleanup = () => rm(spool, { force: true, recursive: true }).catch(() => {})
  try {
    signal.throwIfAborted()
    const saving = download.saveAs(temporary)
    try {
      await waitForAbort(saving, signal)
    } catch (error) {
      if (signal.aborted) void saving.then(cleanup, cleanup)
      throw error
    }
    const identity = await lstat(temporary, { bigint: true })
    if (!identity.isFile() || identity.size > 100n * 1024n * 1024n) throw new Error("下载文件无效或超过 100 MiB")
    // A normal page close can finish a download. Revocation or a rebind cannot.
    // The originating turn can finish before the browser does. The owner
    // supplies its queue identity, but only the download owns cancellation.
    await withFiles(() => withFileOperation(workspace, destination, "write", async (_, physical) => {
      if (physical !== destination || await waitForAbort(resolveWorkspace(), signal) !== workspace)
        throw new BotError("CONFLICT", "下载目录或授权已变化")
      signal.throwIfAborted()
      await mkdir(directory, { recursive: true })
      if ((await lstat(directory)).isSymbolicLink() || await realpath(directory) !== directory)
        throw new Error("下载目录不能是链接")
      signal.throwIfAborted()
      let published = identity
      try {
        await link(temporary, destination)
      } catch (error) {
        if (!["EXDEV", "EPERM", "ENOTSUP", "ENOSYS", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? ""))
          throw error
        // A Windows workspace can be on another volume. Stage there under a
        // unique name and keep the new inode for cancellation after publication.
        const staged = join(directory, `.${randomUUID()}.part`)
        try {
          await copyBotFile(spool, temporary, staged, signal)
          published = await lstat(staged, { bigint: true })
          if (await waitForAbort(resolveWorkspace(), signal) !== workspace)
            throw new BotError("CONFLICT", "下载授权已变化")
          try {
            await link(staged, destination)
          } catch (cause) {
            if (!["EPERM", "ENOTSUP", "ENOSYS", "EACCES"].includes((cause as NodeJS.ErrnoException).code ?? "")) throw cause
            const prior = await lstat(destination).catch((err: NodeJS.ErrnoException) => {
              if (err.code !== "ENOENT") throw err
            })
            if (prior) throw new BotError("CONFLICT", "目标文件已存在")
            signal.throwIfAborted()
            await rename(staged, destination)
          }
        } finally {
          await rm(staged, { force: true }).catch(() => {})
        }
      }
      if (signal.aborted) {
        await removeUncommittedSnapshotEntry(destination, published)
        signal.throwIfAborted()
      }
    }, signal), signal)
  } finally {
    await cleanup()
  }
}
