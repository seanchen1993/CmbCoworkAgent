import { readSync, writeSync } from "node:fs"

const limit = 128 * 1024 * 1024
const invalid = "受保护会话已断开"

/** Blocking binary channels are exclusively for the dedicated host processes.
 * Do not use console.log or stdio for UI, log messages or model output. */
export function readFrame(fd = 0): unknown {
  function consume(n: number) {
    const data = Buffer.allocUnsafe(n)
    let offset = 0
    while (offset < n) {
      const count = readSync(fd, data, offset, Math.min(n - offset, 65536), null)
      if (!count) throw new Error(invalid)
      offset += count
    }
    return data
  }
  const size = consume(4).readUInt32LE()
  if (!size || size > limit) throw new Error(invalid)
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(consume(size)))
}

export function writeFrame(value: unknown, fd = 1) {
  const body = Buffer.from(JSON.stringify(value))
  if (!body.length || body.length > limit) throw new Error(invalid)
  const header = Buffer.alloc(4)
  header.writeUInt32LE(body.length)
  for (const data of [header, body]) {
    for (let offset = 0; offset < data.length; ) {
      const count = writeSync(fd, data, offset, Math.min(data.length - offset, 65536))
      if (!count) throw new Error(invalid)
      offset += count
    }
  }
}
