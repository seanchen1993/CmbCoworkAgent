import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { prepareBotBrowserDirectory } from "./browser-profile-directory"

let root: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "bot-browser-migration-"))
})
afterEach(() => rm(root, { recursive: true, force: true }))

it("imports site data once, including pending cookie writes, without importing caches or linked files", async () => {
  const legacy = join(root, "legacy")
  const data = join(root, "application")
  const storage = join(legacy, "Local Storage")
  await mkdir(storage, { recursive: true })
  await writeFile(join(legacy, "Cookies"), "old cookie")
  await writeFile(join(legacy, "Cookies-wal"), "pending")
  await mkdir(join(legacy, "Network"))
  await writeFile(join(legacy, "Network", "Cookies"), "network cookie")
  await writeFile(join(storage, "site-data"), "remembered")
  await writeFile(join(storage, "LOCK"), "lock")
  await writeFile(join(legacy, "Cache"), "cache")
  await symlink(join(legacy, "Cache"), join(storage, "outside"))
  const [first, second] = await Promise.all([
    prepareBotBrowserDirectory(legacy, data),
    prepareBotBrowserDirectory(legacy, data)
  ])
  expect(first).toBe(second)
  expect(await readdir(first)).toEqual(
    expect.arrayContaining(["Cookies", "Cookies-wal", "Local Storage"])
  )
  expect(await readdir(first)).not.toContain("Cache")
  expect(await readdir(join(first, "Local Storage"))).toEqual(["site-data"])
  expect(await readFile(join(first, "Cookies"), "utf8")).toBe("old cookie")
  expect(await readFile(join(first, "Network", "Cookies"), "utf8")).toBe("network cookie")
  await writeFile(join(first, "Cookies"), "new cookie")
  expect(await prepareBotBrowserDirectory(legacy, data)).toBe(first)
  expect(await readFile(join(first, "Cookies"), "utf8")).toBe("new cookie")
  expect(await readFile(join(legacy, "Cookies"), "utf8")).toBe("old cookie")
})

it("uses profiles already inside the application's storage directly", async () => {
  const data = join(root, "application")
  await mkdir(data)
  const alias = join(root, "alias")
  await symlink(data, alias, "junction")
  const existing = join(data, "profiles", "bot")
  const profile = await prepareBotBrowserDirectory(join(alias, "profiles", "bot"), data)
  await writeFile(join(profile, "Cookies"), "direct")
  expect(await readFile(join(existing, "Cookies"), "utf8")).toBe("direct")
  expect(await readdir(data)).toEqual(["profiles"])
})
