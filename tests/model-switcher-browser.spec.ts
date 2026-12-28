import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { delimiter, join, resolve } from "node:path"
import { build } from "esbuild"
import { _electron, chromium } from "playwright"
import type { ModelSwitcherFixture } from "./support/model-switcher-fixture"

type FixtureWindow = Window & { modelSwitcherFixture: ModelSwitcherFixture }

async function main(): Promise<void> {
  const root = resolve(import.meta.dirname, "..")
  const require = createRequire(import.meta.url)
  const isolated = mkdtempSync(join(tmpdir(), "cmb-model-switcher-"))
  const mock = join(root, "tests/support/model-switcher-store.ts")
  const bundle = await build({
    entryPoints: [join(root, "tests/support/model-switcher-fixture.tsx")],
    bundle: true,
    platform: "browser",
    nodePaths: process.env.NODE_PATH?.split(delimiter),
    format: "iife",
    write: false,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    alias: {
      "@/lib/store": mock,
      "@/lib/thread-context": mock,
      "@/lib/model-catalog-cache": mock,
      "@": join(root, "src/renderer/src")
    },
    plugins: [
      {
        name: "model-dialog-stub",
        setup(build) {
          build.onResolve({ filter: /^\.\/CustomModelDialog$/ }, () => ({ path: mock }))
          const baseline = process.env.MODEL_SWITCHER_BASELINE_REF
          if (baseline) {
            build.onLoad({ filter: /[/\\]ModelSwitcher\.tsx$/ }, ({ path }) => ({
              contents: execFileSync(
                "git",
                ["show", `${baseline}:src/renderer/src/components/chat/ModelSwitcher.tsx`],
                { cwd: root, encoding: "utf8" }
              ),
              loader: "tsx",
              resolveDir: resolve(path, "..")
            }))
          }
        }
      }
    ]
  })
  const html = join(isolated, "index.html")
  writeFileSync(html, '<div id="root"></div>')
  const entry = join(isolated, "main.cjs")
  writeFileSync(
    entry,
    `const {app,BrowserWindow}=require("electron");app.whenReady().then(()=>new BrowserWindow({show:false,webPreferences:{backgroundThrottling:false}}).loadFile(${JSON.stringify(html)}));`
  )
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const browserChannel = process.env.MODEL_SWITCHER_BROWSER_CHANNEL
  const app = browserChannel
    ? await chromium.launch({ channel: browserChannel })
    : await _electron.launch({
        executablePath: require("electron"),
        args: [entry, `--user-data-dir=${join(isolated, "profile")}`],
        env,
        timeout: 30_000
      })
  try {
    const page = "firstWindow" in app ? await app.firstWindow() : await app.newPage()
    page.setDefaultTimeout(30_000)
    if (browserChannel) await page.setContent('<div id="root"></div>')
    else await page.waitForURL(/index\.html$/)
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    const settle = async () => {
      await page.evaluate(() => new Promise((done) => setTimeout(done, 100)))
      const failure = page.getByRole("alert")
      assert.equal(await failure.count(), 0, await failure.allTextContents().then(String))
      return page.evaluate(() => (window as unknown as FixtureWindow).modelSwitcherFixture.read())
    }
    const mount = async (
      metadata: Record<string, unknown>,
      ready = true,
      initialModel = "",
      routingMode: "auto" | "pinned" = "pinned",
      threadId = "imported"
    ) => {
      await page.evaluate(
        ({ metadata, ready, initialModel, routingMode, threadId }) => {
          ;(window as unknown as FixtureWindow).modelSwitcherFixture.mount(
            metadata,
            ready,
            initialModel,
            routingMode,
            threadId
          )
        },
        { metadata, ready, initialModel, routingMode, threadId }
      )
      return settle()
    }

    const staleRouting = {
      model: "custom:local-b",
      routingState: { lastResolvedModelId: "custom:deleted-economy", lastResolvedTier: "economy" }
    }
    await mount(staleRouting)
    await page.getByRole("button", { name: "Local B", exact: true }).click()
    // Exercise the real menu toggle, including the routing IPC call.
    await page.getByRole("dialog").locator("button").first().click()
    const fallback = { currentModel: "custom:local-a", writes: ["custom:local-a"] }
    assert.deepEqual(await settle(), fallback, "enabling routing with a deleted model is stable")
    assert.deepEqual(
      await page.evaluate(() =>
        (window as unknown as FixtureWindow).modelSwitcherFixture.routingWrites()
      ),
      ["auto"]
    )
    await page.evaluate(
      (metadata) => {
        ;(window as unknown as FixtureWindow).modelSwitcherFixture.metadata(metadata)
      },
      { ...staleRouting, model: "custom:local-a" }
    )
    assert.deepEqual(
      await settle(),
      fallback,
      "persisting fallback leaves the old routing snapshot"
    )
    assert.deepEqual(
      await mount(staleRouting, true, "", "auto"),
      fallback,
      "reopening with persisted auto routing must not loop"
    )
    // Pinning a valid model is the config-only recovery for installations without the fix.
    assert.deepEqual(await mount(staleRouting, true, "", "pinned"), {
      currentModel: "custom:local-b",
      writes: []
    })

    assert.deepEqual(await mount({ model: "custom:other-machine" }), {
      currentModel: "custom:local-a",
      writes: ["custom:local-a"]
    })
    assert.deepEqual(
      await settle(),
      {
        currentModel: "custom:local-a",
        writes: ["custom:local-a"]
      },
      "stale metadata must not undo the fallback or retry persistence"
    )

    assert.deepEqual(
      await mount({ model: "custom:model-b" }),
      {
        currentModel: "custom:local-b",
        writes: ["custom:local-b"]
      },
      "legacy model names migrate once"
    )

    assert.deepEqual(
      await mount({ model: "custom:local-b" }),
      {
        currentModel: "custom:local-b",
        writes: []
      },
      "opening a valid model does not write metadata"
    )

    await page.getByRole("button", { name: "Local B", exact: true }).click()
    await page.getByRole("button", { name: /Local A/ }).click()
    assert.deepEqual(
      await settle(),
      {
        currentModel: "custom:local-a",
        writes: ["custom:local-a"]
      },
      "manual selection survives pending metadata persistence"
    )

    await page.evaluate(() => {
      ;(window as unknown as FixtureWindow).modelSwitcherFixture.metadata({
        model: "custom:local-a"
      })
    })
    await settle()
    await page.evaluate(() => {
      ;(window as unknown as FixtureWindow).modelSwitcherFixture.metadata({
        model: "custom:local-b"
      })
    })
    assert.equal(
      (await settle()).currentModel,
      "custom:local-b",
      "new persisted selection is restored"
    )

    const sideThreadId = "btw-00000000-0000-4000-8000-000000000001-00000000-0000-4000-8000-000000000002"
    assert.deepEqual(
      await mount({
        model: "custom:local-b",
        routingState: { lastResolvedModelId: "custom:local-a", lastResolvedTier: "economy" }
      }, true, "", "auto", sideThreadId),
      { currentModel: "custom:local-b", writes: [] },
      "the auxiliary conversation restores its selected model with global auto routing enabled"
    )
    await page.getByRole("button", { name: "Local B", exact: true }).click()
    assert.equal(await page.getByRole("switch", { name: "智能路由（全局）" }).count(), 0)
    await page.getByRole("button", { name: /Local A/ }).click()
    assert.deepEqual(await settle(), { currentModel: "custom:local-a", writes: ["custom:local-a"] })
    assert.deepEqual(await page.evaluate(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.routingWrites()
    ), [])

    assert.deepEqual(
      await mount({ model: "custom:other-machine" }, false),
      {
        currentModel: "",
        writes: []
      },
      "wait for the model catalog"
    )
    await page.evaluate(() => {
      ;(window as unknown as FixtureWindow).modelSwitcherFixture.catalog(true)
    })
    assert.deepEqual(await settle(), {
      currentModel: "custom:local-a",
      writes: ["custom:local-a"]
    })

    await mount({ model: "custom:other-machine" }, false)
    await page.evaluate(() => {
      ;(window as unknown as FixtureWindow).modelSwitcherFixture.catalog(true, true)
    })
    assert.equal((await settle()).writes.length, 0, "empty catalog must not persist a replacement")
    await page.evaluate(() => {
      ;(window as unknown as FixtureWindow).modelSwitcherFixture.catalog(true)
    })
    assert.deepEqual(await settle(), {
      currentModel: "custom:local-a",
      writes: ["custom:local-a"]
    })

    await mount({
      model: "custom:local-a",
      routingState: { lastResolvedModelId: "custom:local-b" }
    })
    await page.getByRole("button", { name: "Local A", exact: true }).click()
    await page.getByRole("dialog").locator("button").first().click()
    assert.deepEqual(
      await settle(),
      {
        currentModel: "custom:local-b",
        writes: []
      },
      "routing mode changes restore the corresponding model without persisting"
    )
    await page.getByRole("dialog").locator("button").first().click()
    assert.deepEqual(
      await settle(),
      { currentModel: "custom:local-a", writes: [] },
      "disabling routing restores the pinned model without persisting"
    )
    assert.deepEqual(
      await page.evaluate(() =>
        (window as unknown as FixtureWindow).modelSwitcherFixture.routingWrites()
      ),
      ["auto", "pinned"]
    )
    console.log(
      "PASS model switcher: smart routing toggles/reopen, imported/legacy IDs, pending writes, manual selection and catalog loading"
    )
    await page.evaluate(() => {
      const fixture = (window as unknown as FixtureWindow).modelSwitcherFixture
      const model = "builtin:maodou-ultra"
      fixture.mount({ model, routingState: { lastResolvedModelId: model } }, true, model, "auto")
      fixture.idleCatalog()
    })
    assert.deepEqual(await settle(), { currentModel: "builtin:maodou-ultra", writes: [] })
    await page.evaluate(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.idleCatalog("closed")
    )
    assert.deepEqual(
      await settle(),
      { currentModel: "custom:local-a", writes: [] },
      "automatic routing keeps sending after closing without updating the saved pin"
    )

    await mount({ model: "custom:local-a" })
    await page.evaluate(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.idleCatalog("closed")
    )
    await page.getByRole("button", { name: "Local A", exact: true }).click()
    const idleOption = page.getByRole("button", { name: /闲时模型 Ultra.*非服务时段/ })
    assert.equal(await idleOption.isEnabled(), true)
    assert.equal(await page.getByRole("button", { name: /码豆模型PRO/ }).isEnabled(), true)
    await idleOption.click()
    assert.equal((await settle()).currentModel, "builtin:maodou-ultra")
    await page.getByRole("button", { name: "闲时模型 Ultra", exact: true }).click()
    await page.getByText(/生产环境服务时间为北京时间 22:00 至次日 07:00/).waitFor()
    await page.evaluate(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.idleCatalog("missing-sap")
    )
    const unavailableIdleOption = page.getByRole("button", {
      name: /闲时模型 Ultra.*用户信息不完整/
    })
    await unavailableIdleOption.waitFor()
    assert.equal(
      await unavailableIdleOption.isDisabled(),
      true,
      "missing identity still prevents selection"
    )
    assert.equal((await settle()).currentModel, "builtin:maodou-ultra")
    assert.equal((await settle()).writes.at(-1), "builtin:maodou-ultra")
    await page.keyboard.press("Escape")
    await page.evaluate(() => {
      const fixture = (window as unknown as FixtureWindow).modelSwitcherFixture
      fixture.idleCatalog("closed")
      fixture.showGatewaySettings("pro")
    })
    await page.locator('input[value="pro"]').waitFor()
    assert.equal(await page.locator('input[value="pro"]').isDisabled(), true)
    assert.equal(await page.locator('input[value="码豆模型PRO"]').isDisabled(), true)
    const productionContext = page.locator('input[value="200000"]')
    assert.equal(await productionContext.isEnabled(), true)
    assert.equal(await page.getByText(/非服务时段/).count(), 0)
    assert.equal(await page.getByRole("button", { name: /测试连接/ }).isEnabled(), true)
    const sampling = page.locator("details").filter({ hasText: "高级配置（采样参数）" })
    const topP = sampling.getByRole("spinbutton", { name: "top_p" })
    assert.equal(await topP.isVisible(), false)
    await sampling.locator("summary").click()
    assert.equal(await topP.inputValue(), "")
    await topP.fill("0.8")
    await page.getByRole("button", { name: /测试连接/ }).click()
    await page.waitForFunction(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.readSampling().testedSampling.topP === 0.8
    )
    await topP.fill("")
    await sampling.getByRole("spinbutton", { name: "top_k" }).fill("0")
    await productionContext.fill("240000")
    await page.getByRole("button", { name: "保存", exact: true }).click()
    await settle()
    const saved = await page.evaluate(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.readSampling().savedSampling
    )
    assert.equal(saved.topP, undefined)
    assert.equal(saved.temperature, undefined)
    assert.equal(saved.topK, 0)


    await page.evaluate(() => {
      const fixture = (window as unknown as FixtureWindow).modelSwitcherFixture
      fixture.idleCatalog()
      fixture.showGatewaySettings("ultra")
    })
    await page.locator('input[value="ultra"]').waitFor()
    assert.equal(await page.locator('input[value="ultra"]').isDisabled(), true)
    await page.getByText(/128k 上下文窗口由系统管理/).waitFor()
    assert.equal(await page.locator('input[value="128000"]').isDisabled(), true)
    await page.getByText(/生产环境服务时间为北京时间 22:00 至次日 07:00/).waitFor()
    assert.equal(await page.getByRole("button", { name: /测试连接/ }).isEnabled(), true)
    assert.equal(await page.locator('input[value="闲时模型 Ultra"]').isDisabled(), true)
    const outputTokens = page.getByPlaceholder("8192", { exact: true })
    await outputTokens.fill("6144")
    await page.evaluate(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.idleCatalog("closed")
    )
    await page.getByText(/当前为非服务时段/).waitFor()
    assert.equal(await page.getByRole("button", { name: /测试连接/ }).isDisabled(), true)
    assert.equal(await outputTokens.inputValue(), "6144")
    assert.equal((await settle()).currentModel, "builtin:maodou-ultra")
    await page.getByRole("button", { name: "保存", exact: true }).click()
    await settle()
    assert.deepEqual(
      await page.evaluate(() =>
        (window as unknown as FixtureWindow).modelSwitcherFixture.readSettingsWrites()
      ),
      { names: [], defaults: [], maxTokens: [240_000, 128_000] }
    )
    console.log("PASS Maodou models: daytime Pro, restricted Ultra, preselection, identity checks, and settings save")

    await page.evaluate(() => {
      const fixture = (window as unknown as FixtureWindow).modelSwitcherFixture
      fixture.idleCatalog()
      fixture.showGatewaySettings("pro", true)
    })
    await page.getByText("当前使用 UAT 测试环境。").waitFor()
    const contextWindow = page.locator('input[value="200000"]')
    assert.equal(await contextWindow.isEnabled(), true)
    await contextWindow.fill("256000")
    await page.getByRole("button", { name: "保存", exact: true }).click()
    await settle()
    assert.deepEqual(
      await page.evaluate(() =>
        (window as unknown as FixtureWindow).modelSwitcherFixture.readSettingsWrites().maxTokens
      ),
      [240_000, 128_000, 256_000]
    )
    await page.evaluate(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.showGatewaySettings("ultra", true)
    )
    await page.getByText(/128k 上下文窗口由系统管理/).waitFor()
    assert.equal(await page.locator('input[value="128000"]').isDisabled(), true)
    console.log("PASS Maodou models: editable Pro context, locked Ultra context, fixed names")

    const limits = {
      maxImages: 3,
      maxImageBytes: 500000,
      maxRequestBytes: 5000000,
      estimatedTokensPerImage: 8192
    }
    await page.evaluate(
      (value) =>
        (window as unknown as FixtureWindow).modelSwitcherFixture.showCustomSettings(value),
      limits
    )
    const capability = page.getByLabel("端点输入能力")
    await capability.waitFor()
    assert.equal(await capability.inputValue(), "vision")
    const documentTools = page.getByLabel("文档工具")
    assert.equal(await documentTools.count(), 0)
    assert.equal(await page.getByText("图片输入高级限制（可选）").count(), 0)
    assert.equal(await page.getByLabel("每次请求最多图片数").count(), 0)
    const saveCustom = async (count: number) => {
      await page.getByRole("button", { name: "保存", exact: true }).click()
      await page.waitForFunction(
        (expected) =>
          (window as unknown as FixtureWindow).modelSwitcherFixture.readCustomWrites().length ===
          expected,
        count
      )
      await settle()
    }
    await capability.selectOption("text")
    await page.evaluate(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.failNextCustomSave()
    )
    await page.getByRole("button", { name: "保存", exact: true }).click()
    await page.getByText("模拟保存失败", { exact: true }).waitFor()
    assert.equal(await capability.inputValue(), "text")
    await saveCustom(1)
    assert.equal(await page.getByText("模拟保存失败", { exact: true }).count(), 0)
    await page.getByRole("button", { name: "Legacy" }).click()
    assert.equal(await capability.inputValue(), "undeclared")
    await saveCustom(2)
    await page.getByRole("button", { name: "Vision" }).click()
    assert.equal(await capability.inputValue(), "text")
    await capability.selectOption("vision")
    await saveCustom(3)
    await page.getByRole("button", { name: "新增", exact: true }).click()
    assert.equal(await capability.inputValue(), "text")
    assert.equal(await capability.locator("option").count(), 2)
    await capability.selectOption("vision")
    assert.deepEqual(await capability.locator("option:not([hidden])").allTextContents(), [
      "仅文字",
      "文字和图片"
    ])
    await page.getByPlaceholder("例如：DeepSeek Chat（生产）").fill("New vision")
    await page.getByPlaceholder("https://api.example.com/v1").fill("https://example.test/v1")
    await page.getByPlaceholder("gpt-4o, deepseek-chat, ...").fill("new-vision")
    await page.locator('input[type="password"]').fill("fixture-key")
    await saveCustom(4)
    const writes = await page.evaluate(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.readCustomWrites()
    )
    assert.deepEqual(
      writes.map((item) => item.inputModalities),
      [["text"], undefined, ["text", "image"], ["text", "image"]]
    )
    assert.deepEqual(
      writes.map((item) => item.imageInputLimits),
      [limits, undefined, limits, undefined]
    )
    assert.ok(writes.every(item => item.documentTools === undefined))
    console.log("PASS custom model capability changes preserve per-model image limits")

    await page.evaluate(
      (value) =>
        (window as unknown as FixtureWindow).modelSwitcherFixture.showCustomSettings(value, true),
      limits
    )
    await documentTools.waitFor()
    await page.getByRole("button", { name: "Vision" }).click()
    assert.equal(await documentTools.inputValue(), "text")
    await documentTools.selectOption("image")
    await saveCustom(5)
    await page.getByRole("button", { name: "Legacy" }).click()
    assert.equal(await documentTools.inputValue(), "text")
    assert.equal(await documentTools.locator("option[value=image]").count(), 0)
    await page.getByRole("button", { name: "Vision" }).click()
    assert.equal(await documentTools.inputValue(), "image")
    const urlField = page.getByPlaceholder("https://api.example.com/v1")
    const originalUrl = await urlField.inputValue()
    await urlField.fill("https://different.test/v1")
    await urlField.fill(originalUrl)
    assert.equal(await documentTools.inputValue(), "text")
    await saveCustom(6)
    assert.equal(await documentTools.inputValue(), "text")
    await documentTools.selectOption("image")
    await capability.selectOption("text")
    assert.equal(await documentTools.inputValue(), "text")
    await saveCustom(7)
    await page.getByPlaceholder("gpt-4o, deepseek-chat, ...").fill("other-model")
    assert.equal(await documentTools.inputValue(), "text")
    await documentTools.selectOption("none")
    await page.getByPlaceholder("https://api.example.com/v1").fill("https://other.test/v1")
    assert.equal(await documentTools.inputValue(), "none")
    await saveCustom(8)
    await page.getByRole("button", { name: "Legacy" }).click()
    const address = page.getByPlaceholder("https://api.example.com/v1")
    await address.fill("http://internal.test/v1")
    assert.equal(await documentTools.inputValue(), "text")
    assert.ok(await documentTools.isEnabled())
    await address.fill("http://internal.test/v1?key=value")
    assert.ok(await documentTools.isDisabled())
    await address.fill("https://internal.test/v1")
    assert.equal(await documentTools.inputValue(), "text")
    assert.ok(await documentTools.isEnabled())
    await documentTools.selectOption("none")
    await address.fill("http://internal.test/v1")
    await saveCustom(9)
    await address.fill("https://internal.test/v1")
    assert.ok(await documentTools.isEnabled())
    assert.equal(await documentTools.inputValue(), "none")
    const tools = await page.evaluate(() =>
      (window as unknown as FixtureWindow).modelSwitcherFixture.readCustomWrites().slice(4)
    )
    assert.deepEqual(tools.map(item => item.documentTools), ["image", "text", "text", "none", "none"])
    console.log("PASS default file programs, explicit opt-out, HTTP/HTTPS eligibility and tool image limits")
  } finally {
    await app.close()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
