/**
 * Validate the HTTP markers in a Playwright result file against the synthetic
 * manifest. For a full run pass TEMP_DIR and each results.json path. Optional
 * targeted re-runs use --subset, which still validates every supplied row.
 */
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

const [root, ...inputs] = process.argv.slice(2)
const expected = JSON.parse(await readFile(join(root, "expected.json"), "utf8"))
const files = inputs.filter((arg) => arg !== "--subset")
assert.ok(files.length)
const visual = "image-history"
const plain = "qa-text"
const supportsImages = /^sample\.(png|jpe?g|webp)$/
const infoOnly = /\.(odt|odp|ods|bmp|gif|tiff|zip)$|^zero\.txt$/
const imageOnly = /^(scanned\.pdf|images\.pptx)$/
const broken = /^broken\./

function verify(name, row, direct, group) {
  assert.ok(!row.error, row.error)
  assert.ok(name in expected)
  if (name === ".env") {
    assert.equal(row.protected, true)
    return "protected"
  }
  assert.equal(row.info, infoOnly.test(name))
  if (direct && (imageOnly.test(name) || broken.test(name))) {
    assert.equal(row.blocked, true)
    assert.equal(row.first, null, "Unexpected direct failure")
    if (imageOnly.test(name)) assert.equal(row.blockReason, "只有图片，没有可发送的正文")
    return "blocked"
  }
  assert.ok(row.first && !row.blocked, "Unexpected block")
  const preview = row.preview
  const cropped = name === "cropped-text.docx"
  if (cropped) assert.deepEqual(preview.snippets, Object.values(expected[name]))
  if (/^GBK\./.test(name)) assert.equal(preview.chinese, true, "Incorrect GBK preview")
  if (name === "many.pptx") assert.equal(preview.media, 40, "Missing slide images in preview")
  if (name === "hidden.pptx") assert.ok(!preview.snippets.includes(expected[name].mid))
  if (supportsImages.test(name)) assert.ok(row.image)
  const endpoints = group ? [visual, plain] : [visual]
  for (const endpoint of endpoints) {
    const turns = [row.first, row.follow, row.forty].filter(Boolean)
    assert.ok(turns.every((turn) => turn[endpoint]?.done))
    const http = turns.flatMap((turn) => turn[endpoint].http)
    const colors = http.flatMap((h) => h.colors)
    const snippets = http.flatMap((h) => h.snippets)
    assert.ok(http.length && http.every((h) => !h.leak), "Hidden text exposed")
    if (direct) assert.ok(http.every((h) => !h.text && !h.image))
    if (endpoint === plain) assert.ok(http.every((h) => !h.image && !h.colors.length))
    if (infoOnly.test(name)) assert.ok(http[0].named && !colors.length && !snippets.length)
    if (broken.test(name)) assert.ok(!colors.length && !snippets.length)
    if (endpoint === visual) {
      const expectedColors =
        supportsImages.test(name) || (!direct && name === "many.pptx")
          ? ["blue"]
          : imageOnly.test(name)
            ? ["red", "blue"]
            : []
      const actualColors = colors.map(([r, g, b]) =>
        b > 230 && r < 25 && g < 25 ? "blue" : r > 230 && b < 25 && g < 25 ? "red" : "other"
      )
      assert.deepEqual(actualColors, expectedColors, "Unexpected image pixels")
      if (!direct && name === "many.pptx")
        assert.equal(row.forty[visual].http.at(-1).colors.length, 1)
    }
    if (!direct && http[0].directory) {
      assert.ok(http[0].program, "Original file not available")
      assert.deepEqual(snippets, [], "Directory leaked body markers")
      if (name.startsWith("long.")) {
        for (const turn of [row.first, row.follow]) {
          assert.equal(turn[endpoint].http.length, 2)
          assert.equal(turn[endpoint].http.at(-1).verified, true, "Original bytes do not match")
        }
      }
    } else if (!infoOnly.test(name)) {
      const markers = cropped ? [] : Object.values(expected[name]).filter(
        (key) => name !== "hidden.pptx" || key !== expected[name].mid
      )
      const found = new Set(snippets.map((value) => value.replace(/^REC_\d{3}\s*/, "")))
      assert.deepEqual(found, new Set(markers), endpoint + " body markers")
      if (name.startsWith("long.")) {
        const last = { "long.pptx": 145, "long.pdf": 143 }[name] ?? 155
        const { head, mid, tail } = expected[name]
        const record = (n, key) => "REC_" + String(n).padStart(3, "0") + " " + key
        assert.ok(snippets.includes(record(1, head)))
        assert.ok(snippets.includes(record(Math.ceil(last / 2), mid)))
        assert.ok(snippets.includes(record(last, tail)))
        assert.ok(direct && http.some((h) => h.searched))
      }
    }
  }
  if (row.first[visual].http[0].directory) return name.startsWith("long.") ? "verified original" : "directory"
  return row.info
    ? "info"
    : broken.test(name)
      ? "damaged"
      : supportsImages.test(name) || imageOnly.test(name)
        ? "images"
        : "visible markers"
}

for (const file of files) {
  const rows = JSON.parse(await readFile(file, "utf8"))
  const mode = basename(dirname(file)).replace(/-[a-z0-9]{6}$/i, "")
  if (!inputs.includes("--subset"))
    assert.deepEqual(Object.keys(rows).sort(), Object.keys(expected).sort())
  assert.ok(Object.keys(rows).length)
  const totals = {}
  for (const [name, row] of Object.entries(rows)) {
    try {
      const status = verify(name, row, mode.startsWith("direct"), mode.endsWith("group"))
      totals[status] = (totals[status] ?? 0) + 1
    } catch (e) {
      console.error(mode, name, e.message)
      process.exitCode = 1
    }
  }
  console.log(mode, totals)
}
