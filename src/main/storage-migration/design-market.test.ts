import { randomUUID } from "node:crypto"
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, it } from "vitest"
import { DesignMarketLocalStore } from "../services/design/market-local-store"
import { migrateDesignMarketFile } from "./design-market"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

let temp: string
beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-market-relocation-")))
})
afterEach(async () => {
  await rm(temp, { recursive: true, force: true })
})

async function put(path: string, bytes: string) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, bytes)
}

it("opens installed market assets on the published volume after retiring the old root", async () => {
  const source = join(temp, "source"),
    staged = join(temp, "stage"),
    target = join(temp, "target")
  const market = "design-market-local"
  const system = "mkt_sys_example_v1",
    template = "mkt_tpl_example_v1"
  const systemDir = join(market, "systems", system + "-" + randomUUID())
  const templateDir = join(market, "templates", template + "-" + randomUUID())
  const markdown = join(systemDir, "DESIGN.md"),
    files = join(templateDir, "files")
  const systemEntry = { localId: system, markdownPath: join(source, markdown), description: source }
  const templateEntry = {
    localId: template,
    rootDir: join(source, files),
    defaultEntryPath: "index.html"
  }
  const pending = join(market, "systems", system + "-" + randomUUID())
  await put(join(source, markdown), "system contents")
  await put(join(source, files, "index.html"), "template contents")
  await put(join(source, systemDir, "meta.json"), JSON.stringify(systemEntry))
  await put(join(source, templateDir, "manifest.json"), JSON.stringify(templateEntry))
  await put(join(source, pending, "old"), "pending cleanup")
  const index = join(market, "index.json")
  const original = JSON.stringify({
    version: 1,
    systems: { [system]: systemEntry },
    templates: { [template]: templateEntry },
    pendingCleanupDirs: [{ kind: "system", localId: system, dir: join(source, pending) }]
  })
  await put(join(source, index), original)
  const db = new DatabaseSync(join(source, "cmbcoworkagent.sqlite"))
  db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
  db.close()
  const tree = await scanStorageTree(source)
  await cp(source, staged, { recursive: true })
  await validateDataFiles(source, staged, target, tree)
  expect(await readFile(join(source, index), "utf8")).toBe(original)
  await rename(staged, target)
  await rename(source, source + "-offline")
  const readJson = async (name: string) => JSON.parse(await readFile(join(target, name), "utf8"))
  const result = await readJson(index)
  expect(result.pendingCleanupDirs[0].dir).toBe(join(target, pending))
  expect(await readJson(join(systemDir, "meta.json"))).toEqual(result.systems[system])
  expect(await readJson(join(templateDir, "manifest.json"))).toEqual(result.templates[template])
  expect(result.systems[system].description).toBe(source)
  const reopened = new DesignMarketLocalStore(join(target, market))
  expect(await readFile(result.systems[system].markdownPath, "utf8")).toBe("system contents")
  const installed = reopened.getTemplateEntryByLocalId(template)!
  expect(await readFile(join(installed.rootDir, installed.defaultEntryPath), "utf8")).toBe(
    "template contents"
  )
  expect((await readJson(index)).pendingCleanupDirs).toBeUndefined()
  expect(await readFile(join(source + "-offline", pending, "old"), "utf8")).toBe("pending cleanup")
})

it("preserves external locations, opaque fields and user content inside installed templates", async () => {
  const source = join(temp, "source"),
    target = join(temp, "target")
  const name = join("design-market-local", "index.json")
  const external = join(
    source + "-external",
    "design-market-local",
    "systems",
    "mkt_sys_example_v1"
  )
  await put(join(external, "keep.txt"), "external")
  const raw = JSON.stringify({
    version: 1,
    systems: {
      external: { markdownPath: join(source + "-external", "systems", "abc", "DESIGN.md") }
    },
    templates: {},
    pendingCleanupDirs: [{ kind: "system", localId: "mkt_sys_example_v1", dir: external }],
    opaquePath: source
  })
  for (const file of [
    name,
    join("design-market-local", "templates", "abc", "files", "manifest.json")
  ]) {
    await put(join(target, file), raw)
    await migrateDesignMarketFile(target, file, source, target)
    expect(await readFile(join(target, file), "utf8")).toBe(raw)
  }
  new DesignMarketLocalStore(join(target, "design-market-local"))
  expect(await readFile(join(external, "keep.txt"), "utf8")).toBe("external")
})

it("leaves an unsupported future index intact when its install would need relocation", async () => {
  const source = join(temp, "source"),
    target = join(temp, "target")
  const file = join("design-market-local", "index.json")
  const markdownPath = join(
    source,
    "design-market-local",
    "systems",
    "mkt_sys_example_v1",
    "DESIGN.md"
  )
  const original = JSON.stringify({ version: 2, systems: { example: { markdownPath } } })
  await put(join(target, file), original)
  await expect(migrateDesignMarketFile(target, file, source, target)).rejects.toThrow("索引版本")
  expect(await readFile(join(target, file), "utf8")).toBe(original)
})
