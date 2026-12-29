import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, expect, it, vi } from "vitest"
import { buildMcpImportOperations, parseMcpImportConfig } from "./config-import"
import { buildProviderAliases } from "./aliasing"
import {
  getMcpConnectors,
  getMcpConnectorsPath,
  parseMcpJsonFile,
  setMcpConnectorEnabled,
  upsertMcpConnector
} from "../storage"

const home = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  return mkdtempSync(join(tmpdir(), "mcp-policy-"))
})
vi.mock("../app-data-root", () => ({ getCmbCoworkAgentDataRoot: () => home }))

afterAll(() => rmSync(home, { recursive: true, force: true }))

it("preserves a selected lifecycle across edits, restarts and toggles, independent of lazyLoad", () => {
  const id = upsertMcpConnector({
    name: "test",
    kind: "stdio",
    command: "unused",
    lazyLoad: false,
    stdioLifecycle: "idle-5m"
  })
  setMcpConnectorEnabled(id, false)
  const [saved] = getMcpConnectors()
  expect(saved).toMatchObject({ id, enabled: false, lazyLoad: false, stdioLifecycle: "idle-5m" })
  upsertMcpConnector({ ...saved, lazyLoad: true, stdioLifecycle: undefined })
  expect(getMcpConnectors()[0].stdioLifecycle).toBeUndefined()
  expect(getMcpConnectors()[0].lazyLoad).toBe(true)
})

it("preserves explicit plugin policies only for stdio and ignores unknown policies", () => {
  const path = join(home, ".mcp.json")
  writeFileSync(
    path,
    JSON.stringify({
      mcpServers: {
        local: { command: "unused", stdioLifecycle: "on-demand" },
        wrong: { command: "unused", stdioLifecycle: true },
        remote: { url: "https://example.com", stdioLifecycle: "idle-5m" }
      }
    })
  )
  const parsed = parseMcpJsonFile(path)!
  expect(parsed.local.stdioLifecycle).toBe("on-demand")
  expect(parsed.wrong.stdioLifecycle).toBeUndefined()
  expect(parsed.remote.stdioLifecycle).toBeUndefined()
})

it("preserves alias order and excludes the managed browser regardless of case", () => {
  const id = upsertMcpConnector({
    name: " IN-app-Browser ",
    kind: "stdio",
    command: "unused",
    stdioLifecycle: "idle-5m"
  })
  const managed = getMcpConnectors().find((c) => c.id === id)!
  expect(managed.stdioLifecycle).toBeUndefined()
  expect(managed.aliasSlot).toBeGreaterThan(0)
  upsertMcpConnector({ ...managed, stdioLifecycle: "on-demand" })
  expect(getMcpConnectors().find((c) => c.id === id)?.aliasSlot).toBe(managed.aliasSlot)
})

it("allocates suffixes within a normalized name, including disabled entries", () => {
  const config = { kind: "stdio" as const, command: "node", name: "Cloud Files" }
  const first = upsertMcpConnector(config)
  setMcpConnectorEnabled(first, false)
  const second = upsertMcpConnector({ ...config, name: "cloud-files", stdioLifecycle: "on-demand" })
  const records = getMcpConnectors()
  expect(records.find((c) => c.id === first)?.aliasSlot).toBe(1)
  expect(records.find((c) => c.id === second)?.aliasSlot).toBe(2)
})

it.each(["disabled", "empty", "listed", "unknown"])(
  "migrates a %s legacy connector without claiming a sibling's ID",
  (state) => {
    const records = ["a", "b", "c"].map((id) => ({
      id,
      name: "Cloud Files",
      kind: "stdio" as const,
      command: "node",
      enabled: id !== "a" || state !== "disabled"
    }))
    const previous = getMcpConnectors()
    try {
      writeFileSync(getMcpConnectorsPath(), JSON.stringify(records))
      const observed = state === "empty" ? null : state === "listed" ? 1 : undefined
      upsertMcpConnector({ ...records[0], stdioLifecycle: "on-demand" }, observed)
      const [first, b, c] = getMcpConnectors()
      expect(first.aliasSlot).toBe(state === "unknown" ? undefined : state === "listed" ? 1 : 3)
      expect(b.aliasSlot).toBeUndefined()
      expect(c.aliasSlot).toBeUndefined()
    } finally {
      writeFileSync(getMcpConnectorsPath(), JSON.stringify(previous))
    }
  }
)

it.each([
  { assigned: false, onDemand: false },
  { assigned: false, onDemand: true },
  { assigned: true, onDemand: false },
  { assigned: true, onDemand: true }
])("keeps both provider IDs on a case-only JSON update %j", ({ assigned, onDemand }) => {
  const previous = getMcpConnectors()
  const records = ["Cloud Files", "cloud-files"].map((name, index) => ({
    id: index ? "b" : "a",
    name,
    enabled: true,
    kind: "stdio" as const,
    command: "node",
    aliasSlot: assigned ? index + 1 : undefined
  }))
  function aliases() {
    return buildProviderAliases(
      getMcpConnectors().map((c) => ({
        providerKey: c.id,
        providerDisplayName: c.name,
        aliasSlot: c.aliasSlot,
        onDemand: Boolean(c.stdioLifecycle)
      }))
    )
  }
  try {
    writeFileSync(getMcpConnectorsPath(), JSON.stringify(records))
    const before = aliases()
    expect(before.get("a")).toBe("cloudFiles")
    expect(before.get("b")).toBe("cloudFiles_2")
    const rawJson = JSON.stringify({
      mcpServers: {
        "cloud files": { command: "node", stdioLifecycle: onDemand ? "on-demand" : undefined }
      }
    })
    const [update] = buildMcpImportOperations({
      existingConnectors: getMcpConnectors(),
      parsed: parseMcpImportConfig({ rawJson }).connectors,
      conflictStrategy: "update"
    })
    if (update.action !== "update") throw Error("Expected import update")
    expect(update.connector.id).toBe("a")
    upsertMcpConnector(update.connector, 1)
    expect(aliases()).toEqual(before)
    upsertMcpConnector({ ...getMcpConnectors()[0], name: "Cloud_Files" }, 1)
    expect(aliases()).toEqual(before)
  } finally {
    writeFileSync(getMcpConnectorsPath(), JSON.stringify(previous))
  }
})

it("keeps qualified non-Latin IDs after a batch import and a lower-sorting addition", () => {
  const previous = getMcpConnectors()
  const records = ["文档", "索引"].map((name, index) => ({
    id: index ? "c" : "b",
    name,
    enabled: true,
    kind: "stdio" as const,
    command: "node"
  }))
  function aliases() {
    return buildProviderAliases(
      getMcpConnectors().map((c) => ({
        providerKey: c.id,
        providerDisplayName: c.name,
        aliasSlot: c.aliasSlot,
        onDemand: Boolean(c.stdioLifecycle)
      }))
    )
  }
  try {
    writeFileSync(getMcpConnectorsPath(), JSON.stringify(records))
    const server = { command: "node", stdioLifecycle: "on-demand" as const }
    const rawJson = JSON.stringify({ mcpServers: { 文档: server, 索引: server } })
    const operations = buildMcpImportOperations({
      existingConnectors: getMcpConnectors(),
      parsed: parseMcpImportConfig({ rawJson }).connectors,
      conflictStrategy: "update"
    })
    expect(operations).toHaveLength(2)
    for (const op of operations) {
      if (op.action !== "update") throw Error("Expected update")
      upsertMcpConnector(op.connector, null)
    }
    const before = aliases()
    expect(new Set(getMcpConnectors().map((c) => c.aliasSlot)).size).toBe(2)
    upsertMcpConnector({ ...server, id: "a", name: "日程", kind: "stdio" })
    expect(aliases().get("a")).toBe("_local_3")
    for (const [id, alias] of before) expect(aliases().get(id)).toBe(alias)
  } finally {
    writeFileSync(getMcpConnectorsPath(), JSON.stringify(previous))
  }
})
