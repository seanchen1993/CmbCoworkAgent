import { execFileSync } from "node:child_process"
import { link, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { buildHookWrapper } from "../services/git-hook-wrapper"
import {
  hasPreservedWindowsHooks,
  helperName,
  upgradeRegisteredWindowsHooks
} from "./windows-git-hooks"

let temp: string

afterEach(async () => {
  if (temp) await rm(temp, { force: true, recursive: true })
})

it("upgrades a CRLF wrapper while preserving shared hooks, linked files and absent entries", async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-mixed-hooks-")))
  const source = join(temp, "source")
  const control = join(temp, "control")
  const repo = join(temp, "repo")
  const shared = join(temp, "shared")
  const registry = join(source, "git-hooks")
  await mkdir(registry, { recursive: true })
  await mkdir(shared)
  execFileSync("git", ["init", "--quiet", repo])
  execFileSync("git", ["-C", repo, "config", "core.hooksPath", shared])
  await writeFile(join(registry, "repos.json"), JSON.stringify([{ gitRoot: repo, enabled: true }]))
  const hooks = join(repo, ".git", "hooks")
  const old = join(registry, helperName)
  const fixed = join(control, helperName)
  const pre = join(hooks, "pre-commit")
  const delegate = pre + ".cmbdevclaw-user"
  const external = join(shared, "pre-push")
  const linked = join(hooks, "post-commit")
  const original = join(temp, "original")
  const custom = Buffer.from([35, 33, 47, 98, 105, 110, 47, 115, 104, 10, 35, 255, 10])
  const crlf = buildHookWrapper("pre-commit", pre, old).replaceAll("\n", "\r\n")
  const externalText = buildHookWrapper("pre-push", external, old)
  await writeFile(pre, crlf)
  const userText = '#!/bin/sh\nnode "' + old + '" "$@"\n'
  await writeFile(delegate, userText)
  await writeFile(external, externalText)
  await writeFile(original, custom)
  await link(original, linked)

  for (let attempt = 0; attempt < 2; attempt++) {
    const preserved = await upgradeRegisteredWindowsHooks(source, control, "dataset", [])
    expect(preserved.sort()).toEqual([linked, external, delegate].sort())
    expect(await hasPreservedWindowsHooks(control, "dataset", repo, shared)).toBe(true)
    expect(await hasPreservedWindowsHooks(control, "other-dataset", repo, shared)).toBe(false)
    expect(await hasPreservedWindowsHooks(control, "dataset", join(temp, "new-repo"), shared))
      .toBe(true)
    expect(await hasPreservedWindowsHooks(control, "dataset", repo, hooks)).toBe(true)
    expect(await hasPreservedWindowsHooks(control, "dataset", repo, join(temp, "other-hooks")))
      .toBe(false)
    expect(await readFile(delegate, "utf8")).toBe(userText)
    expect(await readFile(pre, "utf8")).toBe(
      buildHookWrapper("pre-commit", pre, fixed).replaceAll("\n", "\r\n")
    )
    expect(await readFile(linked)).toEqual(custom)
    expect(await readFile(original)).toEqual(custom)
    expect(await readFile(external, "utf8")).toBe(externalText)
    await expect(readFile(join(hooks, "pre-push"))).rejects.toHaveProperty("code", "ENOENT")
  }
})
