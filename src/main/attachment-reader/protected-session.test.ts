import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it } from "vitest"
import { approvalBytes } from "./channel"
import { intervals, selectPositions } from "./client-process"
import { AttachmentReadRound, READ_TEXT } from "./round"
import { protocolVersion, type ReaderCommand } from "./protocol"
import { serveProtectedClient } from "./protected-session"

const hash = (v: string) => createHash("sha256").update(v).digest("hex")

function fixture() {
  const credentials = generateKeyPairSync("ed25519")
  const sid = "S-1-5-21-10-20-30-1000"
  const binding = randomBytes(32).toString("hex")
  const policy = {
    version: 2,
    clientSid: sid,
    workspace: "w",
    threadIncarnation: randomUUID(),
    recipient: "alice",
    validUntil: Date.now() + 60000,
    allowImport: true,
    allowSend: true,
    route: {
      account: "model",
      model: "test",
      url: "https://127.0.0.1:9",
      key: "DO_NOT_RETURN",
      inputBudget: 32000,
      visionToolResults: true
    }
  }
  const inbox: unknown[] = [
    { type: "peer", sid, session: 4, binding },
    {
      type: "hello",
      version: protocolVersion,
      key: credentials.publicKey.export({ type: "spki", format: "der" }).toString("base64")
    }
  ]
  const out: unknown[] = []
  const controller = new AbortController()
  let writes = 0
  const service = (next: (response: unknown, i: number) => void) =>
    serveProtectedClient({
      signal: controller.signal,
      read: () => inbox.shift(),
      write: (response) => {
        out.push(response)
        next(structuredClone(response), ++writes)
      },
      open: () => ({ key: randomBytes(32), db: new DatabaseSync(":memory:") }),
      policy: () => JSON.stringify(policy)
    })
  function confirm(
    command: ReaderCommand,
    response: unknown,
    original?: string,
    channel = binding
  ) {
    const { nonce } = (response as { data: { nonce: string } }).data
    const signature = sign(
      null,
      approvalBytes(channel, nonce, command),
      credentials.privateKey
    ).toString("base64")
    inbox.push({
      type: "confirm",
      version: protocolVersion,
      signature,
      original: original && Buffer.from(original).toString("base64")
    })
  }
  return { service, confirm, out, inbox, policy, controller }
}

describe("managed private session", () => {
  it("requires the exact user, policy lifetime, immutable endpoint and session", async () => {
    for (const reason of [
      "sid",
      "expired",
      "redirect",
      "rotated",
      "disconnected",
      "scope",
      "no-images"
    ]) {
      const { service, inbox, controller, policy, out } = fixture()
      if (reason === "sid") policy.clientSid += "1"
      if (reason === "expired") policy.validUntil = 1
      if (reason === "redirect") policy.route.url = "http://127.0.0.1:9"
      await expect(
        service((response) => {
          const { scope, images } = (
            response as { data: { scope: import("./vault").VaultScope; images: boolean } }
          ).data
          expect(images).toBe(false)
          if (reason === "rotated") policy.route.key = "other"
          if (reason === "disconnected") controller.abort()
          if (reason === "scope") scope.recipient = "mallory"
          if (reason === "no-images")
            inbox.push({
              action: "ask",
              task: {
                submission: randomUUID(),
                scope,
                question: "q",
                sources: [
                  {
                    ref: { revision: randomUUID(), sha256: hash("a"), holder: randomUUID() },
                    range: { passages: [], figures: [1] }
                  }
                ]
              }
            })
          else inbox.push({ action: "catalog", scope })
        })
      ).rejects.toThrow()
      expect(out.length).toBeLessThanOrEqual(1)
      expect(JSON.stringify(out)).not.toContain("DO_NOT_RETURN")
    }
  })

  it("does not parse substituted bytes or a confirmation from another channel", async () => {
    for (const type of ["bad bytes", "different binding", "policy change", "replay"]) {
      const { service, inbox, out, confirm, policy } = fixture()
      let command: ReaderCommand
      let savedProof: unknown
      const run = service((response, i) => {
        const { data } = response as { data: { scope: import("./vault").VaultScope } }
        if (i === 1) {
          command =
            type === "replay"
              ? { action: "catalog", scope: data.scope }
              : {
                  action: "import",
                  scope: data.scope,
                  consent: true,
                  operation: randomUUID(),
                  name: "a.txt",
                  sha256: hash("allowed"),
                  allowPdfTextLayer: false,
                  allowUncroppedSlides: false
                }
          inbox.push(command)
        } else if (i === 2) {
          if (type === "policy change") policy.allowImport = false
          confirm(
            command,
            response,
            type === "replay" ? undefined : type === "bad bytes" ? "different" : "allowed",
            type === "different binding" ? hash("other") : undefined
          )
          savedProof = inbox[0]
        } else if (i === 3) inbox.push(type === "replay" ? command : { type: "exit" })
        else if (i === 4) inbox.push(savedProof)
        else inbox.push({ type: "exit" })
      })
      if (type === "policy change") await expect(run).rejects.toThrow()
      else {
        await run
        expect(out.at(-1)).toMatchObject({ type: "reply", ok: false })
      }
      expect(JSON.stringify(out)).not.toContain('"type":"parse"')
    }
  })

  it("normalizes explicit positions and rejects gaps, overlaps and hidden expansion", () => {
    expect(intervals(selectPositions("4,1-2", [1, 2, 4]))).toBe("1-2,4")
    expect(selectPositions("*", [3, 4])).toEqual([3, 4])
    for (const item of ["1-4", "1,1", "0", "1--2", "1-900000", "3", "4-1"])
      expect(() => selectPositions(item, [1, 2, 4])).toThrow()
  })

  it("searches beyond 256 passages across granted boundaries without filling permission gaps", async () => {
    const passages = Array.from({ length: 310 }, (_, i) => ({
      number: i + 1,
      location:
        ["record，字符 1–2", "record，字符 3–3", "record，字符 4–6"][i - 305] ?? "record" + i,
      read: async () => ["AB", "C", "DEF"][i - 305] || "x"
    }))
    for (const filtered of [false, true]) {
      const round = new AttachmentReadRound(
        [
          {
            assertCurrent: () => {},
            name: "record",
            revision: randomUUID(),
            sha256: hash("src"),
            figures: [],
            passages: passages.filter((p) => !filtered || p.number !== 307),
            completeTail: true
          }
        ],
        {
          assertCurrent: () => {},
          text: true,
          image: false,
          visionToolResults: false,
          remainingTokens: 64000,
          signal: new AbortController().signal
        }
      )
      const ref = round.directory()[0].ref
      const result = await round.invoke("search", READ_TEXT, {
        ref,
        op: "search",
        query: filtered ? "ABDEF" : "ABCDEF"
      })
      expect(result.positions).toEqual(filtered ? [] : [306, 307, 308])
      if (!filtered) expect(result.content).toContain("ABCDEF")
      round.close()
    }
  })
})
