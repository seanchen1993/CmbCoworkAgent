import { EventEmitter } from "node:events"
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { MARKET_CONTENT_MARKER } from "./market-content"
import {
  commitRendererPickerGrant,
  doesPickedPathCoverTarget,
  getWindowsUncShare,
  preparePickedDirectoryGrant,
  preparePickedFileGrant,
  readAuthorizedRendererFile,
  revokeRendererPickerGrants
} from "./renderer-file-read-auth"

describe("renderer file read authorization", () => {
  let root: string
  let dataRoot: string
  const senderId = 42
  const sender = Object.assign(new EventEmitter(), { id: senderId })
  const grant = (prepared: Parameters<typeof commitRendererPickerGrant>[1]) =>
    commitRendererPickerGrant(
      sender as unknown as Parameters<typeof commitRendererPickerGrant>[0],
      prepared
    )

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "renderer-file-read-"))
    dataRoot = path.join(root, "data")
    mkdirSync(dataRoot)
    vi.stubEnv("CMB_COWORK_AGENT_HOME", dataRoot)
  })

  afterEach(() => {
    revokeRendererPickerGrants(senderId)
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  function read(
    filePath: string,
    scopes?: Partial<Parameters<typeof readAuthorizedRendererFile>[0]>
  ) {
    return readAuthorizedRendererFile({
      senderId,
      filePath,
      maxBytes: 1024,
      authorizedRoots: [],
      ...scopes
    })
  }

  it("uses the canonical workspace without probing unrelated configured roots", async () => {
    const workspace = path.join(root, "workspace")
    const alias = path.join(root, "alias")
    mkdirSync(path.join(workspace, "project"), { recursive: true })
    symlinkSync(workspace, alias, "junction")
    const boundPath = path.join(alias, "project")
    const external = path.join(root, "outside.html")
    const file = path.join(workspace, "project", "preview.html")
    writeFileSync(file, "preview")
    writeFileSync(external, "external")
    const configuredRoots = [
      { path: "\\\\offline\\share\\project", canonicalPath: "\\\\offline\\share\\project" },
      { path: boundPath, canonicalPath: realpathSync(boundPath) }
    ]
    await expect(read(file, { configuredRoots, senderId: 99 })).resolves.toMatchObject({
      buffer: Buffer.from("preview")
    })
    await expect(
      read(path.join(boundPath, "preview.html"), { configuredRoots })
    ).resolves.toMatchObject({ buffer: Buffer.from("preview") })
    await expect(read(external, { configuredRoots })).rejects.toMatchObject({
      reason: "access-denied"
    })
    const replacement = path.join(root, "replacement")
    mkdirSync(replacement)
    rmSync(alias)
    symlinkSync(replacement, alias, "junction")
    await expect(read(file, { configuredRoots })).rejects.toMatchObject({ reason: "access-denied" })
  })

  it("normalizes standard and extended UNC share spellings", () => {
    expect(getWindowsUncShare(String.raw`\\Server\Share\dir`)).toBe("server/share")
    expect(getWindowsUncShare(String.raw`\\?\UNC\SERVER\share\dir`)).toBe("server/share")
    expect(getWindowsUncShare("//server/other/file")).toBe("server/other")
    expect(getWindowsUncShare(String.raw`\\.\physicaldrive0`)).toBeNull()
    expect(getWindowsUncShare(String.raw`C:\local\file`)).toBeNull()
  })

  it("pins a picker file to the sender and filename, allowing an atomic save in that slot", async () => {
    const workspace = path.join(root, "outside")
    mkdirSync(workspace)
    const file = path.join(workspace, "notes.txt")
    const sibling = path.join(workspace, "sibling.txt")
    writeFileSync(file, "before")
    writeFileSync(sibling, "after")
    const prepared = await preparePickedFileGrant(file)
    expect(await doesPickedPathCoverTarget(prepared, sibling)).toBe(false)
    expect(await doesPickedPathCoverTarget(prepared, file)).toBe(true)
    await expect(read(file)).rejects.toMatchObject({ reason: "access-denied" })
    grant(prepared)
    await expect(read(file, { senderId: 99 })).rejects.toMatchObject({ reason: "access-denied" })
    renameSync(sibling, file)
    await expect(read(file)).resolves.toMatchObject({ buffer: Buffer.from("after") })
    renameSync(workspace, path.join(root, "old"))
    mkdirSync(workspace)
    writeFileSync(file, "replacement directory")
    await expect(read(file)).rejects.toMatchObject({ reason: "access-denied" })
  })

  it("authorizes a selected knowledge folder without exposing adjacent directories", async () => {
    const knowledgeRoot = path.join(dataRoot, "knowledge")
    const repository = path.join(knowledgeRoot, "shared", "read")
    const selected = path.join(repository, "guides")
    const privateFolder = path.join(dataRoot, "knowledge-private", "guides")
    const external = path.join(root, "external")
    for (const directory of [selected, privateFolder, external]) {
      mkdirSync(directory, { recursive: true })
    }
    const guide = path.join(selected, "guide.md")
    const sibling = path.join(repository, "notes.md")
    const env = path.join(selected, ".env")
    const settings = path.join(dataRoot, "settings.json")
    const retired = path.join(dataRoot, "renderer-file-grants.v2.json")
    const privateFile = path.join(privateFolder, "private.md")
    for (const file of [
      guide,
      sibling,
      env,
      settings,
      retired,
      privateFile,
      path.join(external, "external.md")
    ]) {
      writeFileSync(file, file === guide ? "guide" : "private")
    }
    const privateEscape = path.join(selected, "private-escape")
    const externalEscape = path.join(selected, "external-escape")
    symlinkSync(privateFolder, privateEscape, "junction")
    symlinkSync(external, externalEscape, "junction")
    mkdirSync(path.join(external, "subdir"))
    mkdirSync(path.join(privateFolder, "subdir"))

    for (const directory of [
      dataRoot,
      knowledgeRoot,
      privateFolder,
      path.join(privateEscape, "subdir"),
      path.join(externalEscape, "subdir")
    ]) {
      await expect(preparePickedDirectoryGrant(directory)).rejects.toThrow()
    }
    await expect(preparePickedDirectoryGrant(repository)).resolves.toMatchObject({
      path: realpathSync(repository)
    })
    const prepared = await preparePickedDirectoryGrant(selected)
    expect(prepared.path).toBe(realpathSync(selected))
    expect(await doesPickedPathCoverTarget(prepared, guide)).toBe(true)
    expect(await doesPickedPathCoverTarget(prepared, sibling)).toBe(false)
    await expect(read(guide)).rejects.toMatchObject({ reason: "access-denied" })

    const configuredRoots = [selected, external].map((directory) => ({
      path: directory,
      canonicalPath: realpathSync(directory)
    }))
    grant(prepared)
    for (const scopes of [{ senderId: 99, configuredRoots }, {}]) {
      await expect(read(guide, scopes)).resolves.toMatchObject({ buffer: Buffer.from("guide") })
      await expect(read(sibling, scopes)).rejects.toMatchObject({ reason: "access-denied" })
      for (const blocked of [
        env,
        settings,
        retired,
        privateFile,
        path.join(privateEscape, "private.md"),
        path.join(externalEscape, "external.md")
      ]) {
        await expect(read(blocked, scopes)).rejects.toMatchObject({ reason: "protected" })
      }
    }
    expect(readFileSync(retired, "utf8")).toBe("private")
  })

  it("revokes session grants at document and renderer lifecycle boundaries", async () => {
    const file = path.join(root, "notes.txt")
    writeFileSync(file, "note")
    const prepared = await preparePickedFileGrant(file)
    grant(prepared)
    sender.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false })
    sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true })
    await expect(read(file)).resolves.toMatchObject({ buffer: Buffer.from("note") })
    for (const event of [
      "did-start-navigation",
      "did-navigate",
      "render-process-gone",
      "destroyed"
    ]) {
      grant(prepared)
      sender.emit(event, { isMainFrame: true, isSameDocument: false })
      await expect(read(file)).rejects.toMatchObject({ reason: "access-denied" })
    }
  })

  it("allows a requirements child created after picking and rejects a replaced parent or redirected child", async () => {
    const workspace = path.join(root, "picked")
    mkdirSync(workspace)
    const requirements = path.join(workspace, "requirements")
    const prepared = await preparePickedDirectoryGrant(workspace, { subpath: "requirements" })
    grant(prepared)
    mkdirSync(requirements)
    const file = path.join(requirements, "prd.md")
    const sibling = path.join(workspace, "other.md")
    writeFileSync(file, "requirements")
    writeFileSync(sibling, "outside")
    await expect(read(file)).resolves.toMatchObject({ buffer: Buffer.from("requirements") })
    await expect(read(sibling)).rejects.toMatchObject({ reason: "access-denied" })
    renameSync(requirements, path.join(root, "redirect"))
    symlinkSync(path.join(root, "redirect"), requirements, "junction")
    await expect(read(file)).rejects.toMatchObject({ reason: "access-denied" })
    await expect(
      preparePickedDirectoryGrant(workspace, { subpath: "requirements" })
    ).rejects.toThrow()
    renameSync(workspace, path.join(root, "previous"))
    mkdirSync(requirements, { recursive: true })
    writeFileSync(file, "replacement")
    await expect(read(file)).rejects.toMatchObject({ reason: "access-denied" })
  })

  it("keeps app-managed files readable and rejects protected paths and escaping symlinks", async () => {
    const managed = path.join(dataRoot, "requirements")
    mkdirSync(managed)
    const scopes = { authorizedRoots: [managed] }
    const allowed = path.join(managed, "preview.html")
    const privateFile = path.join(dataRoot, "settings.json")
    const secret = path.join(managed, ".env")
    const market = path.join(managed, "market")
    mkdirSync(market)
    writeFileSync(path.join(market, MARKET_CONTENT_MARKER), "")
    writeFileSync(path.join(market, "protected.md"), "secret")
    writeFileSync(allowed, "preview")
    writeFileSync(privateFile, "private")
    writeFileSync(secret, "secret")
    const alias = path.join(managed, "escape.html")
    symlinkSync(privateFile, alias, "file")
    await expect(read(allowed, scopes)).resolves.toMatchObject({ buffer: Buffer.from("preview") })
    await expect(read(allowed, { ...scopes, maxBytes: 1 })).rejects.toThrow(/too large/)
    for (const blocked of [privateFile, alias, secret, path.join(market, "protected.md")]) {
      await expect(read(blocked, scopes)).rejects.toMatchObject({ reason: "protected" })
    }
    await expect(preparePickedFileGrant(alias)).rejects.toThrow()
    for (const blocked of [homedir(), path.parse(root).root, dataRoot, managed, root]) {
      await expect(preparePickedDirectoryGrant(blocked)).rejects.toThrow()
    }
  })

  it("keeps both retired stores and temporary siblings out of authorization", async () => {
    const external = path.join(root, "outside.html")
    writeFileSync(external, "external")
    grant(await preparePickedFileGrant(external))
    await expect(read(external)).resolves.toMatchObject({ buffer: Buffer.from("external") })
    expect(readdirSync(dataRoot)).toEqual([])
    const residues = [
      "renderer-file-grants.v2.json",
      "renderer-file-grants.json",
      "renderer-file-grants.v2.json.old.tmp"
    ]
    const unusable = '{"version":2,"directories":[{"device":"-123","inode":"9"}]}'
    for (const name of residues) writeFileSync(path.join(dataRoot, name), unusable)
    grant(await preparePickedFileGrant(external))
    await expect(read(external)).resolves.toMatchObject({ buffer: Buffer.from("external") })
    for (const name of residues) {
      await expect(read(path.join(dataRoot, name))).rejects.toMatchObject({ reason: "protected" })
      expect(readFileSync(path.join(dataRoot, name), "utf8")).toBe(unusable)
    }
    expect(readdirSync(dataRoot).sort()).toEqual(residues.sort())
  })
})
