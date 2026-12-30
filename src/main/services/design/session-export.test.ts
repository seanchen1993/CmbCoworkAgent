import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import AdmZip from "adm-zip"
import { describe, expect, it } from "vitest"
import { safeConversationFileName } from "../../../shared/conversation-export"
import { createDesignState, type DesignSessionSnapshot } from "../../../shared/managed-design-session"
import {
  buildDesignSessionExport,
  formatDesignSessionMarkdown,
  writeDesignSessionZip
} from "./session-export"

function makeSnapshot(): DesignSessionSnapshot {
  const state = createDesignState()
  state.html = "<html>should never be exported</html>"
  state.inputValue = "composer draft must stay local"
  state.attachedImage = {
    base64: "data:image/png;base64,secret-bytes",
    mimeType: "image/png",
    previewUrl: "blob:secret-preview"
  }
  state.apiHistory = [{ role: "user", content: "legacy history must stay local" }]
  state.readOnlyTurns = [
    {
      runId: "answer-1",
      prompt: "说明当前页面",
      answer: "页面包含一个主操作按钮",
      createdAt: Date.UTC(2026, 0, 3, 1),
      artifactRevision: 7,
      canvasRevision: 4
    }
  ]
  state.artifactRevision = 7
  state.outputMode = "html"
  state.sourceInfo = { kind: "import_html", label: "入口 HTML", detail: "本地文件" }
  state.canvas = { source: "html", revision: 4, previewRevision: 3 }
  state.messages = [
    {
      id: "user-1",
      role: "user",
      content: "请生成一个页面",
      attachments: [{ filename: "brief.md", kind: "doc", meta: "需求说明" }],
      imageAttachmentIds: ["image-1"]
    },
    {
      role: "questions-prompt",
      content: "请选择页面风格",
      questionRound: {
        id: "round-1",
        questions: [{ id: "style", type: "chips", label: "风格", options: ["简洁"] }],
        answers: { style: "简洁" },
        skipped: false
      }
    },
    {
      id: "assistant-1",
      role: "assistant",
      content: "页面已生成",
      reasoning: "先整理页面结构",
      imageUrl: "data:image/png;base64,secret-message-image",
      imageUrls: ["blob:secret-message-preview"],
      tags: ["generation"],
      skillName: "design-helper",
      isIteration: true,
      errorCode: "",
      executionEvents: [
        {
          kind: "tool_call",
          id: "call-1",
          toolCallId: "tool-1",
          name: "write_file",
          args: { content: "x".repeat(2000) },
          status: "success",
          timestamp: 100
        },
        {
          kind: "tool_result",
          toolCallId: "tool-1",
          content: "y".repeat(5000),
          isError: true,
          status: "error",
          timestamp: 101
        }
      ]
    },
    { id: "empty", role: "assistant", content: "", isStreaming: true }
  ]
  return {
    id: "ds_export",
    seq: 5,
    meta: {
      id: "ds_export",
      title: "  销售/首页:*  ",
      createdAt: Date.UTC(2026, 0, 1, 1),
      updatedAt: Date.UTC(2026, 0, 2, 1),
      kind: "import_html",
      groupId: "group-1"
    },
    state,
    workspacePath: null,
    activeRunId: null,
    lastSeenSeq: 5
  }
}

describe("design session export", () => {
  it("normalizes the durable transcript and design metadata", () => {
    const payload = buildDesignSessionExport(makeSnapshot(), {
      exportedAt: "2026-12-30 10:00:00",
      group: {
        id: "group-1",
        title: "销售组",
        createdAt: Date.UTC(2026, 0, 1, 1),
        updatedAt: Date.UTC(2026, 0, 2, 1),
        sortOrder: 1,
        pinned: false,
        defaultDesignSystemId: null,
        defaultWorkspaceParentPath: null,
        defaultRequirementContext: null,
        defaultModelId: null,
        defaultOutputMode: "html"
      },
      goal: { state: null, events: [], latestCheckpoint: null }
    })

    expect(payload).toMatchObject({
      version: 1,
      mode: "design",
      exportedAt: "2026-12-30 10:00:00",
      thread: {
        threadId: "ds_export",
        title: "销售/首页:*",
        createdAt: "2026-01-01 09:00:00",
        updatedAt: "2026-01-02 09:00:00",
        workspacePath: null
      },
      design: {
        kind: "import_html",
        outputMode: "html",
        artifactRevision: 7,
        canvas: { source: "html", revision: 4, previewRevision: 3 },
        readOnlyTurns: [{ runId: "answer-1", answer: "页面包含一个主操作按钮" }],
        group: { id: "group-1", title: "销售组" },
        goal: { state: null, latestCheckpoint: null, events: [] }
      }
    })
    expect(payload.messages).toHaveLength(3)
    expect(payload.messages[1]).toMatchObject({
      id: "message-2",
      role: "assistant",
      designRole: "questions-prompt"
    })
    expect(payload.messages[0].attachments).toEqual([
      { filename: "brief.md", kind: "doc", meta: "需求说明" }
    ])
    expect(payload.messages[0].imageAttachmentIds).toEqual(["image-1"])
    expect(payload.messages[2].executionEvents?.[0]).toMatchObject({
      kind: "tool_call",
      argsTruncated: true
    })
    expect(payload.messages[2].executionEvents?.[1]).toMatchObject({
      kind: "tool_result",
      contentTruncated: true,
      isError: true
    })
    const serialized = JSON.stringify(payload)
    expect(serialized).not.toContain("should never be exported")
    expect(serialized).not.toContain("secret-bytes")
    expect(serialized).not.toContain("secret-preview")
    expect(serialized).not.toContain("legacy history must stay local")
  })

  it("formats question prompts and execution events in markdown", () => {
    const markdown = formatDesignSessionMarkdown(
      buildDesignSessionExport(makeSnapshot(), { exportedAt: "2026-12-30 10:00:00" })
    )
    expect(markdown).toContain("## Question Prompt")
    expect(markdown).toContain("### Reasoning")
    expect(markdown).toContain("### Execution Events")
    expect(markdown).toContain("write_file")
    expect(markdown).toContain("[truncated]")
  })

  it("writes the compatible three-file ZIP and normalizes filenames", () => {
    const directory = mkdtempSync(join(tmpdir(), "design-session-export-"))
    try {
      const archivePath = join(directory, "session.zip")
      const payload = buildDesignSessionExport(makeSnapshot(), {
        exportedAt: "2026-12-30 10:00:00"
      })
      writeDesignSessionZip(archivePath, payload, "{\"request\":true}")
      const zip = new AdmZip(archivePath)
      expect(zip.getEntries().map((entry) => entry.entryName).sort()).toEqual([
        "raw_api_call.json",
        "session.json",
        "session.md"
      ])
      expect(zip.readAsText(zip.getEntry("raw_api_call.json")!)).toBe('{"request":true}')
      expect(JSON.parse(zip.readAsText(zip.getEntry("session.json")!)).mode).toBe("design")
      expect(zip.readAsText(zip.getEntry("session.md")!)).toContain("# 销售/首页:*")
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
    expect(safeConversationFileName(" <bad>:name/\u0001 ")).toBe("-bad-name-")
    expect(safeConversationFileName(" ")).toBe("chat-session")
    expect(safeConversationFileName("x".repeat(120))).toHaveLength(80)
    expect(
      buildDesignSessionExport({
        ...makeSnapshot(),
        state: { ...makeSnapshot().state, messages: [] }
      }).messages
    ).toEqual([])
  })
})
