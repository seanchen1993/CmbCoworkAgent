import { encode } from "iconv-lite"
import { describe, expect, it, vi } from "vitest"
import { localFilePreview } from "./local-file"
import { getWorkspaceFilePreviewClient } from "./client"

vi.mock("./client", () => {
  const readOfficeBytes = vi.fn()
  const cancelLatest = vi.fn()
  return { getWorkspaceFilePreviewClient: () => ({ readOfficeBytes, cancelLatest }) }
})

describe("authorized local file display", () => {
  it("keeps markup inert, clips long text independently and does not guess binary content", async () => {
    const text = "<script>example</script>"
    expect(await localFilePreview("example.html", Buffer.from(text))).toEqual({ text, truncated: false })
    const long = await localFilePreview("report.txt", Buffer.alloc(2 * 1024 * 1024 + 1, 65))
    expect(long.text).toHaveLength(2 * 1024 * 1024)
    expect(long.truncated).toBe(true)
    expect((await localFilePreview("binary", Buffer.from("a\0b"))).unavailable).toBeTruthy()
  })

  it.each([
    ["短文.txt", "中文测试", "gbk"],
    ["长前缀.py", "x".repeat(9000) + "中文验证𠀀", "gb18030"],
    ["utf8.txt", "x".repeat(9000) + "中文验证𠀀", "utf8"]
  ])("decodes the complete byte sequence for %s", async (name, text, encoding) => {
    expect(await localFilePreview(name, encode(text, encoding))).toEqual({ text, truncated: false })
  })

  it("decodes legacy Chinese before extracting spreadsheet rows", async () => {
    const result = await localFilePreview("data.csv", encode("中文测试,金额", "gbk"))
    expect(result.office).toMatchObject({ sheets: [{ rows: [["中文测试", "金额"]] }] })
  })

  it("only passes the authorized slice to the PDF viewer and rejects invalid headers", async () => {
    const bytes = Buffer.from("private%PDF-1.7\nprivate")
    const valid = await localFilePreview("scan.PDF", bytes.subarray(7, 16))
    expect(Buffer.from(valid.pdf!).toString()).toBe("%PDF-1.7\n")
    expect((await localFilePreview("fake.pdf", bytes)).unavailable).toBeTruthy()
  })

  it("shows quoted CSV and TSV values in the common sheet viewer", async () => {
    for (const [name, text] of [["a.csv", 'a,"b,c"'], ["a.tsv", "a\tb,c"]]) {
      expect(await localFilePreview(name, Buffer.from(text))).toMatchObject({
        office: { kind: "spreadsheet", sheets: [{ name, rows: [["a", "b,c"]] }] }
      })
    }
  })

  it("cancels only this worker request and never falls back to text on Office failure", async () => {
    const client = getWorkspaceFilePreviewClient()
    const read = vi.mocked(client.readOfficeBytes)
    const controller = new AbortController()
    read.mockImplementationOnce(async () => {
      controller.abort()
      throw new Error("cancelled")
    })
    await expect(localFilePreview("a.docx", Buffer.from("x"), controller.signal)).rejects.toThrow()
    expect(client.cancelLatest).toHaveBeenCalledExactlyOnceWith(read.mock.calls[0][2])
    read.mockRejectedValueOnce(new Error("sensitive host path"))
    const result = await localFilePreview("b.pptx", Buffer.from("x"))
    expect(result.unavailable).toContain("Office")
    expect(JSON.stringify(result)).not.toContain("sensitive")
  })
})
