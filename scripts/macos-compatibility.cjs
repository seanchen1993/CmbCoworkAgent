/* eslint-disable @typescript-eslint/no-require-imports -- shared with the CommonJS afterPack hook */
const { execFileSync } = require("node:child_process")
const { closeSync, fstatSync, openSync, readSync } = require("node:fs")

const thinHeaders = new Map([
  [0xfeedface, { littleEndian: false, headerSize: 28 }],
  [0xcefaedfe, { littleEndian: true, headerSize: 28 }],
  [0xfeedfacf, { littleEndian: false, headerSize: 32 }],
  [0xcffaedfe, { littleEndian: true, headerSize: 32 }]
])
const fatHeaders = new Map([
  [0xcafebabe, { littleEndian: false, entrySize: 20 }],
  [0xbebafeca, { littleEndian: true, entrySize: 20 }],
  [0xcafebabf, { littleEndian: false, entrySize: 32 }],
  [0xbfbafeca, { littleEndian: true, entrySize: 32 }]
])
const dylibCommands = new Set([0x0c, 0x80000018, 0x8000001f, 0x20, 0x80000023])

function readUInt32(buffer, offset, littleEndian) {
  return littleEndian ? buffer.readUInt32LE(offset) : buffer.readUInt32BE(offset)
}

function unpackVersion(value) {
  const major = value >>> 16
  const minor = (value >>> 8) & 255
  const patch = value & 255
  return patch ? `${major}.${minor}.${patch}` : `${major}.${minor}`
}

function macVersionParts(value) {
  if (typeof value !== "string" || !/^\d+(?:\.\d+){0,2}$/.test(value)) {
    throw new Error(`Invalid macOS version: ${JSON.stringify(value)}`)
  }
  const parts = value.split(".").map(Number)
  if (!parts.every(Number.isSafeInteger)) throw new Error(`Invalid macOS version: ${value}`)
  return parts
}

function compareMacVersions(left, right) {
  const leftParts = macVersionParts(left)
  const rightParts = macVersionParts(right)
  for (let index = 0; index < 3; index++) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0)
    if (difference) return Math.sign(difference)
  }
  return 0
}

function architecture(cpu, subtype) {
  if (cpu === 0x0100000c) return (subtype & 0x00ffffff) === 2 ? "arm64e" : "arm64"
  if (cpu === 0x01000007) return "x64"
  return `cpu-${cpu.toString(16)}`
}

// Read the headers and load commands only. The Electron framework can be hundreds of MB.
function readMachOSlices(filePath) {
  const fd = openSync(filePath, "r")
  try {
    const { size } = fstatSync(fd)
    const invalid = (reason) => new Error(`${filePath}: invalid Mach-O (${reason})`)
    const read = (offset, length) => {
      if (offset > size || length > size - offset) throw invalid("truncated file")
      const bytes = Buffer.alloc(length)
      if (readSync(fd, bytes, 0, length, offset) !== length) throw invalid("truncated file")
      return bytes
    }

    function readSlice(offset, sliceSize, expectedCpu) {
      if (sliceSize < 4) throw invalid("truncated slice")
      const format = thinHeaders.get(read(offset, 4).readUInt32BE())
      if (!format || sliceSize < format.headerSize) throw invalid("invalid slice header")
      const { headerSize, littleEndian } = format
      const header = read(offset, headerSize)
      const cpu = readUInt32(header, 4, littleEndian)
      if (expectedCpu !== undefined && cpu !== expectedCpu) throw invalid("slice CPU mismatch")
      const arch = architecture(cpu, readUInt32(header, 8, littleEndian))
      const commandCount = readUInt32(header, 16, littleEndian)
      const commandBytes = readUInt32(header, 20, littleEndian)
      if (
        commandBytes > Math.min(sliceSize - headerSize, 16 * 1024 * 1024) ||
        commandCount * 8 > commandBytes
      ) {
        throw invalid("invalid load command table")
      }

      const commands = read(offset + headerSize, commandBytes)
      const dylibs = []
      const rpaths = []
      let minOS = null
      let cursor = 0
      for (let index = 0; index < commandCount; index++) {
        if (commands.length - cursor < 8) throw invalid("truncated load command")
        const command = readUInt32(commands, cursor, littleEndian)
        const length = readUInt32(commands, cursor + 4, littleEndian)
        if (length < 8 || length % 4 || length > commands.length - cursor) {
          throw invalid("invalid load command size")
        }
        const end = cursor + length
        if (command === 0x32 || command === 0x24) {
          const buildVersion = command === 0x32
          if (length < (buildVersion ? 24 : 16)) throw invalid("truncated version command")
          if (buildVersion && readUInt32(commands, cursor + 20, littleEndian) * 8 > length - 24) {
            throw invalid("truncated build tool table")
          }
          if (!buildVersion || readUInt32(commands, cursor + 8, littleEndian) === 1) {
            const version = unpackVersion(
              readUInt32(commands, cursor + (buildVersion ? 12 : 8), littleEndian)
            )
            if (minOS && minOS !== version) throw invalid("conflicting macOS minimums")
            minOS = version
          }
        } else if (command === 0x8000001c || dylibCommands.has(command)) {
          const isRpath = command === 0x8000001c
          const fixedSize = isRpath ? 12 : 24
          if (length < fixedSize) throw invalid("truncated path command")
          const nameOffset = readUInt32(commands, cursor + 8, littleEndian)
          if (nameOffset < fixedSize || nameOffset >= length) throw invalid("invalid path offset")
          const nameStart = cursor + nameOffset
          const nameEnd = commands.indexOf(0, nameStart)
          if (nameEnd <= nameStart || nameEnd >= end) throw invalid("invalid path string")
          const name = commands.toString("utf8", nameStart, nameEnd)
          if (isRpath) rpaths.push(name)
          else dylibs.push(name)
        }
        cursor = end
      }
      if (cursor !== commands.length) throw invalid("unexpected load command data")
      return { arch, minOS, dylibs, rpaths }
    }

    if (size < 4) return []
    const magic = read(0, 4).readUInt32BE()
    if (thinHeaders.has(magic)) return [readSlice(0, size)]
    const fatFormat = fatHeaders.get(magic)
    if (!fatFormat) return []
    const { littleEndian, entrySize } = fatFormat
    const sliceCount = readUInt32(read(4, 4), 0, littleEndian)
    if (!sliceCount || sliceCount > 64) throw invalid("invalid slice count")
    const table = read(8, sliceCount * entrySize)
    const slices = []
    const ranges = []
    for (let entry = 0; entry < table.length; entry += entrySize) {
      const cpu = readUInt32(table, entry, littleEndian)
      const readField = (field) => {
        if (entrySize === 20) return readUInt32(table, field, littleEndian)
        const value = littleEndian ? table.readBigUInt64LE(field) : table.readBigUInt64BE(field)
        if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid("slice field exceeds file size")
        return Number(value)
      }
      const offset = readField(entry + 8)
      const sliceSize = readField(entry + (entrySize === 20 ? 12 : 16))
      if (offset < 8 + table.length || offset > size || sliceSize > size - offset) {
        throw invalid("slice outside file")
      }
      const end = offset + sliceSize
      if (ranges.some((range) => offset < range.end && end > range.offset)) {
        throw invalid("overlapping slices")
      }
      ranges.push({ offset, end })
      slices.push(readSlice(offset, sliceSize, cpu))
    }
    return slices
  } finally {
    closeSync(fd)
  }
}

function readInfoPlist(plistPath) {
  const output = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", plistPath], {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024
  })
  const info = JSON.parse(output)
  if (!info || typeof info !== "object" || Array.isArray(info)) {
    throw new Error(`${plistPath}: expected an Info.plist dictionary`)
  }
  return info
}

function getPlistMinimums(info, arch) {
  const minimums = []
  const addMinimum = (key, version) => {
    try {
      macVersionParts(version)
    } catch {
      throw new Error(`${key}: invalid macOS version ${JSON.stringify(version)}`)
    }
    minimums.push({ key, version })
  }
  if (Object.hasOwn(info, "LSMinimumSystemVersion")) {
    addMinimum("LSMinimumSystemVersion", info.LSMinimumSystemVersion)
  }
  const archKey = arch === "x64" ? "x86_64" : arch
  for (const key of [
    "LSMinimumSystemVersionByArchitecture",
    "LSMinimumSystemVersionPerArchitecture"
  ]) {
    if (!Object.hasOwn(info, key)) continue
    const versions = info[key]
    if (!versions || typeof versions !== "object" || Array.isArray(versions)) {
      throw new Error(`${key}: expected a dictionary of macOS versions`)
    }
    if (Object.hasOwn(versions, archKey)) addMinimum(`${key}.${archKey}`, versions[archKey])
  }
  return minimums
}

module.exports = { readMachOSlices, readInfoPlist, getPlistMinimums, compareMacVersions }
