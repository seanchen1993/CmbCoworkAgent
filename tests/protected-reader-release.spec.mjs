// Run only against a freshly built, unsigned release staging directory.
// No SCM, system profile, real account, real credentials or remote service.
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID, generateKeyPairSync, sign } from "node:crypto"
import { once } from "node:events"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { createServer } from "node:https"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import sharp from "sharp"
import XLSX from "xlsx"
import { visualDocx, visualPdf, visualPptx } from "./support/document-attachment-fixtures.mjs"

const dist = resolve(process.argv[2])
const version = "cmb-attachment-reader/2"
const digest = (value) => createHash("sha256").update(value).digest("hex")
const sid = "S-1-5-21-101-202-303-1001"
const limit = 128 * 1024 * 1024
function encode(frame) {
  const data = Buffer.from(JSON.stringify(frame))
  const header = Buffer.alloc(4)
  header.writeUInt32LE(data.length)
  return Buffer.concat([header, data])
}
function parse(input) {
  const result = spawnSync(join(dist, "Parser", "CmbAttachmentParser.exe"), [], {
    input: encode(input),
    maxBuffer: limit,
    windowsHide: true,
    timeout: 60000,
    cwd: join(dist, "Parser")
  })
  assert.equal(result.status, 0, String(result.error || result.stderr))
  assert.equal(result.stdout.readUInt32LE(), result.stdout.length - 4)
  const parsed = JSON.parse(result.stdout.subarray(4))
  assert.equal(parsed.type, "parsed", input.name)
  return parsed
}

const bodies = []
function createLoopbackServer(root) {
  const key = join(root, "localhost.key")
  const cert = join(root, "localhost.crt")
  const created = spawnSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert
    ],
    { windowsHide: true }
  )
  assert.equal(created.status, 0, "OpenSSL is required for the ephemeral loopback certificate")
  return createServer(
    { key: readFileSync(key), cert: readFileSync(cert) },
    async (request, response) => {
      let body = ""
      for await (const data of request) body += data
      bodies.push(body)
      const { messages } = JSON.parse(body)
      const directory = JSON.parse(messages[1].content).directory
      const message = { role: "assistant" }
      if (messages.length === 2) {
        const text = !!directory[0].ranges
        const args = text ? { op: "range", range: directory[0].ranges[0] } : { figureId: 1 }
        message.tool_calls = [
          {
            id: "tool_a",
            type: "function",
            function: {
              name: text ? "read_attachment_text" : "view_attachment_image",
              arguments: JSON.stringify({ ref: directory[0].ref, ...args })
            }
          }
        ]
      } else {
        const question = JSON.parse(messages[1].content).question
        if (question.startsWith("{")) {
          const { task, kind, position } = JSON.parse(question)
          message.content = JSON.stringify({
            task,
            conclusion: "local review",
            quote: kind === "figure" ? "" : ["PRIVATE_BEFORE", "VISIBLE_MARKER", "PRIVATE_AFTER"][position - 1]
          })
        } else message.content = "answer"
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ choices: [{ message }] }))
    }
  )
}
let server
const root = mkdtempSync(join(tmpdir(), "cmb-unsigned-worker-"))
const cwd = join(root, "Vault")
const children = new Set()
async function connect() {
  const binding = digest(randomUUID())
  const child = spawn(join(dist, "CmbAttachmentWorker.exe"), [], {
    cwd,
    env: { ...process.env, NODE_EXTRA_CA_CERTS: join(root, "localhost.crt") },
    windowsHide: true,
    stdio: ["pipe", "pipe", "inherit"]
  })
  children.add(child)
  const closed = once(child, "close").then(([code]) => {
    children.delete(child)
    return code
  })
  const timer = setTimeout(() => child.kill(), 90000)
  void closed.then(() => clearTimeout(timer))
  const iterator = child.stdout[Symbol.asyncIterator]()
  let pending = Buffer.alloc(0)
  const send = (value) => child.stdin.write(encode(value))
  async function receive() {
    while (pending.length < 4 || pending.length < 4 + pending.readUInt32LE()) {
      const { done, value } = await iterator.next()
      if (done) throw new Error("worker stopped; status " + (await closed))
      pending = Buffer.concat([pending, value])
      assert.ok(pending.length <= limit + 4)
    }
    const size = pending.readUInt32LE()
    const input = JSON.parse(pending.subarray(4, 4 + size))
    pending = pending.subarray(4 + size)
    if (input.type === "parse") {
      send(parse(input))
      return receive()
    }
    assert.equal(input.type, "reply")
    if (!input.ok && input.code === "image-limit") throw new Error("image-limit")
    assert.equal(input.ok, true)
    return input.data
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519")
  send({ type: "peer", binding, sid, session: 1 })
  send({
    type: "hello",
    version,
    key: publicKey.export({ type: "spki", format: "der" }).toString("base64")
  })
  const { scope, images } = await receive()
  return {
    scope,
    images,
    async request(command, original) {
      send(command)
      const { nonce } = await receive()
      const signature = sign(
        null,
        Buffer.from(JSON.stringify([version, binding, nonce, command])),
        privateKey
      )
      send({
        type: "confirm",
        version,
        signature: signature.toString("base64"),
        original: original?.toString("base64")
      })
      return receive()
    },
    async close() {
      send({ type: "exit" })
      assert.equal(await closed, 0)
    }
  }
}
try {
  mkdirSync(cwd)
  server = createLoopbackServer(root)
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const policy = {
    version: 2,
    workspace: "synthetic",
    threadIncarnation: randomUUID(),
    recipient: "private",
    clientSid: sid,
    validUntil: Date.now() + 600000,
    allowImport: true,
    allowSend: true,
    route: {
      account: "local",
      url: "https://127.0.0.1:" + server.address().port,
      key: "test-only",
      model: "loopback",
      inputBudget: 64000,
      visionToolResults: true,
      imageLimits: {
        estimatedTokensPerImage: 1024,
        maxImages: 8,
        maxImageBytes: 2097152,
        maxRequestBytes: 33554432
      }
    }
  }
  const configure = () => writeFileSync(join(cwd, "policy.json"), JSON.stringify(policy))
  configure()
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: "red" } })
    .png()
    .toBuffer()
  let session = await connect()
  const { scope } = session
  assert.equal(session.images, true)
  for (const [name, original] of [
    ["local.txt", Buffer.from("PRIVATE_BEFORE\nVISIBLE_MARKER\nPRIVATE_AFTER")],
    ["s.png", png],
    ["word.docx", visualDocx([png])],
    ["sheet.pdf", visualPdf(2)],
    ["slides.pptx", visualPptx(png)]
  ]) {
    const started = Date.now()
    await session.request(
      {
        action: "import",
        scope,
        consent: true,
        operation: randomUUID(),
        sha256: digest(original),
        name,
        allowPdfTextLayer: name.endsWith(".pdf"),
        allowUncroppedSlides: name.endsWith(".pptx")
      },
      original
    )
    console.log("import", name, Date.now() - started, "ms")
  }
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(
    book,
    XLSX.utils.aoa_to_sheet([["PRIVATE_LEFT", "B_ONLY", "PRIVATE_RIGHT"]]),
    "Samples"
  )
  const excel = XLSX.write(book, { bookType: "xlsx", type: "buffer" })
  await session.request(
    {
      action: "import",
      scope,
      consent: true,
      operation: randomUUID(),
      sha256: digest(excel),
      name: "book.xlsx",
      allowPdfTextLayer: false,
      allowUncroppedSlides: false,
      sheetRange: { sheet: 1, range: "B1" }
    },
    excel
  )
  const files = await session.request({ action: "catalog", scope })
  assert.equal(files.length, 6)
  const outline = await session.request({
    action: "outline",
    scope,
    ref: files.at(-1).ref,
    start: 1
  })
  assert.equal(outline.length, 1)
  assert.ok(outline[0].location.includes("B1"))
  assert.doesNotMatch(JSON.stringify(outline), /PRIVATE_|B_ONLY/)
  assert.equal(bodies.length, 0)
  const ask = async (ref, range) => {
    const task = { submission: randomUUID(), scope, question: "Q", sources: [{ ref, range }] }
    assert.equal(await session.request({ action: "ask", task }), "answer")
    const status = await session.request({ action: "status", scope, submission: task.submission })
    assert.equal(status.state, "completed")
    assert.equal(status.requests.length, 2)
    assert.equal(status.requests[1].status, "confirmed")
  }
  await ask(files[0].ref, { passages: [2], figures: [] })
  assert.ok(!bodies[0].includes("VISIBLE_MARKER") && bodies[1].includes("VISIBLE_MARKER"))
  await session.close()
  session = await connect()
  const progress = await session.request({ action: "progress", scope, ref: files[0].ref })
  assert.deepEqual(progress.passages, [2])
  assert.equal(bodies.length, 2)
  await ask(files[1].ref, { passages: [], figures: [1] })
  assert.ok(!bodies[2].includes("image/webp") && bodies[3].includes("image/webp"))
  await ask(files.at(-1).ref, { passages: [1], figures: [] })
  assert.ok(bodies[5].includes("B_ONLY"))
  assert.doesNotMatch(bodies.join(""), /PRIVATE_|test-only|answer|S-1-5-21/)
  // A fresh service instance must resume the approved plan, not replay it.
  const check = { action: "review", scope, ref: files[0].ref, question: "Verify each position." }
  const first = await session.request(check)
  const beforeReview = bodies.length
  assert.equal(first.verified, 0)
  assert.equal(first.total, 3)
  const advance = next => session.request({
    ...check,
    step: { task: next.task, retry: next.retry }
  })
  const one = await advance(first.next)
  assert.equal(one.verified, 1)
  assert.equal(one.results[0].evidence, "PRIVATE_BEFORE")
  assert.equal(one.complete, false)
  await session.close()
  session = await connect()
  const resumed = await session.request(check)
  assert.deepEqual(resumed, one)
  await assert.rejects(advance(first.next))
  assert.equal((await session.request({ ...check, question: "Another task" })).verified, 0)
  assert.equal(bodies.length, beforeReview + 2)
  const two = await advance(resumed.next)
  assert.equal(two.verified, 2)
  assert.equal(two.results[1].evidence, "VISIBLE_MARKER")
  const final = await advance(two.next)
  assert.equal(final.complete, true)
  assert.equal(final.verified, 3)
  assert.equal(final.next, undefined)
  assert.equal(bodies.length, beforeReview + 6)
  for (let i = 0; i < 3; i++) {
    const markers = ["PRIVATE_BEFORE", "VISIBLE_MARKER", "PRIVATE_AFTER"]
    const [directory, body] = bodies.slice(beforeReview + i * 2)
    for (const marker of markers) {
      assert.equal(directory.includes(marker), false)
      assert.equal(body.includes(marker), marker === markers[i])
    }
  }
  const figure = { ...check, ref: files[1].ref }
  const { next } = await session.request(figure)
  assert.equal(next.kind, "figure")
  const image = await session.request({ ...figure, step: { task: next.task, retry: false } })
  assert.equal(image.verified, 1)
  assert.equal(image.results[0].evidence, "图 1")
  assert.equal(bodies.length, beforeReview + 8)
  console.log("PASS: review restart, signed single-step approval, replay denial and image evidence")
  await session.request({ action: "revoke", scope, ref: files[0].ref })
  await assert.rejects(session.request(check))
  assert.equal(bodies.length, beforeReview + 8)
  assert.equal((await session.request({ action: "catalog", scope })).length, files.length - 1)
  await session.close()
  const originalKey = policy.route.key
  policy.route.key = "rotated"
  configure()
  session = await connect()
  assert.notEqual(session.scope.endpoint, scope.endpoint)
  assert.deepEqual(await session.request({ action: "catalog", scope: session.scope }), [])
  assert.deepEqual(await session.request({ action: "clear", scope: session.scope }), {
    cleanupPending: false
  })
  await session.close()
  policy.route.key = originalKey
  configure()
  session = await connect()
  assert.deepEqual(await session.request({ action: "catalog", scope }), [])
  await session.close()
  // A selected image must fit as a first result before even disclosing
  // the question or the filename. Exercise both sides of the exact byte limit.
  const webp = await sharp(png)
    .rotate()
    .resize(2048, 2048, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 92 })
    .toBuffer()
  for (const mode of ["over", "budget", "request", "exact"]) {
    policy.route.imageLimits.maxImageBytes = webp.length - Number(mode === "over")
    policy.route.inputBudget = mode === "budget" ? 3500 : 64000
    policy.route.imageLimits.maxRequestBytes = mode === "request" ? 3500 : 33554432
    configure()
    session = await connect()
    const owner = session.scope
    const original = mode === "exact" ? png : visualDocx([png])
    const ref = await session.request(
      {
        action: "import",
        scope: owner,
        consent: true,
        operation: randomUUID(),
        sha256: digest(original),
        name: mode === "exact" ? "boundary.png" : "mixed.docx",
        allowPdfTextLayer: false,
        allowUncroppedSlides: false
      },
      original
    )
    const before = bodies.length
    const range = { passages: mode === "exact" ? [] : [1], figures: [1] }
    const request = session.request({
      action: "ask",
      task: {
        submission: randomUUID(),
        scope: owner,
        question: "boundary",
        sources: [{ ref, range }]
      }
    })
    if (mode === "exact") {
      assert.equal(await request, "answer")
      assert.equal(bodies.length, before + 2)
    } else {
      await assert.rejects(request, /image-limit/)
      assert.equal(bodies.length, before)
    }
    await session.request({ action: "clear", scope: owner })
    await session.close()
  }
  console.log("PASS: explicit figures, mixed grants, zero sends on insufficient limits")
  console.log(
    "PASS: packaged parser and worker, private loopback, restart, coverage and revocation"
  )
} finally {
  server?.closeAllConnections()
  server?.close()
  await Promise.all(
    Array.from(children, async (child) => {
      const pending = once(child, "close")
      child.kill()
      await pending
    })
  )
  rmSync(root, { recursive: true, force: true, maxRetries: 3 })
}
