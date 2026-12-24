/**
 * Electron-side batch contract smoke test.
 *
 * The full GUI path is exercised by the existing Electron harnesses. This test
 * keeps the filesystem contract deterministic without launching Chromium, which
 * is also useful in the restricted CI sandbox.
 */
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import AdmZip from "adm-zip"
import { DesignPackageService } from "../src/main/services/design/design-package"
import { DesignPackageBatchImporter } from "../src/main/services/design/package-batch-import"
import { DesignSessionWorkspaces } from "../src/main/services/design/session-workspace"

const root = await fs.mkdtemp(path.join(os.tmpdir(), "design-package-batch-electron-"))
try {
  const stageRoot = path.join(root, "stage")
  const parentRoot = path.join(root, "designs")
  await fs.mkdir(stageRoot, { recursive: true })
  await fs.mkdir(parentRoot, { recursive: true })
  const zip = new AdmZip()
  zip.addFile(
    "index.html",
    Buffer.from(
      '<link rel="stylesheet" href="css/site.css"><script src="js/site.js"></script><img src="img/logo.svg">'
    )
  )
  zip.addFile(
    "detail.html",
    Buffer.from(
      '<link rel="stylesheet" href="css/site.css"><script src="js/site.js"></script><img src="img/logo.svg">'
    )
  )
  zip.addFile("css/site.css", Buffer.from("body { color: red }"))
  zip.addFile("js/site.js", Buffer.from("window.loaded = true"))
  zip.addFile("img/logo.svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))
  const input = path.join(root, "prototype.zip")
  zip.writeZip(input)

  const packages = new DesignPackageService()
  const workspaces = new DesignSessionWorkspaces(path.join(root, "workspaces"))
  const groups = new Map<string, { id: string; title: string }>()
  const importer = new DesignPackageBatchImporter({
    packages,
    workspaces,
    createGroup: (title) => {
      const group = { id: "group_1", title }
      groups.set(group.id, group)
      return group as never
    },
    requireGroup: (id) => groups.get(id) as never,
    deleteEmptyGroup: (id) => groups.delete(id),
    lastPosition: () => 0,
    withGroupCreation: async (_id, work) => work()
  })
  const staged = await packages.stageImport(1, input, stageRoot)
  const result = await importer.commit(
    1,
    {
      stageId: staged.stageId,
      commandId: "electron-batch",
      target: "html",
      entryPaths: staged.pages,
      destination: { kind: "new-group", title: "原型包" }
    },
    {
      workspace: stageRoot,
      parent: () => parentRoot,
      validate() {},
      progress() {},
      saveHtml: async (page, workspace) => {
        const installed = await packages.installStagedEntry(page.stage, {
          entryPath: page.entryPath,
          sessionId: page.id,
          workspacePath: workspace
        })
        workspaces.commitAllocation(workspace)
        return { sessionId: page.id, warnings: installed.warnings }
      },
      saveCanvas: async () => {
        throw new Error("unexpected canvas")
      }
    }
  )
  assert.equal(result.status, "success")
  assert.equal(result.created.length, 2)
  const roots = result.created.map(({ sessionId }) =>
    path.join(parentRoot, sessionId, ".cmb-design", sessionId + "_design-main")
  )
  for (const workspace of roots) {
    assert.equal((await fs.lstat(path.join(workspace, "packages"))).isDirectory(), true)
    assert.equal(
      await fs.readFile(
        path.join(
          workspace,
          "packages",
          (await fs.readdir(path.join(workspace, "packages")))[0],
          "files",
          "css/site.css"
        ),
        "utf8"
      ),
      "body { color: red }"
    )
  }
  await fs.rm(roots[0], { recursive: true, force: true })
  assert.equal(
    await fs.readFile(
      path.join(
        roots[1],
        "packages",
        (await fs.readdir(path.join(roots[1], "packages")))[0],
        "files",
        "js/site.js"
      ),
      "utf8"
    ),
    "window.loaded = true"
  )
  console.log("PASS multi-page ZIP batch independent package workspaces")
} finally {
  await fs.rm(root, { recursive: true, force: true })
}
