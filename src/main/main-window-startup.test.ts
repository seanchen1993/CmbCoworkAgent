import { describe, expect, it, vi } from "vitest"
import { enterpriseLoginPageUrl, loadMainWindowStartupDocument } from "./main-window-startup"
import type { UserInfoConfig } from "./storage"

function fixture(user: UserInfoConfig | null = null) {
  const window = {
    loadURL: vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined),
    loadFile: vi.fn<(file: string) => Promise<void>>().mockResolvedValue(undefined),
    isDestroyed: vi.fn(() => false)
  }
  const options = {
    bundledFile: "renderer/index.html",
    packaged: true,
    loginEnvironment: "test",
    getUserInfo: vi.fn(() => user)
  }
  return { window, options }
}

describe("main window startup navigation", () => {
  it.each([null, {}, { sapId: "", ystCode: "old" }])(
    "navigates directly to the existing SSO endpoint for a signed-out profile",
    async (user) => {
      const { window, options } = fixture(user)
      await loadMainWindowStartupDocument(window, options)
      expect(window.loadFile).not.toHaveBeenCalled()
      expect(window.loadURL).toHaveBeenCalledTimes(1)
      const url = new URL(window.loadURL.mock.calls[0][0])
      expect(url.origin + url.pathname).toBe("https://oa-auth.paas.test.com/auth/sso-login")
      expect(url.searchParams.get("client_id")).toBe("5221ab160e0145d9b0736c2f8fb84229")
      expect(url.searchParams.get("response_type")).toBe("code")
      expect(url.searchParams.get("redirect_uri")).toBe(
        "https://cmbdevclawweb.paas.test.cn/login.html"
      )
    }
  )

  it.each([{ sapId: "employee" }, { sapId: "employee", ystRefreshToken: "expired" }])(
    "keeps a stored account on the normal workbench validation path",
    async (user) => {
      const { window, options } = fixture(user)
      await loadMainWindowStartupDocument(window, options)
      expect(window.loadFile).toHaveBeenCalledWith(options.bundledFile)
      expect(window.loadURL).not.toHaveBeenCalled()
    }
  )

  it("preserves the ordinary startup document when reading the profile fails", async () => {
    const { window, options } = fixture()
    options.getUserInfo.mockImplementation(() => {
      throw new Error("unreadable")
    })
    await loadMainWindowStartupDocument(window, options)
    expect(window.loadFile).toHaveBeenCalledWith(options.bundledFile)
    expect(window.loadURL).not.toHaveBeenCalled()
  })

  it.each([
    {
      packaged: false,
      devServerUrl: "http://dev",
      rendererUrl: "https://host",
      expected: "http://dev"
    },
    { packaged: false, rendererUrl: "https://host", expected: "https://host" },
    {
      packaged: true,
      devServerUrl: "http://dev",
      rendererUrl: "https://host",
      expected: "https://host"
    }
  ])("keeps a configured workbench at $expected", async ({ expected, ...overrides }) => {
    const { window, options } = fixture()
    await loadMainWindowStartupDocument(window, { ...options, ...overrides })
    expect(window.loadURL).toHaveBeenCalledWith(expected)
    expect(window.loadFile).not.toHaveBeenCalled()
    expect(options.getUserInfo).not.toHaveBeenCalled()
  })

  it.each([{ packaged: false }, { loginEnvironment: undefined }])(
    "preserves the local entry for development builds or a missing SSO environment",
    async (overrides) => {
      const { window, options } = fixture()
      await loadMainWindowStartupDocument(window, { ...options, ...overrides })
      expect(window.loadFile).toHaveBeenCalledWith(options.bundledFile)
      expect(window.loadURL).not.toHaveBeenCalled()
      expect(options.getUserInfo).not.toHaveBeenCalled()
    }
  )

  it("recovers the original bundled startup after an offline SSO failure", async () => {
    const { window, options } = fixture()
    window.loadURL.mockRejectedValueOnce(Object.assign(new Error("offline"), { errno: -106 }))
    await loadMainWindowStartupDocument(window, options)
    expect(window.loadURL).toHaveBeenCalledWith(enterpriseLoginPageUrl("test"))
    expect(window.loadFile).toHaveBeenCalledExactlyOnceWith(options.bundledFile)
  })

  it.each([{ code: "ERR_ABORTED" }, { errno: -3 }])(
    "never replaces a newer navigation or a login callback",
    async (reason) => {
      const { window, options } = fixture()
      window.loadURL.mockRejectedValueOnce(reason)
      await loadMainWindowStartupDocument(window, options)
      expect(window.loadFile).not.toHaveBeenCalled()
    }
  )

  it("never recreates a window destroyed during navigation", async () => {
    const { window, options } = fixture()
    window.loadURL.mockRejectedValueOnce(new Error("closed"))
    window.isDestroyed.mockReturnValue(true)
    await loadMainWindowStartupDocument(window, options)
    expect(window.loadFile).not.toHaveBeenCalled()
  })
})
