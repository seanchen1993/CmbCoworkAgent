import { expect, it, vi } from "vitest"
import { evolutionApi } from "../api/evolution"

it("queries adopted skill history after relocation while retaining remote and external paths", async () => {
  const store = new Map<string, string>()
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value)
  })
  vi.stubGlobal("window", {
    api: {
      storageManagement: {
        requirementMoves: () => [
          { source: "C:\\old", target: "E:\\new" },
          { source: "D:\\middle", target: "E:\\new" }
        ]
      }
    }
  })
  const remotePath = "C:\\old\\remote\\bundle"
  const candidate = {
    candidate_id: "custom",
    run_id: "run",
    status: "published",
    recommendation: null,
    base_skill_id: null,
    full_bundle_path: remotePath,
    files_changed: [],
    source_trace_ids: [],
    source_thread_ids: [],
    skill_name: "custom",
    evolution_status: "published",
    auto_optimized: true
  }
  try {
    const mixed = [
      [
        "custom",
        "c:/OLD/skill-backups/cloud-evolution/custom-1",
        "E:\\new\\skill-backups\\cloud-evolution\\custom-1"
      ],
      [
        "middle",
        "D:\\middle\\skill-backups\\cloud-evolution\\middle-1",
        "E:\\new\\skill-backups\\cloud-evolution\\middle-1"
      ],
      ["external", "C:\\old\\checkout\\backup", "C:\\old\\checkout\\backup"],
      [
        "other-id",
        "C:\\old\\skill-backups\\cloud-evolution\\someone-else",
        "C:\\old\\skill-backups\\cloud-evolution\\someone-else"
      ]
    ]
    for (const [id, path] of mixed) {
      evolutionApi.markCandidateAdopted({
        candidate_id: id,
        skill_name: id,
        adopted_at: "2026-01-01",
        backup_id: id + "-1",
        backup_path: path,
        candidate: { ...candidate, candidate_id: id, skill_name: id }
      })
    }
    vi.spyOn(evolutionApi, "listCandidates").mockRejectedValue(new Error("offline"))
    const history = await evolutionApi.listAvailableUpdates([])
    expect([...store.values()][0]).toContain("c:/OLD/skill-backups/cloud-evolution/custom-1")
    for (const [id, , expected] of mixed) {
      expect(history.find((item) => item.candidate_id === id)).toMatchObject({
        full_bundle_path: remotePath,
        local_backup_id: id + "-1",
        local_backup_path: expected
      })
    }
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  }
})
