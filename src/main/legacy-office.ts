// MS-CFB §2.6, MS-DOC §2.4.1 and MS-PPT §2.3. Read only named, top-level streams.
// No Office automation, linked objects, VBA, or scanning for readable strings.
function invalid(): never {
  throw new Error("无法可靠读取旧版 Office 正文，请解锁后另存为 DOCX 或 PPTX。")
}

function slice(bytes: Buffer, start: number, length: number) {
  if (start < 0 || length < 0 || start + length > bytes.length) invalid()
  return bytes.subarray(start, start + length)
}

function rootStreams(bytes: Buffer, check?: () => void) {
  const version = bytes.readUInt16LE(26)
  const shift = bytes.readUInt16LE(30)
  const size = 2 ** shift
  if (
    bytes.toString("hex", 0, 8) !== "d0cf11e0a1b11ae1" ||
    bytes.readUInt16LE(28) !== 0xfffe ||
    !((version === 3 && shift === 9) || (version === 4 && shift === 12)) ||
    bytes.readUInt16LE(32) !== 6 ||
    bytes.readUInt32LE(56) !== 4096 ||
    bytes.length % size ||
    bytes.length > 64 * 1024 * 1024
  )
    invalid()
  const sector = (n: number) => (n < 0 ? invalid() : slice(bytes, (n + 1) * size, size))
  const fatCount = bytes.readUInt32LE(44)
  const sectors = bytes.length / size - 1
  if (!fatCount || fatCount > Math.ceil((sectors * 4) / size) + 1) invalid()
  const fat: Buffer[] = []
  let list = bytes.subarray(76, 512)
  let next = bytes.readInt32LE(68)
  while (fat.length < fatCount) {
    for (let off = 0; off < list.length && fat.length < fatCount; off += 4)
      fat.push(sector(list.readInt32LE(off)))
    if (fat.length === fatCount) break
    const block = sector(next)
    list = block.subarray(0, size - 4)
    next = block.readInt32LE(size - 4)
  }
  const allocation = Buffer.concat(fat)
  const visited = new Set<number>()
  function chain(start: number, limit: number, mini?: { data: Buffer; fat: Buffer }) {
    const stride = mini ? 64 : size
    const chunks: Buffer[] = []
    for (let i = start; i !== -2; i = (mini?.fat ?? allocation).readInt32LE(i * 4)) {
      if (!(chunks.length % 1024)) check?.()
      const id = mini ? ~i : i
      if (i < 0 || visited.has(id) || chunks.length * stride >= limit) invalid()
      visited.add(id)
      chunks.push(mini ? slice(mini.data, i * 64, 64) : sector(i))
    }
    return Buffer.concat(chunks)
  }
  const dir = chain(bytes.readInt32LE(48), 2 * 1024 * 1024)
  if (dir[66] !== 5) invalid()
  const entries = new Map<string, Buffer>()
  const stack = [dir.readInt32LE(76)]
  const seen = new Set<number>()
  while (stack.length) {
    const id = stack.pop()!
    if (id === -1) continue
    if (seen.has(id)) invalid()
    seen.add(id)
    const item = slice(dir, id * 128, 128)
    stack.push(item.readInt32LE(68), item.readInt32LE(72))
    if (item[66] !== 2) continue
    const length = item.readUInt16LE(64)
    if (length < 4 || length > 64 || length % 2) invalid()
    const name = item.toString("utf16le", 0, length - 2)
    if (entries.has(name)) invalid()
    entries.set(name, item)
  }
  let mini: { data: Buffer; fat: Buffer } | undefined
  return (name: string) => {
    const item = entries.get(name) ?? invalid()
    const length = item.readUInt32LE(120)
    if (!length || length > bytes.length) invalid()
    if (length < 4096 && !mini) {
      mini = {
        data: chain(dir.readInt32LE(116), bytes.length),
        fat: chain(bytes.readInt32LE(60), Math.ceil(bytes.length / 64) * 4)
      }
    }
    return slice(chain(item.readInt32LE(116), length, length < 4096 ? mini : undefined), 0, length)
  }
}

type Streams = ReturnType<typeof rootStreams>
const maxChars = 4_000_000

// Reject hidden or deleted formatting rather than exposing it as ordinary body text.
// Use the actual formatting tables, not arbitrary bytes of the text stream.
function checkProperties(data: Buffer) {
  for (let i = 0; i + 2 < data.length; i++) {
    if (
      data[i + 1] === 8 &&
      (data[i] === 0x3c || data[i] === 0 || data[i] === 0x11) &&
      [1, 0x80, 0x81].includes(data[i + 2])
    )
      invalid()
  }
}

function word(stream: Streams, check?: () => void) {
  const doc = stream("WordDocument")
  const flags = doc.readUInt16LE(10)
  if (
    doc.readUInt16LE(0) !== 0xa5ec ||
    doc.readUInt16LE(2) < 0xc1 ||
    flags & 0x8100 ||
    doc.readUInt16LE(32) !== 14 ||
    doc.readUInt16LE(62) !== 22
  )
    invalid()
  const table = stream(flags & 0x200 ? "1Table" : "0Table")
  const part = (offset: number) =>
    slice(table, doc.readUInt32LE(offset), doc.readUInt32LE(offset + 4))
  const count = doc.readUInt32LE(76) // ccpText excludes comments, notes, headers, textboxes
  if (count > maxChars) invalid()
  checkProperties(part(0xa2)) // Stshf
  const index = part(0xfa) // PlcfBteChpx
  const pages = (index.length - 4) / 8
  if (!Number.isInteger(pages) || pages < 1 || pages > doc.length / 512) invalid()
  let properties = 16 * 1024 * 1024
  for (let i = 0; i < pages; i++) {
    if (!(i % 128)) check?.()
    const page = slice(doc, index.readUInt32LE((pages + 1 + i) * 4) * 512, 512)
    const n = page[511]
    if (n > 101) invalid()
    for (let j = 0; j < n; j++) {
      const start = page[(n + 1) * 4 + j] * 2
      if (start) {
        if ((properties -= page[start]) < 0) invalid()
        checkProperties(slice(page, start + 1, page[start]))
      }
    }
  }
  const clx = part(0x1a2)
  let p = 0
  let modifiers = 0
  while (clx[p] === 1) {
    if (++modifiers > 32768) invalid()
    const length = clx.readUInt16LE(p + 1)
    checkProperties(slice(clx, p + 3, length))
    p += 3 + length
  }
  if (clx[p] !== 2) invalid()
  const pieces = slice(clx, p + 5, clx.readUInt32LE(p + 1))
  const total = (pieces.length - 4) / 12
  if (total < 1 || total > 200_000 || !Number.isInteger(total) || pieces.readUInt32LE(0)) invalid()
  const chunks: string[] = []
  const narrowText = new TextDecoder("windows-1252")
  let cp = 0
  for (let i = 0; i < total && cp < count; i++) {
    if (!(i % 1024)) check?.()
    const end = Math.min(count, pieces.readUInt32LE(4 + i * 4))
    if (end <= cp) invalid()
    const base = (total + 1) * 4 + i * 8
    const prm = pieces.readUInt16LE(base + 6)
    if (prm & 1 && prm >> 1 >= modifiers) invalid()
    // Simple property modifiers can hide even an otherwise unformatted piece.
    if (!(prm & 1) && [0x41, 0x50, 0x5c, 0x7b].includes((prm >> 1) & 127) && prm >> 8) invalid()
    const fc = pieces.readUInt32LE(base + 2)
    const narrow = !!(fc & 0x40000000)
    const start = (fc & 0x3fffffff) / (narrow ? 2 : 1)
    if (start < 512 || !Number.isInteger(start) || fc & 0x80000000) invalid()
    const bytes = slice(doc, start, (end - cp) * (narrow ? 1 : 2))
    chunks.push(narrow ? narrowText.decode(bytes) : bytes.toString("utf16le"))
    cp = end
  }
  if (cp !== count) invalid()
  // Keep the displayed results of fields but never their instructions or link targets.
  const text = chunks.join("")
  const fields: boolean[] = []
  let hidden = 0
  let from = 0
  const result: string[] = []
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 19 || code > 21) continue
    if (!hidden) result.push(text.slice(from, i))
    if (code === 19) {
      if (fields.length >= 32 || result.length > 100_000) invalid()
      fields.push(false)
      hidden++
    } else if (!fields.length) invalid()
    else if (code === 20) {
      if (fields[fields.length - 1]) invalid()
      fields[fields.length - 1] = true
      hidden--
    } else if (!fields.pop()) hidden--
    from = i + 1
  }
  if (fields.length) invalid()
  result.push(text.slice(from))
  return result.join("").replaceAll("\x07", "\t")
}

function record(stream: Buffer, position: number, expected?: number) {
  const type = stream.readUInt16LE(position + 2)
  if (expected !== undefined && type !== expected) invalid()
  return {
    type,
    instance: stream.readUInt16LE(position) >>> 4,
    data: slice(stream, position + 8, stream.readUInt32LE(position + 4))
  }
}

// Resolve newest first. Scanning all records in stream order would also pick up
// masters, presenter notes, orphaned text and deleted slides from prior saves.
function presentation(stream: Streams, check?: () => void) {
  const doc = stream("PowerPoint Document")
  const user = record(stream("Current User"), 0, 0xff6).data
  if (user.readUInt32LE(4) !== 0xe391c05f) invalid() // encrypted or unknown
  let offset = user.readUInt32LE(8)
  const objects = new Map<number, number>()
  let root: number | undefined
  let remaining = 250_000
  while (offset) {
    check?.()
    const edit = record(doc, offset, 0xff5).data
    if (--remaining < 0) invalid()
    const previous = edit.readUInt32LE(8)
    const directory = edit.readUInt32LE(12)
    if (edit.length !== 28 || directory >= offset || previous >= directory) invalid()
    root ??= edit.readUInt32LE(16)
    const refs = record(doc, directory, 0x1772).data
    for (let i = 0; i < refs.length; ) {
      const ref = refs.readUInt32LE(i)
      const count = ref >>> 20
      if (!count || (remaining -= count) < 0) invalid()
      i += 4
      for (let j = 0; j < count; j++, i += 4) {
        const id = (ref & 0xfffff) + j
        if (!objects.has(id)) objects.set(id, refs.readUInt32LE(i))
      }
    }
    offset = previous
  }
  function children(parent: Buffer) {
    const parts: ReturnType<typeof record>[] = []
    for (let i = 0; i < parent.length; ) {
      if (--remaining < 0) invalid()
      const part = record(parent, i)
      parts.push(part)
      i += 8 + part.data.length
    }
    return parts
  }
  const document = record(doc, objects.get(root ?? invalid()) ?? invalid(), 0x3e8)
  const lists = children(document.data).filter((r) => r.type === 0xff0 && r.instance === 0)
  if (lists.length !== 1) invalid()
  const slides: { id: number; outline: string[] }[] = []
  let budget = maxChars
  function text(type: number, data: Buffer) {
    if (type === 0xfa0 && data.length % 2) invalid()
    if ((budget -= type === 0xfa0 ? data.length / 2 : data.length) < 0) invalid()
    return data.toString(type === 0xfa0 ? "utf16le" : "latin1")
  }
  for (const { type, data } of children(lists[0].data)) {
    if (type === 0x3f3) {
      slides.push({ id: data.readUInt32LE(0), outline: [] })
    } else if (type === 0xf9f) {
      slides[slides.length - 1].outline.push("")
    } else if (type === 0xfa0 || type === 0xfa8) {
      const { outline } = slides[slides.length - 1]
      if (!outline.length || outline[outline.length - 1]) invalid()
      outline[outline.length - 1] = text(type, data)
    }
  }
  const result: string[] = []
  function drawing(body: Buffer, outline: string[], depth: number) {
    if (depth > 32) invalid()
    const parts = children(body)
    for (const { type, data, instance } of parts) {
      if (type !== 0xf00b && type !== 0xf121 && type !== 0xf122) continue
      if (instance * 6 > data.length || (remaining -= instance) < 0) invalid()
      for (let j = 0; j < instance * 6; j += 6) {
        // OfficeArt group-shape hidden flag. Reject the slide deck on ambiguity
        // because hiding a group also affects its sibling shape records.
        if ((data.readUInt16LE(j) & 0x3fff) === 0x3bf && data[j + 2] & 2) invalid()
      }
    }
    for (const { type, data } of parts) {
      if ([0xf002, 0xf003, 0xf004].includes(type)) drawing(data, outline, depth + 1)
      if (type !== 0xf00d) continue
      for (const child of children(data)) {
        if (child.type === 0xf9e) {
          const index = child.data.readUInt32LE(0)
          if (index >= outline.length) invalid()
          result.push(outline[index])
          outline[index] = ""
        } else if (child.type === 0xfa0 || child.type === 0xfa8)
          result.push(text(child.type, child.data))
      }
    }
  }
  const seen = new Set<number>()
  for (const { id, outline } of slides) {
    check?.()
    const pos = objects.get(id) ?? invalid()
    if (seen.has(pos)) invalid()
    seen.add(pos)
    const parts = children(record(doc, pos, 0x3ee).data)
    if (parts.some((r) => r.type === 0x3f9 && (r.data.length !== 16 || r.data[10] & 4))) continue
    for (const item of parts) if (item.type === 0x40c) drawing(item.data, outline, 1)
  }
  return result.join("\n")
}

export function parseLegacyOffice(
  buffer: Buffer,
  ext: ".doc" | ".ppt",
  check?: () => void
): string {
  check?.()
  try {
    const streams = rootStreams(buffer, check)
    const text = ext === ".doc" ? word(streams, check) : presentation(streams, check)
    const body = text
      .replace(/\r\n?|[\v\f]/g, "\n")
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0e-\x1f]/g, " ")
      .trim()
    if (!body || body.includes("\uFFFD")) invalid()
    return body
  } catch (error) {
    check?.()
    if (error instanceof RangeError || error instanceof TypeError) invalid()
    throw error
  }
}
