// A conservative RTF reader for authored plain text only. Do not ask Word or
// a converter to render the document, run a field, or open a linked object.
function invalid(): never {
  throw new Error("无法可靠读取此 RTF 的可见正文，请另存为 DOCX 或 UTF-8 文本。")
}

const destinations = new Set(
  (
    "fonttbl filetbl colortbl stylesheet listtable listoverridetable revtbl rsidtbl info " +
    "header headerl headerr headerf footer footerl footerr footerf footnote endnote " +
    "annotation atnid atnauthor author title subject keywords comment doccomm operator " +
    "company manager category generator xmlnstbl xmlopen xmlattrname xmlattrvalue " +
    "pict nonshppict shppict object objdata objclass objname result field fldinst fldrslt " +
    "shp shpinst shptxt shprslt pn pntext listtext bkmkstart bkmkend xe tc upr ud " +
    "datastore themedata colorschememapping latentstyles mmathpr private datafield " +
    "userprops docvar formfield hyperlink htmltag template nextfile background"
  ).split(" ")
)

// Only known text-formatting words may introduce a group with readable text.
// Unknown and \\* destinations are opaque, including all of their descendants.
const formatting = new Set(
  (
    "rtf ansi ansicpg deff adeflang deflang deflangfe uc u pard plain par line page tab sect row cell intbl trowd " +
    "wrapdefault aspalpha aspnum faauto adjustright itap alang shading ts trleft cellx keepn qj " +
    "loch hich dbch ltrch rtlch ltrpar rtlpar lang langfe langnp langfenp f af fcs " +
    "fs afs fi li ri lin rin ql qr qc qj sa sb sl slmult keep keepn widctlpar nowidctlpar " +
    "b i ab ai ul ulnone strike super sub nosupersub scaps caps cf cb highlight cgrid " +
    "cs s insrsid charrsid pararsid expnd expndtw kerning emdash endash bullet " +
    "lquote rquote ldblquote rdblquote"
  ).split(" ")
)

const symbols = new Map(
  Object.entries({
    par: "\n",
    line: "\n",
    page: "\n",
    sect: "\n",
    tab: "\t",
    row: "\n",
    cell: "\t",
    emdash: "—",
    endash: "–",
    bullet: "•",
    lquote: "‘",
    rquote: "’",
    ldblquote: "“",
    rdblquote: "”"
  })
)

export function parseRtfText(bytes: Buffer, check?: () => void): string {
  check?.()
  if (bytes.length > 32 * 1024 * 1024) invalid()
  const raw = bytes.toString("latin1")
  if (!/^\{\\rtf1(?=[\\\s{])/.test(raw)) invalid()
  let state = { skip: false, first: false, styles: false, hidden: false, uc: 1 }
  const stack: (typeof state)[] = []
  const parts: string[] = []
  let decoder = new TextDecoder("windows-1252", { fatal: true })
  let codepage: number | undefined
  let fallback = 0,
    output = 0,
    tokens = 0,
    header = false
  const word = /([a-zA-Z]{1,32})(-?\d{1,10})? ?/y
  const run = /[^{}\\\r\n]+/y
  const hex = /[\da-fA-F]{2}/y
  const emit = (s: string) => {
    if (state.skip || state.hidden || !s) return
    if (header && s.trim()) invalid()
    if ((output += s.length) > 4_000_000 || parts.length > 250_000) invalid()
    parts.push(s)
  }
  function decode(data: Uint8Array) {
    if (state.skip || state.hidden) return
    const skip = Math.min(fallback, data.length)
    fallback -= skip
    try {
      emit(decoder.decode(data.subarray(skip)))
    } catch {
      invalid()
    }
  }
  for (let i = 0; i < raw.length; ) {
    if (!(tokens++ % 1024)) check?.()
    if (tokens > 1_000_000) invalid()
    const start = i
    const c = raw[i++]
    if (c === "\r" || c === "\n") continue
    if (c === "{") {
      if (stack.length >= 128 || (i !== 1 && !stack.length)) invalid()
      state.first = false
      stack.push(state)
      state = { ...state, first: true, skip: state.skip || state.hidden }
      fallback = 0
      continue
    }
    if (c === "}") {
      state = stack.pop() ?? invalid()
      fallback = 0
      if (!stack.length && raw.slice(i).trim()) invalid()
      continue
    }
    if (!stack.length) {
      if (c.trim()) invalid()
      continue
    }
    const first = state.first
    state.first = false
    if (c !== "\\") {
      run.lastIndex = start
      if (!run.test(raw)) invalid()
      i = run.lastIndex
      if (!state.skip && !state.hidden) {
        // Raw multibyte text can contain a literal RTF delimiter. Require
        // byte escapes for these encodings instead of guessing boundaries.
        if (
          codepage &&
          [932, 936, 949, 950].includes(codepage) &&
          /[\x80-\xff]/.test(raw.slice(start, i))
        )
          invalid()
        decode(bytes.subarray(start, i))
      }
      continue
    }
    const command = raw[i]
    if (command === "'") {
      const escaped: number[] = []
      do {
        hex.lastIndex = ++i
        const pair = hex.exec(raw)?.[0] ?? invalid()
        i += 2
        if (escaped.length >= 65536) invalid()
        escaped.push(parseInt(pair, 16))
        if (raw[i] !== "\\" || raw[i + 1] !== "'") break
        i++
      } while (i < raw.length)
      decode(Uint8Array.from(escaped))
      continue
    }
    word.lastIndex = i
    const m = word.exec(raw)
    if (!m) {
      i++
      if (command === "*") state.skip = true
      else if (fallback) fallback--
      else if (command === "\\" || command === "{" || command === "}") emit(command)
      else if (command === "~") emit(" ")
      else if (command === "_") emit("-")
      else if (!state.skip && !["-", "\r", "\n"].includes(command)) invalid()
      continue
    }
    i = word.lastIndex
    if (
      !m[0].endsWith(" ") &&
      ((m[1].length === 32 && /[a-zA-Z]/.test(raw[i] ?? "")) || (m[2] && /\d/.test(raw[i] ?? "")))
    )
      invalid()
    const name = m[1].toLowerCase()
    const n = Number(m[2])
    if (name === "bin") {
      if (!state.skip || !(n >= 0 && i + n <= raw.length)) invalid()
      i += n
      continue
    }
    if (name === "stylesheet") state.styles = true
    if (["deleted", "revised", "v", "webhidden", "fvanish", "vhidden", "protect"].includes(name)) {
      if (state.styles && n !== 0) invalid()
      if (name === "v") state.hidden = n !== 0
      else if (n !== 0) state.skip = true
      continue
    }
    if (state.skip) continue
    if (destinations.has(name) || (first && !formatting.has(name))) {
      if (stack.length === 1) invalid()
      state.skip = true
      continue
    }
    if (name === "pard") header = false
    if (!formatting.has(name)) {
      if (stack.length > 1 || output) invalid()
      header = true
    }
    if (name === "ansicpg") {
      if (stack.length !== 1 || output || codepage !== undefined) invalid()
      const encodings = new Map([
        [1252, "windows-1252"],
        [936, "gbk"],
        [932, "shift_jis"],
        [949, "euc-kr"],
        [950, "big5"],
        [65001, "utf-8"]
      ])
      codepage = n
      decoder = new TextDecoder(encodings.get(n) ?? invalid(), { fatal: true })
    } else if (name === "uc") {
      if (!(n >= 0 && n <= 16)) invalid()
      state.uc = n
    } else if (name === "u") {
      if (!(n >= -32768 && n <= 65535)) invalid()
      emit(String.fromCharCode(n))
      fallback = state.uc
    } else if (fallback) fallback--
    else if (symbols.has(name)) emit(symbols.get(name)!)
  }
  const body = parts.join("").trim()
  if (stack.length || !body || /[\p{Cs}\uFFFD]/u.test(body) || body.includes("\0")) invalid()
  return body
}
