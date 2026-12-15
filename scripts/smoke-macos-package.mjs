import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { constants, existsSync, readdirSync } from "node:fs"
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import process from "node:process"
import asar from "@electron/asar"
import { _electron } from "playwright"
import canvasManifest from "./design-canvas-manifest.cjs"

const marker = "CMB_MACOS_PTY_OK"

function run(file, args) {
  return execFileSync(file, args, { encoding: "utf8", timeout: 10_000 }).trim()
}

async function verifyCodeExecHelper(executable, resources) {
  const token = randomUUID()
  const server = createServer((request, response) => {
    if (
      request.method !== "POST" ||
      request.url !== "/meta" ||
      request.headers.authorization !== `Bearer ${token}`
    ) {
      response.writeHead(403).end()
      return
    }
    request.resume()
    response.writeHead(200, { "content-type": "application/json" })
    response.end(JSON.stringify({ tools: [] }))
  })

  await new Promise((resolveServer, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolveServer)
  })

  try {
    const port = server.address().port
    const helperPath = join(resources, "app.asar", "out", "main", "code-exec-helper.js")
    const result = await new Promise((resolveRun, rejectRun) => {
      const child = spawn(executable, [helperPath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          TMPDIR: tmpdir(),
          NO_PROXY: "127.0.0.1,localhost",
          ELECTRON_RUN_AS_NODE: "1"
        }
      })
      let stdout = ""
      let stderr = ""
      let settled = false
      const fail = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.kill("SIGKILL")
        rejectRun(error)
      }
      const timer = setTimeout(
        () => fail(new Error(`Packaged code-exec helper timed out: ${stderr}`)),
        15_000
      )
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        stdout += chunk
      })
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk
      })
      child.once("error", fail)
      child.once("close", (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        try {
          assert.equal(code, 0, `code-exec helper exited ${code}: ${stderr}`)
          resolveRun(JSON.parse(stdout))
        } catch (error) {
          rejectRun(error)
        }
      })
      child.stdin.end(
        JSON.stringify({
          bridgeUrl: `http://127.0.0.1:${port}`,
          token,
          code: "return 21 * 2",
          timeoutMs: 5000
        })
      )
    })

    assert.equal(result.ok, true, `code-exec helper failed: ${result.error || result.output}`)
    assert.equal(result.output, "42")
    console.log("PASS packaged code-exec helper executed JavaScript through node:vm")
  } finally {
    await new Promise((resolveServer) => server.close(resolveServer))
  }
}

async function verifyRuntimeModules(executable, resources, workspace, claude, isolated, home) {
  // Run inside the packaged Electron runtime to catch ABI errors and ASAR
  // resolution failures across sharp, Git PTY host, node-pty, and pty-host.
  const runtimeScript = join(isolated, "runtime-check.cjs")
  await writeFile(
    runtimeScript,
    String.raw`
const assert = require("node:assert/strict")
const { fork } = require("node:child_process")
const { createRequire } = require("node:module")
const { join } = require("node:path")

const resources = process.argv[2]
const workspace = process.argv[3]
const claude = process.argv[4]
const load = createRequire(join(resources, "app.asar", "package.json"))

async function main() {
  assert.equal(process.arch, "arm64")

  const sharp = load("sharp")
  const pixel = Buffer.from([12, 34, 56])
  const webp = await sharp(pixel, { raw: { width: 1, height: 1, channels: 3 } })
    .webp({ lossless: true })
    .toBuffer()
  assert.deepEqual(await sharp(webp).raw().toBuffer(), pixel)
  console.log("PASS packaged sharp WebP codec")

  const gitHostPath = join(resources, "app.asar.unpacked", "out", "main", "git-push-terminal-host.js")
  await new Promise((resolveHost, rejectHost) => {
    const host = fork(gitHostPath, [], {
      cwd: workspace,
      execPath: process.execPath,
      execArgv: [],
      stdio: ["ignore", "ignore", "pipe", "ipc"]
    })
    let output = "", errors = "", settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      host.kill("SIGKILL")
      rejectHost(error)
    }
    const timer = setTimeout(() => fail(new Error("Packaged Git PTY host timed out: " + output + errors)), 10_000)
    host.stderr.on("data", (data) => { errors = (errors + data).slice(-8192) })
    host.on("message", (message) => {
      if (message.output) output += message.output
    })
    host.once("error", fail)
    host.once("exit", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        assert.equal(code, 0, "Git PTY host exited " + code + ": " + errors)
        assert.ok(output.includes("CMB_GIT_PTY_OK"), "Missing CMB_GIT_PTY_OK in: " + output)
        resolveHost()
      } catch (error) {
        rejectHost(error)
      }
    })
    host.send({
      executable: "/bin/sh",
      cwd: workspace,
      args: ["-c", "printf CMB_GIT_PTY_OK"],
      env: { ...process.env }
    })
  })
  console.log("PASS packaged unpacked Git PTY host")

  await new Promise((resolvePty, rejectPty) => {
    const terminal = load("node-pty").spawn(
      "/bin/zsh",
      ["-f", "-c", "test -f sample.txt && printf '%s%s\\n' CMB_NATIVE_ PTY_OK"],
      { cwd: workspace, env: process.env }
    )
    let output = ""
    const timer = setTimeout(() => {
      terminal.kill()
      rejectPty(new Error("Native PTY timed out: " + output))
    }, 10_000)
    terminal.onData((data) => { output += data })
    terminal.onExit(({ exitCode }) => {
      clearTimeout(timer)
      try {
        assert.equal(exitCode, 0)
        assert.match(output, /CMB_NATIVE_PTY_OK/)
        resolvePty()
      } catch (error) {
        rejectPty(error)
      }
    })
  })
  console.log("PASS packaged node-pty executed a command in a Unicode path")

  // Exercise the real unpacked PTY host too: resolving node-pty from the wrong
  // root produces app.asar.unpacked.unpacked and breaks only this forked path.
  await new Promise((resolveHost, rejectHost) => {
    const host = fork(
      join(resources, "app.asar.unpacked", "out", "main", "pty-host.js"),
      [],
      { env: process.env, stdio: ["ignore", "ignore", "pipe", "ipc"] }
    )
    let output = "", errors = "", passed = false, settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      host.kill()
      rejectHost(error)
    }
    const timer = setTimeout(() => fail(new Error("Packaged PTY host timed out: " + output + errors)), 10_000)
    host.stderr.on("data", (data) => { errors = (errors + data).slice(-8192) })
    host.on("error", fail)
    host.on("message", (message) => {
      if (message.type === "ready") {
        host.send({
          type: "create",
          id: "smoke",
          workDir: workspace,
          cols: 80,
          rows: 24,
          claudePath: claude,
          args: [],
          electronPath: process.execPath
        })
      }
      if (message.type === "created") {
        host.send({
          type: "write",
          id: "smoke",
          data: "test -f sample.txt && printf '%s%s\\n' CMB_HOST_ PTY_OK\r"
        })
      }
      if (message.type === "error") fail(new Error(message.error))
      if (message.type === "data" && !passed) {
        output += message.data
        if (output.includes("CMB_HOST_PTY_OK")) {
          passed = true
          host.send({ type: "disposeAll" })
        }
      }
    })
    host.once("exit", (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (passed && code === 0) resolveHost()
      else rejectHost(new Error("Packaged PTY host exited " + code + ": " + output + errors))
    })
  })
  console.log("PASS packaged unpacked PTY host created a terminal and executed a command")
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
`
  )
  const runtimeOutput = execFileSync(executable, [runtimeScript, resources, workspace, claude], {
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: home,
      TMPDIR: tmpdir(),
      SHELL: "/bin/zsh",
      ELECTRON_RUN_AS_NODE: "1"
    }
  })
  process.stdout.write(runtimeOutput)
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
      mods: "mods" in window.api,
      design: typeof window.api?.design?.sessions?.create
    }))
    assert.deepEqual(preload, {
      threads: "function",
      mods: false,
      design: "function"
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

  const archive = join(resources, "app.asar")
  const entries = new Set(asar.listPackage(archive).map((entry) => entry.replace(/^\//, "")))
  for (const entry of [
    "out/main/index.js",
    "out/main/code-exec-helper.js",
    "out/preload/index.js",
    "out/preload/design-canvas-codegen.js",
    "out/renderer/index.html",
    "out/skills"
  ]) {
    assert.ok(entries.has(entry), `Missing packaged resource: ${entry}`)
  }
  for (const directory of ["design-systems", "design-templates", "pets"]) {
    assert.ok(readdirSync(join(resources, directory)).length > 0, `Empty packaged ${directory}`)
  }
  const canvas = canvasManifest.verifyDesignCanvasResources(resources)
  assert.ok(canvas.has("export-codegen.html"))
  console.log("PASS packaged ASAR entries, skills, design resources and pets")

  const isolated = await mkdtemp(join(tmpdir(), "cmb-macos-package-"))
  let updateServer
  try {
    const dataRoot = join(isolated, "data")
    const home = join(isolated, "home")
    const workspace = join(isolated, "workspace 演示")
    const bin = join(isolated, "bin")
    await Promise.all([mkdir(workspace), mkdir(dataRoot), mkdir(home), mkdir(bin)])
    const fixture = join(workspace, "sample.txt")
    await writeFile(fixture, "packaged ripgrep fixture\n")
    assert.equal(
      run(ripgrep, ["--no-config", "--fixed-strings", "--no-filename", "ripgrep", fixture]),
      "packaged ripgrep fixture"
    )
    console.log("PASS bundled ARM64 ripgrep")

    // The packaged terminal expects a Claude CLI on PATH. Keep this fixture fully offline.
    const claude = join(bin, "claude")
    await writeFile(claude, "#!/bin/sh\nexit 0\n", { mode: 0o755 })

    await verifyCodeExecHelper(executable, resources)
    await verifyRuntimeModules(executable, resources, workspace, claude, isolated, home)
    if (mode === "--bundle-only") return
    execFileSync(process.execPath, ["--import", "tsx", "tests/design-capability-electron.spec.mts"], {
      env: { ...process.env, CMB_DESIGN_CAPABILITY_ELECTRON_EXECUTABLE: executable },
      timeout: 300_000,
      stdio: "inherit"
    })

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
