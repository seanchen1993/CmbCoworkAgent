import "../src/engine-extensions/install.mjs"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { isWOFF2, sfntFont } from "@open-pencil/core/text"

const require = createRequire(import.meta.url)
const coreRequire = createRequire(require.resolve("@open-pencil/core"))

async function readNoto(shard, weight) {
  const path = require.resolve(
    `@fontsource/noto-sans-sc/files/noto-sans-sc-${shard}-${weight}-normal.woff2`
  )
  return Uint8Array.from(await readFile(path)).buffer
}

function assertSfnt(buffer) {
  const font = Buffer.from(buffer)
  assert.equal(font.readUInt32BE(0), 0x00010000, "TrueType SFNT signature")
  const tables = new Set()
  for (let index = 0; index < font.readUInt16BE(4); index++) {
    const record = 12 + index * 16
    const tag = font.toString("ascii", record, record + 4)
    const offset = font.readUInt32BE(record + 8)
    const length = font.readUInt32BE(record + 12)
    assert.ok(length > 0 && offset + length <= font.length, `${tag} table is within the font`)
    tables.add(tag)
  }
  for (const tag of ["head", "cmap", "glyf", "loca"])
    assert.ok(tables.has(tag), `${tag} table is present`)
}

test(
  "sfntFont decodes concurrent WOFF2 fonts and recovers from failed initialization",
  { timeout: 5000 },
  async ({ mock }) => {
    const fonts = await Promise.all([readNoto(118, 400), readNoto(117, 400), readNoto(118, 500)])
    assert.ok(fonts.every(isWOFF2))

    const instantiate = mock.method(WebAssembly, "instantiate", async () => {
      throw new Error("injected WASM initialization failure")
    })
    const consoleError = mock.method(console, "error", () => {})
    const uncompressed = Uint8Array.of(0, 1, 0, 0).buffer
    assert.equal(await sfntFont(uncompressed), uncompressed)
    assert.equal(instantiate.mock.callCount(), 0)

    await Promise.all(
      fonts.map((font) =>
        assert.rejects(sfntFont(font), (error) => {
          assert.equal(error.message, "Failed to initialize the WOFF2 decoder.")
          assert.match(error.cause?.message, /injected WASM initialization failure/)
          return true
        })
      )
    )
    assert.equal(instantiate.mock.callCount(), 1, "concurrent calls share initialization")
    instantiate.mock.restore()
    consoleError.mock.restore()

    const decoded = await Promise.all(fonts.map(sfntFont))
    for (const [index, buffer] of decoded.entries()) {
      assertSfnt(buffer)
      assert.deepEqual(
        buffer,
        await sfntFont(fonts[index]),
        "concurrent calls copy their own WASM output"
      )
    }

    const { default: decompress } = await import(
      pathToFileURL(coreRequire.resolve("woff2-encoder/decompress"))
    )
    const padded = new Uint8Array(fonts[0].byteLength + 2)
    padded.set(new Uint8Array(fonts[0]), 1)
    assert.deepEqual(await decompress(padded.subarray(1, -1)), new Uint8Array(decoded[0]))

    const [corrupt, valid] = await Promise.allSettled([
      sfntFont(fonts[0].slice(0, 4)),
      sfntFont(fonts[1])
    ])
    assert.equal(corrupt.status, "rejected")
    assert.match(corrupt.reason.message, /Failed to decompress the font data/)
    assert.deepEqual(valid, { status: "fulfilled", value: decoded[1] })
  }
)
