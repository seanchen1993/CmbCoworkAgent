import { describe, expect, it } from "vitest"
import { findWindowsReservedName } from "./windows-device-path"

describe("Windows reserved device names in file paths", () => {
  it("can select a specific device when several components use device names", () => {
    expect(findWindowsReservedName("AUX/NuL/data", "NUL")).toBe("NUL")
  })

  it.each([
    ["Nul", "NUL"],
    ["C:/project/docs/nUl.txt", "NUL"],
    ["C:logs/CON.log", "CON"],
    ["docs/prn .log", "PRN"],
    ["aux/child.md", "AUX"],
    ["dir/COM¹.txt", "COM¹"],
    ["dir/Lpt²/child.txt", "LPT²"],
    ["dir/Com³. ", "COM³"],
    ["LPT9:stream", "LPT9"],
    ["\\\\?\\C:\\project\\NUL", "NUL"],
    ["\\\\?\\UNC\\server\\share\\LPT1.txt", "LPT1"],
    ["\\\\.\\NUL", "NUL"]
  ])("recognizes %s as %s", (path, expected) => {
    expect(findWindowsReservedName(path)).toBe(expected)
  })

  it.each([
    "/root/.nul",
    "null",
    "annul",
    "C:/COM10/LPT0.txt",
    "\\\\NUL\\AUX\\safe.txt",
    "\\\\?\\UNC\\NUL\\COM1\\safe.txt"
  ])("accepts %s", (path) => {
    expect(findWindowsReservedName(path)).toBeUndefined()
  })
})
