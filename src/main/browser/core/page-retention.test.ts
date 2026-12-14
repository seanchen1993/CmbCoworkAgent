import { expect, it } from "vitest"
import { restorableBrowserUrl } from "./page-retention"

it.each([
  "about:blank", "file:///tmp/report", "https://name:password@example.test",
  "https://example.test/auth/2fa", "https://example.test/?%74oken=temporary",
  "https://example.test/#/login?next=report", "https://example.test/#/route?%63ode=one-time",
  "https://example.test/#access_token=temporary", "https://example.test/signed?X-Amz-Signature=a"
])("does not keep a restore link for %s", address => {
  expect(restorableBrowserUrl(address)).toBe(false)
})

it("keeps ordinary report links with a search and a fragment", () => {
  expect(restorableBrowserUrl("https://example.test/report?range=week#/team?group=1")).toBe(true)
})
