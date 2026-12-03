import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import {
  createDesignState,
  DESIGN_SYNCED_CONTEXT_HEADER,
  type DesignSessionSnapshot
} from "../../shared/managed-design-session"
import { NativeSqliteAdapter } from "../db/native-sqlite-adapter"
import { resolveDesignArtifactLayout } from "../services/design/design-package"
import { recoverDesignDraftCheckpoint } from "../services/design/draft-resume"
import { DesignSessionStore } from "../services/design/session-store"
import { scanStorageTree } from "./filesystem"
import { validateDataFiles } from "./validate"

it("reopens design outputs, drafts and retries in the moved workspace with the source offline", async () => {
  const temp = await realpath(await mkdtemp(join(tmpdir(), "design-session-migration-")))
  const source = join(temp, "original"),
    target = join(temp, "moved")
  const workspace = join("project-workspaces", "Design")
  const filename = "cmbcoworkagent.sqlite"
  const session = "ds_example"
  const output = join(workspace, ".cmb-design", session + "_design-main", "index.html")
  const draft = join(dirname(output), ".draft-example.html")
  const skill = join("skills", "example", "SKILL.md")
  const external = join(temp, "external.md")
  const originalText = "Example text citing " + join(source, output)
  const context = join(workspace, ".cmb-design", session, "context", "attachments")
  const attachment = join(context, "brief.md")
  const prompt = (root: string) =>
    originalText +
    DESIGN_SYNCED_CONTEXT_HEADER +
    [
      "参考页面：https://example.org/",
      "原始页面快照（含相邻资源）：" + join(root, output),
      "请结合用户需求使用此页面作为参考，页面资源相对于原始快照所在目录解析。",
      "[Workspace attachment directory]",
      join(root, context),
      "- brief.md: " + join(root, attachment),
      "",
      "---",
      originalText
    ].join("\n")
  const html =
    '<!doctype html><html><head><title>Example</title></head><body><main data-design-section="intro">Example</main></body></html>'
  let db: NativeSqliteAdapter | undefined
  try {
    for (const file of [output, draft, skill, attachment]) {
      await mkdir(dirname(join(source, file)), { recursive: true })
      await writeFile(join(source, file), file === skill ? "Skill" : html)
    }
    db = new NativeSqliteAdapter(new DatabaseSync(join(source, filename)))
    db.run("CREATE TABLE threads(thread_id TEXT PRIMARY KEY)")
    const store = new DesignSessionStore(db)
    const snapshot: DesignSessionSnapshot = {
      id: session,
      seq: 1,
      workspacePath: join(source, workspace),
      activeRunId: "run",
      lastSeenSeq: 0,
      meta: {
        id: session,
        title: originalText,
        createdAt: 1,
        updatedAt: 1,
        artifactPath: join(source, output)
      },
      state: {
        ...createDesignState(),
        html,
        originalPrompt: prompt(source),
        attachedFiles: [
          {
            filename: "brief.md",
            filePath: join(source, attachment),
            content: originalText,
            mimeType: "text/markdown",
            size: 1,
            truncated: false
          }
        ],
        codeContext: [{ filename: join(source, attachment), content: originalText }],
        draftPreview: {
          runId: "run",
          revision: 1,
          html,
          draftPath: join(source, draft),
          phase: "sections",
          status: "incomplete",
          tweaks: null,
          sections: [],
          completedSections: [],
          totalSections: 0,
          createdAt: 1,
          updatedAt: 1
        },
        creationSelection: {
          method: "prompt",
          workspacePath: join(source, workspace),
          designSystemId: null,
          template: { mode: "none", name: null, html: null, path: null },
          requirement: {
            mode: "upload",
            namespaceId: null,
            pathName: null,
            requirement: null,
            implementationDetails: [],
            path: join(source, attachment)
          }
        },
        artifactPath: join(source, output),
        artifactMetadata: {
          artifactId: session,
          createdAt: "1",
          updatedAt: "1",
          htmlPath: join(source, output)
        },
        selectedSkill: { name: "example", description: originalText, path: join(source, skill) },
        messages: [
          { id: "user", role: "user", content: originalText },
          {
            id: "assistant",
            role: "assistant",
            content: originalText,
            executionEvents: [
              {
                id: "write",
                kind: "tool_call",
                name: "write_file",
                status: "success",
                timestamp: 1,
                args: { file_path: join(source, draft), content: originalText }
              }
            ]
          }
        ]
      }
    }
    store.save(snapshot, [], {
      requestId: "request",
      designSessionId: session,
      kind: "agent",
      prompt: prompt(source),
      sourceArtifactPath: join(source, output),
      skill: { name: "external", path: external },
      rollback: { retrySkill: { name: "example", path: join(source, skill) } }
    })
    const pendingHtml = html.replace("Example</main>", "Revision 2</main>")
    store.save({
      ...snapshot,
      state: { ...snapshot.state, html: pendingHtml, artifactRevision: 2 }
    }, [])
    expect(store.pendingProjections()).toEqual([{ id: session, revision: 2 }])
    db.close()
    db = undefined
    await copyFile(join(source, filename), join(source, filename + ".bak"))
    const tree = await scanStorageTree(source)
    await cp(source, target, { recursive: true })
    await validateDataFiles(source, target, target, tree)
    await rename(source, source + "-offline")
    for (const suffix of ["", ".bak"]) {
      db = new NativeSqliteAdapter(new DatabaseSync(join(target, filename + suffix)))
      const moved = new DesignSessionStore(db)
      expect(moved.pendingProjections()).toEqual([{ id: session, revision: 2 }])
      const reopened = moved.get(session)!
      expect(reopened.meta).toMatchObject({
        title: originalText,
        artifactPath: join(target, output)
      })
      expect(reopened.state).toMatchObject({
        originalPrompt: prompt(target),
        attachedFiles: [{ filePath: join(target, attachment), content: originalText }],
        codeContext: [{ filename: join(target, attachment), content: originalText }],
        draftPreview: { draftPath: join(target, draft), html },
        creationSelection: {
          workspacePath: join(target, workspace),
          requirement: { path: join(target, attachment) }
        },
        html: pendingHtml,
        artifactPath: join(target, output),
        selectedSkill: { path: join(target, skill) },
        artifactMetadata: { htmlPath: join(target, output) }
      })
      expect(moved.latestRequest(session)).toMatchObject({
        prompt: prompt(target),
        sourceArtifactPath: join(target, output),
        skill: { path: external },
        rollback: { retrySkill: { path: join(target, skill) } }
      })
      const layout = resolveDesignArtifactLayout({
        sessionId: session,
        workspacePath: reopened.workspacePath,
        artifactPath: reopened.state.artifactPath,
        fallbackRootDir: temp
      })
      expect(layout.entryFilePath).toBe(reopened.state.artifactPath)
      expect(await readFile(layout.entryFilePath, "utf8")).toBe(html)
      expect(reopened.state.messages[1].executionEvents?.[0].args?.content).toBe(originalText)
      expect(
        recoverDesignDraftCheckpoint(
          layout.workspaceRoot,
          layout.entryFilePath,
          reopened.state.messages,
          layout.draftDir
        )?.draftPath
      ).toBe(join(target, draft))
      db.close()
      db = undefined
    }
  } finally {
    db?.close()
    await rm(temp, { recursive: true, force: true })
  }
})
