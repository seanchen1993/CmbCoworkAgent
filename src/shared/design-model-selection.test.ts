import { describe, expect, it } from "vitest"
import { findDesignCatalogModel, normalizeDesignModelId } from "./design-model-selection"

describe("Design model selection", () => {
  it.each([
    ["builtin:minimax", "builtin:minimax"],
    ["custom:minimax", "custom:minimax"],
    ["minimax", "custom:minimax"],
    ["custom:builtin:minimax", "builtin:minimax"],
    ["  builtin:minimax  ", "builtin:minimax"],
    ["", null],
    ["  ", null],
    [null, null],
    [undefined, null]
  ])("normalizes %j to %j without changing the model source", (input, expected) => {
    expect(normalizeDesignModelId(input)).toBe(expected)
    expect(normalizeDesignModelId(normalizeDesignModelId(input))).toBe(expected)
  })

  it("resolves a custom model name alias without selecting a builtin or overriding an exact ID", () => {
    const builtIn = { id: "builtin:shared", model: "alias" }
    const customAlias = { id: "custom:configured", model: "alias" }
    const customExact = { id: "custom:alias", model: "other-name" }
    expect(findDesignCatalogModel([builtIn, customAlias], "custom:alias")).toBe(customAlias)
    expect(findDesignCatalogModel([builtIn, customAlias, customExact], "alias")).toBe(customExact)
    expect(findDesignCatalogModel([builtIn], "alias")).toBeUndefined()
    expect(findDesignCatalogModel([builtIn, customAlias], "custom:builtin:shared")).toBe(builtIn)
  })
})
