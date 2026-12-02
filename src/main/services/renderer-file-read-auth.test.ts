import { afterEach, describe, expect, it, vi } from "vitest"
import { EventEmitter } from "node:events"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import {
  authorizeRendererPickedFile,
  doesPickedPathCoverTarget,
  getDurableRendererFileGrants,
  readAuthorizedRendererFile,
  recordDurableRendererApprovedDirectory,
  recordDurableRendererApprovedFile,
  RendererFileAccessDeniedError,
  revokeRendererPickedFiles
} from "./renderer-file-read-auth"

class MockWebContents extends EventEmitter {
  constructor(readonly id: number) {
    super()
  }
}

describe("renderer-file-read-auth", () => {
  const createdDirs: string[] = []
  let nextSenderId = 9001

  afterEach(() => {
    for (const dir of createdDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeRoot(prefix = "cmb-renderer-auth-"): string {
    const dir = mkdtempSync(path.join(tmpdir(), prefix))
    createdDirs.push(dir)
    return dir
  }

  it("allows reading a regular file inside an authorized fixed root", async () => {
    const root = makeRoot()
    const nested = path.join(root, "assets")
    mkdirSync(nested, { recursive: true })
    const filePath = path.join(nested, "app.css")
    writeFileSync(filePath, "body { color: #111; }", "utf8")

    const result = await readAuthorizedRendererFile({
      senderId: nextSenderId++,
      filePath,
      maxBytes: 1024,
      authorizedRoots: [root]
    })
    expect(result.filePath).toBe(realpathSync(filePath))
    expect(result.buffer.toString("utf8")).toBe("body { color: #111; }")
  })

  it("rejects paths outside authorized roots and symlinks escaping the authorized root", async () => {
    const draftRoot = makeRoot("cmb-draft-root-")
    const outsideDir = makeRoot("cmb-outside-")
    const secretPath = path.join(outsideDir, "secret.txt")
    writeFileSync(secretPath, "TOP_SECRET", "utf8")
    const escapedLink = path.join(draftRoot, "leak.txt")
    symlinkSync(secretPath, escapedLink)

    const senderId = nextSenderId++
    await expect(
      readAuthorizedRendererFile({
        senderId,
        filePath: secretPath,
        maxBytes: 1024,
        authorizedRoots: [draftRoot]
      })
    ).rejects.toThrow(/Access denied/)

    await expect(
      readAuthorizedRendererFile({
        senderId,
        filePath: escapedLink,
        maxBytes: 1024,
        authorizedRoots: [draftRoot]
      })
    ).rejects.toThrow(/Access denied/)
  })

  it("pins picked files to the sender/parent identity, rejects symlinks, and revokes on navigation or destruction", async () => {
    const dir = makeRoot("cmb-picked-")
    const codeFile = path.join(dir, "main.ts")
    const siblingTarget = path.join(dir, "sibling.ts")
    const sameDirSymlink = path.join(dir, "alias.ts")
    writeFileSync(codeFile, "export const x = 1", "utf8")
    writeFileSync(siblingTarget, "export const s = 2", "utf8")
    symlinkSync(siblingTarget, sameDirSymlink)

    const senderA = new MockWebContents(nextSenderId++)
    const senderB = new MockWebContents(nextSenderId++)
    expect(authorizeRendererPickedFile(senderA, codeFile)).toBe(true)
    expect(authorizeRendererPickedFile(senderA, sameDirSymlink)).toBe(false)

    const allowed = await readAuthorizedRendererFile({
      senderId: senderA.id,
      filePath: codeFile,
      maxBytes: 1024,
      authorizedRoots: []
    })
    expect(allowed.buffer.toString("utf8")).toBe("export const x = 1")

    await expect(
      readAuthorizedRendererFile({
        senderId: senderB.id,
        filePath: codeFile,
        maxBytes: 1024,
        authorizedRoots: []
      })
    ).rejects.toThrow(/Access denied/)

    senderA.emit("did-start-navigation", {}, "https://example.com", false, true)
    await expect(
      readAuthorizedRendererFile({
        senderId: senderA.id,
        filePath: codeFile,
        maxBytes: 1024,
        authorizedRoots: []
      })
    ).rejects.toThrow(/Access denied/)

    expect(authorizeRendererPickedFile(senderA, codeFile)).toBe(true)
    senderA.emit("destroyed")
    await expect(
      readAuthorizedRendererFile({
        senderId: senderA.id,
        filePath: codeFile,
        maxBytes: 1024,
        authorizedRoots: []
      })
    ).rejects.toThrow(/Access denied/)
    revokeRendererPickedFiles(senderA.id)
  })

  it("blocks protected files with typed reason and enforces byte caps", async () => {
    const root = makeRoot("cmb-protected-")
    const envPath = path.join(root, ".env")
    const largePath = path.join(root, "large.txt")
    writeFileSync(envPath, "API_KEY=secret", "utf8")
    writeFileSync(largePath, "x".repeat(256), "utf8")

    const senderId = nextSenderId++
    await readAuthorizedRendererFile({
      senderId,
      filePath: envPath,
      maxBytes: 1024,
      authorizedRoots: [root]
    }).then(
      () => expect.unreachable("expected .env to be denied"),
      (err) => {
        expect(err).toBeInstanceOf(RendererFileAccessDeniedError)
        expect((err as RendererFileAccessDeniedError).reason).toBe("protected")
      }
    )

    await expect(
      readAuthorizedRendererFile({
        senderId,
        filePath: largePath,
        maxBytes: 100,
        authorizedRoots: [root]
      })
    ).rejects.toThrow(/too large/i)
  })

  it("pins durable file grants to parent identity + filename slot while allowing atomic rewrites", async () => {
    const grantDir = makeRoot("cmb-grant-store-")
    const grantStorePath = path.join(grantDir, "renderer-file-grants.v2.json")
    const externalDir = makeRoot("cmb-imported-html-")
    const pickedHtml = path.join(externalDir, "prototype.html")
    const siblingSecret = path.join(externalDir, "sibling-secret.txt")
    const sameDirSymlink = path.join(externalDir, "link.html")
    writeFileSync(pickedHtml, "<!doctype html><title>Imported</title>", "utf8")
    writeFileSync(siblingSecret, "DO_NOT_READ", "utf8")
    symlinkSync(pickedHtml, sameDirSymlink)

    expect(await recordDurableRendererApprovedFile(pickedHtml, { grantStorePath })).toMatchObject({
      ok: true
    })
    // Same-dir symlinks are rejected at pick time so reauthorization never leaves broken grants.
    expect(
      await recordDurableRendererApprovedFile(sameDirSymlink, { grantStorePath })
    ).toMatchObject({ ok: false })

    // Simulate in-place atomic replace of the approved HTML (different inode, same parent dir).
    const tmpSave = path.join(externalDir, "prototype.tmp.html")
    writeFileSync(tmpSave, "<!doctype html><title>Updated</title>", "utf8")
    renameSync(tmpSave, pickedHtml)

    const persisted = await getDurableRendererFileGrants({ grantStorePath })
    const restartedSenderId = nextSenderId++
    const result = await readAuthorizedRendererFile({
      senderId: restartedSenderId,
      filePath: pickedHtml,
      maxBytes: 1024,
      authorizedRoots: [],
      durableDirectoryGrants: persisted.directories,
      durableFileGrants: persisted.files,
      grantStorePath
    })
    expect(result.buffer.toString("utf8")).toContain("<title>Updated</title>")

    // Hardlink at another filename in the same parent must still be denied on read & reauth check.
    const hardlinkOtherName = path.join(externalDir, "other-name.html")
    linkSync(pickedHtml, hardlinkOtherName)
    expect(await doesPickedPathCoverTarget(hardlinkOtherName, pickedHtml, "file")).toBe(false)
    expect(await doesPickedPathCoverTarget(pickedHtml, pickedHtml, "file")).toBe(true)

    await readAuthorizedRendererFile({
      senderId: restartedSenderId,
      filePath: siblingSecret,
      maxBytes: 1024,
      authorizedRoots: [],
      durableDirectoryGrants: persisted.directories,
      durableFileGrants: persisted.files,
      grantStorePath
    }).then(
      () => expect.unreachable("expected sibling file to be denied"),
      (err) => {
        expect(err).toBeInstanceOf(RendererFileAccessDeniedError)
        expect((err as RendererFileAccessDeniedError).reason).toBe("access-denied")
      }
    )

    // Replacing the approved directory itself invalidates the pinned parent identity.
    const movedAway = `${externalDir}-moved`
    renameSync(externalDir, movedAway)
    mkdirSync(externalDir, { recursive: true })
    writeFileSync(path.join(externalDir, "prototype.html"), "RECREATED_DIR_SPOOF", "utf8")
    await expect(
      readAuthorizedRendererFile({
        senderId: restartedSenderId,
        filePath: pickedHtml,
        maxBytes: 1024,
        authorizedRoots: [],
        durableDirectoryGrants: persisted.directories,
        durableFileGrants: persisted.files,
        grantStorePath
      })
    ).rejects.toThrow(/Access denied/)
    rmSync(movedAway, { recursive: true, force: true })
  })

  it("pins durable directory grants and derived subdirs by identity and rejects root replacement or escaping symlinks", async () => {
    const grantDir = makeRoot("cmb-grant-store-")
    const grantStorePath = path.join(grantDir, "renderer-file-grants.v2.json")
    const pickedWorkspace = makeRoot("cmb-workspace-")
    const outsideDir = makeRoot("cmb-outside-")
    const outsideReqDir = path.join(outsideDir, "real-req")
    mkdirSync(outsideReqDir, { recursive: true })
    const outsideSecret = path.join(outsideDir, "secret.md")
    const outsideDerivedFile = path.join(outsideReqDir, "escaped.md")
    writeFileSync(outsideSecret, "OUTSIDE_SECRET", "utf8")
    writeFileSync(outsideDerivedFile, "ESCAPED_SUBDIR_SECRET", "utf8")

    // Existing symlinked derived directory is rejected at record time.
    const symlinkWorkspace = makeRoot("cmb-sym-work-")
    symlinkSync(outsideReqDir, path.join(symlinkWorkspace, "requirements"))
    expect(
      await recordDurableRendererApprovedDirectory(symlinkWorkspace, {
        grantStorePath,
        subpath: "requirements"
      })
    ).toMatchObject({ ok: false })

    // Future non-existent subdir succeeds, then works once created as a real directory.
    expect(
      await recordDurableRendererApprovedDirectory(pickedWorkspace, {
        grantStorePath,
        subpath: "requirements"
      })
    ).toMatchObject({ ok: true })

    const reqDir = path.join(pickedWorkspace, "requirements")
    mkdirSync(path.join(reqDir, "req-1"), { recursive: true })
    const prdFile = path.join(reqDir, "req-1", "prd.md")
    const escapedLink = path.join(reqDir, "req-1", "escape.md")
    writeFileSync(prdFile, "# PRD Content", "utf8")
    symlinkSync(outsideSecret, escapedLink)

    const persisted = await getDurableRendererFileGrants({ grantStorePath })
    const senderId = nextSenderId++
    const allowed = await readAuthorizedRendererFile({
      senderId,
      filePath: prdFile,
      maxBytes: 1024,
      authorizedRoots: [],
      durableDirectoryGrants: persisted.directories,
      durableFileGrants: persisted.files,
      grantStorePath
    })
    expect(allowed.buffer.toString("utf8")).toBe("# PRD Content")

    await expect(
      readAuthorizedRendererFile({
        senderId,
        filePath: escapedLink,
        maxBytes: 1024,
        authorizedRoots: [],
        durableDirectoryGrants: persisted.directories,
        durableFileGrants: persisted.files,
        grantStorePath
      })
    ).rejects.toThrow(/Access denied/)

    // Swapping the derived `requirements` child to a symlink rejects reads.
    rmSync(reqDir, { recursive: true, force: true })
    symlinkSync(outsideReqDir, reqDir)
    await expect(
      readAuthorizedRendererFile({
        senderId,
        filePath: path.join(reqDir, "escaped.md"),
        maxBytes: 1024,
        authorizedRoots: [],
        durableDirectoryGrants: persisted.directories,
        durableFileGrants: persisted.files,
        grantStorePath
      })
    ).rejects.toThrow(/Access denied/)

    // Replacing the approved parent root itself invalidates the pinned directory identity.
    const backup = `${pickedWorkspace}-old`
    renameSync(pickedWorkspace, backup)
    symlinkSync(outsideDir, pickedWorkspace)
    await expect(
      readAuthorizedRendererFile({
        senderId,
        filePath: path.join(pickedWorkspace, "requirements", "escaped.md"),
        maxBytes: 1024,
        authorizedRoots: [],
        durableDirectoryGrants: persisted.directories,
        durableFileGrants: persisted.files,
        grantStorePath
      })
    ).rejects.toThrow(/Access denied/)
    rmSync(pickedWorkspace, { force: true })
    rmSync(backup, { recursive: true, force: true })
  })

  it("blocks protected roots, macOS aliases, hardlink grant-store aliases, and never clobbers invalid stores", async () => {
    const grantDir = makeRoot("cmb-grant-store-")
    const grantStorePath = path.join(grantDir, "renderer-file-grants.v2.json")
    const workDir = makeRoot("cmb-work-")
    const envFile = path.join(workDir, ".env")
    const legitFile = path.join(workDir, "notes.txt")
    writeFileSync(envFile, "SECRET=1", "utf8")
    writeFileSync(legitFile, "ok", "utf8")

    expect(await recordDurableRendererApprovedFile(envFile, { grantStorePath })).toMatchObject({
      ok: false
    })
    expect(
      await recordDurableRendererApprovedDirectory(path.parse(workDir).root, { grantStorePath })
    ).toMatchObject({ ok: false })
    expect(await recordDurableRendererApprovedDirectory(homedir(), { grantStorePath })).toMatchObject({
      ok: false
    })

    // macOS /System/Volumes/Data alias of homedir must also be rejected via dev/ino identity.
    if (process.platform === "darwin") {
      const firmlinkAlias = path.join("/System/Volumes/Data", homedir().replace(/^\/+/, ""))
      if (existsSync(firmlinkAlias)) {
        expect(
          await recordDurableRendererApprovedDirectory(firmlinkAlias, { grantStorePath })
        ).toMatchObject({ ok: false })
      }
    }

    // Valid record initializes v2 store, and hardlink alias of store file is protected.
    expect(await recordDurableRendererApprovedFile(legitFile, { grantStorePath })).toMatchObject({
      ok: true
    })
    expect(await recordDurableRendererApprovedFile(grantStorePath, { grantStorePath })).toMatchObject({
      ok: false
    })
    const grantHardlink = path.join(grantDir, "grant-alias.txt")
    linkSync(grantStorePath, grantHardlink)
    await readAuthorizedRendererFile({
      senderId: nextSenderId++,
      filePath: grantHardlink,
      maxBytes: 1024,
      authorizedRoots: [grantDir],
      grantStorePath
    }).then(
      () => expect.unreachable("expected hardlink of grant store to be protected"),
      (err) => {
        expect(err).toBeInstanceOf(RendererFileAccessDeniedError)
        expect((err as RendererFileAccessDeniedError).reason).toBe("protected")
      }
    )

    // Subsequent normal grant update creates a new inode; prior hardlink remains protected AND scrubbed.
    const secondFile = path.join(workDir, "notes-2.txt")
    writeFileSync(secondFile, "second", "utf8")
    expect(await recordDurableRendererApprovedFile(secondFile, { grantStorePath })).toMatchObject({
      ok: true
    })
    expect(readFileSync(grantHardlink, "utf8")).toBe("")
    await readAuthorizedRendererFile({
      senderId: nextSenderId++,
      filePath: grantHardlink,
      maxBytes: 1024,
      authorizedRoots: [grantDir],
      grantStorePath
    }).then(
      () => expect.unreachable("expected retired store hardlink to stay protected"),
      (err) => {
        expect(err).toBeInstanceOf(RendererFileAccessDeniedError)
        expect((err as RendererFileAccessDeniedError).reason).toBe("protected")
      }
    )

    // Corrupt JSON, malformed v2 payload, and unsupported version fail closed on read AND refuse clobbering on write.
    for (const rawContent of [
      "{invalid-json",
      JSON.stringify({ version: 99, files: [], directories: [] }),
      JSON.stringify({ version: 2, files: [{ bad: true }], directories: [] })
    ]) {
      writeFileSync(grantStorePath, rawContent, "utf8")
      expect(await getDurableRendererFileGrants({ grantStorePath })).toEqual({
        directories: [],
        files: []
      })
      expect(await recordDurableRendererApprovedFile(legitFile, { grantStorePath })).toMatchObject({
        ok: false
      })
      expect(readFileSync(grantStorePath, "utf8")).toBe(rawContent)
    }

    // Dangling symlink at grantStorePath must also refuse writes and never create a target file.
    rmSync(grantStorePath, { force: true })
    const danglingTarget = path.join(grantDir, "should-not-be-created.json")
    symlinkSync(danglingTarget, grantStorePath)
    expect(await getDurableRendererFileGrants({ grantStorePath })).toEqual({
      directories: [],
      files: []
    })
    expect(await recordDurableRendererApprovedFile(legitFile, { grantStorePath })).toMatchObject({
      ok: false
    })
    expect(existsSync(danglingTarget)).toBe(false)
  })

  it("re-checks assertBeforeCommit right before commit, refuses external store clobbering, rejects dir symlinks, allows POSIX backslashes, and maps fixed-root symlink escapes", async () => {
    const grantDir = makeRoot("cmb-commit-guard-")
    const workDir = makeRoot("cmb-commit-work-")
    const outsideDir = makeRoot("cmb-commit-outside-")
    const protoHtml = path.join(workDir, "proto.html")
    const outsideTxt = path.join(outsideDir, "secret.txt")
    const outsideEnv = path.join(outsideDir, ".env")
    writeFileSync(protoHtml, "<p>ok</p>", "utf8")
    writeFileSync(outsideTxt, "outside", "utf8")
    writeFileSync(outsideEnv, "SECRET=1", "utf8")

    // 1. If assertBeforeCommit invalidates at commit boundary (2nd call right before link/rename), nothing commits.
    const abortedStorePath = path.join(grantDir, "aborted.v2.json")
    let checks = 0
    const aborted = await recordDurableRendererApprovedFile(protoHtml, {
      grantStorePath: abortedStorePath,
      assertBeforeCommit: () => {
        checks++
        if (checks >= 2) {
          throw new Error("导航已变更")
        }
      }
    })
    expect(aborted).toEqual({ ok: false, error: "导航已变更" })
    expect(existsSync(abortedStorePath)).toBe(false)
    expect(readdirSync(grantDir).some((name) => name.includes(".tmp"))).toBe(false)

    // 2. If another file appears externally at missing storePath before link/commit, refuse to clobber it.
    const racedStorePath = path.join(grantDir, "raced.v2.json")
    let raceChecks = 0
    const raced = await recordDurableRendererApprovedFile(protoHtml, {
      grantStorePath: racedStorePath,
      assertBeforeCommit: () => {
        raceChecks++
        if (raceChecks === 2) {
          writeFileSync(racedStorePath, "{external-corrupt", "utf8")
        }
      }
    })
    expect(raced.ok).toBe(false)
    expect(readFileSync(racedStorePath, "utf8")).toBe("{external-corrupt")

    // 3. Directory recorder rejects a symlink at the selected root.
    const symlinkDir = path.join(workDir, "dir-symlink")
    symlinkSync(outsideDir, symlinkDir)
    const dirLinkRes = await recordDurableRendererApprovedDirectory(symlinkDir, {
      grantStorePath: path.join(grantDir, "dir-link.v2.json")
    })
    expect(dirLinkRes.ok).toBe(false)
    expect(existsSync(path.join(grantDir, "dir-link.v2.json"))).toBe(false)

    // 4. On POSIX, literal backslash in filename round-trips cleanly through v2 store and reads.
    if (process.platform !== "win32") {
      const backslashStorePath = path.join(grantDir, "backslash.v2.json")
      const backslashFile = path.join(workDir, "proto\\v1.html")
      writeFileSync(backslashFile, "<p>backslash</p>", "utf8")
      expect(
        await recordDurableRendererApprovedFile(backslashFile, { grantStorePath: backslashStorePath })
      ).toMatchObject({ ok: true })
      const loaded = await getDurableRendererFileGrants({ grantStorePath: backslashStorePath })
      expect(loaded.files).toHaveLength(1)
      expect(loaded.files[0].fileName).toBe("proto\\v1.html")
      const readRes = await readAuthorizedRendererFile({
        senderId: nextSenderId++,
        filePath: backslashFile,
        maxBytes: 1024,
        authorizedRoots: [],
        durableFileGrants: loaded.files,
        grantStorePath: backslashStorePath
      })
      expect(readRes.buffer.toString("utf8")).toBe("<p>backslash</p>")
    }

    // 5. Symlink inside fixed authorizedRoots pointing outside maps to ACCESS_DENIED / PROTECTED error reasons.
    const fixedEscape = path.join(workDir, "escape.txt")
    const fixedEnvEscape = path.join(workDir, "escape-env.txt")
    symlinkSync(outsideTxt, fixedEscape)
    symlinkSync(outsideEnv, fixedEnvEscape)
    await readAuthorizedRendererFile({
      senderId: nextSenderId++,
      filePath: fixedEscape,
      maxBytes: 1024,
      authorizedRoots: [workDir],
      grantStorePath: path.join(grantDir, "unused.v2.json")
    }).then(
      () => expect.unreachable("expected symlink escape outside fixedRoot to fail"),
      (err) => {
        expect(err).toBeInstanceOf(RendererFileAccessDeniedError)
        expect((err as RendererFileAccessDeniedError).reason).toBe("access-denied")
      }
    )
    await readAuthorizedRendererFile({
      senderId: nextSenderId++,
      filePath: fixedEnvEscape,
      maxBytes: 1024,
      authorizedRoots: [workDir],
      grantStorePath: path.join(grantDir, "unused.v2.json")
    }).then(
      () => expect.unreachable("expected symlink escape to protected .env to fail"),
      (err) => {
        expect(err).toBeInstanceOf(RendererFileAccessDeniedError)
        expect((err as RendererFileAccessDeniedError).reason).toBe("protected")
      }
    )

    // 6. Read-only existing store refuses update (no O_RDONLY fallback that leaves hardlinks unscrubbed).
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const roStorePath = path.join(grantDir, "ro.v2.json")
      const roSecondHtml = path.join(workDir, "proto-ro.html")
      writeFileSync(roSecondHtml, "<p>ro</p>", "utf8")
      expect(await recordDurableRendererApprovedFile(protoHtml, { grantStorePath: roStorePath })).toMatchObject({
        ok: true
      })
      const roAlias = path.join(grantDir, "ro-alias.txt")
      linkSync(roStorePath, roAlias)
      const originalRoBytes = readFileSync(roStorePath, "utf8")
      chmodSync(roStorePath, 0o400)
      try {
        const roRes = await recordDurableRendererApprovedFile(roSecondHtml, {
          grantStorePath: roStorePath
        })
        expect(roRes.ok).toBe(false)
        expect(readFileSync(roAlias, "utf8")).toBe(originalRoBytes)
      } finally {
        chmodSync(roStorePath, 0o600)
      }
    }

    // 7. Unscrubbed retired identities are never evicted when normal retiredStoreIdentities wrap around.
    const nonEvictStorePath = path.join(grantDir, "non-evict.v2.json")
    const legacyLeak = path.join(grantDir, "legacy-unscrubbed-alias.txt")
    writeFileSync(legacyLeak, "OLD_UNSCRUBBED_STORE_COPY", "utf8")
    const legacyStat = statSync(legacyLeak, { bigint: true })
    const syntheticRetired = Array.from({ length: 70 }, (_, idx) => ({
      device: "1",
      inode: String(900_000 + idx)
    }))
    writeFileSync(
      nonEvictStorePath,
      JSON.stringify({
        version: 2,
        files: [],
        directories: [],
        retiredStoreIdentities: syntheticRetired,
        unscrubbedRetiredStoreIdentities: [
          { device: legacyStat.dev.toString(), inode: legacyStat.ino.toString() }
        ]
      }),
      "utf8"
    )
    expect(
      await recordDurableRendererApprovedFile(protoHtml, { grantStorePath: nonEvictStorePath })
    ).toMatchObject({ ok: true })
    const persistedNonEvict = JSON.parse(readFileSync(nonEvictStorePath, "utf8")) as {
      retiredStoreIdentities: Array<{ device: string; inode: string }>
      unscrubbedRetiredStoreIdentities: Array<{ device: string; inode: string }>
    }
    expect(persistedNonEvict.retiredStoreIdentities).toHaveLength(64)
    expect(persistedNonEvict.unscrubbedRetiredStoreIdentities).toContainEqual({
      device: legacyStat.dev.toString(),
      inode: legacyStat.ino.toString()
    })
    await readAuthorizedRendererFile({
      senderId: nextSenderId++,
      filePath: legacyLeak,
      maxBytes: 1024,
      authorizedRoots: [grantDir],
      grantStorePath: nonEvictStorePath
    }).then(
      () => expect.unreachable("expected unscrubbed retired inode to remain protected forever"),
      (err) => {
        expect(err).toBeInstanceOf(RendererFileAccessDeniedError)
        expect((err as RendererFileAccessDeniedError).reason).toBe("protected")
      }
    )
  })

  it("rejects update races (destination changed or temp tampered) and persists unscrubbed marker when truncate fails", async () => {
    const grantDir = makeRoot("cmb-update-race-")
    const workDir = makeRoot("cmb-update-work-")
    const firstFile = path.join(workDir, "first.html")
    const secondFile = path.join(workDir, "second.html")
    writeFileSync(firstFile, "<p>first</p>", "utf8")
    writeFileSync(secondFile, "<p>second</p>", "utf8")

    const destRaceStore = path.join(grantDir, "dest-race.v2.json")
    const tempRaceStore = path.join(grantDir, "temp-race.v2.json")
    const scrubFailStore = path.join(grantDir, "scrub-fail.v2.json")
    const scrubAlias = path.join(grantDir, "scrub-alias.txt")

    let injectDestRace = false
    let injectTempRace = false
    let failTruncateOnce = false
    let sawTempLstatVerify = 0

    vi.resetModules()
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>()
      return {
        ...actual,
        open: async (target: Parameters<typeof actual.open>[0], flags: Parameters<typeof actual.open>[1], mode?: Parameters<typeof actual.open>[2]) => {
          const targetStr = String(target)
          if (injectDestRace && targetStr === destRaceStore) {
            // Mutate destination right when update opens it for O_RDWR, after inspectGrantStoreFile.
            injectDestRace = false
            writeFileSync(destRaceStore, "{external-dest-update", "utf8")
          }
          const handle = await actual.open(target, flags, mode)
          if (failTruncateOnce && targetStr === scrubFailStore) {
            // Wait for O_RDWR handle open in openExistingStoreForUpdate (ignore O_RDONLY inspect).
            const isReadOnlyInspect = typeof flags === "number" && (flags & 3) === 0
            if (!isReadOnlyInspect) {
              failTruncateOnce = false
              return new Proxy(handle, {
                get(obj, prop, receiver) {
                  if (prop === "truncate") {
                    return async () => {
                      throw Object.assign(new Error("EIO: scrub failed"), { code: "EIO" })
                    }
                  }
                  const val = Reflect.get(obj, prop, receiver)
                  return typeof val === "function" ? val.bind(obj) : val
                }
              })
            }
          }
          return handle
        },
        lstat: async (target: Parameters<typeof actual.lstat>[0], opts?: Parameters<typeof actual.lstat>[1]) => {
          const targetStr = String(target)
          if (injectTempRace && targetStr.startsWith(`${tempRaceStore}.`) && targetStr.endsWith(".tmp")) {
            sawTempLstatVerify++
            // First lstat is in writeExclusiveTempFile; second lstat is in verifyUnchangedTempFile.
            if (sawTempLstatVerify === 2) {
              injectTempRace = false
              writeFileSync(targetStr, "{tampered-temp", "utf8")
            }
          }
          return actual.lstat(target, opts as never)
        }
      }
    })

    try {
      const mockedAuth = await import("./renderer-file-read-auth")

      // Seed destRaceStore, then inject external destination modification between inspect and commit.
      expect(
        await mockedAuth.recordDurableRendererApprovedFile(firstFile, { grantStorePath: destRaceStore })
      ).toMatchObject({ ok: true })
      injectDestRace = true
      const destRaceRes = await mockedAuth.recordDurableRendererApprovedFile(secondFile, {
        grantStorePath: destRaceStore
      })
      expect(destRaceRes.ok).toBe(false)
      expect(readFileSync(destRaceStore, "utf8")).toBe("{external-dest-update")
      expect(readdirSync(grantDir).some((n) => n.endsWith(".tmp"))).toBe(false)

      // Seed tempRaceStore, then tamper temporaryPath right before verifyUnchangedTempFile.
      expect(
        await mockedAuth.recordDurableRendererApprovedFile(firstFile, { grantStorePath: tempRaceStore })
      ).toMatchObject({ ok: true })
      const beforeTempRace = readFileSync(tempRaceStore, "utf8")
      injectTempRace = true
      const tempRaceRes = await mockedAuth.recordDurableRendererApprovedFile(secondFile, {
        grantStorePath: tempRaceStore
      })
      expect(tempRaceRes.ok).toBe(false)
      expect(readFileSync(tempRaceStore, "utf8")).toBe(beforeTempRace)
      expect(readdirSync(grantDir).some((n) => n.endsWith(".tmp"))).toBe(false)

      // Seed scrubFailStore with a hardlink and fail truncate(0) after rename -> persists unscrubbed marker.
      expect(
        await mockedAuth.recordDurableRendererApprovedFile(firstFile, { grantStorePath: scrubFailStore })
      ).toMatchObject({ ok: true })
      linkSync(scrubFailStore, scrubAlias)
      const oldAliasStat = statSync(scrubAlias, { bigint: true })
      failTruncateOnce = true
      expect(
        await mockedAuth.recordDurableRendererApprovedFile(secondFile, { grantStorePath: scrubFailStore })
      ).toMatchObject({ ok: true })
      const updatedScrubPayload = JSON.parse(readFileSync(scrubFailStore, "utf8")) as {
        unscrubbedRetiredStoreIdentities?: Array<{ device: string; inode: string }>
      }
      expect(updatedScrubPayload.unscrubbedRetiredStoreIdentities).toContainEqual({
        device: oldAliasStat.dev.toString(),
        inode: oldAliasStat.ino.toString()
      })
      await mockedAuth
        .readAuthorizedRendererFile({
          senderId: nextSenderId++,
          filePath: scrubAlias,
          maxBytes: 1024,
          authorizedRoots: [grantDir],
          grantStorePath: scrubFailStore
        })
        .then(
          () => expect.unreachable("expected unscrubbed retired alias to remain protected"),
          (err) => {
            expect(err).toBeInstanceOf(mockedAuth.RendererFileAccessDeniedError)
            expect((err as { reason: string }).reason).toBe("protected")
          }
        )
    } finally {
      vi.doUnmock("node:fs/promises")
      vi.resetModules()
    }
  })
})
