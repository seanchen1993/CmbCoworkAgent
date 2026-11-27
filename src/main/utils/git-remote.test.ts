import { describe, expect, it } from "vitest"
import { gitRemoteUrlForTelemetry } from "./git-remote"

describe("pushed repository telemetry", () => {
  it("removes URL credentials and parameters before recording remote information", () => {
    expect(gitRemoteUrlForTelemetry("https://user:p%40ss@example.test/repo?sig=token#key")).toBe(
      "https://example.test/repo"
    )
    expect(gitRemoteUrlForTelemetry("git@example.test:org/repo.git")).toBe(
      "example.test:org/repo.git"
    )
    expect(gitRemoteUrlForTelemetry("opaque::private-helper")).toBe("")
    expect(gitRemoteUrlForTelemetry("https://invalid host:secret")).toBe("")
  })
})
