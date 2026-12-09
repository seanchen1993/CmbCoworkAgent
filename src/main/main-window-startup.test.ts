import { describe, expect, it, vi } from "vitest"
import {
  enterpriseLoginPageUrl,
  isStartupLoginRetry,
  isStartupLoginStatus,
  loadMainWindowStartupDocument
} from "./main-window-startup"
import type { UserInfoConfig } from "./storage"

function fixture(user: UserInfoConfig | null = null) {
  let currentUrl = ""
  const window = {
    loadURL: vi.fn(async (url: string) => {
      currentUrl = url
    }),
    loadFile: vi.fn<(file: string) => Promise<void>>().mockResolvedValue(undefined),
    isDestroyed: vi.fn(() => false),
    webContents: {
      getURL: vi.fn(() => currentUrl),
      on: vi.fn(),
      removeListener: vi.fn()
    }
  }
  const options = {
    bundledFile: "renderer/index.html",
    packaged: true,
    loginEnvironment: "test",
    getUserInfo: vi.fn(() => user),
    firstWindowPaint: Promise.resolve()
  }
  return { window, options }
}

describe("main window startup navigation", () => {
  it.each([null, {}, { sapId: "", ystCode: "old" }])(
    "paints a resource-free local status before the existing SSO endpoint for a signed-out profile",
    async (user) => {
      const { window, options } = fixture(user)
      await loadMainWindowStartupDocument(window, options)
      expect(window.loadFile).not.toHaveBeenCalled()
      expect(window.loadURL).toHaveBeenCalledTimes(2)
      const status = decodeURIComponent(window.loadURL.mock.calls[0][0])
      expect(isStartupLoginStatus(window.loadURL.mock.calls[0][0], "test")).toBe(true)
      expect(status).toContain("正在连接企业登录服务")
      expect(status).toContain("default-src 'none'")
      expect(status).not.toMatch(/<script|\bsrc=|\bhref=/i)
      const url = new URL(window.loadURL.mock.calls[1][0])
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

  it("offers a scoped manual retry after an offline SSO failure", async () => {
    const { window, options } = fixture()
    const navigate = window.loadURL.getMockImplementation()!
    window.loadURL
      .mockImplementationOnce(navigate)
      .mockRejectedValueOnce(Object.assign(new Error("offline"), { errno: -106 }))
    await loadMainWindowStartupDocument(window, options)
    expect(window.loadURL).toHaveBeenCalledWith(enterpriseLoginPageUrl("test"))
    const offline = window.loadURL.mock.calls[2][0]
    expect(isStartupLoginStatus(offline, "test")).toBe(true)
    expect(isStartupLoginStatus(enterpriseLoginPageUrl("test"), "test")).toBe(false)
    expect(isStartupLoginStatus("data:text/html,another-page", "test")).toBe(false)
    const html = decodeURIComponent(offline)
    expect(html).toContain("无法连接企业登录服务")
    expect(html).toContain("default-src 'none'")
    expect(html).not.toMatch(/<script|\bsrc=/i)
    const retry = html.match(/href="([^"]+)"/)?.[1].replaceAll("&amp;", "&") ?? ""
    expect(isStartupLoginRetry(offline, retry, "test")).toBe(true)
    expect(isStartupLoginRetry("https://example.com", retry, "test")).toBe(false)
    expect(isStartupLoginRetry(offline, "https://example.com", "test")).toBe(false)
    expect(window.loadFile).not.toHaveBeenCalled()
  })

  it.each([{ code: "ERR_ABORTED" }, { errno: -3 }])(
    "never replaces a newer navigation or a login callback",
    async (reason) => {
      const { window, options } = fixture()
      window.loadURL
        .mockImplementationOnce(window.loadURL.getMockImplementation()!)
        .mockRejectedValueOnce(reason)
      await loadMainWindowStartupDocument(window, options)
      expect(window.loadURL).toHaveBeenCalledTimes(2)
      expect(window.loadFile).not.toHaveBeenCalled()
    }
  )

  it("never recreates a window destroyed before its first paint", async () => {
    const { window, options } = fixture()
    window.isDestroyed.mockReturnValue(true)
    await loadMainWindowStartupDocument(window, options)
    expect(window.loadFile).not.toHaveBeenCalled()
    expect(window.loadURL).toHaveBeenCalledTimes(1)
  })

  it("waits for the actual window paint and leaves a newer navigation alone", async () => {
    const { window, options } = fixture()
    let paint!: () => void
    options.firstWindowPaint = new Promise<void>((resolve) => {
      paint = resolve
    })
    const navigation = loadMainWindowStartupDocument(window, options)
    await Promise.resolve()
    expect(window.loadURL).toHaveBeenCalledTimes(1)
    const observeNavigation = window.webContents.on.mock.calls[0][1]
    observeNavigation({
      isMainFrame: true,
      isSameDocument: false,
      url: "https://example.com/login"
    })
    paint()
    await navigation
    expect(window.loadURL).toHaveBeenCalledTimes(1)
  })

  it("never takes over a window that already navigated to the login callback", async () => {
    const { window, options } = fixture()
    window.webContents.getURL.mockReturnValue("https://example.com/login.html")
    await loadMainWindowStartupDocument(window, options)
    expect(window.loadURL).toHaveBeenCalledTimes(1)
    expect(window.loadFile).not.toHaveBeenCalled()
  })
})
