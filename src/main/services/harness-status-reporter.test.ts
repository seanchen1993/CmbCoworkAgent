import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { HarnessProjectListItem } from "../../shared/harness-board-types"
import type { ProjectBotBinding } from "../bots/telemetry-store"

const service = vi.hoisted(() => ({
  listHarnessProjects: vi.fn(),
  getHarnessProjectDetails: vi.fn(),
  getHarnessProjectAdapterSnapshot: vi.fn()
}))
vi.mock("../harness-board/service", () => service)
vi.mock("./event-reporter", () => ({
  buildEvent: (eventName: string, eventCategory: string, properties: unknown) => ({
    eventName,
    eventCategory,
    properties
  })
}))
import { reportProjectSnapshotNow } from "./harness-status-reporter"

const project = (isTestProject?: boolean) =>
  ({ projectId: "p1", name: "project", isTestProject }) as HarnessProjectListItem
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  vi.stubEnv("VITE_ES_NODES", "http://es.test")
  vi.stubEnv("VITE_API_TRACE_BASE_URL", "http://relay.test")
  vi.stubEnv("VITE_ES_USERNAME", "")
  vi.stubEnv("VITE_ES_PASSWORD", "")
  service.getHarnessProjectDetails.mockResolvedValue({ p1: { runs: [] } })
  service.getHarnessProjectAdapterSnapshot.mockResolvedValue(null)
  fetchMock = vi.fn(async () => new Response("{}", { status: 200 }))
  vi.stubGlobal("fetch", fetchMock)
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.clearAllMocks()
})

describe("project Bot snapshot reporting", () => {
  const first = "2026-11-10T01:23:45.000Z"
  const managed = { botManaged: true, botId: "bot-a", botFirstBoundAt: first }
  const released = { botManaged: false, botId: null, botFirstBoundAt: first }
  const never = { botManaged: false, botId: null, botFirstBoundAt: null }
  const body = (index: number) => JSON.parse(fetchMock.mock.calls[index][1].body)

  async function start(bindings: Record<string, ProjectBotBinding>) {
    vi.resetModules()
    vi.useFakeTimers()
    const reporter = await import("./harness-status-reporter")
    const read = vi.fn((ids: readonly string[]) => new Map(ids.map(id => [id, bindings[id]])))
    reporter.startHarnessStatusReporter(read)
    service.listHarnessProjects.mockResolvedValue(
      Object.keys(bindings).map(projectId => ({ ...project(false), projectId }))
    )
    return { read, report: reporter.reportProjectSnapshotNow }
  }

  it("enriches existing projects with one read per poll, including previously unbound projects", async () => {
    const { read } = await start({ p1: managed, p2: released, p3: never })
    await vi.advanceTimersByTimeAsync(90_000)
    expect(read.mock.calls).toEqual([[["p1", "p2", "p3"]]])
    expect(fetchMock).toHaveBeenCalledTimes(3)
    for (const [i, binding] of [managed, released, never].entries()) {
      expect(body(i).document.properties).toMatchObject(binding)
      expect(body(i).document.eventName).toBe("harness.project.snapshot")
    }
  })

  it("includes archived bindings through day seven and skips them on later polls", async () => {
    const { read } = await start({ active: managed, recent: released, old: managed })
    vi.setSystemTime(new Date("2026-12-08T00:00:00.000Z"))
    const archived = (projectId: string, updateAt: string) => ({
      ...project(), projectId, lifecycle: { status: "archived", updateAt }
    })
    service.listHarnessProjects.mockResolvedValue([
      { ...project(), projectId: "active" },
      archived("recent", "2026-12-01T00:01:30.000Z"),
      archived("old", "2026-11-01T00:00:00.000Z")
    ])
    await vi.advanceTimersByTimeAsync(90_000)
    expect(read.mock.calls).toEqual([[["active", "recent"]]])
    expect(body(1).document.properties).toMatchObject({ projectId: "recent", ...released })
    await vi.advanceTimersByTimeAsync(20 * 60_000)
    expect(read.mock.calls[1]).toEqual([["active"]])
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(body(2).document.properties).toMatchObject({ projectId: "active", ...managed })
  })

  it("keeps the latest binding when an immediate report overlaps a delayed poll", async () => {
    const bindings: Record<string, ProjectBotBinding> = { p1: managed, p2: managed }
    const { report } = await start(bindings)
    let release!: (response: Response) => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve }))
    await vi.advanceTimersByTimeAsync(90_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    bindings.p1 = released
    bindings.p2 = released
    const pending = report("p1")
    await report("p2")
    expect(fetchMock).toHaveBeenCalledTimes(2)
    release(new Response("{}"))
    await pending
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(body(0).document.properties).toMatchObject(managed)
    for (const i of [1, 2, 3]) expect(body(i).document.properties).toMatchObject(released)
  })

  it("updates only the Bot fields on an empty probe and avoids redundant ES writes", async () => {
    vi.stubEnv("VITE_API_TRACE_BASE_URL", "")
    const { report } = await start({ p1: released })
    const existing = (binding: ProjectBotBinding) => new Response(JSON.stringify({
      _source: { properties: { featureCount: 8, isTestProject: false, ...binding } }
    }))
    fetchMock.mockResolvedValueOnce(existing(managed))
    await report("p1")
    expect(fetchMock.mock.calls[0][0]).toContain("properties.botFirstBoundAt")
    expect(body(1)).toEqual({ doc: { properties: released } })
    fetchMock.mockResolvedValueOnce(existing(released))
    await report("p1")
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it("uses the same fields when the relay falls back to direct ES", async () => {
    const { report } = await start({ p1: managed })
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    await report("p1")
    expect(body(0).document.properties).toMatchObject(managed)
    expect(body(2).script.params.snapshot.properties).toMatchObject(managed)
  })

  it("does not report storage failure as an unlink or retry every project", async () => {
    const { read } = await start({ p1: managed, p2: released })
    read.mockImplementation(() => { throw new Error("storage unavailable") })
    await vi.advanceTimersByTimeAsync(90_000)
    expect(read).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(body(0).document.properties).not.toHaveProperty("botManaged")
    expect(body(1).document.properties).not.toHaveProperty("botFirstBoundAt")
  })
})

describe("test-project snapshot reporting", () => {
  it.each([true, false, undefined])(
    "reports metadata %s as a Boolean through the existing relay document",
    async (flag) => {
      service.listHarnessProjects.mockResolvedValue([project(flag)])
      await reportProjectSnapshotNow("p1")
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, request] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
      expect(url).toBe("http://relay.test/api/traces/project-snapshot")
      const payload = JSON.parse(request.body as string)
      expect(payload.document.properties.isTestProject).toBe(flag === true)
      expect(payload.preserveIfEmpty).toBe(true)
      expect(payload.docId).toBe("harness_project_p1")
    }
  )

  it("converts saved Beijing lifecycle times before sending the snapshot through the relay", async () => {
    service.listHarnessProjects.mockResolvedValue([
      {
        ...project(true),
        lifecycle: {
          status: "active",
          createAt: "2026-11-04 09:00:00",
          updateAt: "2026-11-04 15:19:16"
        }
      }
    ])
    await reportProjectSnapshotNow("p1")
    const [, request] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(JSON.parse(request.body as string).document.properties).toMatchObject({
      isTestProject: true,
      lifecycleCreatedAt: "2026-11-04T01:00:00.000Z",
      lifecycleUpdatedAt: "2026-11-04T07:19:16.000Z"
    })
  })

  it.each([true, false])(
    "changes classification to %s while preserving a non-empty snapshot on inspect failure",
    async (flag) => {
      vi.stubEnv("VITE_API_TRACE_BASE_URL", "")
      service.listHarnessProjects.mockResolvedValue([project(flag)])
      service.getHarnessProjectDetails.mockRejectedValueOnce(new Error("inspect failed"))
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ _source: { properties: { featureCount: 5, isTestProject: !flag } } })
        )
      )
      await reportProjectSnapshotNow("p1")
      expect(fetchMock).toHaveBeenCalledTimes(2)
      const [readUrl] = fetchMock.mock.calls[0] as unknown as [string]
      expect(readUrl).toContain("properties.features.slug")
      expect(readUrl).not.toContain("properties.features,")
      const [url, request] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
      expect(url).toContain("/_update/harness_project_p1")
      expect(request.method).toBe("POST")
      expect(JSON.parse(request.body as string)).toEqual({
        doc: { properties: { isTestProject: flag } }
      })
    }
  )

  it("does not add an ES write to an unchanged preserved snapshot", async () => {
    vi.stubEnv("VITE_API_TRACE_BASE_URL", "")
    service.listHarnessProjects.mockResolvedValue([project(true)])
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ _source: { properties: { featureCount: 5, isTestProject: true } } })
      )
    )
    await reportProjectSnapshotNow("p1")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("does not overwrite feature data when the existing snapshot cannot be read", async () => {
    vi.stubEnv("VITE_API_TRACE_BASE_URL", "")
    service.listHarnessProjects.mockResolvedValue([project(true)])
    fetchMock.mockRejectedValue(new Error("offline"))
    await reportProjectSnapshotNow("p1")
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("writes a new empty project with its flag and valid lifecycle times after 404", async () => {
    vi.stubEnv("VITE_API_TRACE_BASE_URL", "")
    service.listHarnessProjects.mockResolvedValue([
      {
        ...project(true),
        lifecycle: {
          status: "archived",
          createAt: "invalid legacy date",
          updateAt: "2026-11-04T07:19:16.000Z"
        }
      }
    ])
    fetchMock.mockResolvedValueOnce(new Response("{}", { status: 404 }))
    await reportProjectSnapshotNow("p1")
    const [url, request] = fetchMock.mock.calls[1] as unknown as [string, RequestInit]
    expect(url).toContain("/_update/harness_project_p1?retry_on_conflict=3")
    expect(request.method).toBe("POST")
    const body = JSON.parse(request.body as string)
    expect(body.scripted_upsert).toBe(true)
    expect(body.upsert).toEqual({})
    const properties = body.script.params.snapshot.properties
    expect(properties).toMatchObject({
      isTestProject: true,
      lifecycleUpdatedAt: "2026-11-04T07:19:16.000Z",
      featureCount: 0,
      features: []
    })
    expect(properties).not.toHaveProperty("lifecycleCreatedAt")
  })
})
