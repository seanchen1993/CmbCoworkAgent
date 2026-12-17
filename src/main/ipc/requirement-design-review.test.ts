import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { expect, it, vi } from "vitest"
import type {
  DesignPageSelector,
  RequirementDesignPageRecord
} from "../../shared/requirement-design-source"
import { createDesignState, type DesignSessionSnapshot } from "../../shared/managed-design-session"
import {
  createRequirementDesignReader,
  requirementDesignPageKey
} from "../services/design/requirement-source"
import { writeDesignSourceBundle } from "../services/design/requirement-baseline"
import { resolveDesignHandoffPrototypes } from "./requirement-design-review"
import type { RequirementIndexItem } from "./requirements"

const fixture = vi.hoisted(() => ({ root: "" }))
vi.mock("electron", () => ({}))
vi.mock("../db", () => ({}))
vi.mock("../storage", () => ({ getOpenworkDir: () => fixture.root }))
vi.mock("../services/design/canvas/editor-host", () => ({}))

it("resolves the bound live file, verifies accepted archive fallback, and omits a corrupt archive", async () => {
  fixture.root = await realpath(await mkdtemp(path.join(tmpdir(), "cmb-requirement-handoff-")))
  try {
    const reqId = "req_handoff"
    const sessionId = "ds_handoff"
    const designRoot = path.join(fixture.root, "design")
    const requirementRoot = path.join(fixture.root, "requirement")
    const projectRoot = path.join(fixture.root, "project")
    const artifact = path.join(designRoot, ".cmb-design", sessionId + "_design-main", "index.html")
    const selector: DesignPageSelector = { kind: "html", sessionId, variationId: null }
    const pageKey = requirementDesignPageKey(selector)
    const html = "<main>Live original</main>"
    await Promise.all(
      [path.dirname(artifact), requirementRoot, projectRoot].map((directory) =>
        mkdir(directory, { recursive: true })
      )
    )
    await writeFile(artifact, html)
    const prd = path.join(requirementRoot, "accepted.md")
    await writeFile(prd, "# Accepted PRD")
    const bundle = await writeDesignSourceBundle(
      path.join(fixture.root, "requirements", "design-review", reqId, "gen_accepted"),
      pageKey,
      "index.html",
      [{ path: "index.html", data: "<main>Accepted snapshot</main>" }]
    )
    const snapshot: DesignSessionSnapshot = {
      id: sessionId,
      seq: 1,
      meta: { id: sessionId, kind: "prompt", title: "Source design", createdAt: 1, updatedAt: 1 },
      state: {
        ...createDesignState(),
        html,
        artifactPath: artifact,
        requirementOrigin: { kind: "prompt", generationScope: "full" }
      },
      workspacePath: designRoot,
      activeRunId: null,
      lastSeenSeq: 1
    }
    const reader = createRequirementDesignReader({
      available: () => undefined,
      getSession: () => snapshot,
      readCanvas: async () => {
        throw new Error("unexpected canvas")
      }
    })
    const page: RequirementDesignPageRecord = {
      pageKey,
      sessionId,
      selector,
      title: "Source design",
      htmlFile: artifact,
      origin: "prompt",
      generationScope: "full",
      reviewSnapshot: { generationId: "gen_accepted", sha256: bundle.sha256 }
    }
    const item: RequirementIndexItem = {
      reqId,
      title: "Test",
      systemId: "system",
      threadIds: [],
      developmentThreadIds: [],
      requirementPath: requirementRoot,
      createdAt: "",
      updatedAt: "",
      source: { type: "text", fileName: "Design", design: { pages: [page] } },
      prdManifest: {
        prd: {
          name: "",
          status: "generated",
          description: "",
          file: "accepted.md",
          needDesign: "",
          htmlId: "",
          htmlFile: ""
        },
        functions: [
          {
            fr: "FR1",
            name: "Test",
            file: "fn.md",
            description: "",
            keywords: [],
            needDesign: "1",
            htmlId: sessionId,
            htmlFile: artifact,
            prototypeDesignPageKey: pageKey
          }
        ]
      }
    }
    const readFromFeature = async (file: string) => {
      const content = await readFile(path.resolve(projectRoot, file), "utf8")
      return content
    }
    const [live] = await resolveDesignHandoffPrototypes(item, reader.read)
    expect(live.revision).toBe("live")
    if (live.revision === "missing") throw new Error("Expected a live prototype")
    expect(live.path).toBe(artifact)
    expect(await readFromFeature(live.path)).toContain("Live original")

    snapshot.state.requirementOrigin = { kind: "web_reference", generationScope: "full" }
    const [replaced] = await resolveDesignHandoffPrototypes(item, reader.read)
    expect(replaced.revision).toBe("snapshot")
    await rm(artifact)
    const [archived] = await resolveDesignHandoffPrototypes(item, reader.read)
    expect(archived.revision).toBe("snapshot")
    if (archived.revision === "missing") throw new Error("Expected an accepted snapshot")
    expect(await readFromFeature(archived.path)).toContain("Accepted snapshot")

    await writeFile(archived.path, "<main>Unverified archive</main>")
    const [missing] = await resolveDesignHandoffPrototypes(item, reader.read)
    expect(missing).toEqual({
      pageKey,
      title: "Source design",
      revision: "missing",
      state: "missing"
    })
    expect(await readFromFeature(prd)).toBe("# Accepted PRD")

    item.prdManifest!.functions[0].prototypeDesignPageKey = undefined
    expect(await resolveDesignHandoffPrototypes(item, reader.read)).toEqual([])
  } finally {
    await rm(fixture.root, { recursive: true, force: true })
  }
})
