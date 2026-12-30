const fs = require("node:fs")

function consume(size) {
  const data = Buffer.alloc(size)
  for (let offset = 0; offset < size; ) {
    const count = fs.readSync(0, data, offset, size - offset, null)
    if (!count) throw new Error("truncated")
    offset += count
  }
  return data
}

const header = consume(4)
const size = header.readUInt32LE()
if (!size || size > 2 * 1024 * 1024 || process.env.CMB_TEST_SECRET) process.exit(1)
const body = consume(size)
fs.writeSync(1, header)
fs.writeSync(1, body)
