import { afterEach, expect, it } from "vitest"
import { isLegacyWorkbenchConnector } from "../../../src/main/mcp/connector-kind"
import {
  initializeBrowserControl,
  isBrowserControlEnabled,
  requireBrowserControl,
  disableBrowserControl
} from "../../../src/main/browser/core/browser-control"

afterEach(disableBrowserControl)

it("publishes the startup grant synchronously and revokes existing tools immediately", () => {
  initializeBrowserControl(false)
  expect(isBrowserControlEnabled()).toBe(false)
  expect(requireBrowserControl).toThrow()
  initializeBrowserControl(true)
  expect(requireBrowserControl).not.toThrow()
  disableBrowserControl()
  expect(requireBrowserControl).toThrow()
})

const old = {
  name: "In-app-browser",
  command: "C:\\Program Files\\App\\App.exe",
  env: { ELECTRON_RUN_AS_NODE: "1" },
  args: [
    "C:\\旧版本\\resources\\app.asar\\node_modules\\@playwright\\mcp\\cli.js",
    "--cdp-endpoint=ws://127.0.0.1:12345/old"
  ]
}
it("recognizes bundled connectors from prior Windows and Mac installations and older npx versions", () => {
  expect(isLegacyWorkbenchConnector(old)).toBe(true)
  expect(
    isLegacyWorkbenchConnector({ ...old, args: ["/app/node_modules/@playwright/mcp/cli.js"] })
  ).toBe(true)
  expect(
    isLegacyWorkbenchConnector({
      name: old.name,
      command: "npx",
      args: [
        "-y",
        "--prefer-offline",
        "@playwright/mcp@0.0.82",
        "--cdp-endpoint=http://127.0.0.1:55001"
      ]
    })
  ).toBe(true)
})

it("leaves unrelated remote, custom local, and differently named Playwright connectors alone", () => {
  expect(isLegacyWorkbenchConnector({ ...old, kind: "remote" })).toBe(false)
  expect(isLegacyWorkbenchConnector({ ...old, name: "My Browser" })).toBe(false)
  expect(isLegacyWorkbenchConnector({ ...old, args: ["custom.js"] })).toBe(false)
  expect(isLegacyWorkbenchConnector({ ...old, env: {} })).toBe(false)
})
