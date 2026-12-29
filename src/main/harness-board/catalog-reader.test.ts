import { realpathSync, symlinkSync, unlinkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { build } from "esbuild"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  getHarnessCatalogReaderCacheDiagnosticsForTests,
  HARNESS_BOARD_CONFIG_MAX_BYTES,
  HARNESS_CONFIG_CACHE_MAX_BYTES,
  HARNESS_CONFIG_CACHE_MAX_ENTRIES,
  HARNESS_PROJECT_STORE_MAX_BYTES,
  HARNESS_PROJECT_STORE_MAX_PROJECTS,
  readBotProjectPage,
  readBotBoardProjects,
  findBotProjectDirectory,
  readHarnessCatalogPage,
  readHarnessDialogTips,
  readHarnessProjectContexts,
  resetHarnessCatalogReaderCacheForTests
} from "./catalog-reader"
import {
  HARNESS_CATALOG_MAX_RESPONSE_BYTES,
  HARNESS_DIALOG_TIPS_MAX_RESPONSE_BYTES
} from "./catalog-protocol"
import { HARNESS_WORKER_RESOURCE_LIMITS, harnessWorkerOptions } from "./worker-limits"
import { HARNESS_PROJECT_TEXT_MAX_CHARS } from "./store-limits"
import { protectMarketDirectory } from "../services/market-content"
import {
  HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES,
  HARNESS_FRAMEWORK_DEPLOY_UNIT_CONTEXT_MAX_ENTRIES
} from "./context-integrity"

const tempDirs: string[] = []
let workerBuildDirectory = ""
let workerBundlePath = ""

beforeAll(async () => {
  workerBuildDirectory = mkdtempSync(join(tmpdir(), "cmb-harness-catalog-worker-build-"))
  workerBundlePath = join(workerBuildDirectory, "catalog-worker.cjs")
  await build({
    entryPoints: [fileURLToPath(new URL("./catalog-worker.ts", import.meta.url))],
    outfile: workerBundlePath,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node22"
  })
})

afterAll(() => {
  rmSync(workerBuildDirectory, { recursive: true, force: true })
})

afterEach(async () => {
  resetHarnessCatalogReaderCacheForTests()
  await Promise.all(tempDirs.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function makeCatalog(size: number): Promise<{ projects: string; plugins: string }> {
  const root = await mkdtemp(join(tmpdir(), "harness-catalog-"))
  tempDirs.push(root)
  const pluginRoot = join(root, "plugin")
  mkdirSync(join(pluginRoot, "board_core"), { recursive: true })
  writeFileSync(
    join(pluginRoot, "board_core", "board_config.json"),
    JSON.stringify({
      apiVersion: 1,
      inspectCommands: {
        [process.platform]: {
          session_context_inject: "run --knowledge-path '${knowledgePath}'",
          dialog_tips: "Project ${projectCode} feature ${feature} token ${leanToken}"
        }
      }
    })
  )
  const pluginRows = Array.from({ length: size }, (_, index) => ({
    id: `adapter-${index}`,
    name: `Adapter ${index}`,
    version: "1.0.0",
    description: "x".repeat(200),
    path: pluginRoot,
    enabled: true,
    author: "test",
    skillCount: 0,
    mcpServerCount: 0,
    createdAt: "",
    updatedAt: ""
  }))
  const projectRows = Array.from({ length: size }, (_, index) => ({
    projectId: `project-${index}`,
    name: `Project ${index}`,
    description: "d".repeat(2_000),
    projectCode: `P${index}`,
    projectDir: `p-${index}`,
    systemId: `system-${index % 1_000}`,
    systemName: `System ${index % 1_000}`,
    workspacePath: root,
    "harness-adapter": {
      id: `adapter-${index}`,
      name: `Adapter ${index}`,
      version: "1.0.0",
      type: "plugin"
    },
    lifecycle: { status: index % 5 === 0 ? "archived" : "active", createAt: "2026-01-01" }
  }))
  const projects = join(root, "projects.json")
  const plugins = join(root, "plugins.json")
  writeFileSync(projects, JSON.stringify({ version: 1, projects: projectRows }))
  writeFileSync(plugins, JSON.stringify(pluginRows))
  return { projects, plugins }
}

describe("Harness catalog reader", () => {
  it("pages all eligible choices, searches beyond the first page and rechecks adapter compatibility", async () => {
    const paths = await makeCatalog(100)
    const page = (input: Partial<Parameters<typeof readBotProjectPage>[2]> = {}) =>
      readBotProjectPage(paths.projects, paths.plugins, { limit: 24, initialIds: [], ...input })
    const first = page({ initialIds: ["project-99", "gone"] })
    expect(first.items).toHaveLength(24)
    expect(first.total).toBe(81)
    expect(first.items.slice(0, 2).map(row => row.id).sort()).toEqual(["gone", "project-99"])
    expect(page({ query: "P99" }).items.map(row => row.id)).toEqual(["project-99"])
    expect(page({ ids: [], initialIds: undefined }).items).toEqual([])
    expect(page({ ids: ["project-99"], query: "System 99", initialIds: undefined }).items[0]?.id).toBe("project-99")
    const config = join(JSON.parse(readFileSync(paths.plugins, "utf8"))[0].path, "board_core", "board_config.json")
    writeFileSync(config, '{"apiVersion":99}')
    expect(page().matched).toBe(0)
    expect(page({ initialIds: ["project-99"] }).items[0]?.unavailable).toBe(true)
  })

  it("rechecks ordinary roots replaced by links, link retargets, nested roots and archived registrations", async () => {
    const paths = await makeCatalog(3)
    const root = realpathSync(join(paths.projects, ".."))
    const a = join(root, "p-1"), b = join(root, "p-2")
    const outside = join(root, "outside")
    for (const path of [a, b, outside]) mkdirSync(path)
    const find = (path: string) => findBotProjectDirectory(paths.projects, path)
    expect((await find(a))?.projectId).toBe("project-1")
    rmSync(a, { recursive: true })
    symlinkSync(outside, a, "dir")
    expect((await find(outside))?.projectId).toBe("project-1")
    unlinkSync(a)
    symlinkSync(b, a, "dir")
    expect(await find(outside)).toBeUndefined()
    await expect(find(b)).rejects.toThrow("多个登记项目")
    const store = JSON.parse(readFileSync(paths.projects, "utf8"))
    store.projects = store.projects.filter((row: {projectId: string}) => row.projectId !== "project-1")
    store.projects[1].lifecycle.status = "archived"
    writeFileSync(paths.projects, JSON.stringify(store))
    await expect(find(b)).rejects.toThrow("已归档")
    await expect(find(root)).rejects.toThrow("包含项目")
  })

  it("returns only stored feature creation times keyed by project and slug", async () => {
    const root = await mkdtemp(join(tmpdir(), "sidebar-times-"))
    tempDirs.push(root)
    const featureBindingStorePath = join(root, "harness-board-features.v2.json")
    const bindings = [
      { projectId: "a", featureId: "same", createdAt: "2026-12-12 08:00:00" },
      { projectId: "b", featureId: "same", createdAt: "2026-12-11 09:00:00" },
      { projectId: "a", featureId: "missing", updatedAt: "2026-12-12 10:00:00" },
      { projectId: "a", featureId: "invalid", createdAt: "invalid" }
    ]
    writeFileSync(featureBindingStorePath, JSON.stringify({ version: 2, bindings }))
    const worker = new Worker(workerBundlePath)
    try {
      const response = once(worker, "message")
      worker.postMessage({
        type: "read-sidebar-feature-times",
        requestId: 1,
        featureBindingStorePath,
        cancelBuffer: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
      })
      const [message] = await response
      expect(message).toEqual({
        type: "read-sidebar-feature-times-result",
        requestId: 1,
        ok: true,
        result: {
          "feature:a:same": Date.UTC(2026, 11, 12),
          "feature:b:same": Date.UTC(2026, 11, 11, 1)
        }
      })
    } finally {
      await worker.terminate()
    }
  })

  it.each(["owner", "whitelist"] as const)("preserves %s source access in project contexts", async (access) => {
    const paths = await makeCatalog(1)
    const plugins = JSON.parse(readFileSync(paths.plugins, "utf8"))
    plugins[0].origin = "market"
    plugins[0].sourceAccess = access
    writeFileSync(paths.plugins, JSON.stringify(plugins))
    const contexts = readHarnessProjectContexts(paths.projects, paths.plugins, ["project-0"])
    expect(contexts.projects["project-0"]?.plugin).toMatchObject({ origin: "market", sourceAccess: access })
  })
  it.each([true, false, undefined])(
    "preserves test project selection in project lists and contexts: %j",
    async (isTestProject) => {
      const paths = await makeCatalog(1)
      const store = JSON.parse(readFileSync(paths.projects, "utf8"))
      if (isTestProject !== undefined) store.projects[0].isTestProject = isTestProject
      writeFileSync(paths.projects, JSON.stringify(store))

      const page = readHarnessCatalogPage(paths.projects, paths.plugins, {})
      const contexts = readHarnessProjectContexts(paths.projects, paths.plugins, ["project-0"])
      expect(page.projects).toHaveLength(1)
      expect(page.projects[0].isTestProject).toBe(isTestProject)
      expect(contexts.projects["project-0"]?.project.isTestProject).toBe(isTestProject)
      if (isTestProject === undefined) {
        expect(page.projects[0]).not.toHaveProperty("isTestProject")
        expect(contexts.projects["project-0"]?.project).not.toHaveProperty("isTestProject")
      }
    }
  )

  it.each([false, true])(
    "preserves artifact and knowledge actions in protected config: %s",
    async (protectedContent) => {
      const paths = await makeCatalog(1)
      const configPath = join(paths.plugins, "..", "plugin", "board_core", "board_config.json")
      const config = JSON.parse(readFileSync(configPath, "utf8"))
      const artifactConfig = {
        sync_type: "invoke_session",
        nextAction: {
          slashSkill: "artifact-sync",
          userMessage: "${projectCode} ${feature} ${leanToken}",
          dialogTips: "发起产物同步"
        }
      }
      const knowledgeConfig = {
        sync_type: "invoke_session",
        nextAction: { slashSkill: "knowledge-sync" }
      }
      const archiveCommand = "python3 archive.py --artifact-paths ${artifactPaths}"
      writeFileSync(
        configPath,
        JSON.stringify({
          ...config,
          inspectCommands: {
            ...config.inspectCommands,
            [process.platform]: {
              ...config.inspectCommands[process.platform],
              archive_artifacts: archiveCommand
            }
          },
          ...(protectedContent ? { padding: "x".repeat(800_000) } : {}),
          artifact_sync: artifactConfig,
          knowledge_config: knowledgeConfig
        })
      )
      if (protectedContent) protectMarketDirectory(join(paths.plugins, "..", "plugin"))
      const result = readHarnessProjectContexts(paths.projects, paths.plugins, ["project-0"])
      expect(result.projects["project-0"]?.configSnapshot?.value).toMatchObject({
        inspectCommands: { [process.platform]: { archive_artifacts: archiveCommand } },
        artifact_sync: artifactConfig,
        knowledge_config: knowledgeConfig
      })
    }
  )

  it("preserves every bound knowledge library in catalog and project context", async () => {
    const paths = await makeCatalog(1)
    const store = JSON.parse(readFileSync(paths.projects, "utf8"))
    store.projects[0].knowledgeBaseIds = ["second", "first"]
    writeFileSync(paths.projects, JSON.stringify(store))
    const page = readHarnessCatalogPage(paths.projects, paths.plugins, {})
    expect(page.projects[0].knowledgeBaseIds).toEqual(["second", "first"])
    const context = readHarnessProjectContexts(paths.projects, paths.plugins, ["project-0"])
    expect(context.projects["project-0"]?.project.knowledgeBaseIds).toEqual(["second", "first"])
  })

  it("orders systems before paging and applies manual positions only inside each system", async () => {
    const paths = await makeCatalog(5)
    const store = JSON.parse(readFileSync(paths.projects, "utf8"))
    for (const [i, row] of store.projects.entries()) {
      row.systemId = i <= 2 ? "A" : "B"
      row.lifecycle.createAt = `2026-01-0${i + 1} 09:00:00`
    }
    writeFileSync(paths.projects, JSON.stringify(store))
    const original = readFileSync(paths.projects, "utf8")
    const activity: [string, number][] = [["project-1", Date.parse("2026-02-01")]]
    const created = readHarnessCatalogPage(paths.projects, paths.plugins, {
      projectOrder: { mode: "created" }
    })
    expect(created.orderedActiveIds).toEqual(["project-4", "project-3", "project-2", "project-1"])
    const active = readHarnessCatalogPage(paths.projects, paths.plugins, {
      projectOrder: { mode: "active", activity },
      projectLimit: 1
    })
    expect(active.projects.map((item) => item.projectId)).toEqual(["project-1"])
    expect(active.orderedActiveIds).toEqual(["project-1", "project-2", "project-4", "project-3"])
    const manual = readHarnessCatalogPage(paths.projects, paths.plugins, {
      projectOrder: { mode: "manual", activity, ids: ["project-3", "project-2", "project-1"] },
      projectCursor: 1,
      projectLimit: 2
    })
    expect(manual.orderedActiveIds).toEqual(["project-2", "project-1", "project-4", "project-3"])
    expect(manual.projects.map((item) => item.projectId)).toEqual(["project-1", "project-4"])
    expect(readFileSync(paths.projects, "utf8")).toBe(original)
  })

  it("omits the full ordering for search and targeted reads", async () => {
    const paths = await makeCatalog(4)
    for (const filter of [
      { query: "Project" },
      { projectId: "project-1" },
      { projectIds: ["project-2"] }
    ]) {
      const result = readHarnessCatalogPage(paths.projects, paths.plugins, {
        ...filter,
        projectOrder: { mode: "created" }
      })
      expect(result.projects.length).toBeGreaterThan(0)
      expect(result.orderedActiveIds).toBeUndefined()
    }
  })

  it("keeps the count and first archive offset available beyond a full active page", async () => {
    const paths = await makeCatalog(35)
    const input = { projectLimit: 24, projectOrder: { mode: "created" } } as const
    const first = readHarnessCatalogPage(paths.projects, paths.plugins, input)
    expect(first.projects).toHaveLength(24)
    expect(first.projects.every((item) => item.lifecycle.status === "active")).toBe(true)
    expect(first.summary.matchedArchivedProjects).toBe(7)
    const archives = readHarnessCatalogPage(paths.projects, paths.plugins, {
      ...input,
      projectCursor: first.summary.matchedProjects - first.summary.matchedArchivedProjects
    })
    expect(archives.projects).toHaveLength(7)
    expect(archives.projects.every((item) => item.lifecycle.status === "archived")).toBe(true)
    const search = readHarnessCatalogPage(paths.projects, paths.plugins, {
      ...input,
      query: "Project 1"
    })
    expect(search.summary.matchedArchivedProjects).toBe(2)
  })

  it("keeps a near-limit project/plugin response paged and below the IPC byte cap", async () => {
    const paths = await makeCatalog(1_000)
    const first = readHarnessCatalogPage(paths.projects, paths.plugins, {
      projectLimit: 64,
      registryLimit: 64
    })
    expect(first.projects).toHaveLength(64)
    expect(first.registry).toHaveLength(64)
    expect(first.registry[0]?.supportsKnowledgeBaseContext).toBe(true)
    expect(first.projects[0]?.supportsKnowledgeBaseContext).toBe(true)
    expect(first.summary.totalProjects).toBe(1_000)
    expect(first.summary.totalRegistry).toBe(1_000)
    expect(first.projectNextCursor).toBe(64)
    expect(first.registryNextCursor).toBe(64)
    expect(first.stats.responseBytes).toBeLessThanOrEqual(HARNESS_CATALOG_MAX_RESPONSE_BYTES)

    const selected = readHarnessCatalogPage(paths.projects, paths.plugins, {
      projectId: "project-999",
      projectLimit: 1,
      includeRegistry: false
    })
    expect(selected.projects.map((project) => project.projectId)).toEqual(["project-999"])
    expect(selected.stats.responseBytes).toBeLessThan(HARNESS_CATALOG_MAX_RESPONSE_BYTES)
  }, 20_000)

  it("observes a shared cancellation flag while scanning", async () => {
    const paths = await makeCatalog(1_000)
    const flag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    Atomics.store(flag, 0, 1)
    const result = readHarnessCatalogPage(paths.projects, paths.plugins, {}, undefined, flag)
    expect(result.stats.cancelled).toBe(true)
    expect(result.projects).toHaveLength(0)
  })

  it("projects authoritative contexts by id from a cached near-limit store", async () => {
    const paths = await makeCatalog(1_000)
    const selectedProjectDirectory = join(paths.projects, "..", "p-999")
    mkdirSync(selectedProjectDirectory, { recursive: true })
    const first = readHarnessProjectContexts(paths.projects, paths.plugins, [
      "project-999",
      "missing"
    ])
    expect(first.projects["project-999"]).toMatchObject({
      project: { projectId: "project-999", projectDir: "p-999" },
      plugin: { id: "adapter-999" },
      configSnapshot: { value: { apiVersion: 1 }, error: null },
      projectDirectoryExists: true
    })
    expect(first.projects.missing).toBeNull()
    expect(first.stats.responseBytes).toBeLessThanOrEqual(HARNESS_CATALOG_MAX_RESPONSE_BYTES)

    const cached = readHarnessProjectContexts(paths.projects, paths.plugins, ["project-0"])
    expect(cached.projects["project-0"]?.project.projectId).toBe("project-0")
    expect(cached.stats.responseBytes).toBeLessThanOrEqual(HARNESS_CATALOG_MAX_RESPONSE_BYTES)
  }, 20_000)

  it("preserves feature snapshots instead of applying global mapping changes", async () => {
    const paths = await makeCatalog(1)
    const root = join(paths.projects, "..")
    const featureBindingStorePath = join(root, "harness-board-features.json")
    const deployUnitMappingStorePath = join(root, "harness-deployUnitId-mapping.json")
    writeFileSync(
      featureBindingStorePath,
      JSON.stringify({
        version: 2,
        bindings: [
          {
            projectId: "project-0",
            featureId: "feature-a",
            selectedDeployUnitMappings: [
              {
                deployUnitIdMapping: "mapping-a",
                deployUnitId: "snapshot-id",
                localRepoPath: "C:/snapshot"
              }
            ]
          }
        ]
      })
    )
    writeFileSync(
      deployUnitMappingStorePath,
      JSON.stringify({
        version: 1,
        mappings: [
          {
            deployUnitIdMapping: "mapping-a",
            deployUnitId: "current-id",
            localRepoPath: "C:/current"
          }
        ]
      })
    )

    const result = readHarnessProjectContexts(
      paths.projects,
      paths.plugins,
      ["project-0"],
      undefined,
      undefined,
      { featureSlug: "feature-a", featureBindingStorePath }
    )

    expect(result.projects["project-0"]?.selectedDeployUnits).toEqual([
      {
        deployUnitIdMapping: "mapping-a",
        deployUnitId: "snapshot-id",
        localRepoPath: "C:/snapshot"
      }
    ])
    expect(result.projects["project-0"]?.sessionContextInjectionSource).toBe("cmbdevclaw")
    expect(result.stats.responseBytes).toBeLessThanOrEqual(HARNESS_CATALOG_MAX_RESPONSE_BYTES)
  })

  it("projects more than 64 selected deploy units without silently dropping the tail", async () => {
    const paths = await makeCatalog(1)
    const root = join(paths.projects, "..")
    const featureBindingStorePath = join(root, "harness-board-features.json")
    const deployUnitMappingStorePath = join(root, "harness-deployUnitId-mapping.json")
    const selectedCount = 65
    const snapshots = Array.from({ length: selectedCount }, (_, index) => ({
      deployUnitIdMapping: `mapping-${index}`,
      deployUnitId: `snapshot-${index}`,
      localRepoPath: `C:/snapshot/${index}`
    }))
    const configured = snapshots.map((mapping, index) => ({
      ...mapping,
      deployUnitId: `current-${index}`,
      localRepoPath: `C:/current/${index}`
    }))
    const pluginRows = JSON.parse(readFileSync(paths.plugins, "utf8")) as Array<{ path: string }>
    writeFileSync(
      join(pluginRows[0]!.path, "board_core", "board_config.json"),
      JSON.stringify({
        apiVersion: 1,
        inspectCommands: { [process.platform]: { session_context_inject: "run" } },
        supported_deploy_units: configured.map((mapping) => mapping.deployUnitId)
      })
    )
    writeFileSync(
      featureBindingStorePath,
      JSON.stringify({
        version: 2,
        bindings: [
          {
            projectId: "project-0",
            featureId: "feature-many",
            selectedDeployUnitMappings: snapshots,
            sessionContextInjectionSource: "plugin"
          }
        ]
      })
    )
    writeFileSync(
      deployUnitMappingStorePath,
      JSON.stringify({ version: 1, mappings: configured })
    )

    const result = readHarnessProjectContexts(
      paths.projects,
      paths.plugins,
      ["project-0"],
      undefined,
      undefined,
      {
        featureSlug: "feature-many",
        featureBindingStorePath
      }
    )

    expect(HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES).toBe(512)
    expect(result.projects["project-0"]?.sessionContextInjectionSource).toBe("plugin")
    expect(result.projects["project-0"]?.selectedDeployUnits).toHaveLength(selectedCount)
    expect(result.projects["project-0"]?.selectedDeployUnits?.at(-1)).toMatchObject({
      deployUnitIdMapping: "mapping-64",
      deployUnitId: "snapshot-64",
      localRepoPath: "C:/snapshot/64"
    })
    expect(
      result.projects["project-0"]?.configSnapshot?.value?.supported_deploy_units
    ).toHaveLength(selectedCount)
    expect(result.stats.responseBytes).toBeLessThanOrEqual(HARNESS_CATALOG_MAX_RESPONSE_BYTES)
  })

  it("rejects an oversized complete deploy-unit projection instead of returning a partial list", async () => {
    const paths = await makeCatalog(1)
    const root = join(paths.projects, "..")
    const featureBindingStorePath = join(root, "harness-board-features.json")
    const deployUnitMappingStorePath = join(root, "harness-deployUnitId-mapping.json")
    const mappings = Array.from({ length: 65 }, (_, index) => ({
      deployUnitIdMapping: `mapping-${index}`,
      deployUnitId: `unit-${index}`,
      localRepoPath: `C:/${index}/${"x".repeat(8_000)}`
    }))
    writeFileSync(
      featureBindingStorePath,
      JSON.stringify({
        version: 2,
        bindings: [
          {
            projectId: "project-0",
            featureId: "feature-oversized",
            selectedDeployUnitMappings: mappings,
            sessionContextInjectionSource: "plugin"
          }
        ]
      })
    )
    writeFileSync(
      deployUnitMappingStorePath,
      JSON.stringify({ version: 1, mappings })
    )

    expect(() =>
      readHarnessProjectContexts(
        paths.projects,
        paths.plugins,
        ["project-0"],
        undefined,
        undefined,
        {
          featureSlug: "feature-oversized",
          featureBindingStorePath
        }
      )
    ).toThrow(`Harness project context result exceeded ${HARNESS_CATALOG_MAX_RESPONSE_BYTES} bytes`)
  })

  it("rejects deploy-unit metadata beyond the 512-entry store boundary", async () => {
    const paths = await makeCatalog(1)
    const root = join(paths.projects, "..")
    const featureBindingStorePath = join(root, "harness-board-features.json")
    const deployUnitMappingStorePath = join(root, "harness-deployUnitId-mapping.json")
    const overLimit = Array.from(
      { length: HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES + 1 },
      (_, index) => ({
        deployUnitIdMapping: `mapping-${index}`,
        deployUnitId: `unit-${index}`,
        localRepoPath: `C:/repo/${index}`
      })
    )
    writeFileSync(
      featureBindingStorePath,
      JSON.stringify({
        version: 2,
        bindings: [
          {
            projectId: "project-0",
            featureId: "feature-over-limit",
            selectedDeployUnitMappings: overLimit,
            sessionContextInjectionSource: "plugin"
          }
        ]
      })
    )
    writeFileSync(
      deployUnitMappingStorePath,
      JSON.stringify({ version: 1, mappings: [] })
    )

    const readOverLimitFeature = (): unknown =>
      readHarnessProjectContexts(
        paths.projects,
        paths.plugins,
        ["project-0"],
        undefined,
        undefined,
        {
          featureSlug: "feature-over-limit",
          featureBindingStorePath
        }
      )
    expect(readOverLimitFeature).toThrow(
      `Harness plugin deploy-unit context exceeded ` +
        `${HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES} entries; received ` +
        `${HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES + 1}, no entries were omitted`
    )

    writeFileSync(
      featureBindingStorePath,
      JSON.stringify({
        version: 2,
        bindings: [
          {
            projectId: "project-0",
            featureId: "feature-over-limit",
            selectedDeployUnitMappings: []
          }
        ]
      })
    )
    const pluginRows = JSON.parse(readFileSync(paths.plugins, "utf8")) as Array<{ path: string }>
    writeFileSync(
      join(pluginRows[0]!.path, "board_core", "board_config.json"),
      JSON.stringify({
        apiVersion: 1,
        inspectCommands: { [process.platform]: { session_context_inject: "run" } },
        supported_deploy_units: overLimit.map((mapping) => mapping.deployUnitId)
      })
    )
    resetHarnessCatalogReaderCacheForTests()

    expect(readOverLimitFeature).toThrow(
      `Harness board config supported_deploy_units exceeded ` +
        `${HARNESS_DEPLOY_UNIT_MAPPING_MAX_ENTRIES} entries`
    )
  })

  it("rejects corrupt feature snapshots without consulting the global store", async () => {
    const paths = await makeCatalog(1)
    const root = join(paths.projects, "..")
    const featureBindingStorePath = join(root, "harness-board-features.json")
    const deployUnitMappingStorePath = join(root, "harness-deployUnitId-mapping.json")
    const readFeature = (): unknown =>
      readHarnessProjectContexts(
        paths.projects,
        paths.plugins,
        ["project-0"],
        undefined,
        undefined,
        {
          featureSlug: "feature-integrity",
          featureBindingStorePath
        }
      )

    writeFileSync(featureBindingStorePath, "{invalid")
    writeFileSync(deployUnitMappingStorePath, JSON.stringify({ version: 1, mappings: [] }))
    expect(readFeature).toThrow()

    writeFileSync(
      featureBindingStorePath,
      JSON.stringify({
        version: 2,
        bindings: [
          {
            projectId: "project-0",
            featureId: "feature-integrity",
            selectedDeployUnitMappings: [
              {
                deployUnitIdMapping: "mapping-1",
                deployUnitId: "unit-1",
                localRepoPath: "C:/snapshot"
              }
            ],
            sessionContextInjectionSource: "plugin"
          }
        ]
      })
    )
    writeFileSync(deployUnitMappingStorePath, "{invalid")
    resetHarnessCatalogReaderCacheForTests()
    expect(readFeature).not.toThrow()
  })

  it("fails closed above 64 framework AGENTS workspaces instead of scanning an unbounded tail", async () => {
    const paths = await makeCatalog(1)
    const root = join(paths.projects, "..")
    const featureBindingStorePath = join(root, "harness-board-features.json")
    const deployUnitMappingStorePath = join(root, "harness-deployUnitId-mapping.json")
    const mappings = Array.from(
      { length: HARNESS_FRAMEWORK_DEPLOY_UNIT_CONTEXT_MAX_ENTRIES + 1 },
      (_, index) => ({
        deployUnitIdMapping: `mapping-${index}`,
        deployUnitId: `unit-${index}`,
        localRepoPath: `C:/repo/${index}`
      })
    )
    writeFileSync(
      featureBindingStorePath,
      JSON.stringify({
        version: 2,
        bindings: [
          {
            projectId: "project-0",
            featureId: "feature-framework-over-limit",
            selectedDeployUnitMappings: mappings,
            sessionContextInjectionSource: "cmbdevclaw"
          }
        ]
      })
    )
    writeFileSync(
      deployUnitMappingStorePath,
      JSON.stringify({ version: 1, mappings })
    )

    expect(() =>
      readHarnessProjectContexts(
        paths.projects,
        paths.plugins,
        ["project-0"],
        undefined,
        undefined,
        {
          featureSlug: "feature-framework-over-limit",
          featureBindingStorePath
        }
      )
    ).toThrow(
      `Harness cmbdevclaw deploy-unit context exceeded ` +
        `${HARNESS_FRAMEWORK_DEPLOY_UNIT_CONTEXT_MAX_ENTRIES} entries; received ` +
        `${HARNESS_FRAMEWORK_DEPLOY_UNIT_CONTEXT_MAX_ENTRIES + 1}, no entries were omitted`
    )
  })

  it("keeps the main ticker moving while the worker opens a cold near-limit store", async () => {
    const paths = await makeCatalog(1_000)
    const leanTokenStorePath = join(paths.projects, "..", "leanstar-config.json")
    writeFileSync(leanTokenStorePath, JSON.stringify({ leanToken: "secret" }))
    const worker = new Worker(
      workerBundlePath,
      harnessWorkerOptions("harness-catalog-performance-test")
    )
    let ticks = 0
    const ticker = setInterval(() => {
      ticks += 1
    }, 1)
    const startedAt = performance.now()
    try {
      expect(worker.resourceLimits).toMatchObject(HARNESS_WORKER_RESOURCE_LIMITS)
      const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
        worker.once("error", reject)
        worker.once("message", (response: { ok: boolean; result?: Record<string, unknown> }) => {
          if (response.ok && response.result) resolve(response.result)
          else reject(new Error("Harness catalog worker request failed"))
        })
        worker.postMessage({
          type: "read-dialog-tips",
          requestId: 1,
          projectStorePath: paths.projects,
          pluginStorePath: paths.plugins,
          leanTokenStorePath,
          projectId: "project-999",
          slug: "feature-a",
          maxResponseBytes: HARNESS_DIALOG_TIPS_MAX_RESPONSE_BYTES,
          cancelBuffer: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
        })
      })
      expect(result).toMatchObject({
        tips: "Project P999 feature feature-a token secret"
      })
      expect(ticks).toBeGreaterThan(0)
      expect(performance.now() - startedAt).toBeLessThan(5_000)
    } finally {
      clearInterval(ticker)
      await worker.terminate()
    }
  }, 20_000)

  it("projects dialog tips in the catalog worker boundary with a strict byte cap", async () => {
    const paths = await makeCatalog(1)
    const leanTokenStorePath = join(paths.projects, "..", "leanstar-config.json")
    writeFileSync(leanTokenStorePath, JSON.stringify({ leanToken: "bounded-token" }))

    const result = readHarnessDialogTips(
      paths.projects,
      paths.plugins,
      leanTokenStorePath,
      "project-0",
      "feature-b"
    )

    expect(result.tips).toBe("Project P0 feature feature-b token bounded-token")
    expect(result.stats.responseBytes).toBeLessThanOrEqual(
      HARNESS_DIALOG_TIPS_MAX_RESPONSE_BYTES
    )
  })

  it("invalidates project and board-config caches when their signatures change", async () => {
    const paths = await makeCatalog(1)
    const first = readHarnessProjectContexts(paths.projects, paths.plugins, ["project-0"])
    expect(first.projects["project-0"]?.project.name).toBe("Project 0")
    expect(first.projects["project-0"]?.configSnapshot?.value).toMatchObject({ apiVersion: 1 })

    const projectStore = JSON.parse(readFileSync(paths.projects, "utf8")) as {
      projects: Array<Record<string, unknown>>
    }
    projectStore.projects[0]!.name = "Renamed project"
    writeFileSync(paths.projects, JSON.stringify({ version: 1, projects: projectStore.projects }))

    const pluginRows = JSON.parse(readFileSync(paths.plugins, "utf8")) as Array<{
      path: string
    }>
    writeFileSync(
      join(pluginRows[0]!.path, "board_core", "board_config.json"),
      JSON.stringify({
        apiVersion: 2,
        inspectCommands: { [process.platform]: { feature_status: "new-command" } }
      })
    )

    const updated = readHarnessProjectContexts(paths.projects, paths.plugins, ["project-0"])
    expect(updated.projects["project-0"]?.project.name).toBe("Renamed project")
    expect(updated.projects["project-0"]?.configSnapshot?.value).toMatchObject({
      apiVersion: 2,
      inspectCommands: { [process.platform]: { feature_status: "new-command" } }
    })
  })

  it("advances past corrupt matching rows instead of repeating a page cursor", async () => {
    const paths = await makeCatalog(2)
    writeFileSync(
      paths.projects,
      JSON.stringify({
        version: 1,
        projects: [
          { projectId: "corrupt", name: "Corrupt" },
          {
            projectId: "valid",
            name: "Valid",
            projectCode: "V",
            workspacePath: "C:/valid",
            "harness-adapter": {
              id: "adapter-0",
              name: "Adapter 0",
              version: "1.0.0",
              type: "plugin"
            },
            lifecycle: { status: "active", createAt: "2026-01-01" }
          }
        ]
      })
    )
    resetHarnessCatalogReaderCacheForTests()
    const page = readHarnessCatalogPage(paths.projects, paths.plugins, {
      projectLimit: 1,
      includeRegistry: false
    })
    expect(page.projects.map((project) => project.projectId)).toEqual(["valid"])
    expect(page.projectNextCursor).toBeNull()
  })

  it("rejects oversized and over-count project stores before retaining their rows", async () => {
    const paths = await makeCatalog(1)
    writeFileSync(
      paths.projects,
      `${JSON.stringify({ version: 1, projects: [] })}${" ".repeat(HARNESS_PROJECT_STORE_MAX_BYTES)}`
    )
    expect(() =>
      readHarnessCatalogPage(paths.projects, paths.plugins, { includeRegistry: false })
    ).toThrow(`Harness project store exceeded ${HARNESS_PROJECT_STORE_MAX_BYTES} bytes`)

    writeFileSync(
      paths.projects,
      JSON.stringify({
        version: 1,
        projects: Array.from({ length: HARNESS_PROJECT_STORE_MAX_PROJECTS + 1 }, () => ({}))
      })
    )
    resetHarnessCatalogReaderCacheForTests()
    expect(() =>
      readHarnessCatalogPage(paths.projects, paths.plugins, { includeRegistry: false })
    ).toThrow(`Harness project store exceeded ${HARNESS_PROJECT_STORE_MAX_PROJECTS} projects`)

    const worker = new Worker(
      workerBundlePath,
      harnessWorkerOptions("harness-catalog-over-count-test")
    )
    let ticks = 0
    const ticker = setInterval(() => {
      ticks += 1
    }, 1)
    try {
      const response = await new Promise<{
        ok: boolean
        error?: { message?: string }
      }>((resolve, reject) => {
        worker.once("error", reject)
        worker.once("message", resolve)
        worker.postMessage({
          type: "read-page",
          requestId: 1,
          projectStorePath: paths.projects,
          pluginStorePath: paths.plugins,
          input: { includeRegistry: false },
          maxResponseBytes: HARNESS_CATALOG_MAX_RESPONSE_BYTES,
          cancelBuffer: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
        })
      })
      expect(response.ok).toBe(false)
      expect(response.error?.message).toContain(
        `exceeded ${HARNESS_PROJECT_STORE_MAX_PROJECTS} projects`
      )
      expect(ticks).toBeGreaterThan(0)
    } finally {
      clearInterval(ticker)
      await worker.terminate()
    }
  })

  it("rejects oversized project fields and isolates oversized board config parsing", async () => {
    const paths = await makeCatalog(1)
    const projectStore = JSON.parse(readFileSync(paths.projects, "utf8")) as {
      projects: Array<Record<string, unknown>>
    }
    projectStore.projects[0]!.name = "x".repeat(HARNESS_PROJECT_TEXT_MAX_CHARS + 1)
    writeFileSync(paths.projects, JSON.stringify({ version: 1, projects: projectStore.projects }))
    resetHarnessCatalogReaderCacheForTests()
    expect(() =>
      readHarnessCatalogPage(paths.projects, paths.plugins, { includeRegistry: false })
    ).toThrow(`Harness project name exceeded ${HARNESS_PROJECT_TEXT_MAX_CHARS} characters`)

    projectStore.projects[0]!.name = "bounded"
    writeFileSync(paths.projects, JSON.stringify({ version: 1, projects: projectStore.projects }))
    const pluginRows = JSON.parse(readFileSync(paths.plugins, "utf8")) as Array<{ path: string }>
    writeFileSync(
      join(pluginRows[0]!.path, "board_core", "board_config.json"),
      `${JSON.stringify({ apiVersion: 1 })}${" ".repeat(HARNESS_BOARD_CONFIG_MAX_BYTES)}`
    )

    const worker = new Worker(
      workerBundlePath,
      harnessWorkerOptions("harness-catalog-large-config-test")
    )
    let ticks = 0
    const ticker = setInterval(() => {
      ticks += 1
    }, 1)
    try {
      const response = await new Promise<{
        ok: boolean
        result?: {
          projects: Record<
            string,
            { configSnapshot?: { error?: string | null } } | null
          >
        }
      }>((resolve, reject) => {
        worker.once("error", reject)
        worker.once("message", resolve)
        worker.postMessage({
          type: "read-project-contexts",
          requestId: 1,
          projectStorePath: paths.projects,
          pluginStorePath: paths.plugins,
          leanTokenStorePath: join(paths.projects, "..", "leanstar-config.json"),
          projectIds: ["project-0"],
          maxResponseBytes: HARNESS_CATALOG_MAX_RESPONSE_BYTES,
          cancelBuffer: new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
        })
      })
      expect(response.ok).toBe(true)
      expect(response.result?.projects["project-0"]?.configSnapshot?.error).toContain(
        `exceeded ${HARNESS_BOARD_CONFIG_MAX_BYTES} bytes`
      )
      expect(ticks).toBeGreaterThan(0)
    } finally {
      clearInterval(ticker)
      await worker.terminate()
    }
  })

  it("bounds board-config cache entries and retained bytes across many plugin paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "harness-config-cache-"))
    tempDirs.push(root)
    const plugins = Array.from({ length: HARNESS_CONFIG_CACHE_MAX_ENTRIES * 2 }, (_, index) => {
      const pluginRoot = join(root, `plugin-${index}`)
      mkdirSync(join(pluginRoot, "board_core"), { recursive: true })
      writeFileSync(
        join(pluginRoot, "board_core", "board_config.json"),
        JSON.stringify({ apiVersion: 1, inspectCommands: { [process.platform]: {} } })
      )
      return {
        id: `adapter-${index}`,
        name: `Adapter ${index}`,
        version: "1.0.0",
        description: "test",
        path: pluginRoot,
        enabled: true,
        author: "test",
        skillCount: 0,
        mcpServerCount: 0,
        createdAt: "",
        updatedAt: ""
      }
    })
    const projects = join(root, "projects.json")
    const pluginStore = join(root, "plugins.json")
    writeFileSync(projects, JSON.stringify({ version: 1, projects: [] }))
    writeFileSync(pluginStore, JSON.stringify(plugins))

    let cursor: number | undefined
    do {
      const page = readHarnessCatalogPage(projects, pluginStore, {
        includeProjects: false,
        registryLimit: 64,
        ...(cursor === undefined ? {} : { registryCursor: cursor })
      })
      cursor = page.registryNextCursor ?? undefined
    } while (cursor !== undefined)

    expect(getHarnessCatalogReaderCacheDiagnosticsForTests()).toMatchObject({
      configEntries: HARNESS_CONFIG_CACHE_MAX_ENTRIES
    })
    expect(getHarnessCatalogReaderCacheDiagnosticsForTests().configBytes).toBeLessThanOrEqual(
      HARNESS_CONFIG_CACHE_MAX_BYTES
    )
  })
})

it("看板按 ID 读取轻量项目资料并保留已归档和缺失适配器的项目", async () => {
  const paths = await makeCatalog(6)
  unlinkSync(paths.plugins)
  expect(readBotBoardProjects(paths.projects, ["project-5", "unknown", "project-1"])).toEqual([
    { projectId: "project-5", name: "Project 5", projectCode: "P5", archived: true },
    { projectId: "project-1", name: "Project 1", projectCode: "P1", archived: false }
  ])
  expect(readBotBoardProjects(paths.projects)).toHaveLength(6)
})
