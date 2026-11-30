import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it, vi } from "vitest"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"
import { registerRequirementHandlers } from "../ipc/requirements"

import {
  relocateRequirementPath,
  type RequirementStorageMove
} from "../../shared/requirement-storage-path"

const app = vi.hoisted(() => ({ root: "", moves: [] as RequirementStorageMove[] }))
vi.mock("./requirement-paths", () => ({
  relocateStoredRequirementPath: (path: string, id: string) =>
    relocateRequirementPath(path, id, app.moves)
}))
vi.mock("../storage", () => ({ getOpenworkDir: () => app.root }))
vi.mock("electron", () => ({ dialog: {}, shell: {} }))

it.each(["current", "legacy", "both"])(
  "reads managed requirement files after relocating %s data",
  async (layout) => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-req-move-")))
    const source = join(temp, "old"),
      target = join(temp, "new")
    const relative = layout === "current" ? "requirements" : join("designworkbench", "requirements")
    const dir = join(source, relative, "req-7"),
      external = join(temp, "outside", "site.html")
    const published = layout === "both" ? relative : "requirements"
    const prototype = join(dir, "prototype.html"),
      literal = "preserve " + prototype
    try {
      await mkdir(join(dir, "prd"), { recursive: true })
      await writeFile(prototype, "<title>test</title>")
      const manifest = {
        prd: { description: literal, htmlFile: prototype },
        functions: [{ name: "external", htmlFile: external }]
      }
      await writeFile(join(dir, "prd", "prd-manifest.json"), JSON.stringify(manifest))
      const index = {
        list: [
          {
            reqId: "req-7",
            title: literal,
            requirementPath: dir,
            source: { type: "text", fileName: "note.md" },
            prdManifest: manifest
          }
        ],
        token: "sample"
      }
      await writeFile(join(source, relative, "index.json"), JSON.stringify(index))
      await writeFile(
        join(source, relative, "settings.json"),
        JSON.stringify({ lastWorkDir: source })
      )
      if (layout === "both") await mkdir(join(source, "requirements"))
      const db = new DatabaseSync(join(source, "cmbcoworkagent.sqlite"))
      db.exec("CREATE TABLE threads(thread_id TEXT PRIMARY KEY,metadata TEXT)")
      db.prepare("INSERT INTO threads VALUES('t',?)").run(JSON.stringify({ workspacePath: dir }))
      db.close()
      const tree = await scanStorageTree(source)
      await cp(source, target, { recursive: true })
      await validateDataFiles(source, target, target, tree)
      await rename(source, source + "-offline")
      const newDir = join(target, published, "req-7")
      const saved = JSON.parse(await readFile(join(target, published, "index.json"), "utf8"))
      expect(saved).toMatchObject({
        token: "sample",
        list: [
          {
            requirementPath: newDir,
            title: literal,
            prdManifest: { prd: { htmlFile: join(newDir, "prototype.html") } }
          }
        ]
      })
      const moved = JSON.parse(await readFile(join(newDir, "prd", "prd-manifest.json"), "utf8"))
      expect(moved).toMatchObject({
        prd: { description: literal, htmlFile: join(newDir, "prototype.html") },
        functions: [{ htmlFile: external }]
      })
      expect(await readFile(moved.prd.htmlFile, "utf8")).toContain("<title>test</title>")
      const check = new DatabaseSync(join(target, "cmbcoworkagent.sqlite"), { readOnly: true })
      try {
        expect(
          JSON.parse(String(check.prepare("SELECT metadata FROM threads").get()?.metadata))
            .workspacePath
        ).toBe(newDir)
      } finally {
        check.close()
      }
      if (layout !== "both") {
        app.root = target
        app.moves = []
        const handlers = new Map<string, () => Promise<unknown>>()
        registerRequirementHandlers({
          handle: (key: string, fn: () => Promise<unknown>) => handlers.set(key, fn)
        } as never)
        expect(await handlers.get("requirements:get-work-dir")!()).toBe(target)
      }
    } finally {
      await rm(temp, { recursive: true, force: true })
    }
  }
)

it.runIf(process.platform === "win32")(
  "resolves a migrated design prototype from an external PRD without rewriting user files",
  async () => {
    const temp = await realpath(await mkdtemp(join(tmpdir(), "cmb-external-prd-")))
    const target = join(temp, "selected"),
      source = join(temp, "offline"),
      workspace = join(temp, "external")
    const root = join(target, "requirements"),
      prd = join(workspace, "prd"),
      id = "req-42"
    const prototype = join(source, "project-workspaces", "design-team", "result.html")
    const manifest = JSON.stringify({
      prd: {},
      functions: [{ file: "prd/f.md", htmlFile: prototype, htmlId: "d42" }]
    })
    try {
      await mkdir(root, { recursive: true })
      await mkdir(prd, { recursive: true })
      await writeFile(join(prd, "prd-manifest.json"), manifest)
      await writeFile(
        join(root, "index.json"),
        JSON.stringify({
          list: [
            { reqId: id, requirementPath: workspace, source: { type: "text", fileName: "src" } }
          ]
        })
      )
      app.root = target
      app.moves = [{ source, target, legacyRequirementsPromoted: false }]
      const callbacks = new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>()
      registerRequirementHandlers({
        handle: (key: string, fn: (event: unknown, payload: unknown) => Promise<unknown>) =>
          callbacks.set(key, fn)
      } as never)
      const result = await callbacks.get("requirements:get-function-html")!(null, {
        workspacePath: workspace,
        requirementFilePath: join(prd, "f.md")
      })
      expect(result).toEqual({
        success: true,
        htmlFile: join(target, "project-workspaces", "design-team", "result.html"),
        htmlId: "d42"
      })
      expect(await readFile(join(prd, "prd-manifest.json"), "utf8")).toBe(manifest)
    } finally {
      app.moves = []
      await rm(temp, { recursive: true, force: true })
    }
  }
)
