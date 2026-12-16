import { describe, expect, it } from "vitest"
import {
  fixtureFace,
  fontChecksum,
  fontFixture,
  fontReader
} from "../../../../../tests/support/font-fixture"
import {
  extractSfntFace,
  FontFaceTooLarge,
  MAX_FONT_FACE_BYTES,
  MAX_FONT_SOURCE_BYTES,
  readFontFaces
} from "./font-sfnt"

describe("font collection extraction", () => {
  it.each([1, 2] as const)(
    "extracts the selected TTC v%s face and rebuilds checksums",
    async (version) => {
      const bytes = fontFixture(
        [
          fixtureFace("PingFang HK", "Regular", 400),
          fixtureFace("PingFang SC", "Medium", 500, {
            variable: true,
            names: [
              [1, "苹方-简", 0x804],
              [16, "蘋方-簡", 0x404],
              [6, "PingFangSC-Medium"]
            ]
          })
        ],
        version
      )
      const source = fontReader(bytes)
      const faces = await readFontFaces(source)
      expect(faces).toMatchObject([
        { family: "PingFang HK" },
        {
          family: "PingFang SC",
          style: "Medium",
          weight: 500,
          familyAliases: ["PingFang SC", "苹方-简", "蘋方-簡"],
          faceAliases: ["PingFangSC-Medium"],
          variableWeight: { min: 100, max: 900 }
        }
      ])
      const result = (await extractSfntFace(source, 1))!
      expect(result.length).toBeLessThan(bytes.length)
      expect(fontChecksum(result)).toBe(0xb1b0afba)
      const order: string[] = []
      for (let index = 0; index < result.readUInt16BE(4); index++) {
        const record = 12 + index * 16
        const tag = result.toString("latin1", record, record + 4)
        const start = result.readUInt32BE(record + 8)
        const length = result.readUInt32BE(record + 12)
        expect(start % 4).toBe(0)
        const table = Buffer.from(result.subarray(start, start + Math.ceil(length / 4) * 4))
        if (tag === "head") table.writeUInt32BE(0, 8)
        expect(fontChecksum(table)).toBe(result.readUInt32BE(record + 4))
        order.push(tag)
      }
      expect(order).toEqual([...order].sort())
      expect(order).not.toContain("DSIG")
      expect((await readFontFaces(fontReader(result))).map(({ family }) => family)).toEqual([
        "PingFang SC"
      ])
    }
  )

  it("preserves a CFF2 face in an OTC", async () => {
    const root = fontReader(
      fontFixture(
        [
          fixtureFace("Noto Sans CJK JP", "Regular", 400, { cff: true }),
          fixtureFace("Noto Sans CJK SC", "Bold", 700, { cff: true })
        ],
        2
      )
    )
    const face = (await extractSfntFace(root, 1))!
    expect(face.toString("latin1", 0, 4)).toBe("OTTO")
    expect(face.includes(Buffer.from([1, 2, 3, 4, 5]))).toBe(true)
    expect(await readFontFaces(fontReader(face))).toMatchObject([
      { family: "Noto Sans CJK SC", weight: 700 }
    ])
  })

  it("rejects archive magic, excessive counts, truncation and bad table records", async () => {
    const fixture = fontFixture([fixtureFace("Fixture", "Regular", 400)], 0)
    const zip = Buffer.from(fixture)
    zip.write("PK\x03\x04")
    const badCount = Buffer.from(fixture)
    badCount.writeUInt16BE(0xffff, 4)
    const duplicate = Buffer.from(fixture)
    fixture.copy(duplicate, 28, 12, 16)
    const overlap = Buffer.from(fixture)
    overlap.writeUInt32BE(fixture.readUInt32BE(20), 36)
    const outside = Buffer.from(fixture)
    outside.writeUInt32BE(0xfffffffc, 20)
    const invalidNames = Buffer.from(fixture)
    const nameOffset = invalidNames.readUInt32BE(12 + 2 * 16 + 8)
    invalidNames.writeUInt16BE(0xffff, nameOffset + 4)
    for (const malformed of [
      zip,
      badCount,
      duplicate,
      overlap,
      outside,
      fixture.subarray(0, 32),
      invalidNames
    ])
      expect(await readFontFaces(fontReader(malformed))).toEqual([])
  })

  it("bounds the source and extracted face separately before allocation", async () => {
    const source = {
      size: MAX_FONT_SOURCE_BYTES + 1,
      read: async () => {
        throw new Error("should not read")
      }
    }
    expect(await readFontFaces(source)).toEqual([])
    const large = fontFixture([fixtureFace("Large", "Regular", 400)], 0)
    const record = 12 + 3 * 16
    const offset = large.readUInt32BE(record + 8)
    large.writeUInt32BE(MAX_FONT_FACE_BYTES, record + 12)
    const sparse = Buffer.concat([large.subarray(0, offset), Buffer.alloc(MAX_FONT_FACE_BYTES)])
    // Move the signature record outside the large glyph table.
    sparse.write("zzzz", 12 + 4 * 16)
    sparse.writeUInt32BE(0, 12 + 4 * 16 + 12)
    await expect(extractSfntFace(fontReader(sparse), 0)).rejects.toBeInstanceOf(FontFaceTooLarge)
  })
})
