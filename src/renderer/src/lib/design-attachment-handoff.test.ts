import { afterEach, describe, expect, it, vi } from "vitest"
import { InlineComposerSession } from "./inline-composer-session"
import { inlineDisplay } from "./inline-composer"
import { submissionText } from "./ordered-submission"
import {
  appendDesignPrompt,
  withoutDesignDirectives,
  editDesignDraftText,
  formatDesignSnapshotPrompt,
  referencedDesignSnapshots,
  removeDesignSnapshotDirectives,
  validateDesignDraft
} from "./design-attachment-handoff"

const snapshotId = "da802b90-28e1-4450-9f97-79451405f563"
const ref = {
  snapshotId,
  expiresAt: "2099-01-01T00:00:00.000Z",
  source: {
    sessionId: "canvas",
    revision: 1,
    pageId: "page",
    nodeIds: ["frame"],
    snapshotSha256: "0".repeat(64)
  }
}

afterEach(() => vi.unstubAllGlobals())

describe("design snapshot directives", () => {
  it("appends a design request without flattening a collapsed paste or moving cards across reload", () => {
    const card = { type: "attachment" as const, attachmentId: "doc" }
    const paste = { type: "paste" as const, text: "正文".repeat(1001) }
    const prompt = formatDesignSnapshotPrompt(ref, "保留表单")
    const parts = [paste, card, { type: "text" as const, text: " @notes.txt" }]
    const next = appendDesignPrompt({ version: 2, parts, start: 0, end: 0 }, prompt)
    const editor = new InlineComposerSession()
    editor.restore(structuredClone(next))
    const display = inlineDisplay(next.parts)
    expect(display).toContain("[粘贴文本")
    const sent = editor.parts(display)
    expect(sent[1]).toEqual(card)
    expect(submissionText(sent)).toBe(paste.text + " @notes.txt\n\n" + prompt)
    expect(referencedDesignSnapshots(submissionText(sent))).toEqual([snapshotId])
    const recovered = withoutDesignDirectives(next.parts, [snapshotId])
    expect(recovered.slice(0, 2)).toEqual([paste, card])
    expect(inlineDisplay(recovered)).toContain("@notes.txt")
    expect(inlineDisplay(recovered)).not.toContain(snapshotId)
    expect(appendDesignPrompt({ version: 2, parts: [card], start: 0, end: 0 }, prompt).parts[0]).toEqual(card)
  })

  it("removes stale snapshot text from the queued model payload while keeping file identities", () => {
    const text = `请基于设计快照 ${snapshotId}\n保留表单`
    const attachment = { type: "attachment" as const, attachmentId: "doc" }
    const edited = editDesignDraftText(text, [snapshotId], {
      userText: text, files: [], allowTextOnly: true, partsV2: [{ type: "text", text }, attachment]
    })
    expect(edited.text).toBe("保留表单")
    expect(edited.attachmentInputs).toMatchObject({
      userText: edited.text, allowTextOnly: false, partsV2: [{ type: "text", text: edited.text }, attachment]
    })
    expect(edited).toHaveProperty("attachmentConsent", undefined)
  })

  it("finds generated handoffs and preserves prose mentioning the same UUID", () => {
    const prose = `旧快照 ${snapshotId} 报错了，请调查。`
    const text = `${prose}\n\n${formatDesignSnapshotPrompt(ref, "保留表单")}`
    expect(referencedDesignSnapshots(prose)).toEqual([])
    expect(referencedDesignSnapshots(snapshotId)).toEqual([])
    expect(referencedDesignSnapshots(text)).toEqual([snapshotId])
    expect(removeDesignSnapshotDirectives(text, [snapshotId])).toBe(`${prose}\n\n\n保留表单`)
    expect(
      removeDesignSnapshotDirectives(`请基于设计快照 ${snapshotId} 保留表单`, [snapshotId])
    ).toBe("保留表单")
  })

  it("checks active, expired and mismatched-thread references before send", async () => {
    const inspect = vi
      .fn()
      .mockResolvedValueOnce([{ snapshotId, state: "active", ref }])
      .mockResolvedValueOnce([{ snapshotId, state: "expired", renewable: true }])
      .mockResolvedValueOnce([{ snapshotId, state: "unknown", renewable: false }])
    vi.stubGlobal("window", { api: { threads: { inspectDesignAttachments: inspect } } })
    await expect(validateDesignDraft("owner", [])).resolves.toBeUndefined()
    await expect(validateDesignDraft("owner", [snapshotId])).resolves.toBeUndefined()
    await expect(validateDesignDraft("owner", [snapshotId])).resolves.toContain("续期")
    await expect(validateDesignDraft("other", [snapshotId])).resolves.toContain(
      "当前编码会话不可用"
    )
    expect(inspect.mock.calls).toEqual([
      ["owner", [snapshotId]],
      ["owner", [snapshotId]],
      ["other", [snapshotId]]
    ])
  })
})
