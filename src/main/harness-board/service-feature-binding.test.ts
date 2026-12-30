import { execFileSync } from "node:child_process"
import { mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HarnessDeployUnitMapping, HarnessRunNode } from "../../shared/harness-board-types"
import type { KnowledgeBaseType } from "../../shared/knowledge-base-types"

const state = vi.hoisted(() => ({
  root: `/tmp/harness-binding-review-${process.pid}-${Date.now()}`,
  supportsPlugin: true,
  featureExists: true,
  partialCatalog: false,
  projectExists: true,
  artifactConfig: undefined as unknown,
  archiveCommand: undefined as string | undefined,
  sapId: "001234" as string | undefined,
  selectedDeployUnits: [] as HarnessDeployUnitMapping[],
  runNodes: [] as HarnessRunNode[],
  sessionContextCommand: "",
  supportedDeployUnits: ["legacy-unit"],
  knowledgeBaseIds: ["bound-knowledge"],
  inspect: vi.fn(),
  featureCommand: undefined as string | undefined,
  transferRunInput: false,
  runInputs: [] as string[]
}))
vi.mock("../storage", () => ({
  getOpenworkDir: () => state.root,
  getPlugins: () => [{ id: "plugin", name: "plugin", path: state.root }],
  getUserInfo: () => ({ sapId: state.sapId })
}))
vi.mock("./notifications", () => ({ harnessNotifications: {} }))
vi.mock("./managed-run-store", () => ({ managedRunStore: { getLatestRun: () => undefined } }))
vi.mock("./catalog-client", () => ({
  cancelHarnessCatalogScope: () => undefined,
  readHarnessProjectContextsInWorker: async () => ({
    projects: state.projectExists
      ? {
          p: {
            project: {
              projectId: "p",
              name: "project",
              projectCode: "project",
              projectDir: "project",
              workspacePath: state.root,
              knowledgeBaseIds: state.knowledgeBaseIds,
              lifecycle: { status: "active" },
              "harness-adapter": { id: "plugin", name: "plugin", type: "plugin" }
            },
            plugin: { id: "plugin", name: "plugin", path: state.root },
            leanToken: "test-token",
            projectDirectoryExists: true,
            selectedDeployUnits: state.selectedDeployUnits,
            sessionContextInjectionSource: state.sessionContextCommand ? "plugin" : "cmbdevclaw",
            configSnapshot: {
              error: null,
              value: {
                apiVersion: 1,
                supported_deploy_units: state.supportedDeployUnits,
                artifact_sync: state.artifactConfig,
                inspectCommands: {
                  [process.platform]: {
                    project_status: `${process.execPath} --version`,
                    feature_status: state.featureCommand ?? `${process.execPath} --version`,
                    archive_artifacts: state.archiveCommand,
                    system_prompt_inject: "workspace=${sessionWorkspacePath}",
                    session_context_inject: state.sessionContextCommand
                  }
                }
              }
            }
          }
        }
      : {}
  }),
  readHarnessCatalogPageInWorker: async () => ({
    projects: [{ projectId: "p", supportsSessionContextInjection: state.supportsPlugin }],
    projectNextCursor: null
  })
}))
vi.mock("./adapter-detail-client", () => ({
  cancelHarnessAdapterDetailScope: () => undefined,
  parseHarnessAdapterRunInWorker: async (buffer: Buffer) => {
    state.runInputs.push(buffer.toString())
    if (state.transferRunInput) {
      // Match the real adapter worker's ownership transfer.
      structuredClone(buffer.buffer, { transfer: [buffer.buffer] })
    }
    return {
      workflow: { nodes: [], states: [] },
      run: { slug: "f", title: "Feature", nodes: state.runNodes, watchRefs: [], hookLogRefs: [] }
    }
  },
  parseHarnessAdapterDetailBatchInWorker: async () => {
    state.inspect()
    return {
      workflow: {},
      projects: {
        project: {
          runs: state.featureExists ? [{ kind: "feature", slug: "f" }] : [],
          incompleteRuns: state.partialCatalog,
          watchRefs: []
        }
      }
    }
  }
}))
import {
  createHarnessFeature,
  updateHarnessFeatureDeployUnits,
  buildHarnessFeatureAgentContext,
  archiveHarnessProject,
  archiveHarnessArtifacts,
  getHarnessArchiveArtifactsOptions,
  getHarnessProjectDetail,
  prepareHarnessKnowledgeDeposition,
  getHarnessProjectPublicAgentmdDeployUnits,
  getHarnessRunDetail,
  resolveHarnessFeatureCurrentStage,
  inspectHarnessManagedFeatureStatus
} from "./service"
import {
  mergeCloudKnowledgeState,
  writeKnowledgeState,
  knowledgeDirectory
} from "../services/knowledge-base-state"
import { invalidateHarnessRunInspection } from "./run-inspect-cache"
import { onHarnessFeatureCatalogChange } from "./feature-catalog-lifecycle"
import { FEATURE_V2_FILE, DEPLOY_UNIT_V2_FILE, initializeHarnessConfigV2 } from "./config-v2"

const binding = {
  projectId: "p",
  featureId: "f",
  selectedDeployUnitMappings: [],
  sessionContextInjectionSource: "plugin",
  createdAt: "2026-09-01 10:00:00"
}
beforeEach(async () => {
  await mkdir(state.root, { recursive: true })
  await writeFile(join(state.root, FEATURE_V2_FILE), JSON.stringify({ version: 2, bindings: [] }))
  await writeFile(
    join(state.root, DEPLOY_UNIT_V2_FILE),
    JSON.stringify({ version: 2, mappings: [] })
  )
  await initializeHarnessConfigV2(state.root)
  state.supportsPlugin = true
  state.featureExists = true
  state.partialCatalog = false
  state.projectExists = true
  state.artifactConfig = undefined
  state.archiveCommand = undefined
  state.sapId = "001234"
  state.runNodes = []
  state.selectedDeployUnits = []
  state.sessionContextCommand = ""
  state.supportedDeployUnits = ["legacy-unit"]
  state.knowledgeBaseIds = ["bound-knowledge"]
  state.inspect.mockClear()
  state.featureCommand = undefined
  state.transferRunInput = false
  state.runInputs = []
  invalidateHarnessRunInspection("p", "f")
})
afterAll(() => rm(state.root, { recursive: true, force: true }))
const update = () =>
  updateHarnessFeatureDeployUnits({
    projectId: "p",
    featureId: "f",
    selectedDeployUnits: [],
    sessionWorkspace: { source: "directory", path: state.root }
  })

it("preserves a plus sign when creating a feature and updating its deploy units", async () => {
  const feature = "支付+退款"
  const projectPath = join(state.root, "project")
  const configDir = join(state.root, "board_core")
  const scriptPath = join(state.root, "create-feature.cjs")
  const receivedNamePath = join(state.root, "received-feature-name")
  await mkdir(projectPath, { recursive: true })
  await mkdir(configDir, { recursive: true })
  await writeFile(scriptPath, 'require("node:fs").writeFileSync(process.argv[2], process.argv[3])')
  await writeFile(
    join(configDir, "board_config.json"),
    JSON.stringify({
      apiVersion: 1,
      inspectCommands: {
        [process.platform]: {
          create_feature: `"${process.execPath}" "${scriptPath}" "${receivedNamePath}" "\${feature}"`
        }
      }
    })
  )

  const sessionWorkspace = { source: "directory" as const, path: projectPath }
  const created = await createHarnessFeature({ projectId: "p", feature, sessionWorkspace })
  expect(created).toMatchObject({ slug: feature, title: feature })
  expect(await readFile(receivedNamePath, "utf8")).toBe(feature)

  const selectedDeployUnits = [
    { deployUnitId: "unit", deployUnitIdMapping: "mapping", localRepoPath: projectPath }
  ]
  const updated = await updateHarnessFeatureDeployUnits({
    projectId: "p",
    featureId: created.slug,
    sessionWorkspace,
    selectedDeployUnits
  })
  const saved = JSON.parse(await readFile(join(state.root, FEATURE_V2_FILE), "utf8"))
  expect(saved.bindings).toEqual([updated])
  expect(updated).toMatchObject({
    featureId: feature,
    selectedDeployUnitMappings: selectedDeployUnits
  })
})

describe("public system constraint indicators", () => {
  beforeEach(async () => {
    vi.stubEnv("CMB_COWORK_AGENT_HOME", state.root)
    await rm(join(state.root, "knowledge"), { recursive: true, force: true })
    await rm(join(state.root, "knowledge-state.json"), { force: true })
    state.sessionContextCommand = "inject --knowledge-path ${knowledgePath}"
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  const manifest = (...ids: string[]): string =>
    JSON.stringify({
      systems: ids.map((deployUnitId) => ({ deployUnits: [{ deployUnitId }] }))
    })

  const saveLibraries = async (
    libraries: Array<{
      id: string
      read?: string
      write?: string
      available?: boolean
      readStatus?: "not_downloaded" | "success" | "failed" | "blocked"
      knowledgeType?: KnowledgeBaseType
    }>
  ): Promise<void> => {
    const saved = mergeCloudKnowledgeState(
      null,
      libraries.map(({ id, knowledgeType = 0 }) => ({
        idKey: id,
        knowledgeType,
        name: id,
        description: "",
        ownerId: "",
        ownerName: "",
        repoUrl: "https://example.test/repo.git",
        sshUrl: null,
        gitRef: "main"
      }))
    )
    for (const [index, item] of saved.knowledgeBases.entries()) {
      const library = libraries[index]
      item.workspaces[0].status =
        library.readStatus ?? (library.available === false ? "failed" : "success")
      for (const role of ["read", "write"] as const) {
        if (role === "read" && library.available === false) continue
        const path = knowledgeDirectory(item.idKey, role)
        await mkdir(join(path, ".git"), { recursive: true })
        if (library[role] !== undefined) {
          await writeFile(join(path, "agents.manifest.json"), library[role])
        }
      }
    }
    await writeKnowledgeState(saved)
  }

  it("passes confirmed archive selections to the plugin and reports its specific errors", async () => {
    await saveLibraries([{ id: "unbound", knowledgeType: 1 }, { id: "code" }])
    const project = join(state.root, "project")
    await mkdir(project, { recursive: true })
    const path = "产物 说明.md"
    await writeFile(join(project, path), "spec")
    state.runNodes = [
      {
        id: "draft",
        label: "Draft",
        nodeStatus: "unknown",
        status: { label: "Draft", uiKind: "unknown" },
        hooks: [],
        artifacts: [
          {
            id: "spec",
            artifactLabel: "需求说明",
            artifactType: "file",
            artifactStatus: "generated",
            path,
            paths: [path, "missing.md"],
            required: false,
            status: { label: "已生成", uiKind: "done" }
          }
        ]
      }
    ]
    const bound = {
      deployUnitIdMapping: "bound",
      deployUnitId: "bound",
      localRepoPath: join(state.root, "saved")
    }
    state.selectedDeployUnits = [bound]
    const added = {
      deployUnitIdMapping: "added",
      deployUnitId: "added",
      localRepoPath: join(state.root, "first"),
      description: "额外发布单元"
    }
    await writeFile(
      join(state.root, DEPLOY_UNIT_V2_FILE),
      JSON.stringify({
        version: 2,
        mappings: [
          { ...bound, repositoryPaths: [{ pathId: "first", localRepoPath: project }] },
          {
            ...added,
            repositoryPaths: [
              { pathId: "first", localRepoPath: added.localRepoPath },
              { pathId: "second", localRepoPath: project }
            ]
          }
        ]
      })
    )
    await writeFile(
      join(state.root, "archive.cjs"),
      `
      const fs = require("node:fs");
      if (fs.existsSync("archive-args.json")) {
        console.log(JSON.stringify({ success: false, error: "该特性已归档" }));
        process.exitCode = 1;
      } else {
        fs.writeFileSync("archive-args.json", JSON.stringify(process.argv.slice(2)));
        console.log(JSON.stringify({ success: true }));
      }
    `
    )
    await rm(join(state.root, "archive-args.json"), { force: true })
    state.archiveCommand = [
      `"${process.execPath}"`,
      '"${pluginPath}/archive.cjs"',
      "${artifactPaths}",
      "${knowledgeWritePath}",
      "${projectName}",
      "${sapId}",
      "${feature}",
      "--selected-deployUnit",
      "${selectedDeployUnits}"
    ].join(" ")
    expect(await getHarnessArchiveArtifactsOptions("p", "f")).toEqual({
      artifacts: [{ path, label: "需求说明" }],
      deployUnits: [bound, added],
      defaultDeployUnitIds: ["bound"]
    })
    const input = {
      projectId: "p",
      slug: "f",
      knowledgeBaseId: "unbound",
      artifactPaths: [path],
      deployUnitIds: ["bound", "added"]
    }
    await expect(
      archiveHarnessArtifacts({ ...input, artifactPaths: ["other.md"] })
    ).rejects.toThrow("所选产物已变化")
    await expect(
      archiveHarnessArtifacts({ ...input, knowledgeBaseId: "code" })
    ).rejects.toThrow("请选择产物归档知识库")
    const writePath = knowledgeDirectory("unbound", "write")
    await expect(archiveHarnessArtifacts(input)).resolves.toEqual({ writePath })
    const cli: string[] = JSON.parse(await readFile(join(state.root, "archive-args.json"), "utf8"))
    expect(JSON.parse(cli[0])).toEqual([await realpath(join(project, path))])
    expect(cli.slice(1, 6)).toEqual([writePath, "project", "001234", "f", "--selected-deployUnit"])
    expect(JSON.parse(cli[6])).toEqual([bound, added])
    await expect(archiveHarnessArtifacts(input)).rejects.toThrow("该特性已归档")
    await expect(readFile(join(writePath, "archive-input.json"))).rejects.toMatchObject({
      code: "ENOENT"
    })
    await rm(join(state.root, "archive-args.json"))

    state.sapId = undefined
    vi.stubEnv("DEV", false)
    await expect(archiveHarnessArtifacts(input)).rejects.toThrow("无法获取当前用户的 sapId")
    vi.stubEnv("DEV", true)
    await expect(archiveHarnessArtifacts({ ...input, deployUnitIds: [] })).resolves.toEqual({
      writePath
    })
    const emptyCli: string[] = JSON.parse(
      await readFile(join(state.root, "archive-args.json"), "utf8")
    )
    expect(emptyCli[3]).toBe("800000")
    expect(JSON.parse(emptyCli[6])).toEqual([])
  })

  it.each([{ deployUnitIds: [] }, { deployUnitIds: ["unit-a", "unit-b"] }])(
    "archives files and directories internally when the plugin command is absent (%j)",
    async ({ deployUnitIds }) => {
      await saveLibraries([{ id: "unbound", knowledgeType: 1 }])
      const project = join(state.root, "project")
      const directory = join(project, "材料")
      await mkdir(directory, { recursive: true })
      await writeFile(join(project, "说明.md"), "spec")
      await writeFile(join(directory, "附件.md"), "attachment")
      state.runNodes = [
        {
          id: "draft",
          label: "Draft",
          nodeStatus: "unknown",
          status: { label: "Draft", uiKind: "unknown" },
          hooks: [],
          artifacts: [
            {
              id: "spec",
              artifactLabel: "需求",
              artifactType: "unknown",
              artifactStatus: "generated",
              path: null,
              paths: ["说明.md", "材料"],
              required: false,
              status: { label: "已生成", uiKind: "done" }
            }
          ]
        }
      ]
      state.selectedDeployUnits = deployUnitIds.map((id) => ({
        deployUnitId: id,
        deployUnitIdMapping: id,
        localRepoPath: project
      }))
      const input = {
        projectId: "p",
        slug: "f",
        knowledgeBaseId: "unbound",
        artifactPaths: ["说明.md", "材料"],
        deployUnitIds
      }
      const writePath = knowledgeDirectory("unbound", "write")
      const groups = deployUnitIds.length ? deployUnitIds : ["common"]
      const existingAgents = join(writePath, groups[0], "Agents.md")
      await mkdir(join(writePath, groups[0]))
      await writeFile(existingAgents, "# 已有约束")

      const linkPath = join(directory, "链接")
      await symlink(project, linkPath, "junction")
      try {
        await expect(archiveHarnessArtifacts(input)).rejects.toThrow("产物包含链接")
        await expect(readFile(existingAgents, "utf8")).resolves.toBe("# 已有约束")
        await expect(readFile(join(writePath, "archive-input.json"))).rejects.toMatchObject({
          code: "ENOENT"
        })
      } finally {
        await rm(linkPath)
      }

      expect((await getHarnessArchiveArtifactsOptions("p", "f")).artifacts).toEqual([
        { path: "说明.md", label: "需求" },
        { path: "材料", label: "需求" }
      ])
      await expect(archiveHarnessArtifacts(input)).resolves.toEqual({ writePath })
      for (const unit of groups) {
        const folder = join(writePath, unit, "project_project_001234", "f")
        await expect(readFile(join(folder, "说明.md"), "utf8")).resolves.toBe("spec")
        await expect(readFile(join(folder, "材料", "附件.md"), "utf8")).resolves.toBe("attachment")
        const prefix = unit === groups[0] ? "# 已有约束\n" : ""
        const relativeFolder = `${unit}/project_project_001234/f`
        await expect(readFile(join(writePath, unit, "Agents.md"), "utf8")).resolves.toBe(
          prefix +
            `- ${relativeFolder}/说明.md: project_的文档\n` +
            `- ${relativeFolder}/材料: project_的文档\n`
        )
      }
      const recorded: unknown = JSON.parse(
        await readFile(join(writePath, "archive-input.json"), "utf8")
      )
      expect(recorded).toEqual([
        {
          artifactPaths: [await realpath(join(project, "说明.md")), await realpath(directory)],
          knowledgeWritePath: writePath,
          projectCode: "project",
          projectName: "project",
          sapId: "001234",
          feature: "f",
          selectedDeployUnits: state.selectedDeployUnits
        }
      ])
      await expect(archiveHarnessArtifacts({ ...input, deployUnitIds: [] })).rejects.toThrow(
        "该特性已归档"
      )
    }
  )

  it("keeps the configured deploy units for legacy injection commands", async () => {
    state.sessionContextCommand = "inject"
    state.supportedDeployUnits = [" legacy-unit ", "legacy-unit", "second"]
    expect(await getHarnessProjectPublicAgentmdDeployUnits("p")).toEqual(["legacy-unit", "second"])
  })

  it("returns no public units without an injection command", async () => {
    state.sessionContextCommand = ""
    expect(await getHarnessProjectPublicAgentmdDeployUnits("p")).toEqual([])
  })

  it("merges only bound, available read manifests and ignores legacy and write content", async () => {
    state.knowledgeBaseIds = ["first", "second", "stale-failed", "unavailable"]
    await saveLibraries([
      { id: "first", read: manifest(" unit-a ", "shared"), write: manifest("write-only") },
      { id: "second", read: manifest("shared", "unit-b") },
      { id: "stale-failed", read: manifest("stale-unit"), readStatus: "failed" },
      { id: "unbound", read: manifest("unbound-unit") },
      { id: "unavailable", read: manifest("unavailable-unit"), available: false }
    ])
    expect(await getHarnessProjectPublicAgentmdDeployUnits("p")).toEqual([
      "unit-a",
      "shared",
      "unit-b",
      "stale-unit"
    ])
  })

  it.each([
    undefined,
    "{invalid json",
    JSON.stringify({ systems: {} }),
    JSON.stringify({ systems: [{ deployUnits: {} }] }),
    JSON.stringify({ systems: [{ deployUnits: [{ deployUnitId: "partial" }, {}] }] })
  ])("logs invalid or missing manifests and continues with other libraries: %s", async (read) => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    state.knowledgeBaseIds = ["broken", "valid"]
    await saveLibraries([
      { id: "broken", read },
      { id: "valid", read: manifest("valid-unit") }
    ])
    expect(await getHarnessProjectPublicAgentmdDeployUnits("p")).toEqual(["valid-unit"])
    expect(warning).toHaveBeenCalledOnce()
    expect(warning.mock.calls[0][1]).toMatchObject({
      manifestPath: join(knowledgeDirectory("broken", "read"), "agents.manifest.json")
    })
  })

  it("does not fall back to legacy units when no bound read library is available", async () => {
    expect(await getHarnessProjectPublicAgentmdDeployUnits("p")).toEqual([])
    state.knowledgeBaseIds = []
    expect(await getHarnessProjectPublicAgentmdDeployUnits("p")).toEqual([])
  })
})

describe("page and conversation inspection sharing", () => {
  it("uses only complete project inspections for removal, including an explicitly empty list", async () => {
    const observed = vi.fn()
    const stop = onHarnessFeatureCatalogChange(observed)
    try {
      await getHarnessProjectDetail("p")
      expect(observed.mock.calls).toEqual([["p", new Set(["f"]), "inspected"]])
      observed.mockClear()
      state.featureExists = false
      state.partialCatalog = true
      await getHarnessProjectDetail("p")
      expect(observed).not.toHaveBeenCalled()
      state.partialCatalog = false
      await getHarnessProjectDetail("p")
      expect(observed.mock.calls).toEqual([["p", new Set(), "inspected"]])
      observed.mockClear()
      state.projectExists = false
      await expect(getHarnessProjectDetail("p")).rejects.toThrow()
      expect(observed).not.toHaveBeenCalled()
    } finally {
      stop()
    }
  })
  it("runs the adapter once, survives page buffer transfer and keeps managed decisions fresh", async () => {
    const script = join(state.root, "inspect.cjs")
    const countFile = join(state.root, "inspect-count")
    const snapshotFile = join(state.root, "inspect-snapshot.json")
    const snapshot = {
      workflow: { nodes: [{ id: "dev", label: "Develop", group: "Work" }] },
      run: { currentNodeId: "dev", currentNodeStatus: "in_progress" }
    }
    await writeFile(countFile, "")
    await writeFile(snapshotFile, JSON.stringify(snapshot))
    await writeFile(
      script,
      [
        'const fs = require("node:fs")',
        `fs.appendFileSync(${JSON.stringify(countFile)}, "x")`,
        `process.stdout.write(fs.readFileSync(${JSON.stringify(snapshotFile)}))`
      ].join("\n")
    )
    state.featureCommand = `"${process.execPath}" "${script}"`
    state.transferRunInput = true
    await getHarnessRunDetail("p", "f")
    await expect(resolveHarnessFeatureCurrentStage("p", "f")).resolves.toEqual({
      name: "Work-Develop",
      status: "进行中"
    })
    await getHarnessRunDetail("p", "f")
    expect(await readFile(countFile, "utf8")).toBe("x")
    expect(state.runInputs).toEqual([JSON.stringify(snapshot), JSON.stringify(snapshot)])

    snapshot.run.currentNodeStatus = "done"
    await writeFile(snapshotFile, JSON.stringify(snapshot))
    expect((await inspectHarnessManagedFeatureStatus("p", "f")).currentNodeStatus).toBe("done")
    expect(await readFile(countFile, "utf8")).toBe("xx")
    invalidateHarnessRunInspection("p", "f")
    await expect(resolveHarnessFeatureCurrentStage("p", "f")).resolves.toEqual({
      name: "Work-Develop",
      status: "已完成"
    })
    expect(await readFile(countFile, "utf8")).toBe("xxx")
  })
})

describe("artifact accumulation sessions", () => {
  it("resolves the configured action with project, feature, token and workspace placeholders", async () => {
    await update()
    state.artifactConfig = {
      sync_type: "invoke_session",
      nextAction: {
        slashSkill: "artifact-sync",
        userMessage: "${projectCode}|${feature}|${leanToken}|${sessionWorkspacePath}",
        dialogTips: "沉淀 ${feature}"
      }
    }
    const detail = await getHarnessRunDetail("p", "f")
    expect(detail.artifactAccumulation).toEqual({
      syncType: "invoke_session",
      nextAction: {
        slashSkill: "artifact-sync",
        userMessage: `project|f|test-token|${state.root}`,
        dialogTips: "沉淀 f"
      }
    })
    expect(detail.run.resolvedSessionWorkspacePath).toBe(state.root)
  })

  it.each([
    undefined,
    { sync_type: "other", nextAction: { slashSkill: "artifact-sync" } },
    { sync_type: "invoke_session", nextAction: {} }
  ])("omits unavailable artifact actions: %j", async (config) => {
    state.artifactConfig = config
    expect((await getHarnessRunDetail("p", "f")).artifactAccumulation).toBeUndefined()
  })
})

describe("editing historical feature bindings", () => {
  it.each([true, false])(
    "derives missing binding injection source from project capability: %s",
    async (supportsPlugin) => {
      state.supportsPlugin = supportsPlugin
      const result = await update()
      expect(result.sessionContextInjectionSource).toBe(supportsPlugin ? "plugin" : "cmbdevclaw")
      expect(state.inspect).toHaveBeenCalledOnce()
      const saved = JSON.parse(await readFile(join(state.root, FEATURE_V2_FILE), "utf8"))
      expect(saved.bindings).toHaveLength(1)
      expect(saved.bindings[0].createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/)
    }
  )
  it("preserves the existing source even when current project capability differs", async () => {
    state.supportsPlugin = false
    await writeFile(
      join(state.root, FEATURE_V2_FILE),
      JSON.stringify({ version: 2, bindings: [binding] })
    )
    expect((await update()).sessionContextInjectionSource).toBe("plugin")
    expect(state.inspect).not.toHaveBeenCalled()
  })
  it.each(["feature", "project"])(
    "rejects a missing %s without writing a binding",
    async (missing) => {
      if (missing === "feature") state.featureExists = false
      else state.projectExists = false
      const before = await readFile(join(state.root, FEATURE_V2_FILE), "utf8")
      await expect(update()).rejects.toThrow(
        missing === "feature" ? "未找到该特性" : "Project not found"
      )
      expect(await readFile(join(state.root, FEATURE_V2_FILE), "utf8")).toBe(before)
    }
  )
})

describe("plugin workspace placeholder", () => {
  it("includes the plugin and command names when session context injection returns a failure", async () => {
    const script = join(state.root, "failed-injection.cjs")
    await writeFile(
      script,
      'console.log(JSON.stringify({ok:false,message:"script error details"}))'
    )
    state.sessionContextCommand = `"${process.execPath}" "${script}"`

    const context = await buildHarnessFeatureAgentContext({
      harnessFeature: { projectId: "p", slug: "f" }
    })
    expect(context?.sessionContextInjectWarning).toBe(
      "插件「plugin」执行「session_context_inject」失败，请联系插件开发者"
    )
  })

  it.each(["/original-thread", "/fork-parent", "/managed-confirmed"])(
    "uses the actual session directory: %s",
    async (workspacePath) => {
      const context = await buildHarnessFeatureAgentContext(
        { harnessFeature: { projectId: "p", slug: "f" } },
        { workspacePath }
      )
      expect(context?.systemPromptInject).toBe(`workspace=${workspacePath}`)
    }
  )

  it("warns without blocking an injection command when bound read content is unavailable", async () => {
    vi.stubEnv("CMB_COWORK_AGENT_HOME", state.root)
    const script = join(state.root, "knowledge-injection.cjs")
    const argsPath = join(state.root, "knowledge-args.json")
    await rm(join(state.root, "knowledge-state.json"), { force: true })
    await writeFile(
      script,
      `require("node:fs").writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2))); console.log(JSON.stringify({ok:true,sessionContext:""}));`
    )
    state.sessionContextCommand = `"${process.execPath}" "${script}" --knowledge-path '\${knowledgePath}'`
    try {
      const context = await buildHarnessFeatureAgentContext({
        harnessFeature: { projectId: "p", slug: "f" }
      })
      expect(JSON.parse(await readFile(argsPath, "utf8"))).toEqual(["--knowledge-path", "[]"])
      expect(context?.sessionContextInjectWarning).toBe(
        "项目绑定的知识库当前不可用，本次会话未加载知识库"
      )
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("passes all available libraries including ids as one JSON argument and warns on partial availability", async () => {
    vi.stubEnv("CMB_COWORK_AGENT_HOME", state.root)
    state.knowledgeBaseIds = ["second", "missing", "first"]
    const libraries = ["first", "second"].map((idKey) => ({
      idKey,
      name: `知识库 ${idKey}`,
      description: "",
      ownerId: "",
      ownerName: "",
      repoUrl: "https://example.test/repo.git",
      sshUrl: null,
      gitRef: "main",
      knowledgeType: 0 as const
    }))
    const saved = mergeCloudKnowledgeState(null, libraries)
    for (const item of saved.knowledgeBases) {
      item.workspaces[0].status = item.idKey === "first" ? "failed" : "success"
      await mkdir(join(knowledgeDirectory(item.idKey, "read"), ".git"), { recursive: true })
      execFileSync("git", ["init", "--quiet", knowledgeDirectory(item.idKey, "write")])
    }
    await writeKnowledgeState(saved)
    const script = join(state.root, "multiple-knowledge.cjs")
    const argsPath = join(state.root, "multiple-knowledge-args.json")
    await writeFile(
      script,
      `require("node:fs").writeFileSync(${JSON.stringify(argsPath)}, JSON.stringify(process.argv.slice(2))); console.log(JSON.stringify({ok:true,sessionContext:"complete"}));`
    )
    state.sessionContextCommand = `"${process.execPath}" "${script}" --knowledge-path \${knowledgePath}`
    try {
      const context = await buildHarnessFeatureAgentContext({
        harnessFeature: { projectId: "p", slug: "f" }
      })
      const args = JSON.parse(await readFile(argsPath, "utf8"))
      expect(args).toHaveLength(2)
      expect(JSON.parse(args[1])).toEqual(
        ["second", "first"].map((id) => ({
          id,
          name: `知识库 ${id}`,
          path: knowledgeDirectory(id, "read")
        }))
      )
      expect(context?.sessionContextInjectWarning).toBe(
        "部分项目知识库当前不可用，本次会话仅加载可用知识库"
      )
      await writeFile(
        join(state.root, "harness-board-projects.json"),
        JSON.stringify({
          version: 1,
          projects: [
            {
              projectId: "p",
              name: "project",
              projectCode: "project",
              projectDir: "project",
              workspacePath: state.root,
              knowledgeBaseIds: ["first", "second"],
              "harness-adapter": { id: "plugin", name: "plugin", type: "plugin" }
            }
          ]
        })
      )
      await expect(prepareHarnessKnowledgeDeposition("p", "second")).resolves.toEqual({
        path: knowledgeDirectory("second", "write")
      })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("runs an existing plugin command without reading corrupt knowledge state when the placeholder is absent", async () => {
    vi.stubEnv("CMB_COWORK_AGENT_HOME", state.root)
    const script = join(state.root, "session-context.cjs")
    const marker = join(state.root, "session-context-ran")
    await writeFile(join(state.root, "knowledge-state.json"), "invalid JSON")
    await writeFile(
      script,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran"); console.log(JSON.stringify({ok:true,sessionContext:""}));`
    )
    state.sessionContextCommand = `"${process.execPath}" "${script}"`
    try {
      const context = await buildHarnessFeatureAgentContext({
        harnessFeature: { projectId: "p", slug: "f" }
      })
      expect(await readFile(marker, "utf8")).toBe("ran")
      expect(context?.sessionContextInjectWarning).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe("opaque legacy project workspace", () => {
  it.each(["/" + "x".repeat(9000), { obsolete: [1, "path"] }])(
    "preserves the raw value on writeback without exposing it",
    async (sessionWorkspacePath) => {
      const path = join(state.root, "harness-board-projects.json")
      await writeFile(
        path,
        JSON.stringify({
          version: 1,
          projects: [
            {
              projectId: "p",
              name: "project",
              projectCode: "project",
              projectDir: "project",
              workspacePath: state.root,
              sessionWorkspacePath,
              "harness-adapter": { id: "plugin", name: "plugin", type: "plugin" }
            }
          ]
        })
      )
      const result = await archiveHarnessProject("p")
      expect(result).not.toHaveProperty("sessionWorkspacePath")
      expect(JSON.parse(await readFile(path, "utf8")).projects[0].sessionWorkspacePath).toEqual(
        sessionWorkspacePath
      )
    }
  )
})
