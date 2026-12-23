import zlib from "node:zlib"

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[i] = c >>> 0
  }
  return table
})()

export function computeCrc32(chunk: Buffer, previous = 0): number {
  if (typeof zlib.crc32 === "function") return zlib.crc32(chunk, previous) >>> 0
  let crc = (previous ^ 0xffffffff) >>> 0
  for (let i = 0; i < chunk.length; i++) {
    crc = CRC_TABLE[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}
