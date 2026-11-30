import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { runRecoverableGitPush } from "../src/main/services/git-push-recovery"

const exec = promisify(execFile)
const elapsed = async (fn: () => Promise<unknown>) => {
  const start = performance.now()
  await fn()
  return Math.round(performance.now() - start)
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "git-push-perf-"))
  const cwd = join(root, "repo")
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: join(root, "empty-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "0",
    NO_PROXY: "127.0.0.1"
  }
  const git = (args: string[]) => exec("git", args, { env, windowsHide: true, timeout: 15_000 })
  const server = createServer((_request, response) => {
    response.writeHead(401, { "WWW-Authenticate": 'Basic realm="fixture"' }).end()
  })
  try {
    server.listen(0, "127.0.0.1")
    await once(server, "listening")
    const address = server.address()
    assert(address && typeof address === "object")
    await git(["init", "-q", "--bare", join(root, "origin.git")])
    await git(["init", "-qb", "main", cwd])
    await git([
      "-C",
      cwd,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=test@invalid",
      "commit",
      "--allow-empty",
      "-qm",
      "benchmark"
    ])
    await git(["-C", cwd, "remote", "add", "origin", join(root, "origin.git")])
    await git(["-C", cwd, "remote", "add", "login", `http://127.0.0.1:${address.port}/repo`])
    await git(["-C", cwd, "push", "-u", "origin", "main"])
    const raw: number[] = [],
      recovery: number[] = [],
      withHistory: number[] = [],
      challenge: number[] = []
    // Warm filesystem and executable caches before interleaving measured pairs.
    for (let round = 0; round < 8; round++) {
      const baseline = await elapsed(() => git(["-C", cwd, "push"]))
      const healthy = await elapsed(async () => {
        assert.equal(
          (await runRecoverableGitPush({ cwd, env, args: ["push"], owner: "perf" })).success,
          true
        )
      })
      const attributed = await elapsed(async () => {
        let captured = false
        const result = await runRecoverableGitPush({
          cwd,
          env,
          args: ["push"],
          owner: "perf",
          onPrepared: async ({ sourceSha, remote, destination }) => {
            const tracking =
              "refs/remotes/" + remote + "/" + destination.slice("refs/heads/".length)
            await Promise.all([
              git([
                "-C",
                cwd,
                "rev-list",
                "--max-count=1000",
                sourceSha,
                "--not",
                "--remotes=" + remote
              ]),
              git(["-C", cwd, "rev-list", tracking + ".." + sourceSha])
            ])
            captured = true
          }
        })
        assert.ok(captured && result.success, result.error)
      })
      const auth = await elapsed(async () => {
        const result = await runRecoverableGitPush({
          cwd,
          env,
          args: ["push", "login", "main"],
          owner: "perf"
        })
        assert.ok(result.retryId, result.error)
      })
      if (round) {
        raw.push(baseline)
        recovery.push(healthy)
        withHistory.push(attributed)
        challenge.push(auth)
      }
    }
    const stats = (samples: number[]) => {
      samples.sort((a, b) => a - b)
      return { medianMs: samples[Math.floor(samples.length / 2)], maxMs: samples.at(-1)! }
    }
    const baseline = stats(raw),
      healthy = stats(recovery),
      withPublicationCheck = stats(withHistory),
      rejected = stats(challenge)
    console.log(
      JSON.stringify({ rounds: raw.length, baseline, healthy, withPublicationCheck, rejected })
    )
    assert(healthy.medianMs < baseline.medianMs + 500, "median local overhead exceeded 500ms")
    assert(rejected.maxMs < 5_000, "bounded local credential challenge exceeded 5s")
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
