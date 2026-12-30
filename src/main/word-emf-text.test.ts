import AdmZip from "adm-zip"
import { describe, expect, it } from "vitest"
import { croppedWord } from "../../tests/support/document-attachment-fixtures.mjs"
import { prepareOfficeDocument } from "./office-archive"
import { croppedEmfText, wordEmfBudget } from "./word-emf-text"

const crop = [0, 30000, 100000, 70000] as const
const source = () => new AdmZip(croppedWord(["PRIVATE"])).readFile("word/media/p0.emf")!
function records() {
  const bytes = source()
  const result: Buffer[] = []
  for (let p = 0; p < bytes.length; ) {
    const size = bytes.readUInt32LE(p + 4)
    result.push(bytes.subarray(p, p + size))
    p += size
  }
  return result
}

function record(type: number, size: number, value?: number) {
  const data = Buffer.alloc(size)
  data.writeUInt32LE(type)
  data.writeUInt32LE(size, 4)
  if (value !== undefined) data.writeInt32LE(value, 8)
  return data
}

function pack(parts: Buffer[]) {
  const bytes = Buffer.concat(parts)
  bytes.writeUInt32LE(bytes.length, 48)
  bytes.writeUInt32LE(parts.length, 52)
  return bytes
}

describe("cropped Word text", () => {
  it.each([
    [24, 8],
    [37, 8],
    [70, 8],
    [82, 28],
    [14, 8]
  ])("rejects short state or end record %i", (type, size) => {
    const parts = records()
    parts.splice(-1, type === 14 ? 1 : 0, record(type, size))
    expect(croppedEmfText(pack(parts), [...crop])).toBeUndefined()
  })

  it.each([1, 2])("rejects overlapping text under background mode %i", async (mode) => {
    const parts = records()
    const second = Buffer.from(parts[3])
    second.write("DISPLAY", 76, "utf16le")
    parts.splice(4, 0, second)
    parts.splice(3, 0, record(18, 12, mode))
    const zip = new AdmZip(croppedWord(["PRIVATE"]))
    zip.updateFile("word/media/p0.emf", pack(parts))
    const result = await prepareOfficeDocument(zip.toBuffer(), {
      word: true,
      deferred: true,
      wordLayer: { reserve: wordEmfBudget(), texts: new Map() }
    })
    expect(result.drawingText?.size).toBe(0)
    expect(result.drawings).toHaveLength(1)
  })

  it("rejects unpaired Unicode surrogates and counts line breaks in the text limit", () => {
    const parts = records()
    parts[3].writeUInt16LE(0xd800, 76)
    expect(croppedEmfText(pack(parts), [...crop])).toBeUndefined()
    const long = new AdmZip(croppedWord(["A".repeat(8185)])).readFile("word/media/p0.emf")!
    const start = 100 + long.readUInt32LE(104)
    const first = long.subarray(start, start + long.readUInt32LE(start + 4))
    const combined = records()
    const second = combined[3]
    for (const offset of [12, 20, 40]) second.writeInt32LE(second.readInt32LE(offset) + 8, offset)
    combined.splice(3, 0, first)
    expect(croppedEmfText(pack(combined), [...crop])).toBeUndefined()
  })

  it("keeps distinct crops for two placements of the same media part", async () => {
    const zip = new AdmZip(croppedWord(["VISIBLE", "unused"]))
    const rels = "word/_rels/document.xml.rels"
    const body = "word/document.xml"
    zip.updateFile(rels, Buffer.from(zip.readAsText(rels).replace("p1.emf", "p0.emf")))
    zip.updateFile(
      body,
      Buffer.from(
        zip.readAsText(body).replace('t="30000" r="0" b="30000"', 't="0" r="0" b="70000"')
      )
    )
    const result = await prepareOfficeDocument(zip.toBuffer(), {
      word: true,
      deferred: true,
      wordLayer: { reserve: wordEmfBudget(), texts: new Map() }
    })
    expect([...result.drawingText!.values()]).toEqual(["MATRIX_HIDDEN_VALUE", "VISIBLE"])
  })
})
