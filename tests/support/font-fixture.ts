import type { FontReader } from "../../src/main/services/design/canvas/font-sfnt"

const pad = (length: number) => Math.ceil(length / 4) * 4

export function fontReader(bytes: Buffer): FontReader {
  return {
    size: bytes.length,
    read: async (offset, length) => bytes.subarray(offset, offset + length)
  }
}

type Name = [id: number, text: string, locale?: number]

function names(entries: Name[]) {
  const strings = entries.map(([, text]) => Buffer.from(text, "utf16le").swap16())
  const header = Buffer.alloc(6 + entries.length * 12)
  header.writeUInt16BE(entries.length, 2)
  header.writeUInt16BE(header.length, 4)
  let offset = 0
  for (const [index, [id, , locale = 0x409]] of entries.entries()) {
    const at = 6 + index * 12
    header.writeUInt16BE(3, at)
    header.writeUInt16BE(1, at + 2)
    header.writeUInt16BE(locale, at + 4)
    header.writeUInt16BE(id, at + 6)
    header.writeUInt16BE(strings[index].length, at + 8)
    header.writeUInt16BE(offset, at + 10)
    offset += strings[index].length
  }
  return Buffer.concat([header, ...strings])
}

interface Face {
  version: number
  tables: Array<[string, Buffer]>
}

export function fixtureFace(
  family: string,
  style: string,
  weight: number,
  options: {
    names?: Name[]
    cff?: boolean
    italic?: boolean
    variable?: boolean
  } = {}
): Face {
  const header = Buffer.alloc(54)
  header.writeUInt32BE(0x00010000)
  header.writeUInt32BE(0x5f0f3cf5, 12)
  const metrics = Buffer.alloc(64)
  metrics.writeUInt16BE(weight, 4)
  if (options.italic) metrics.writeUInt16BE(1, 62)
  const tables: Face["tables"] = [
    ["head", header],
    ["OS/2", metrics],
    ["name", names([[1, family], [2, style], [16, family], [17, style], ...(options.names ?? [])])],
    [options.cff ? "CFF2" : "glyf", Buffer.from([1, 2, 3, 4, 5])],
    ["DSIG", Buffer.from([6, 7, 8])]
  ]
  if (options.variable) {
    const axes = Buffer.alloc(36)
    axes.writeUInt32BE(0x00010000, 0)
    axes.writeUInt16BE(16, 4)
    axes.writeUInt16BE(1, 8)
    axes.writeUInt16BE(20, 10)
    axes.write("wght", 16)
    axes.writeInt32BE(100 * 65536, 20)
    axes.writeInt32BE(400 * 65536, 24)
    axes.writeInt32BE(900 * 65536, 28)
    tables.push(["fvar", axes])
  }
  return { version: options.cff ? 0x4f54544f : 0x10000, tables }
}

export function existingFace(bytes: Buffer): Face {
  return {
    version: bytes.readUInt32BE(0),
    tables: Array.from({ length: bytes.readUInt16BE(4) }, (_, index) => {
      const at = 12 + index * 16
      const offset = bytes.readUInt32BE(at + 8)
      return [
        bytes.toString("latin1", at, at + 4),
        bytes.subarray(offset, offset + bytes.readUInt32BE(at + 12))
      ]
    })
  }
}

export function fontFixture(faces: Face[], version: 0 | 1 | 2 = 1): Buffer {
  const header = version
    ? Buffer.alloc(12 + faces.length * 4 + (version === 2 ? 12 : 0))
    : Buffer.alloc(0)
  if (version) {
    header.write("ttcf")
    header.writeUInt32BE(version * 65536, 4)
    header.writeUInt32BE(faces.length, 8)
  }
  const directories = faces.map((face) => Buffer.alloc(12 + face.tables.length * 16))
  let cursor = header.length + directories.reduce((total, directory) => total + directory.length, 0)
  let directoryOffset = header.length
  const stored = new Map<string, number>()
  const buffers: Buffer[] = []
  for (const [index, { version: faceVersion, tables }] of faces.entries()) {
    const directory = directories[index]
    if (version) header.writeUInt32BE(directoryOffset, 12 + index * 4)
    directoryOffset += directory.length
    directory.writeUInt32BE(faceVersion, 0)
    directory.writeUInt16BE(tables.length, 4)
    for (const [number, [tag, data]] of tables.entries()) {
      const key = tag + data.toString("base64")
      let offset = stored.get(key)
      if (offset === undefined) {
        offset = cursor
        stored.set(key, offset)
        const padded = Buffer.alloc(pad(data.length))
        data.copy(padded)
        buffers.push(padded)
        cursor += padded.length
      }
      const record = 12 + number * 16
      directory.write(tag, record)
      directory.writeUInt32BE(offset, record + 8)
      directory.writeUInt32BE(data.length, record + 12)
    }
  }
  return Buffer.concat([header, ...directories, ...buffers])
}

export function fontChecksum(bytes: Buffer): number {
  let checksum = 0
  for (let at = 0; at < bytes.length; at += 4) checksum = (checksum + bytes.readUInt32BE(at)) >>> 0
  return checksum
}
