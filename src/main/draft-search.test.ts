import { describe, expect, it } from "vitest"
import { DraftExcerptCache } from "./draft-excerpts"
import {
  boundedSearchIndex,
  DraftSearchBuilder,
  resolveDraftSearch,
  searchDraft
} from "./draft-search"
import { PassageCollector } from "./file-attachment-parser/excerpts"
import { boundedDraftPreview } from "./file-attachment-parser/protocol"
import { mapDraftRange } from "../renderer/src/lib/draft-selection"

describe("bounded draft search", () => {
  it("finds literal, cross-block text and round-trips display selections including CRLF", () => {
    const source = new PassageCollector(true)
    source.write('one\r\n2,"[]\r')
    source.write('\n🌍"\r')
    source.write("\n3,[]")
    const excerpt = source.finish(Buffer.alloc(0))
    const index = excerpt.search!
    const find = (backward: boolean, cursor?: number) =>
      searchDraft(index, { query: "[]", backward, cursor })!.hit!
    const first = find(false)
    const second = find(true)
    expect(first.location).toContain("第 2 行")
    expect(second.location).toContain("第 4 行")
    expect(find(false, first.end)).toEqual(second)
    expect(find(true, first.start)).toEqual(second)
    expect(find(false, second.end)).toEqual(first)
    const span = mapDraftRange(first.content, 7, 12)!
    expect(resolveDraftSearch(excerpt, span)).toEqual({
      text: "[]\r\n🌍",
      location: expect.stringContaining("第 2–3 行")
    })
    expect(searchDraft(index, { query: ".", backward: true })).toEqual({
      partial: false,
      length: index.text.length
    })
  })

  it("rejects malformed requests, oversized windows and cuts through surrogate pairs or CRLF", () => {
    const source = new PassageCollector()
    source.write("🌏\r\n" + "a".repeat(7000))
    const excerpt = source.finish(Buffer.alloc(0))
    const index = excerpt.search!
    for (const [start, end] of [
      [-1, 4],
      [0, 1],
      [1, 4],
      [0, 3],
      [3, 5],
      [2, 4],
      [5, 5],
      [6, 5],
      [0, 6145],
      [7000, 7005],
      [1.5, 4]
    ])
      expect(resolveDraftSearch(excerpt, { start, end })).toBeUndefined()
    expect(resolveDraftSearch(excerpt, { start: 0, end: 6144 })?.text.length).toBe(6144)
    for (const query of ["", " ", "x".repeat(129), "\ud83c", "\udf0f"])
      expect(searchDraft(index, { query, backward: false })).toBeNull()
    for (const cursor of [NaN, 1.5, -1, 7005])
      expect(searchDraft(index, { query: "a", backward: false, cursor })).toBeNull()
    const hit = searchDraft(index, { query: "a", backward: false, cursor: 1027 })!.hit!
    expect(hit.offset).toBe(2)
    expect(hit.content).toMatch(/^\r\n/)
  })

  it("bounds retained content, preserves complete tail samples and identifies limited coverage", () => {
    const source = new PassageCollector()
    source.write("a".repeat(2 * 1024 * 1024 - 1) + "🌏\nOUTSIDE")
    const excerpt = source.finish(Buffer.alloc(0))
    const index = excerpt.search!
    expect(excerpt.tail?.text).toBe("OUTSIDE")
    expect(searchDraft(index, { query: "OUTSIDE", backward: false })).toEqual({
      partial: true,
      length: 2 * 1024 * 1024 - 1
    })
    const cache = new DraftExcerptCache(4096, 4096)
    const file = { draftTextToken: "one" }
    cache.remember(
      {
        draft: "draft",
        authority: "a",
        owner: 1,
        entry: "feature",
        assertCurrent: () => undefined,
        ticket: { token: "ticket", attachmentId: "file", attempt: 1 }
      },
      file,
      excerpt
    )
    expect(cache.read(file)?.tail).toEqual(excerpt.tail)
    expect(cache.read(file)?.search).toBeUndefined()
    cache.releaseText(1, file.draftTextToken)
  })

  it("validates monotonically ordered worker marks and never indexes protected observer reads", () => {
    const source = new PassageCollector()
    source.page(1, "页")
    source.write("first")
    source.page(2, "页")
    source.write("last")
    const excerpt = source.finish(Buffer.alloc(0))
    expect(
      searchDraft(excerpt.search!, { query: "last", backward: false })?.hit?.location
    ).toContain("第 2 页文字层")
    expect(resolveDraftSearch(excerpt, { start: 0, end: 10 })?.location).toMatch(
      /第 1 页.*至 第 2 页/
    )
    const badMarks: [number, string][][] = [
      [[1, "bad"]],
      [
        [0, "start"],
        [0, "bad"]
      ],
      [[0, "x".repeat(65)]]
    ]
    for (const marks of badMarks) {
      expect(
        boundedDraftPreview({
          content: "",
          truncated: true,
          excerpt: {
            ...excerpt,
            search: { ...excerpt.search!, marks }
          }
        })
      ).toBe(false)
    }
    const rows = new DraftSearchBuilder()
    for (let i = 0; i < 5000; i++) {
      rows.begin("第 " + i + " 段")
      rows.append("x")
    }
    const limited = rows.finish(false)!
    expect(limited.partial).toBe(true)
    expect(limited.marks.length).toBe(4096)
    expect(boundedSearchIndex(limited)).toBe(true)
    const protectedSource = new PassageCollector(false, {
      append: () => undefined,
      end: () => undefined
    })
    protectedSource.write("private")
    expect(protectedSource.finish(Buffer.alloc(0))).not.toHaveProperty("search")
  })
})
