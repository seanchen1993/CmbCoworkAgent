import { afterEach, describe, expect, it } from "vitest"
import { EventEmitter } from "node:events"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import {
  authorizeRendererPickedFile,
  getDurableRendererFileGrants,
  readAuthorizedRendererFile,
  recordDurableRendererApprovedDirectory,
  recordDurableRendererApprovedFile,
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

  it("allows reading a regular file inside an authorized root", async () => {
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

  it("binds picked files to the sender and revokes on navigation or destruction", async () => {
    const dir = makeRoot("cmb-picked-")
    const codeFile = path.join(dir, "main.ts")
    writeFileSync(codeFile, "export const x = 1", "utf8")

    const senderA = new MockWebContents(nextSenderId++)
    const senderB = new MockWebContents(nextSenderId++)
    authorizeRendererPickedFile(senderA, codeFile)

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

    authorizeRendererPickedFile(senderA, codeFile)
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

  it("blocks protected files inside an authorized root and enforces byte caps", async () => {
    const root = makeRoot("cmb-protected-")
    const envPath = path.join(root, ".env")
    const largePath = path.join(root, "large.txt")
    writeFileSync(envPath, "API_KEY=secret", "utf8")
    writeFileSync(largePath, "x".repeat(256), "utf8")

    const senderId = nextSenderId++
    await expect(
      readAuthorizedRendererFile({
        senderId,
        filePath: envPath,
        maxBytes: 1024,
        authorizedRoots: [root]
      })
    ).rejects.toThrow(/protected/)

    await expect(
      readAuthorizedRendererFile({
        senderId,
        filePath: largePath,
        maxBytes: 100,
        authorizedRoots: [root]
      })
    ).rejects.toThrow(/too large/i)
  })

  it("persists durable file grants across senders and keeps sibling files denied", async () => {
    const grantDir = makeRoot("cmb-grant-store-")
    const grantStorePath = path.join(grantDir, "renderer-file-grants.json")
    const externalDir = makeRoot("cmb-imported-html-")
    const pickedHtml = path.join(externalDir, "prototype.html")
    const siblingSecret = path.join(externalDir, "sibling-secret.txt")
    writeFileSync(pickedHtml, "<!doctype html><title>Imported</title>", "utf8")
    writeFileSync(siblingSecret, "DO_NOT_READ", "utf8")

    expect(await recordDurableRendererApprovedFile(pickedHtml, { grantStorePath })).toBe(true)

    const persisted = await getDurableRendererFileGrants({ grantStorePath })
    expect(persisted.files).toEqual([path.resolve(pickedHtml)])
    expect(persisted.roots).toEqual([])

    const restartedSenderId = nextSenderId++
    const result = await readAuthorizedRendererFile({
      senderId: restartedSenderId,
      filePath: pickedHtml,
      maxBytes: 1024,
      authorizedRoots: persisted.roots,
      authorizedFiles: persisted.files,
      grantStorePath
    })
    expect(result.buffer.toString("utf8")).toContain("<title>Imported</title>")

    await expect(
      readAuthorizedRendererFile({
        senderId: restartedSenderId,
        filePath: siblingSecret,
        maxBytes: 1024,
        authorizedRoots: persisted.roots,
        authorizedFiles: persisted.files,
        grantStorePath
      })
    ).rejects.toThrow(/Access denied/)
  })

  it("persists durable directory grants (including future subdirs) and blocks escaping symlinks", async () => {
    const grantDir = makeRoot("cmb-grant-store-")
    const grantStorePath = path.join(grantDir, "renderer-file-grants.json")
    const pickedWorkspace = makeRoot("cmb-workspace-")
    const futureRequirementsDir = path.join(pickedWorkspace, "requirements")
    const outsideDir = makeRoot("cmb-outside-")
    const outsideSecret = path.join(outsideDir, "secret.md")
    writeFileSync(outsideSecret, "OUTSIDE_SECRET", "utf8")

    expect(
      await recordDurableRendererApprovedDirectory(futureRequirementsDir, { grantStorePath })
    ).toBe(true)

    mkdirSync(path.join(futureRequirementsDir, "req-1"), { recursive: true })
    const prdFile = path.join(futureRequirementsDir, "req-1", "prd.md")
    const escapedLink = path.join(futureRequirementsDir, "req-1", "escape.md")
    writeFileSync(prdFile, "# PRD Content", "utf8")
    symlinkSync(outsideSecret, escapedLink)

    const persisted = await getDurableRendererFileGrants({ grantStorePath })
    expect(persisted.roots).toEqual([path.resolve(futureRequirementsDir)])

    const senderId = nextSenderId++
    const allowed = await readAuthorizedRendererFile({
      senderId,
      filePath: prdFile,
      maxBytes: 1024,
      authorizedRoots: persisted.roots,
      authorizedFiles: persisted.files,
      grantStorePath
    })
    expect(allowed.buffer.toString("utf8")).toBe("# PRD Content")

    await expect(
      readAuthorizedRendererFile({
        senderId,
        filePath: escapedLink,
        maxBytes: 1024,
        authorizedRoots: persisted.roots,
        authorizedFiles: persisted.files,
        grantStorePath
      })
    ).rejects.toThrow(/Access denied/)
  })

  it("rejects recording or reading protected roots, files, and the grant store itself", async () => {
    const grantDir = makeRoot("cmb-grant-store-")
    const grantStorePath = path.join(grantDir, "renderer-file-grants.json")
    const workDir = makeRoot("cmb-work-")
    const envFile = path.join(workDir, ".env")
    writeFileSync(envFile, "SECRET=1", "utf8")

    expect(await recordDurableRendererApprovedFile(envFile, { grantStorePath })).toBe(false)
    expect(await recordDurableRendererApprovedFile(grantStorePath, { grantStorePath })).toBe(false)
    expect(await recordDurableRendererApprovedDirectory(path.parse(workDir).root, { grantStorePath })).toBe(false)
    expect(await recordDurableRendererApprovedDirectory(homedir(), { grantStorePath })).toBe(false)

    writeFileSync(
      grantStorePath,
      JSON.stringify({
        version: 1,
        files: [envFile, grantStorePath],
        directories: [path.parse(workDir).root, homedir()]
      }),
      "utf8"
    )
    const filtered = await getDurableRendererFileGrants({ grantStorePath })
    expect(filtered).toEqual({ roots: [], files: [] })

    writeFileSync(grantStorePath, "{invalid-json", "utf8")
    expect(await getDurableRendererFileGrants({ grantStorePath })).toEqual({ roots: [], files: [] })

    await expect(
      readAuthorizedRendererFile({
        senderId: nextSenderId++,
        filePath: grantStorePath,
        maxBytes: 1024,
        authorizedRoots: [grantDir],
        authorizedFiles: [grantStorePath],
        grantStorePath
      })
    ).rejects.toThrow(/protected/)
  })
})
