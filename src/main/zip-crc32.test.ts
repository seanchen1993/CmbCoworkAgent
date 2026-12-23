import { expect, it, vi } from "vitest"
import { computeCrc32 } from "./zip-crc32"

vi.mock("node:zlib", () => ({ default: {} }))

it("checks ZIP content across chunks without relying on Node 22 zlib.crc32", () => {
  const first = computeCrc32(Buffer.from("1234"))
  expect(computeCrc32(Buffer.from("56789"), first)).toBe(0xcbf43926)
  expect(computeCrc32(Buffer.alloc(0))).toBe(0)
})
