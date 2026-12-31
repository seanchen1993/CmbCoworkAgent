import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  openStableFileHandle,
  openStableWritableFileHandle,
  readStableFileHandleBounded
} from "./stable-file-handle"

const synthetic = vi.hoisted(() => ({ device: undefined as bigint | undefined }))
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  function changeDevice<T extends { dev: number | bigint }>(entry: T): T {
    if (synthetic.device !== undefined && typeof entry.dev === "bigint") {
      Object.assign(entry, { dev: synthetic.device })
    }
    return entry
  }
  return {
    ...fs,
    lstat: async (...args: Parameters<typeof fs.lstat>) => changeDevice(await fs.lstat(...args)),
    stat: async (...args: Parameters<typeof fs.stat>) => changeDevice(await fs.stat(...args)),
    open: async (...args: Parameters<typeof fs.open>) => {
      const handle = await fs.open(...args)
      const nativeStat = handle.stat.bind(handle)
      handle.stat = (async (...args: Parameters<typeof handle.stat>) =>
        changeDevice(await nativeStat(...args))) as typeof handle.stat
      return handle
    }
  }
})

const tempDirectories: string[] = []

async function tempDirectory(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirectories.push(directory)
  return directory
}

afterEach(async () => {
  synthetic.device = undefined
  await Promise.all(
    tempDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true })
    )
  )
  vi.restoreAllMocks()
})

describe("stable file handle", () => {
  it("preserves a concurrent append after checking an existing ignore file", async () => {
    const root = await tempDirectory("stable-append-")
    const file = path.join(root, ".gitignore")
    await writeFile(file, "first\n")
    const opened = await openStableWritableFileHandle(root, file, "append")
    try {
      await opened.handle.readFile("utf8")
      await appendFile(file, "another editor\n")
      await opened.assertPathIdentity()
      await opened.handle.writeFile("selected\n", "utf8")
      expect(await readFile(file, "utf8")).toBe("first\nanother editor\nselected\n")
    } finally {
      await opened.handle.close()
    }
  })
  it("keeps reading the authorized inode after its path is replaced", async () => {
    const root = await tempDirectory("cmb-stable-file-")
    const filePath = path.join(root, "preview.txt")
    const movedPath = path.join(root, "preview-original.txt")
    await writeFile(filePath, "authorized")

    const opened = await openStableFileHandle(root, filePath)
    try {
      await rename(filePath, movedPath)
      await writeFile(filePath, "replacement")
      const bytes = await opened.handle.readFile()
      expect(bytes.toString("utf8")).toBe("authorized")
    } finally {
      await opened.handle.close()
    }
  })

  it("rejects a candidate outside the trusted root", async () => {
    const root = await tempDirectory("cmb-stable-root-")
    const outside = await tempDirectory("cmb-stable-outside-")
    const filePath = path.join(outside, "outside.txt")
    await writeFile(filePath, "outside")

    await expect(openStableFileHandle(root, filePath)).rejects.toThrow(
      "outside the trusted root"
    )
  })

  it("reads a file exactly at the configured byte cap", async () => {
    const root = await tempDirectory("cmb-stable-bounded-exact-")
    const filePath = path.join(root, "exact.txt")
    await writeFile(filePath, "0123456789")

    const opened = await openStableFileHandle(root, filePath)
    try {
      const bytes = await readStableFileHandleBounded(opened, 10)
      expect(bytes.toString("utf8")).toBe("0123456789")
    } finally {
      await opened.handle.close()
    }
  })

  it("allocates from the initial file size instead of a large caller cap", async () => {
    const root = await tempDirectory("cmb-stable-bounded-small-")
    const filePath = path.join(root, "small.txt")
    await writeFile(filePath, "tiny")
    const allocation = vi.spyOn(Buffer, "allocUnsafe")

    const opened = await openStableFileHandle(root, filePath)
    try {
      const bytes = await readStableFileHandleBounded(opened, 128 * 1024 * 1024)
      expect(bytes.toString("utf8")).toBe("tiny")
      expect(allocation).toHaveBeenCalledWith(5)
    } finally {
      await opened.handle.close()
    }
  })

  it("rejects a file one byte beyond the configured cap", async () => {
    const root = await tempDirectory("cmb-stable-bounded-large-")
    const filePath = path.join(root, "large.txt")
    await writeFile(filePath, "01234567890")

    const opened = await openStableFileHandle(root, filePath)
    try {
      await expect(readStableFileHandleBounded(opened, 10)).rejects.toMatchObject({
        failure: "initial-too-large",
        observedSize: 11
      })
    } finally {
      await opened.handle.close()
    }
  })

  it("detects growth beyond the cap after the stable handle opens", async () => {
    const root = await tempDirectory("cmb-stable-bounded-grown-")
    const filePath = path.join(root, "grown.txt")
    await writeFile(filePath, "0123456789")

    const opened = await openStableFileHandle(root, filePath)
    try {
      await appendFile(filePath, "x")
      await expect(readStableFileHandleBounded(opened, 10)).rejects.toMatchObject({
        failure: "grew-too-large",
        observedSize: 11
      })
    } finally {
      await opened.handle.close()
    }
  })

  it("rejects a pathname replacement during a bounded read", async () => {
    const root = await tempDirectory("cmb-stable-bounded-replaced-")
    const filePath = path.join(root, "profile.md")
    const movedPath = path.join(root, "profile-original.md")
    await writeFile(filePath, "authorized")

    const opened = await openStableFileHandle(root, filePath)
    try {
      await rename(filePath, movedPath)
      await writeFile(filePath, "replacement")
      await expect(readStableFileHandleBounded(opened, 32)).rejects.toMatchObject({
        failure: "changed"
      })
    } finally {
      await opened.handle.close()
    }
  })

  it("rejects same-size in-place mutation even when mtime is restored", async () => {
    const root = await tempDirectory("cmb-stable-bounded-mutated-")
    const filePath = path.join(root, "script.js")
    await writeFile(filePath, "0123456789")
    const originalTimes = await stat(filePath)

    const opened = await openStableFileHandle(root, filePath)
    try {
      // Keep size and restore the user-controlled mtime. ctime still records the
      // mutation, so the final bigint identity comparison must reject it.
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
      await writeFile(filePath, "abcdefghij")
      await utimes(filePath, originalTimes.atime, originalTimes.mtime)
      await expect(readStableFileHandleBounded(opened, 10)).rejects.toMatchObject({
        failure: "changed"
      })
    } finally {
      await opened.handle.close()
    }
  })

  it("reads consistently negative device identities and rejects a signed identity mismatch", async () => {
    const root = await realpath(await tempDirectory("signed-device-"))
    const file = path.join(root, "notes.md")
    await writeFile(file, "signed identity")
    synthetic.device = -923n
    const entry = await stat(root, { bigint: true })
    const opened = await openStableFileHandle(root, file, {
      pinnedDirectory: { path: root, device: entry.dev, inode: entry.ino }
    })
    try {
      expect(opened.rootIdentity.device).toBe(-923n)
      expect(opened.identity.device).toBe(-923n)
      await expect(readStableFileHandleBounded(opened, 1024)).resolves.toEqual(Buffer.from("signed identity"))

      const auth = await import("./renderer-file-read-auth")
      const prepared = await auth.preparePickedFileGrant(file)
      const { EventEmitter } = await import("node:events")
      const sender = Object.assign(new EventEmitter(), { id: 319 })
      auth.commitRendererPickerGrant(sender as unknown as Parameters<typeof auth.commitRendererPickerGrant>[0], prepared)
      try {
        await expect(auth.readAuthorizedRendererFile({
          senderId: sender.id, filePath: file, maxBytes: 1024, authorizedRoots: []
        })).resolves.toMatchObject({ buffer: Buffer.from("signed identity") })

        synthetic.device = 923n
        await expect(readStableFileHandleBounded(opened, 1024)).rejects.toMatchObject({ failure: "changed" })
        await expect(auth.readAuthorizedRendererFile({
          senderId: sender.id, filePath: file, maxBytes: 1024, authorizedRoots: []
        })).rejects.toMatchObject({ reason: "access-denied" })
      } finally {
        auth.revokeRendererPickerGrants(sender.id)
      }
    } finally {
      await opened.close()
    }
  })

  it("pins directory and subpath identities across open and bounded reads", async () => {
    const base = await tempDirectory("cmb-stable-pinned-")
    const dir = path.join(base, "work")
    const reqs = path.join(dir, "requirements")
    await mkdir(reqs, { recursive: true })
    const target = path.join(reqs, "proto.html")
    await writeFile(target, "<h1>pinned</h1>")
    const realDir = await realpath(dir)
    const dirStat = await stat(realDir, { bigint: true })

    const opened = await openStableFileHandle(path.join(realDir, "requirements"), target, {
      pinnedDirectory: {
        path: realDir,
        device: dirStat.dev,
        inode: dirStat.ino,
        subpath: "requirements"
      }
    })
    try {
      const buf = await readStableFileHandleBounded(opened, 1024)
      expect(buf.toString("utf8")).toBe("<h1>pinned</h1>")

      // Swapping the pinned directory while the handle is active fails assertPathIdentity.
      const movedDir = path.join(base, "work-moved")
      const decoyDir = path.join(base, "work-decoy")
      await mkdir(path.join(decoyDir, "requirements"), { recursive: true })
      await writeFile(path.join(decoyDir, "requirements", "proto.html"), "<h1>decoy</h1>")
      await rename(realDir, movedDir)
      await rename(decoyDir, realDir)
      await expect(readStableFileHandleBounded(opened, 1024)).rejects.toMatchObject({
        failure: "changed"
      })
    } finally {
      await opened.close()
    }

    // Wrong inode fails at open time.
    await expect(
      openStableFileHandle(realDir, path.join(realDir, "requirements", "proto.html"), {
        pinnedDirectory: {
          path: realDir,
          device: dirStat.dev,
          inode: dirStat.ino + 999999n
        }
      })
    ).rejects.toThrow("Access denied:")

    // Symlinked subpath or leaf symlink is rejected.
    const symlinkBase = await tempDirectory("cmb-stable-sym-")
    const realRoot = await realpath(symlinkBase)
    const anchor = path.join(realRoot, "anchor")
    const outside = path.join(realRoot, "outside")
    await mkdir(anchor, { recursive: true })
    await mkdir(outside, { recursive: true })
    await writeFile(path.join(outside, "ext.html"), "ext")
    await symlink(outside, path.join(anchor, "requirements"))
    const anchorStat = await stat(anchor, { bigint: true })
    await expect(
      openStableFileHandle(path.join(anchor, "requirements"), path.join(anchor, "requirements", "ext.html"), {
        pinnedDirectory: {
          path: anchor,
          device: anchorStat.dev,
          inode: anchorStat.ino,
          subpath: "requirements"
        }
      })
    ).rejects.toThrow("Access denied:")

    await writeFile(path.join(outside, "leaf-target.html"), "target")
    const leafLink = path.join(anchor, "leaf.html")
    await symlink(path.join(outside, "leaf-target.html"), leafLink)
    await expect(
      openStableFileHandle(anchor, leafLink, {
        pinnedDirectory: {
          path: anchor,
          device: anchorStat.dev,
          inode: anchorStat.ino
        },
        rejectLeafSymlink: true
      })
    ).rejects.toThrow("Access denied:")

    // Nested subdirectory read succeeds, and swapping an intermediate directory to a symlink fails.
    const nestedBase = await tempDirectory("cmb-stable-nested-")
    const nestedReal = await realpath(nestedBase)
    const nestedRoot = path.join(nestedReal, "work")
    const nestedLeafDir = path.join(nestedRoot, "requirements", "nested", "a", "b")
    const nestedOutside = path.join(nestedReal, "outside-nested")
    await mkdir(nestedLeafDir, { recursive: true })
    await mkdir(path.join(nestedOutside, "b"), { recursive: true })
    const nestedTarget = path.join(nestedLeafDir, "proto.html")
    await writeFile(nestedTarget, "<h1>nested</h1>")
    await writeFile(path.join(nestedOutside, "b", "proto.html"), "<h1>swapped</h1>")
    const nestedRootStat = await stat(nestedRoot, { bigint: true })

    const nestedOpened = await openStableFileHandle(
      path.join(nestedRoot, "requirements"),
      nestedTarget,
      {
        pinnedDirectory: {
          path: nestedRoot,
          device: nestedRootStat.dev,
          inode: nestedRootStat.ino,
          subpath: "requirements"
        }
      }
    )
    try {
      const nestedBuf = await readStableFileHandleBounded(nestedOpened, 1024)
      expect(nestedBuf.toString("utf8")).toBe("<h1>nested</h1>")

      const nestedDirA = path.join(nestedRoot, "requirements", "nested", "a")
      await rm(nestedDirA, { recursive: true, force: true })
      await symlink(nestedOutside, nestedDirA)
      await expect(readStableFileHandleBounded(nestedOpened, 1024)).rejects.toMatchObject({
        failure: "changed"
      })
    } finally {
      await nestedOpened.close()
    }

    await expect(
      openStableFileHandle(
        path.join(nestedRoot, "requirements"),
        path.join(nestedRoot, "requirements", "nested", "a", "b", "proto.html"),
        {
          pinnedDirectory: {
            path: nestedRoot,
            device: nestedRootStat.dev,
            inode: nestedRootStat.ino,
            subpath: "requirements"
          }
        }
      )
    ).rejects.toThrow("Access denied:")
  })
})
