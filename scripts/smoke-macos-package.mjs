import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { constants, existsSync } from "node:fs"
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import process from "node:process"
import { _electron } from "playwright"

const marker = "CMB_MACOS_PTY_OK"

function run(file, args) {
  return execFileSync(file, args, { encoding: "utf8", timeout: 10_000 }).trim()
}

function verifyNativeModules(executable, resources, workspace) {
  const probe = `
    const assert = require("node:assert/strict")
    const { createRequire } = require("node:module")
    const { fork } = require("node:child_process")
    const path = require("node:path")
    const resources = process.argv[1]
    const cwd = process.argv[2]
    const requireApp = createRequire(path.join(resources, "app.asar", "package.json"))
    async function main() {
      const sharp = requireApp("sharp")
      const pixel = Buffer.from([12, 34, 56])
      const webp = await sharp(pixel, { raw: { width: 1, height: 1, channels: 3 } })
        .webp({ lossless: true }).toBuffer()
      assert.deepEqual(await sharp(webp).raw().toBuffer(), pixel)
      const hostPath = path.join(resources, "app.asar.unpacked", "out", "main",
        "git-push-terminal-host.js")
      await new Promise((resolveHost, rejectHost) => {
        const host = fork(hostPath, [], {
          cwd,
          execPath: process.execPath,
          execArgv: [],
          stdio: ["ignore", "ignore", "inherit", "ipc"]
        })
        let output = ""
        const timer = setTimeout(() => {
          host.kill("SIGKILL")
          rejectHost(new Error("Packaged Git PTY host timed out"))
        }, 10_000)
        host.on("message", message => {
          if (message.output) output += message.output
        })
        host.once("error", rejectHost)
        host.once("exit", code => {
          clearTimeout(timer)
          try {
            assert.equal(code, 0)
            assert.ok(output.includes("CMB_GIT_PTY_OK"))
            resolveHost()
          } catch (error) {
            rejectHost(error)
          }
        })
        host.send({
          executable: "/bin/sh",
          cwd,
          args: ["-c", "printf CMB_GIT_PTY_OK"],
          env: { ...process.env }
        })
      })
    }
    main().catch(error => { console.error(error); process.exitCode = 1 })
  `
  execFileSync(executable, ["-e", probe, resources, workspace], {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }
  })
  console.log("PASS packaged sharp WebP codec and Git PTY host")
}

async function verifyApp(executable, isolated, workspace, env) {
  const application = await _electron.launch({
    executablePath: executable,
    args: [`--user-data-dir=${join(isolated, "electron")}`, "--proxy-server=http://127.0.0.1:9"],
    cwd: isolated,
    env,
    timeout: 60_000
  })
  let logs = ""
  for (const stream of [application.process().stdout, application.process().stderr]) {
    stream.setEncoding("utf8").on("data", (data) => {
      logs = (logs + data).slice(-16_384)
    })
  }

  try {
    assert.equal(await application.evaluate(({ app }) => app.isPackaged), true)
    const page = await application.firstWindow({ timeout: 60_000 })
    await page.waitForURL("file://**/renderer/index.html", { timeout: 30_000 })
    await page.getByRole("button", { name: "自定义设置", exact: true }).waitFor({ timeout: 30_000 })
    const preload = await page.evaluate(() => ({
      threads: typeof window.api?.threads?.create,
      mods: "mods" in window.api
    }))
    assert.deepEqual(preload, {
      threads: "function",
      mods: false
    })
    console.log("PASS packaged Electron renderer and preload")

    const update = await page.evaluate(() => window.api.update.check())
    assert.equal(update.hasUpdate, true)
    assert.equal(update.updateType, "full")
    assert.equal(update.source.channel, "selftest")
    await page.evaluate(() => window.api.update.download())
    await page.waitForFunction(async () => {
      const result = await window.api.update.getStatus()
      if (result.status === "error") throw new Error(result.errorMessage)
      return result.status === "downloaded"
    })
    console.log("PASS packaged update IPC selected, downloaded and verified a full ZIP")

    await page.evaluate(
      async ({ workDir, expected }) => {
        const terminal = window.api.terminal
        const id = await terminal.create({ workDir })
        let unsubscribeData
        let unsubscribeExit
        let timeout
        try {
          await new Promise((resolvePty, reject) => {
            let output = ""
            unsubscribeData = terminal.onData(id, (data, bytes) => {
              terminal.ack(id, bytes)
              output = (output + data).slice(-16_384)
              if (output.includes(expected)) resolvePty()
            })
            unsubscribeExit = terminal.onExit(id, (code) => {
              reject(new Error(`Packaged terminal exited early (${code})\n${output}`))
            })
            timeout = setTimeout(() => {
              reject(new Error(`Packaged terminal timed out\n${output}`))
            }, 15_000)
            // Split the marker so terminal echo cannot be mistaken for command output.
            terminal.write(id, "test -f sample.txt && printf '%s%s\\n' CMB_MACOS_ PTY_OK\r")
          })
        } finally {
          clearTimeout(timeout)
          unsubscribeData?.()
          unsubscribeExit?.()
          await terminal.dispose(id)
        }
      },
      { workDir: workspace, expected: marker }
    )
    console.log("PASS packaged terminal ran a command through IPC")
  } catch (error) {
    console.error(logs)
    throw error
  } finally {
    await application.close()
  }
}

async function main() {
  assert.equal(process.platform, "darwin", "Run this smoke test on macOS")
  const [, , appPath, mode] = process.argv
  assert.ok(
    appPath && (mode === undefined || mode === "--bundle-only"),
    "Usage: node scripts/smoke-macos-package.mjs </path/to/CMBDevClaw.app> [--bundle-only]"
  )
  const contents = join(resolve(appPath), "Contents")
  const resources = join(contents, "Resources")
  const plist = join(contents, "Info.plist")
  assert.equal(
    run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleIdentifier", plist]),
    "com.cmbdevclaw.com"
  )
  const executableName = run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleExecutable", plist])
  assert.ok(executableName && executableName === basename(executableName))
  assert.equal(
    run("/usr/libexec/PlistBuddy", ["-c", "Print :LSMinimumSystemVersion", plist]),
    "13.0"
  )
  const executable = join(contents, "MacOS", executableName)
  const ripgrep = join(resources, "bin", "darwin", "rg")
  const ptyRoot = join(resources, "app.asar.unpacked", "node_modules", "node-pty")
  // node-pty looks for the native module in this order and starts its sibling helper.
  const ptyDirectory = [
    join(ptyRoot, "build", "Release"),
    join(ptyRoot, "build", "Debug"),
    join(ptyRoot, "prebuilds", "darwin-arm64")
  ].find((directory) => existsSync(join(directory, "pty.node")))
  assert.ok(ptyDirectory, `No native PTY module found in ${ptyRoot}`)
  const ptyModule = join(ptyDirectory, "pty.node")
  const spawnHelper = join(ptyDirectory, "spawn-helper")
  for (const binary of [executable, ripgrep, spawnHelper]) {
    await access(binary, constants.X_OK)
  }
  for (const binary of [executable, ripgrep, ptyModule, spawnHelper]) {
    assert.equal(run("/usr/bin/lipo", ["-archs", binary]), "arm64", `${binary} must be ARM64`)
  }
  console.log("PASS bundled ARM64 native PTY and executable spawn-helper")

  const isolated = await mkdtemp(join(tmpdir(), "cmb-macos-package-"))
  let updateServer
  try {
    const dataRoot = join(isolated, "data")
    const home = join(isolated, "home")
    const workspace = join(isolated, "workspace 演示")
    const bin = join(isolated, "bin")
    await mkdir(workspace)
    const fixture = join(workspace, "sample.txt")
    await writeFile(fixture, "packaged ripgrep fixture\n")
    assert.equal(
      run(ripgrep, ["--no-config", "--fixed-strings", "--no-filename", "ripgrep", fixture]),
      "packaged ripgrep fixture"
    )
    console.log("PASS bundled ARM64 ripgrep")
    verifyNativeModules(executable, resources, workspace)
    if (mode === "--bundle-only") return

    await Promise.all([mkdir(dataRoot), mkdir(home), mkdir(bin)])
    // The packaged terminal expects a Claude CLI on PATH. Its usage is outside this smoke test.
    await writeFile(join(bin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
    await writeFile(
      join(dataRoot, "userinfo-models.json"),
      JSON.stringify({ sapId: "localhost-fixture", userName: "Local fixture" })
    )
    const env = {
      PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
      HOME: home,
      TMPDIR: tmpdir(),
      SHELL: "/bin/zsh",
      CMB_COWORK_AGENT_HOME: dataRoot,
      CMB_COWORK_TRACE_STORAGE_MODE: "off",
      CMB_TASK_CARDS_MOCK: "1",
      HTTP_PROXY: "http://127.0.0.1:9",
      HTTPS_PROXY: "http://127.0.0.1:9",
      NO_PROXY: "127.0.0.1,localhost"
    }
    const version = run("/usr/libexec/PlistBuddy", [
      "-c",
      "Print :CFBundleShortVersionString",
      plist
    ])
      .split(".")
      .map(Number)
    version[2] += 1
    const targetVersion = version.join(".")
    const payload = Buffer.from("macOS updater download fixture")
    const full = {
      version: targetVersion,
      file: "macos-updater-smoke.zip",
      sha256: createHash("sha256").update(payload).digest("hex"),
      size: payload.length
    }
    const manifest = Buffer.from(
      JSON.stringify({
        version: targetVersion,
        minVersion: "1.0.0",
        mandatory: false,
        releaseNotes: "Local updater fixture",
        platforms: { "darwin-arm64": { full } }
      })
    )
    updateServer = createServer((request, response) => {
      const name = new URL(request.url, "http://localhost").searchParams.get("file")
      const body =
        name === "cmbdevclaw-latest.selftest.json" ? manifest : name === full.file ? payload : null
      if (request.method !== "POST" || !body) {
        response.writeHead(404).end()
        return
      }
      response.writeHead(200, { "Content-Length": body.length }).end(body)
    })
    await new Promise((resolveServer, reject) => {
      updateServer.once("error", reject)
      updateServer.listen(0, "127.0.0.1", resolveServer)
    })
    await writeFile(
      join(dataRoot, "update-channel.json"),
      JSON.stringify({
        enabled: true,
        channel: "selftest",
        baseUrl: `http://127.0.0.1:${updateServer.address().port}`,
        expiresAt: new Date(Date.now() + 60_000 * 10).toISOString()
      })
    )
    await verifyApp(executable, isolated, workspace, env)
  } finally {
    if (updateServer) await new Promise((resolveServer) => updateServer.close(resolveServer))
    await rm(isolated, { recursive: true, force: true })
  }
}

await main()
