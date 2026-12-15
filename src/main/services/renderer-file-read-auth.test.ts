import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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
  unlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs"
import type { FileHandle } from "node:fs/promises"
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
  const originalAgentHome = process.env.CMB_COWORK_AGENT_HOME

  beforeEach(() => {
    process.env.CMB_COWORK_AGENT_HOME = makeRoot("cmb-agent-home-")
  })

  afterEach(() => {
    if (originalAgentHome === undefined) {
      delete process.env.CMB_COWORK_AGENT_HOME
    } else {
      process.env.CMB_COWORK_AGENT_HOME = originalAgentHome
    }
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

  it("authorizes a selected knowledge folder without exposing adjacent directories", async () => {
    const dataRoot = process.env.CMB_COWORK_AGENT_HOME!
    const knowledgeRoot = path.join(dataRoot, "knowledge")
    const repository = path.join(knowledgeRoot, "shared", "read")
    const selected = path.join(repository, "guides")
    const privateFolder = path.join(dataRoot, "knowledge-private", "guides")
    mkdirSync(selected, { recursive: true })
    mkdirSync(privateFolder, { recursive: true })
    const filePath = path.join(selected, "guide.md")
    const siblingFile = path.join(repository, "notes.md")
    const protectedFile = path.join(selected, ".env")
    writeFileSync(filePath, "guide", "utf8")
    writeFileSync(siblingFile, "outside the selected folder", "utf8")
    writeFileSync(protectedFile, "protected", "utf8")
    const escaped = path.join(repository, "escaped")
    symlinkSync(path.dirname(privateFolder), escaped, "junction")

    for (const directory of [
      dataRoot,
      knowledgeRoot,
      privateFolder,
      path.join(escaped, "guides")
    ]) {
      await expect(recordDurableRendererApprovedDirectory(directory)).resolves.toMatchObject({
        ok: false
      })
    }
    await expect(recordDurableRendererApprovedDirectory(selected)).resolves.toEqual({
      ok: true,
      path: realpathSync(selected)
    })

    const grants = await getDurableRendererFileGrants()
    const readOptions = {
      senderId: nextSenderId++,
      maxBytes: 1024,
      authorizedRoots: [],
      durableDirectoryGrants: grants.directories
    }
    const result = await readAuthorizedRendererFile({ ...readOptions, filePath })
    expect(result.buffer.toString("utf8")).toBe("guide")
    for (const blockedFile of [siblingFile, protectedFile]) {
      await expect(
        readAuthorizedRendererFile({ ...readOptions, filePath: blockedFile })
      ).rejects.toThrow(/Access denied/)
    }
    await expect(recordDurableRendererApprovedDirectory(repository)).resolves.toMatchObject({
      ok: true
    })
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

    // Subsequent normal grant update creates a new inode; prior hardlink remains protected
    // AND is physically scrubbed on POSIX (or durably denied in-commit on win32).
    const priorGrantStoreStat = statSync(grantStorePath, { bigint: true })
    const secondFile = path.join(workDir, "notes-2.txt")
    writeFileSync(secondFile, "second", "utf8")
    expect(await recordDurableRendererApprovedFile(secondFile, { grantStorePath })).toMatchObject({
      ok: true
    })
    if (process.platform === "win32") {
      const updatedStorePayload = JSON.parse(readFileSync(grantStorePath, "utf8")) as {
        unscrubbedRetiredStoreIdentities?: Array<{ device: string; inode: string }>
      }
      expect(updatedStorePayload.unscrubbedRetiredStoreIdentities).toContainEqual({
        device: priorGrantStoreStat.dev.toString(),
        inode: priorGrantStoreStat.ino.toString()
      })
    } else {
      expect(readFileSync(grantHardlink, "utf8")).toBe("")
      // Deferred cleanup removes verified-scrubbed entry on the next normal commit without extra rewrites.
      const thirdFile = path.join(workDir, "notes-3.txt")
      writeFileSync(thirdFile, "third", "utf8")
      expect(await recordDurableRendererApprovedFile(thirdFile, { grantStorePath })).toMatchObject({
        ok: true
      })
      const nextPosixPayload = JSON.parse(readFileSync(grantStorePath, "utf8")) as {
        unscrubbedRetiredStoreIdentities?: Array<{ device: string; inode: string }>
      }
      expect(nextPosixPayload.unscrubbedRetiredStoreIdentities).not.toContainEqual({
        device: priorGrantStoreStat.dev.toString(),
        inode: priorGrantStoreStat.ino.toString()
      })
    }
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
    let truncateFailureTriggered = false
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
                      truncateFailureTriggered = true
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

      // On POSIX, seed scrubFailStore with a hardlink and fail truncate(0) after rename -> persists unscrubbed marker.
      if (process.platform !== "win32") {
        expect(
          await mockedAuth.recordDurableRendererApprovedFile(firstFile, { grantStorePath: scrubFailStore })
        ).toMatchObject({ ok: true })
        linkSync(scrubFailStore, scrubAlias)
        const oldAliasStat = statSync(scrubAlias, { bigint: true })
        failTruncateOnce = true
        expect(
          await mockedAuth.recordDurableRendererApprovedFile(secondFile, { grantStorePath: scrubFailStore })
        ).toMatchObject({ ok: true })
        expect(truncateFailureTriggered).toBe(true)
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

        // POSIX 2 MiB cap: size the store + hardlink so the update fits WITHOUT the new unscrubbed
        // marker, but overflows 2 MiB WITH it -> must fail closed BEFORE retiring or altering store/alias.
        const posixCapStore = path.join(grantDir, "posix-cap.v2.json")
        writeFileSync(posixCapStore, "", "utf8")
        const capStoreStat = statSync(posixCapStore, { bigint: true })
        const capMarkerEntry = {
          device: capStoreStat.dev.toString(),
          inode: capStoreStat.ino.toString()
        }
        const syntheticRetired64 = Array.from({ length: 64 }, (_, idx) => ({
          device: capMarkerEntry.device,
          inode: String(2_000_000_000_000 + idx)
        }))
        const realWorkDir = realpathSync(workDir)
        const workDirStat = statSync(realWorkDir, { bigint: true })
        const expectedSecondGrant = {
          path: realpathSync(secondFile),
          parentPath: realWorkDir,
          parentDevice: workDirStat.dev.toString(),
          parentInode: workDirStat.ino.toString(),
          fileName: path.basename(secondFile)
        }
        const hugePosixRetired = Array.from({ length: 44_000 }, (_, idx) => ({
          device: "8888888888",
          inode: String(3_000_000_000_000 + idx)
        }))
        const buildCommitPayload = (includeNewMarker: boolean) => ({
          version: 2 as const,
          files: [expectedSecondGrant],
          directories: [],
          retiredStoreIdentities: [...syntheticRetired64.slice(1), capMarkerEntry],
          unscrubbedRetiredStoreIdentities: includeNewMarker
            ? [...hugePosixRetired, capMarkerEntry]
            : [...hugePosixRetired]
        })
        while (
          Buffer.byteLength(`${JSON.stringify(buildCommitPayload(false))}\n`, "utf8") >
          2 * 1024 * 1024 - 15
        ) {
          const over =
            Buffer.byteLength(`${JSON.stringify(buildCommitPayload(false))}\n`, "utf8") -
            (2 * 1024 * 1024 - 20)
          hugePosixRetired.length -= over > 5000 ? 100 : 1
        }
        const bytesWithoutMarker = Buffer.byteLength(
          `${JSON.stringify(buildCommitPayload(false))}\n`,
          "utf8"
        )
        const bytesWithMarker = Buffer.byteLength(
          `${JSON.stringify(buildCommitPayload(true))}\n`,
          "utf8"
        )
        expect(bytesWithoutMarker).toBeLessThanOrEqual(2 * 1024 * 1024)
        expect(bytesWithMarker).toBeGreaterThan(2 * 1024 * 1024)
        const posixNearCapRaw = `${JSON.stringify({
          version: 2,
          files: [],
          directories: [],
          retiredStoreIdentities: syntheticRetired64,
          unscrubbedRetiredStoreIdentities: hugePosixRetired
        })}\n`
        expect(Buffer.byteLength(posixNearCapRaw, "utf8")).toBeLessThanOrEqual(2 * 1024 * 1024)
        writeFileSync(posixCapStore, posixNearCapRaw, "utf8")
        const posixCapAlias = path.join(grantDir, "posix-cap-alias.txt")
        linkSync(posixCapStore, posixCapAlias)
        const posixCapRes = await mockedAuth.recordDurableRendererApprovedFile(secondFile, {
          grantStorePath: posixCapStore
        })
        expect(posixCapRes).toEqual({
          ok: false,
          error: "渲染进程文件授权记录体积超出限制，已拒绝更新"
        })
        expect(readFileSync(posixCapStore, "utf8")).toBe(posixNearCapRaw)
        expect(readFileSync(posixCapAlias, "utf8")).toBe(posixNearCapRaw)
      }
    } finally {
      vi.doUnmock("node:fs/promises")
      vi.resetModules()
    }
  })

  it("closes all handles before Windows rename, handles NTFS close-time drift, retries transient locks safely, and fails closed on unreadable stores (simulated win32)", async () => {
    const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")
    const originalHomeEnv = process.env.CMB_COWORK_AGENT_HOME
    const winHomeDir = makeRoot("cmb-win32-home-")
    process.env.CMB_COWORK_AGENT_HOME = winHomeDir
    Object.defineProperty(process, "platform", { value: "win32", configurable: true })

    type Win32Hooks = {
      onOpen?: (
        target: string,
        flags: number | string | undefined,
        actualOpen: () => Promise<FileHandle>
      ) => Promise<FileHandle>
      onHandleClose?: (info: { path: string; isReadOnly: boolean; rawHandle: FileHandle }) => Promise<void> | void
      onHandleWrite?: (info: { path: string; actualWrite: () => Promise<unknown> }) => Promise<unknown>
      onLstat?: (
        target: string,
        actualLstat: () => Promise<Awaited<ReturnType<typeof import("node:fs/promises").lstat>>>
      ) => Promise<Awaited<ReturnType<typeof import("node:fs/promises").lstat>>>
      onRename?: (
        src: string,
        dst: string,
        actualRename: () => Promise<void>
      ) => Promise<void>
      onLink?: (
        src: string,
        dst: string,
        actualLink: () => Promise<void>
      ) => Promise<void>
      onRm?: (target: string, actualRm: () => Promise<void>) => Promise<void>
    }

    let hooks: Win32Hooks = {}
    const openHandles = new Map<FileHandle, { path: string; dev: bigint | null; ino: bigint | null }>()

    const conflictsWithOpenHandle = (candidatePath: string): boolean => {
      const resolved = path.resolve(candidatePath)
      let st: { dev: bigint; ino: bigint } | null = null
      try {
        const raw = statSync(resolved, { bigint: true })
        st = { dev: raw.dev, ino: raw.ino }
      } catch {
        st = null
      }
      for (const rec of openHandles.values()) {
        if (rec.path === resolved) return true
        if (st && rec.dev === st.dev && rec.ino === st.ino) return true
      }
      return false
    }

    vi.resetModules()
    vi.doMock("node:fs/promises", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:fs/promises")>()
      return {
        ...actual,
        open: async (
          target: Parameters<typeof actual.open>[0],
          flags: Parameters<typeof actual.open>[1],
          mode?: Parameters<typeof actual.open>[2]
        ) => {
          const targetStr = String(target)
          const doOpen = () => actual.open(target, flags, mode)
          const rawHandle = hooks.onOpen ? await hooks.onOpen(targetStr, flags, doOpen) : await doOpen()
          let st: { dev: bigint; ino: bigint } | null = null
          try {
            const rawStat = await rawHandle.stat({ bigint: true })
            st = { dev: rawStat.dev, ino: rawStat.ino }
          } catch {
            st = null
          }
          const resolvedPath = path.resolve(targetStr)
          openHandles.set(rawHandle, {
            path: resolvedPath,
            dev: st?.dev ?? null,
            ino: st?.ino ?? null
          })
          const isReadOnly = typeof flags === "number" && (flags & 3) === 0
          return new Proxy(rawHandle, {
            get(obj, prop, receiver) {
              if (prop === "close") {
                return async () => {
                  try {
                    await hooks.onHandleClose?.({
                      path: targetStr,
                      isReadOnly,
                      rawHandle
                    })
                    return await obj.close()
                  } finally {
                    openHandles.delete(rawHandle)
                  }
                }
              }
              if (prop === "write" && hooks.onHandleWrite) {
                return async (...args: unknown[]) => {
                  return await hooks.onHandleWrite!({
                    path: targetStr,
                    actualWrite: () => (obj.write as (...a: unknown[]) => Promise<unknown>)(...args)
                  })
                }
              }
              const val = Reflect.get(obj, prop, receiver)
              return typeof val === "function" ? val.bind(obj) : val
            }
          })
        },
        lstat: async (
          target: Parameters<typeof actual.lstat>[0],
          opts?: Parameters<typeof actual.lstat>[1]
        ) => {
          const doLstat = () => actual.lstat(target, opts as never)
          return hooks.onLstat ? await hooks.onLstat(String(target), doLstat) : await doLstat()
        },
        link: async (
          src: Parameters<typeof actual.link>[0],
          dst: Parameters<typeof actual.link>[1]
        ) => {
          const doLink = () => actual.link(src, dst)
          return hooks.onLink ? await hooks.onLink(String(src), String(dst), doLink) : await doLink()
        },
        rm: async (
          target: Parameters<typeof actual.rm>[0],
          opts?: Parameters<typeof actual.rm>[1]
        ) => {
          const doRm = () => actual.rm(target, opts)
          return hooks.onRm ? await hooks.onRm(String(target), doRm) : await doRm()
        },
        rename: async (
          src: Parameters<typeof actual.rename>[0],
          dst: Parameters<typeof actual.rename>[1]
        ) => {
          const srcStr = String(src)
          const dstStr = String(dst)
          const doRename = async () => {
            if (conflictsWithOpenHandle(srcStr) || conflictsWithOpenHandle(dstStr)) {
              throw Object.assign(
                new Error(`EPERM: operation not permitted, rename '${srcStr}' -> '${dstStr}'`),
                { code: "EPERM", errno: -4048, syscall: "rename", path: srcStr, dest: dstStr }
              )
            }
            return await actual.rename(src, dst)
          }
          return hooks.onRename ? await hooks.onRename(srcStr, dstStr, doRename) : await doRename()
        }
      }
    })

    try {
      const winAuth = await import("./renderer-file-read-auth")
      const workRoot = makeRoot("cmb-win-work-")
      const grantDir = makeRoot("cmb-win-store-")
      const ws1 = path.join(workRoot, "ws-1")
      const ws2 = path.join(workRoot, "ws-2")
      const ws3 = path.join(workRoot, "ws-3")
      const extraFile = path.join(workRoot, "preview.html")
      mkdirSync(ws1, { recursive: true })
      mkdirSync(ws2, { recursive: true })
      mkdirSync(ws3, { recursive: true })
      writeFileSync(extraFile, "<p>preview</p>", "utf8")

      // 1. Sequential directory & file grant updates succeed under Windows NTFS open-handle rename guard.
      const seqStore = path.join(grantDir, "seq.v2.json")
      const openCountsAtRename: number[] = []
      hooks = {
        onRename: async (_src, _dst, actualRename) => {
          openCountsAtRename.push(openHandles.size)
          return await actualRename()
        }
      }
      expect(await winAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: seqStore })).toMatchObject({ ok: true })
      expect(await winAuth.recordDurableRendererApprovedDirectory(ws2, { grantStorePath: seqStore })).toMatchObject({ ok: true })
      expect(await winAuth.recordDurableRendererApprovedDirectory(ws3, { grantStorePath: seqStore })).toMatchObject({ ok: true })
      expect(await winAuth.recordDurableRendererApprovedFile(extraFile, { grantStorePath: seqStore })).toMatchObject({ ok: true })
      expect(openCountsAtRename.length).toBeGreaterThanOrEqual(3)
      expect(openCountsAtRename.every((count) => count === 0)).toBe(true)
      expect(openHandles.size).toBe(0)
      const seqGrants = await winAuth.getDurableRendererFileGrants({ grantStorePath: seqStore })
      expect(seqGrants.directories.map((d) => d.path)).toEqual([
        realpathSync(ws1),
        realpathSync(ws2),
        realpathSync(ws3)
      ])
      expect(seqGrants.files.map((f) => f.path)).toEqual([realpathSync(extraFile)])

      // 2. Hardlink created before update is embedded in unscrubbedRetiredStoreIdentities in the retiring commit itself
      // and stays protected across 64-entry retiredStoreIdentities wrap-around AND cold module reload.
      const hardlinkStore = path.join(grantDir, "win-hardlink.v2.json")
      const syntheticRetired = Array.from({ length: 64 }, (_, idx) => ({
        device: "1",
        inode: String(800_000 + idx)
      }))
      writeFileSync(
        hardlinkStore,
        JSON.stringify({
          version: 2,
          files: [],
          directories: [],
          retiredStoreIdentities: syntheticRetired
        }),
        "utf8"
      )
      const hardlinkAlias = path.join(grantDir, "win-hardlink-alias.txt")
      linkSync(hardlinkStore, hardlinkAlias)
      const retiredAliasStat = statSync(hardlinkAlias, { bigint: true })
      let renamesForHardlinkUpdate = 0
      hooks = {
        onRename: async (_src, _dst, actualRename) => {
          renamesForHardlinkUpdate++
          return await actualRename()
        }
      }
      expect(
        await winAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: hardlinkStore })
      ).toMatchObject({ ok: true })
      expect(renamesForHardlinkUpdate).toBe(1)
      // Roll retiredStoreIdentities past all 64 slots so cold protection MUST come from unscrubbedRetiredStoreIdentities.
      hooks = {}
      for (let i = 0; i < 64; i++) {
        expect(
          await winAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: hardlinkStore })
        ).toMatchObject({ ok: true })
      }
      const hardlinkPayload = JSON.parse(readFileSync(hardlinkStore, "utf8")) as {
        retiredStoreIdentities: Array<{ device: string; inode: string }>
        unscrubbedRetiredStoreIdentities?: Array<{ device: string; inode: string }>
      }
      expect(hardlinkPayload.retiredStoreIdentities).toHaveLength(64)
      expect(hardlinkPayload.retiredStoreIdentities).not.toContainEqual({
        device: retiredAliasStat.dev.toString(),
        inode: retiredAliasStat.ino.toString()
      })
      expect(hardlinkPayload.unscrubbedRetiredStoreIdentities).toContainEqual({
        device: retiredAliasStat.dev.toString(),
        inode: retiredAliasStat.ino.toString()
      })
      // Cold reload without in-memory caches: alias must still be denied as protected.
      vi.resetModules()
      const coldWinAuth = await import("./renderer-file-read-auth")
      await coldWinAuth
        .readAuthorizedRendererFile({
          senderId: nextSenderId++,
          filePath: hardlinkAlias,
          maxBytes: 1024,
          authorizedRoots: [grantDir],
          grantStorePath: hardlinkStore
        })
        .then(
          () => expect.unreachable("expected retired win32 hardlink alias to stay protected on cold reload"),
          (err) => {
            expect(err).toBeInstanceOf(coldWinAuth.RendererFileAccessDeniedError)
            expect((err as { reason: string }).reason).toBe("protected")
          }
        )

      // 3. NTFS close-time timestamp drift on attempt 0 & retry, same-length post-close tamper, and pre-close handle cleanup.
      const driftStore = path.join(grantDir, "win-drift.v2.json")
      expect(await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: driftStore })).toMatchObject({ ok: true })
      let failFirstRenameWithEbusy = true
      hooks = {
        onHandleClose: ({ path: p, isReadOnly }) => {
          if (!isReadOnly && p.startsWith(`${driftStore}.`) && p.endsWith(".tmp")) {
            const future = new Date(Date.now() + 5_000)
            utimesSync(p, future, future)
          }
        },
        onRename: async (_src, _dst, actualRename) => {
          if (failFirstRenameWithEbusy) {
            failFirstRenameWithEbusy = false
            throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" })
          }
          return await actualRename()
        }
      }
      expect(await coldWinAuth.recordDurableRendererApprovedDirectory(ws2, { grantStorePath: driftStore })).toMatchObject({ ok: true })

      // Same-length post-close tamper on .tmp must be caught by post-close byte verification without clobbering store.
      const beforeSameLenTamper = readFileSync(driftStore, "utf8")
      let mutatedTempOnClose = false
      hooks = {
        onHandleClose: ({ path: p, isReadOnly }) => {
          if (!mutatedTempOnClose && !isReadOnly && p.startsWith(`${driftStore}.`) && p.endsWith(".tmp")) {
            mutatedTempOnClose = true
            const buf = readFileSync(p)
            buf[buf.length - 2] = buf[buf.length - 2] === 0x7d ? 0x20 : 0x7d
            writeFileSync(p, buf)
          }
        }
      }
      const sameLenTamperRes = await coldWinAuth.recordDurableRendererApprovedDirectory(ws3, {
        grantStorePath: driftStore
      })
      expect(sameLenTamperRes.ok).toBe(false)
      expect(readFileSync(driftStore, "utf8")).toBe(beforeSameLenTamper)
      expect(openHandles.size).toBe(0)
      expect(readdirSync(grantDir).some((n) => n.startsWith("win-drift.v2.json.") && n.endsWith(".tmp"))).toBe(false)

      // Pre-close verification throwing must STILL close temp.handle and clean .tmp.
      let injectedPreCloseTempCorrupt = false
      hooks = {
        onLstat: async (target, actualLstat) => {
          if (!injectedPreCloseTempCorrupt && target.startsWith(`${driftStore}.`) && target.endsWith(".tmp")) {
            injectedPreCloseTempCorrupt = true
            writeFileSync(target, "{pre-close-tamper", "utf8")
          }
          return await actualLstat()
        }
      }
      const preCloseFailRes = await coldWinAuth.recordDurableRendererApprovedDirectory(ws3, {
        grantStorePath: driftStore
      })
      expect(preCloseFailRes.ok).toBe(false)
      expect(readFileSync(driftStore, "utf8")).toBe(beforeSameLenTamper)
      expect(openHandles.size).toBe(0)
      expect(readdirSync(grantDir).some((n) => n.startsWith("win-drift.v2.json.") && n.endsWith(".tmp"))).toBe(false)

      // 4. First-attempt close-window tamper on storePath / .tmp, assertBeforeCommit supersession, and no retired-map pollution.
      const closeRaceStore = path.join(grantDir, "win-close-race.v2.json")
      expect(await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: closeRaceStore })).toMatchObject({ ok: true })
      const aliasBeforeFailedRename = path.join(grantDir, "win-close-race-alias.txt")
      linkSync(closeRaceStore, aliasBeforeFailedRename)
      let renameAttemptCount = 0
      let mutateDestOnOldClose = true
      hooks = {
        onHandleClose: ({ path: p }) => {
          if (mutateDestOnOldClose && p === closeRaceStore) {
            mutateDestOnOldClose = false
            writeFileSync(closeRaceStore, "{external-dest-during-close", "utf8")
          }
        },
        onRename: async (_src, _dst, actualRename) => {
          renameAttemptCount++
          return await actualRename()
        }
      }
      const closeDestRaceRes = await coldWinAuth.recordDurableRendererApprovedDirectory(ws2, {
        grantStorePath: closeRaceStore
      })
      expect(closeDestRaceRes.ok).toBe(false)
      expect(renameAttemptCount).toBe(0)
      expect(readFileSync(closeRaceStore, "utf8")).toBe("{external-dest-during-close")

      // Failed rename must NOT pollute/evict retiredGrantStoreIdentities, so fill all 256 slots first.
      vi.resetModules()
      const evictionWinAuth = await import("./renderer-file-read-auth")
      const evictAlias = path.join(workRoot, "evict-oldest-alias.txt")
      writeFileSync(evictAlias, "SECRET_STORE_COPY", "utf8")
      const evictAliasStat = statSync(evictAlias, { bigint: true })
      const fillerStores: string[] = []
      hooks = {}
      for (let batch = 0; batch < 4; batch++) {
        const batchStore = path.join(grantDir, `fill-${batch}.v2.json`)
        const entries = Array.from({ length: 64 }, (_, idx) => {
          if (batch === 0 && idx === 0) {
            return { device: evictAliasStat.dev.toString(), inode: evictAliasStat.ino.toString() }
          }
          return { device: "777", inode: String(batch * 100 + idx) }
        })
        writeFileSync(
          batchStore,
          JSON.stringify({
            version: 2,
            files: [],
            directories: [],
            retiredStoreIdentities: entries
          }),
          "utf8"
        )
        await evictionWinAuth.getDurableRendererFileGrants({ grantStorePath: batchStore })
        fillerStores.push(batchStore)
      }
      // Delete the filler stores so evictAlias stays protected ONLY via in-memory retiredGrantStoreIdentities.
      for (const fillerStore of fillerStores) {
        rmSync(fillerStore, { force: true })
      }

      // assertBeforeCommit throwing on retry after transient EPERM aborts cleanly, cleans .tmp,
      // and leaves the 256-entry retiredGrantStoreIdentities LRU intact (no eviction on failed rename).
      const supersedeStore = path.join(grantDir, "win-supersede.v2.json")
      expect(await evictionWinAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: supersedeStore })).toMatchObject({ ok: true })
      const beforeSupersede = readFileSync(supersedeStore, "utf8")
      let supersedeRenameCount = 0
      hooks = {
        onRename: async (_src, _dst, actualRename) => {
          supersedeRenameCount++
          if (supersedeRenameCount === 1) {
            throw Object.assign(new Error("EPERM: transient lock"), { code: "EPERM" })
          }
          return await actualRename()
        }
      }
      let commitCheckCount = 0
      const supersedeRes = await evictionWinAuth.recordDurableRendererApprovedDirectory(ws2, {
        grantStorePath: supersedeStore,
        assertBeforeCommit: () => {
          commitCheckCount++
          if (commitCheckCount >= 3) {
            throw new Error("导航竞态中断")
          }
        }
      })
      expect(supersedeRes).toEqual({ ok: false, error: "导航竞态中断" })
      expect(supersedeRenameCount).toBe(1)
      expect(readFileSync(supersedeStore, "utf8")).toBe(beforeSupersede)
      expect(readdirSync(grantDir).some((n) => n.startsWith("win-supersede.v2.json.") && n.endsWith(".tmp"))).toBe(false)
      hooks = {}
      await evictionWinAuth
        .readAuthorizedRendererFile({
          senderId: nextSenderId++,
          filePath: evictAlias,
          maxBytes: 1024,
          authorizedRoots: [workRoot],
          grantStorePath: supersedeStore
        })
        .then(
          () => expect.unreachable("expected failed rename not to evict oldest in-memory retired inode"),
          (err) => {
            expect(err).toBeInstanceOf(evictionWinAuth.RendererFileAccessDeniedError)
            expect((err as { reason: string }).reason).toBe("protected")
          }
        )

      // 5. Transient errors across openExistingStoreForUpdate/lstat/rename recover; exhaustion & nonretryable behave accurately.
      const retryStore = path.join(grantDir, "win-retry.v2.json")
      expect(await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: retryStore })).toMatchObject({ ok: true })
      let failUpdateOpenOnce = true
      let failLstatOnce = true
      let failRenameTwice = 2
      hooks = {
        onOpen: async (target, flags, actualOpen) => {
          const isRw = typeof flags === "number" && (flags & 3) !== 0
          if (failUpdateOpenOnce && target === retryStore && isRw) {
            failUpdateOpenOnce = false
            throw Object.assign(new Error("EBUSY: scanner lock on open"), { code: "EBUSY" })
          }
          return await actualOpen()
        },
        onLstat: async (target, actualLstat) => {
          if (failLstatOnce && target === retryStore) {
            failLstatOnce = false
            throw Object.assign(new Error("EACCES: transient metadata lock"), { code: "EACCES" })
          }
          return await actualLstat()
        },
        onRename: async (_src, _dst, actualRename) => {
          if (failRenameTwice > 0) {
            failRenameTwice--
            throw Object.assign(new Error("EPERM: transient rename lock"), { code: "EPERM" })
          }
          return await actualRename()
        }
      }
      expect(await coldWinAuth.recordDurableRendererApprovedDirectory(ws2, { grantStorePath: retryStore })).toMatchObject({ ok: true })

      // Retry exhaustion throws real EPERM (not tampered); ENOSPC fails immediately on attempt 0.
      let epermAttempts = 0
      hooks = {
        onRename: async () => {
          epermAttempts++
          throw Object.assign(new Error("EPERM: persistent AV lock"), { code: "EPERM" })
        }
      }
      const exhaustedRes = await coldWinAuth.recordDurableRendererApprovedDirectory(ws3, {
        grantStorePath: retryStore
      })
      expect(exhaustedRes.ok).toBe(false)
      if (!exhaustedRes.ok) {
        expect(exhaustedRes.error).toContain("EPERM")
      }
      expect(epermAttempts).toBe(6)

      let enospcAttempts = 0
      hooks = {
        onRename: async () => {
          enospcAttempts++
          throw Object.assign(new Error("ENOSPC: no space left"), { code: "ENOSPC" })
        }
      }
      const enospcRes = await coldWinAuth.recordDurableRendererApprovedDirectory(ws3, {
        grantStorePath: retryStore
      })
      expect(enospcRes.ok).toBe(false)
      expect(enospcAttempts).toBe(1)

      // Read-only store (persistent EACCES) fails with non-writable error; dangling symlink is rejected.
      hooks = {
        onOpen: async (target, flags, actualOpen) => {
          const isRw = typeof flags === "number" && (flags & 3) !== 0
          if (target === retryStore && isRw) {
            throw Object.assign(new Error("EACCES: read-only"), { code: "EACCES" })
          }
          return await actualOpen()
        }
      }
      const roWinRes = await coldWinAuth.recordDurableRendererApprovedDirectory(ws3, {
        grantStorePath: retryStore
      })
      expect(roWinRes).toEqual({ ok: false, error: "渲染进程文件授权记录不可写，已拒绝更新" })

      const danglingWinStore = path.join(grantDir, "win-dangling.v2.json")
      const danglingWinTarget = path.join(grantDir, "win-dangling-target.json")
      symlinkSync(danglingWinTarget, danglingWinStore)
      hooks = {}
      expect(await coldWinAuth.getDurableRendererFileGrants({ grantStorePath: danglingWinStore })).toEqual({
        directories: [],
        files: []
      })
      expect(
        await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: danglingWinStore })
      ).toMatchObject({ ok: false })
      expect(existsSync(danglingWinTarget)).toBe(false)

      // 6. First-write (expectedExisting === null) on win32: EEXIST loses to competing creator;
      // ENOTSUP falls back to writeExclusiveFile (O_EXCL) and cleans partial file safely.
      const createRaceStore = path.join(grantDir, "win-create-race.v2.json")
      hooks = {
        onLink: async (_src, dst) => {
          writeFileSync(dst, "{competing-creator", "utf8")
          throw Object.assign(new Error("EEXIST: file exists"), { code: "EEXIST" })
        }
      }
      const createRaceRes = await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, {
        grantStorePath: createRaceStore
      })
      expect(createRaceRes.ok).toBe(false)
      expect(readFileSync(createRaceStore, "utf8")).toBe("{competing-creator")

      const enotsupStore = path.join(grantDir, "win-enotsup.v2.json")
      hooks = {
        onLink: async () => {
          throw Object.assign(new Error("ENOTSUP: hardlinks not supported"), { code: "ENOTSUP" })
        }
      }
      expect(await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: enotsupStore })).toMatchObject({ ok: true })
      expect((await coldWinAuth.getDurableRendererFileGrants({ grantStorePath: enotsupStore })).directories.map((d) => d.path)).toEqual([
        realpathSync(ws1)
      ])

      const partialFailStore = path.join(grantDir, "win-partial-fail.v2.json")
      let failWrite = true
      hooks = {
        onLink: async () => {
          throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" })
        },
        onHandleWrite: async ({ path: p, actualWrite }) => {
          if (failWrite && p === partialFailStore) {
            failWrite = false
            throw Object.assign(new Error("EIO: disk write error"), { code: "EIO" })
          }
          return await actualWrite()
        }
      }
      const partialFailRes = await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, {
        grantStorePath: partialFailStore
      })
      expect(partialFailRes.ok).toBe(false)
      expect(existsSync(partialFailStore)).toBe(false)

      // Partial-write cleanup in writeExclusiveFile must NOT unlink a competing replacement file (different inode),
      // even when the replacement happens during rm() retry backoff.
      let swapBeforeCleanup = true
      hooks = {
        onLink: async () => {
          throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" })
        },
        onHandleWrite: async ({ path: p, actualWrite }) => {
          if (swapBeforeCleanup && p === partialFailStore) {
            swapBeforeCleanup = false
            unlinkSync(partialFailStore)
            writeFileSync(partialFailStore, "{replaced-during-fallback", "utf8")
            throw Object.assign(new Error("EIO: disk write error"), { code: "EIO" })
          }
          return await actualWrite()
        }
      }
      const swappedFallbackRes = await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, {
        grantStorePath: partialFailStore
      })
      expect(swappedFallbackRes.ok).toBe(false)
      expect(readFileSync(partialFailStore, "utf8")).toBe("{replaced-during-fallback")
      rmSync(partialFailStore, { force: true })

      let failWriteBeforeRmRetry = true
      let failRmOnceAndSwap = true
      hooks = {
        onLink: async () => {
          throw Object.assign(new Error("ENOTSUP"), { code: "ENOTSUP" })
        },
        onHandleWrite: async ({ path: p, actualWrite }) => {
          if (failWriteBeforeRmRetry && p === partialFailStore) {
            failWriteBeforeRmRetry = false
            throw Object.assign(new Error("EIO: disk write error"), { code: "EIO" })
          }
          return await actualWrite()
        },
        onRm: async (target, actualRm) => {
          if (failRmOnceAndSwap && target === partialFailStore) {
            failRmOnceAndSwap = false
            unlinkSync(partialFailStore)
            writeFileSync(partialFailStore, "{replaced-during-rm-retry", "utf8")
            throw Object.assign(new Error("EBUSY: rm lock"), { code: "EBUSY" })
          }
          return await actualRm()
        }
      }
      const rmRetrySwapRes = await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, {
        grantStorePath: partialFailStore
      })
      expect(rmRetrySwapRes.ok).toBe(false)
      expect(readFileSync(partialFailStore, "utf8")).toBe("{replaced-during-rm-retry")

      // 7. Reader contention across rename + cold-cache unreadable hydration fail-closed + 2 MiB guard.
      const contendStore = path.join(grantDir, "win-contend.v2.json")
      expect(await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: contendStore })).toMatchObject({ ok: true })
      const heldReader = await import("node:fs/promises").then((fsP) => fsP.open(contendStore, 0))
      let closeTimer: ReturnType<typeof setTimeout> | null = null
      hooks = {}
      try {
        closeTimer = setTimeout(() => {
          void heldReader.close().catch(() => undefined)
        }, 35)
        expect(await coldWinAuth.recordDurableRendererApprovedDirectory(ws2, { grantStorePath: contendStore })).toMatchObject({ ok: true })
      } finally {
        if (closeTimer) clearTimeout(closeTimer)
        await heldReader.close().catch(() => undefined)
      }

      // Cold-cache reader hitting transient EBUSY (and same-inode postLs metadata staleness)
      // retries cleanly: normal allowed files succeed instead of failing closed, while retired aliases stay blocked.
      const coldRetryStore = path.join(grantDir, "win-cold-retry.v2.json")
      const coldRetryNormalFile = path.join(workRoot, "cold-retry-allowed.txt")
      writeFileSync(coldRetryNormalFile, "normal-ok", "utf8")
      hooks = {}
      expect(await coldWinAuth.recordDurableRendererApprovedDirectory(ws1, { grantStorePath: coldRetryStore })).toMatchObject({ ok: true })
      const coldRetryAlias = path.join(grantDir, "win-cold-retry-alias.txt")
      linkSync(coldRetryStore, coldRetryAlias)
      expect(await coldWinAuth.recordDurableRendererApprovedDirectory(ws2, { grantStorePath: coldRetryStore })).toMatchObject({ ok: true })
      vi.resetModules()
      const coldRetryWinAuth = await import("./renderer-file-read-auth")
      let coldBusyOnce = true
      let injectSameInodeStalePostLs = true
      let sawPostLsOnStore = 0
      let coldStoreOpenAttempts = 0
      let coldStoreOpenSuccesses = 0
      hooks = {
        onOpen: async (target, _flags, actualOpen) => {
          if (target === coldRetryStore) {
            coldStoreOpenAttempts++
            if (coldBusyOnce) {
              coldBusyOnce = false
              throw Object.assign(new Error("EBUSY: transient reader contention"), { code: "EBUSY" })
            }
            const opened = await actualOpen()
            coldStoreOpenSuccesses++
            return opened
          }
          return await actualOpen()
        },
        onLstat: async (target, actualLstat) => {
          const st = await actualLstat()
          if (target === coldRetryStore) {
            sawPostLsOnStore++
            // First open fails before postLs; second attempt hits preLs (#2) and postLs (#3).
            if (
              injectSameInodeStalePostLs &&
              sawPostLsOnStore === 3 &&
              "mtimeNs" in st &&
              typeof st.mtimeNs === "bigint"
            ) {
              injectSameInodeStalePostLs = false
              return {
                ...st,
                isFile: () => st.isFile(),
                isSymbolicLink: () => st.isSymbolicLink(),
                mtimeNs: st.mtimeNs + 1_000_000n
              } as typeof st
            }
          }
          return st
        }
      }
      const allowedAfterRetry = await coldRetryWinAuth.readAuthorizedRendererFile({
        senderId: nextSenderId++,
        filePath: coldRetryNormalFile,
        maxBytes: 1024,
        authorizedRoots: [workRoot],
        grantStorePath: coldRetryStore
      })
      expect(allowedAfterRetry.buffer.toString("utf8")).toBe("normal-ok")
      expect(coldBusyOnce).toBe(false)
      expect(injectSameInodeStalePostLs).toBe(false)
      expect(coldStoreOpenAttempts).toBe(4)
      expect(coldStoreOpenSuccesses).toBe(3)
      hooks = {}
      await coldRetryWinAuth
        .readAuthorizedRendererFile({
          senderId: nextSenderId++,
          filePath: coldRetryAlias,
          maxBytes: 1024,
          authorizedRoots: [grantDir],
          grantStorePath: coldRetryStore
        })
        .then(
          () => expect.unreachable("expected cold-cache retry hydration to keep retired alias protected"),
          (err) => {
            expect(err).toBeInstanceOf(coldRetryWinAuth.RendererFileAccessDeniedError)
            expect((err as { reason: string }).reason).toBe("protected")
          }
        )

      // Cold-cache reader with persistently unreadable v2 store must fail closed (protected).
      vi.resetModules()
      const unreadableWinAuth = await import("./renderer-file-read-auth")
      const lockedStore = path.join(grantDir, "win-locked.v2.json")
      const lockedCandidate = path.join(workRoot, "normal.txt")
      writeFileSync(lockedCandidate, "ok", "utf8")
      writeFileSync(lockedStore, JSON.stringify({ version: 2, files: [], directories: [] }), "utf8")
      hooks = {
        onOpen: async (target, _flags, actualOpen) => {
          if (target === lockedStore) {
            throw Object.assign(new Error("EACCES: locked store"), { code: "EACCES" })
          }
          return await actualOpen()
        }
      }
      await unreadableWinAuth
        .readAuthorizedRendererFile({
          senderId: nextSenderId++,
          filePath: lockedCandidate,
          maxBytes: 1024,
          authorizedRoots: [workRoot],
          grantStorePath: lockedStore
        })
        .then(
          () => expect.unreachable("expected unreadable v2 store to fail closed"),
          (err) => {
            expect(err).toBeInstanceOf(unreadableWinAuth.RendererFileAccessDeniedError)
            expect((err as { reason: string }).reason).toBe("protected")
          }
        )

      // 2 MiB guard: pretty overflow falls back to compact JSON; compact overflow fails closed without clobbering.
      const capDir = makeRoot("cmb-win-cap-")
      const compactStore = path.join(capDir, "compact.v2.json")
      const compactUnscrubbed = Array.from({ length: 38_000 }, (_, idx) => ({
        device: "1",
        inode: String(1_000_000 + idx)
      }))
      const baseCompactObj = {
        version: 2,
        files: [],
        directories: [],
        unscrubbedRetiredStoreIdentities: compactUnscrubbed
      }
      const prettyBytes = Buffer.byteLength(`${JSON.stringify(baseCompactObj, null, 2)}\n`, "utf8")
      const compactBytes = Buffer.byteLength(`${JSON.stringify(baseCompactObj)}\n`, "utf8")
      expect(prettyBytes).toBeGreaterThan(2 * 1024 * 1024)
      expect(compactBytes).toBeLessThanOrEqual(2 * 1024 * 1024)
      hooks = {}
      writeFileSync(compactStore, JSON.stringify(baseCompactObj), "utf8")
      const newWs = path.join(capDir, "new-ws")
      mkdirSync(newWs, { recursive: true })
      const compactRes = await unreadableWinAuth.recordDurableRendererApprovedDirectory(newWs, {
        grantStorePath: compactStore
      })
      expect(compactRes.ok).toBe(true)
      const storedText = readFileSync(compactStore, "utf8")
      expect(Buffer.byteLength(storedText, "utf8")).toBeLessThanOrEqual(2 * 1024 * 1024)
      expect(storedText).not.toContain("\n  ")
      expect(
        (await unreadableWinAuth.getDurableRendererFileGrants({ grantStorePath: compactStore })).directories.some(
          (d) => d.path === realpathSync(newWs)
        )
      ).toBe(true)

      const overflowStore = path.join(capDir, "overflow.v2.json")
      const hugeRetired = Array.from({ length: 44_000 }, (_, idx) => ({
        device: "9999999999",
        inode: String(1_000_000_000_000 + idx)
      }))
      const nearLimitPayload = {
        version: 2,
        files: [],
        directories: [],
        unscrubbedRetiredStoreIdentities: hugeRetired
      }
      // Trim close to 2 MiB minus 50 bytes so inspect succeeds, then adding a directory + retired entry overflows 2 MiB.
      while (Buffer.byteLength(`${JSON.stringify(nearLimitPayload)}\n`, "utf8") > 2 * 1024 * 1024 - 10) {
        const diff = Buffer.byteLength(`${JSON.stringify(nearLimitPayload)}\n`, "utf8") - (2 * 1024 * 1024 - 20)
        nearLimitPayload.unscrubbedRetiredStoreIdentities.length -= diff > 5000 ? 100 : 1
      }
      const overflowRaw = `${JSON.stringify(nearLimitPayload)}\n`
      expect(Buffer.byteLength(overflowRaw, "utf8")).toBeLessThan(2 * 1024 * 1024)
      writeFileSync(overflowStore, overflowRaw, "utf8")
      const overflowWs = path.join(capDir, "overflow-ws")
      mkdirSync(overflowWs, { recursive: true })
      const overflowRes = await unreadableWinAuth.recordDurableRendererApprovedDirectory(overflowWs, {
        grantStorePath: overflowStore
      })
      expect(overflowRes).toEqual({
        ok: false,
        error: "渲染进程文件授权记录体积超出限制，已拒绝更新"
      })
      expect(readFileSync(overflowStore, "utf8")).toBe(overflowRaw)
      expect(readdirSync(capDir).some((n) => n.startsWith("overflow.v2.json.") && n.endsWith(".tmp"))).toBe(false)
    } finally {
      hooks = {}
      openHandles.clear()
      if (originalPlatformDescriptor) {
        Object.defineProperty(process, "platform", originalPlatformDescriptor)
      }
      if (originalHomeEnv === undefined) {
        delete process.env.CMB_COWORK_AGENT_HOME
      } else {
        process.env.CMB_COWORK_AGENT_HOME = originalHomeEnv
      }
      vi.doUnmock("node:fs/promises")
      vi.resetModules()
    }
  })
})
