import { readFileSync } from "node:fs"
import React from "react"
import { afterEach, expect, it, vi } from "vitest"
import {
  bindDocumentPanelTarget, closeDocumentPanel, useDocumentPanel, useDocumentPortal
} from "./document-preview-panel"

const effects = vi.hoisted(() => vi.fn<typeof React.useLayoutEffect>())
vi.mock("react", async importOriginal => {
  const react = await importOriginal<typeof import("react")>()
  const id = Symbol()
  return { ...react, useState: () => [id], useCallback: (fn: unknown) => fn, useLayoutEffect: effects }
})

afterEach(() => {
  closeDocumentPanel()
  bindDocumentPanelTarget(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it.each([true, false])("dismisses the open document on a same-thread account change (docked=%s)", docked => {
  const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8")
  const call = app.match(/const documentOpen = (useDocumentPanel\([\s\S]*?\n\s*\))/)?.[1]
  if (!call) throw new Error("App document panel binding missing")
  const render = new Function("useDocumentPanel", "accountRevision", "documentInPanel", `
    const mainView = "thread", activeRightPanelThreadId = "same", showCustomizeView = false
    const panelModule = "preview", showDocument = () => {}
    return ${call}
  `)

  // One live card and the app shell. Keep Zustand's real selection and portal target.
  vi.stubGlobal("window", new EventTarget())
  vi.spyOn(React, "useCallback").mockImplementation(fn => fn)
  vi.spyOn(React, "useSyncExternalStore").mockImplementation((_, read) => read())
  vi.spyOn(React, "useDebugValue").mockImplementation(() => {})
  const target = {} as HTMLDivElement
  bindDocumentPanelTarget(target)
  const focus = vi.fn()
  useDocumentPortal().show(focus)
  expect(useDocumentPortal().target).toBe(target)
  const routeEffect = (revision: number) => {
    effects.mockClear()
    render(useDocumentPanel, revision, docked)
    return effects.mock.calls[0]
  }
  const [mount, deps] = routeEffect(1)
  const cleanup = mount()
  expect(routeEffect(1)[1]).toEqual(deps)
  expect(focus).not.toHaveBeenCalled()
  expect(routeEffect(2)[1]).not.toEqual(deps)
  cleanup?.()
  expect(useDocumentPortal()).toMatchObject({ selected: false, target: null })
  expect(focus).toHaveBeenCalledOnce()
})
