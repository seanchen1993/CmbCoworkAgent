import { describe, expect, it } from "vitest"
import * as XLSX from "xlsx"
import { parseLegacyOffice } from "./legacy-office"

// Real CFB containers including a mini-stream, without shipping Office metadata.
function container(files: Record<string, Buffer>) {
  const cfb = XLSX.CFB.utils.cfb_new()
  for (const [name, data] of Object.entries(files)) XLSX.CFB.utils.cfb_add(cfb, name, data)
  return Buffer.from(XLSX.CFB.write(cfb, { type: "buffer" }))
}

function word(flags = 0, sprm = 0, prm = 0) {
  const doc = Buffer.alloc(4096)
  const table = Buffer.alloc(64)
  doc.writeUInt16LE(0xa5ec)
  doc.writeUInt16LE(0xc1, 2)
  doc.writeUInt16LE(flags, 10)
  doc.writeUInt16LE(14, 32)
  doc.writeUInt16LE(22, 62)
  const first = "HEAD\r"
  const second = "中段\x13HYPERLINK private\x14结果\x15\x07末尾\r"
  doc.writeUInt32LE(first.length + second.length, 76)
  doc.writeUInt32LE(12, 0xfe)
  table.writeUInt32LE(6, 8)
  doc[6 * 512 + 511] = 1
  doc[6 * 512 + 8] = 16
  doc[6 * 512 + 32] = 3
  doc.writeUInt16LE(sprm, 6 * 512 + 33)
  doc[6 * 512 + 35] = 1
  doc.writeUInt32LE(12, 0x1a2)
  doc.writeUInt32LE(33, 0x1a6)
  table[12] = 2
  table.writeUInt32LE(28, 13)
  table.writeUInt32LE(first.length, 21)
  table.writeUInt32LE(first.length + second.length + 4, 25)
  table.writeUInt32LE(0x40001000, 31)
  table.writeUInt16LE(prm, 35)
  table.writeUInt32LE(2304, 39)
  doc.write(first, 2048, "latin1")
  doc.write(second + "批注内容", 2304, "utf16le")
  return container({ WordDocument: doc, "0Table": table, "Macros/VBA": Buffer.from("private") })
}

function record(type: number, data: Buffer, instance = 0) {
  const header = Buffer.alloc(8)
  header.writeUInt16LE(instance << 4)
  header.writeUInt16LE(type, 2)
  header.writeUInt32LE(data.length, 4)
  return Buffer.concat([header, data])
}

function integers(...values: number[]) {
  const result = Buffer.alloc(4 * values.length)
  values.forEach((value, i) => result.writeUInt32LE(value, i * 4))
  return result
}

function deck(encrypted = false, cycle = false) {
  const item = (id: number) => record(0x3f3, integers(id, 0, 0, id + 256, 0))
  const outline = (label: string) =>
    Buffer.concat([record(0xf9f, integers(1)), record(0xfa0, Buffer.from(label, "utf16le"))])
  const list = record(
    0xff0,
    Buffer.concat([item(2), outline("标题"), outline("unreferenced"), item(3), outline("hidden")])
  )
  const notes = record(0xff0, Buffer.concat([item(4), outline("notes")]), 2)
  const root = record(0x3e8, Buffer.concat([list, notes]))
  const slide = (hidden: boolean, text: string) => {
    const state = Buffer.alloc(16)
    if (hidden) state[10] = 4
    const textBox = record(
      0xf00d,
      Buffer.concat([record(0xf9e, integers(0)), record(0xfa8, Buffer.from(text))])
    )
    return record(
      0x3ee,
      Buffer.concat([record(0x3f9, state), record(0x40c, record(0xf002, record(0xf004, textBox)))])
    )
  }
  const deleted = slide(false, "deleted")
  const visible = slide(false, "visible")
  const hidden = slide(true, "secret")
  const current = root.length + deleted.length
  const dir = record(0x1772, integers(0x300001, 0, root.length, current + visible.length))
  const directory = current + visible.length + hidden.length
  const previous = directory + dir.length
  const edit = record(0xff5, integers(0, 0, 0, directory, 1, 4, 0))
  const update = record(0x1772, integers(0x100002, current))
  const final = previous + edit.length + update.length
  const latest = record(
    0xff5,
    integers(0, 0, cycle ? final : previous, previous + edit.length, 1, 4, 0)
  )
  const user = record(0xff6, integers(20, encrypted ? 0xf3d1c4df : 0xe391c05f, final, 0, 0, 0))
  return container({
    "PowerPoint Document": Buffer.concat([
      root,
      deleted,
      visible,
      hidden,
      dir,
      edit,
      update,
      latest
    ]),
    "Current User": user
  })
}

describe("legacy Office document bodies", () => {
  it("reads compressed and UTF-16 Word pieces without field instructions or comments", () => {
    expect(parseLegacyOffice(word(), ".doc")).toBe("HEAD\n中段结果\t末尾")
  })

  it("resolves only the newest referenced slide bodies, skipping notes and hidden slides", () => {
    expect(parseLegacyOffice(deck(), ".ppt")).toBe("标题\nvisible")
  })

  it("rejects hidden, deleted or ambiguous text and encrypted legacy files", () => {
    for (const bytes of [word(0x100), word(0, 0x83c), word(0, 0x800), word(0, 0, 0x1b8)])
      expect(() => parseLegacyOffice(bytes, ".doc")).toThrow("旧版 Office")
    expect(() => parseLegacyOffice(deck(true), ".ppt")).toThrow("旧版 Office")
  })

  it("stops on cyclic and malformed containers, edit chains and cancellation", () => {
    const corrupt = word()
    const dir = (1 + corrupt.readUInt32LE(48)) * 512
    corrupt.writeUInt32LE(0, dir + 76)
    for (const bytes of [corrupt, deck(false, true), Buffer.alloc(3), word().subarray(0, 512)])
      expect(() => parseLegacyOffice(bytes, ".ppt")).toThrow("旧版 Office")
    expect(() =>
      parseLegacyOffice(word(), ".doc", () => {
        throw new Error("cancel")
      })
    ).toThrow("cancel")
  })
})
