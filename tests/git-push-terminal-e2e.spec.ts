import assert from "node:assert/strict"
import { execFileSync, spawn } from "node:child_process"
import { createServer } from "node:http"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { once } from "node:events"
import { createRequire } from "node:module"
import { text } from "node:stream/consumers"
import { build } from "esbuild"

// Real Electron, its packaged PTY binding, Git's HTTP transport and git-receive-pack.
// All credentials, config and repositories in this fixture are disposable.
async function main(): Promise<void> {
  const root = await mkdtemp(resolve(".git-push-e2e-"))
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1"
  }
  const git = (...args: string[]) => execFileSync("git", args, { env, encoding: "utf8" }).trim()
  const server = createServer((request, response) => {
    if (
      request.headers.authorization !==
      "Basic " + Buffer.from("demo:fixture-pass").toString("base64")
    ) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' }).end()
      return
    }
    const url = new URL(request.url!, "http://localhost")
    const backend = spawn("git", ["http-backend"], {
      env: {
        ...env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        REQUEST_METHOD: request.method,
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        CONTENT_TYPE: request.headers["content-type"],
        REMOTE_USER: "demo"
      }
    })
    const chunks: Buffer[] = []
    backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk))
    backend.on("close", () => {
      const data = Buffer.concat(chunks)
      const boundary = data.indexOf("\r\n\r\n")
      for (const line of data.subarray(0, boundary).toString().split("\r\n")) {
        const separator = line.indexOf(":")
        if (separator > 0)
          response.setHeader(line.slice(0, separator), line.slice(separator + 1).trim())
      }
      response.end(data.subarray(boundary + 4))
    })
    request.pipe(backend.stdin)
  })
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    assert(address && typeof address === "object")
    const repo = join(root, "work")
    const remote = join(root, "remote.git")
    git("init", "-q", "--bare", remote)
    git("--git-dir", remote, "config", "http.receivepack", "true")
    git("init", "-q", "-b", "main", repo)
    git(
      "-C",
      repo,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=test@invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "private terminal regression"
    )
    const approvedSha = git("-C", repo, "rev-parse", "HEAD")
    const origin = join(root, "origin.git")
    git("init", "-q", "--bare", origin)
    git("-C", repo, "remote", "add", "origin", origin)
    git("-C", repo, "remote", "add", "fork", `http://127.0.0.1:${address.port}/remote.git`)
    git("-C", repo, "push", "-q", remote, "HEAD:refs/tags/review")
    await writeFile(
      join(root, "askpass.sh"),
      '#!/bin/sh\ncase "$1" in *Username*) echo demo ;; *) echo fixture-pass ;; esac\n',
      { mode: 0o755 }
    )
    await mkdir(join(root, "profile"))
    await build({
      entryPoints: [
        "tests/support/git-push-terminal-fixture.ts",
        "src/main/services/git-push-terminal-preload.ts",
        "src/main/services/git-push-terminal-host.ts"
      ],
      outdir: root,
      entryNames: "[name]",
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["electron", "node-pty"]
    })
    const entry = join(root, "git-push-terminal-fixture.js")
    const electronEnv = { ...env }
    delete (electronEnv as NodeJS.ProcessEnv).ELECTRON_RUN_AS_NODE
    const electronBinary = createRequire(__filename)("electron") as string
    const proc = spawn(electronBinary, [entry], {
      env: electronEnv,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 70_000
    })
    const [[code], stdout, stderr] = await Promise.all([
      once(proc, "exit"),
      text(proc.stdout),
      text(proc.stderr)
    ])
    const diagnostics = stdout + stderr
    const privateOutput =
      /fixture-(?:pass|wrong)|(?:username|password) for |To http:\/\/127\.0\.0\.1/i
    assert(
      !privateOutput.test(diagnostics),
      "Private Git terminal output appeared in Electron logs"
    )
    assert.equal(code, 0, diagnostics)
    assert.notEqual(git("-C", repo, "rev-parse", "HEAD"), approvedSha)
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/review"), approvedSha)
    assert.equal(git("--git-dir", remote, "rev-parse", "refs/heads/system-login"), approvedSha)
    assert.equal(git("--git-dir", origin, "for-each-ref"), "")
    console.log(
      "Private PTY cancellation, credential recovery, fork branch SHA and same-name tag verified"
    )
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
