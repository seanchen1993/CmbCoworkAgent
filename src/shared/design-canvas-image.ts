export function checkCanvasImagePixels(bytes: Uint8Array, maxPixels = 40_000_000) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const label = (start: number, end: number) => String.fromCharCode(...bytes.subarray(start, end))
  let width = 0
  let height = 0
  if (bytes.length >= 24 && label(1, 4) === "PNG") {
    width = view.getUint32(16)
    height = view.getUint32(20)
  } else if (bytes.length >= 10 && label(0, 3) === "GIF") {
    width = view.getUint16(6, true)
    height = view.getUint16(8, true)
  } else if (bytes.length >= 30 && label(8, 12) === "WEBP") {
    const type = label(12, 16)
    if (type === "VP8X") {
      width = (view.getUint16(24, true) | (bytes[26] << 16)) + 1
      height = (view.getUint16(27, true) | (bytes[29] << 16)) + 1
    } else if (type === "VP8L") {
      const dimensions = view.getUint32(21, true)
      width = (dimensions & 0x3fff) + 1
      height = ((dimensions >>> 14) & 0x3fff) + 1
    } else if (type === "VP8 ") {
      width = view.getUint16(26, true) & 0x3fff
      height = view.getUint16(28, true) & 0x3fff
    }
  } else if (bytes[0] === 255 && bytes[1] === 216) {
    for (let offset = 2; offset + 8 < bytes.length && bytes[offset] === 255; ) {
      const marker = bytes[offset + 1]
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
          marker
        )
      ) {
        height = view.getUint16(offset + 5)
        width = view.getUint16(offset + 7)
        break
      }
      const length = view.getUint16(offset + 2)
      if (length < 2) break
      offset += 2 + length
    }
  }
  if (!width || !height || width * height > maxPixels)
    throw new Error("图片格式无法校验或像素数超限")
  return { width, height }
}
