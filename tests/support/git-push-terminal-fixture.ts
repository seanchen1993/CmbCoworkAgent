import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { app, BrowserWindow } from "electron"
import { runRecoverableGitPush } from "../../src/main/services/git-push-recovery"
import { runPrivateGitTerminal } from "../../src/main/services/git-push-terminal"

const root = __dirname
app.setPath("userData", join(root, "profile"))
app.on("window-all-closed", () => {})

async function main(): Promise<void> {
  await app.whenReady()
  const parent = new BrowserWindow({ show: false })
  await parent.loadURL("about:blank")
  const options = {
    cwd: join(root, "work"),
    args: ["push", "fork", "HEAD:review"],
    env: process.env,
    owner: "fixture",
    webContentsId: parent.webContents.id
  }
  const system = {
    ...options,
    args: ["push", "fork", "HEAD:system-login"],
    env: { ...process.env, GIT_ASKPASS: join(root, "askpass.sh") }
  }
  const challenge = await runRecoverableGitPush(system)
  assert(challenge.retryId, challenge.error)
  assert.equal(
    (
      await runRecoverableGitPush({
        ...system,
        request: { mode: "system", retryId: challenge.retryId }
      })
    ).confirmedDestination,
    "refs/heads/system-login"
  )
  const first = await runRecoverableGitPush(options)
  assert(first.retryId, first.error)
  let retryId = first.retryId
  for (const action of ["cancel", "wrong", "tag", "branch"]) {
    let finished = false
    const result = runRecoverableGitPush({
      ...options,
      request: { mode: "terminal-basic", retryId }
    }).finally(() => {
      finished = true
    })
    const deadline = Date.now() + 30_000
    let dialogId: number | undefined
    let branchAdvanced = false
    let usernameSent = false
    let passwordSent = false
    while (!finished && Date.now() < deadline) {
      const dialog = BrowserWindow.getAllWindows().find((win) => win !== parent && win.isVisible())
      if (!dialog) {
        await delay(50)
        continue
      }
      if (dialog.id !== dialogId) {
        dialogId = dialog.id
        usernameSent = false
        passwordSent = false
      }
      const screen: string = await dialog.webContents.executeJavaScript(
        'document.querySelector("pre").textContent'
      )
      assert(!screen.includes("fixture-pass"))
      assert(!screen.includes("fixture-wrong"))
      if (/username/i.test(screen) && action === "cancel") {
        dialog.close()
        break
      }
      let value: string | undefined
      if (/username/i.test(screen) && !usernameSent) {
        value = "demo"
        usernameSent = true
      } else if (/password/i.test(screen) && !passwordSent) {
        if (action === "branch" && !branchAdvanced) {
          execFileSync("git", [
            "-C",
            options.cwd,
            "-c",
            "user.name=fixture",
            "-c",
            "user.email=test@invalid",
            "commit",
            "--allow-empty",
            "-qm",
            "IDE commit during credential prompt"
          ])
          branchAdvanced = true
        }
        value = action === "wrong" ? "fixture-wrong" : "fixture-pass"
        passwordSent = true
      }
      if (value) {
        await dialog.webContents.executeJavaScript(
          'document.querySelector("input").value = ' +
            JSON.stringify(value) +
            ';document.querySelector("form").requestSubmit()'
        )
      }
      await delay(50)
    }
    const outcome = await result
    assert(!/fixture-(?:pass|wrong)/.test(JSON.stringify(outcome)))
    assert.equal(BrowserWindow.getAllWindows().length, 1)
    if (action === "cancel") {
      assert.equal(outcome.kind, "cancelled")
      const next = await runRecoverableGitPush(options)
      assert(next.retryId)
      retryId = next.retryId
    } else if (action === "wrong") {
      assert.equal(outcome.kind, "auth-failed")
      assert(outcome.retryId)
      retryId = outcome.retryId
    } else {
      assert.equal(outcome.success, true, outcome.error)
      assert.equal(outcome.pushRemoteName, "fork")
      if (action === "tag") {
        assert.equal(outcome.confirmedDestination, undefined)
        const git = (...args: string[]) =>
          execFileSync("git", ["--git-dir", join(root, "remote.git"), ...args], {
            encoding: "utf8"
          }).trim()
        assert.equal(git("for-each-ref", "--format=%(refname)", "refs/heads/review"), "")
        git("update-ref", "-d", "refs/tags/review")
        const next = await runRecoverableGitPush(options)
        assert(next.retryId)
        retryId = next.retryId
      } else {
        assert.equal(outcome.confirmedDestination, "refs/heads/review")
      }
    }
  }

  const git = (...args: string[]) =>
    execFileSync("git", ["-C", options.cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim()
  git("config", "advice.pushUpdateRejected", "false")
  git("remote", "add", "local", join(root, "remote.git"))
  git("branch", "older", "HEAD^")
  git("push", "local", "HEAD:refs/heads/ahead")
  git("config", "--add", "remote.local.push", "refs/heads/main:refs/heads/partial")
  git("config", "--add", "remote.local.push", "refs/heads/older:refs/heads/ahead")
  const partial = await runRecoverableGitPush({
    ...options,
    args: ["push", "local"],
    request: { mode: "terminal" }
  })
  assert.equal(partial.kind, "partial")
  assert.equal(partial.retryId, undefined)
  assert.equal(
    git("--git-dir", join(root, "remote.git"), "rev-parse", "refs/heads/partial"),
    git("rev-parse", "HEAD")
  )
  for (const kind of ["non-fast-forward", "protected"]) {
    if (kind === "protected") {
      await writeFile(join(root, "remote.git", "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", {
        mode: 0o755
      })
    }
    const rejection = await runRecoverableGitPush({
      ...options,
      args: ["push", "local", kind === "protected" ? "HEAD:review" : "older:ahead"],
      request: { mode: "terminal" }
    })
    assert.equal(rejection.kind, kind)
  }

  // Emulate a native host stuck before it can service cancel IPC. The parent
  // must still close its window, reap the host and settle the request.
  await writeFile(join(root, "git-push-terminal-host.js"), 'process.on("message", () => {})')
  const controller = new AbortController()
  const stuck = runPrivateGitTerminal(["--version"], {
    ...options,
    signal: controller.signal,
    operationId: "stalled-host"
  })
  const visibleDeadline = Date.now() + 5000
  while (BrowserWindow.getAllWindows().length < 2 && Date.now() < visibleDeadline) await delay(30)
  await delay(200)
  controller.abort()
  const cancelledAt = Date.now()
  await assert.rejects(stuck, { name: "AbortError" })
  assert(Date.now() - cancelledAt < 10_000)
  assert.equal(BrowserWindow.getAllWindows().length, 1)
}

void main().then(
  () => app.exit(0),
  (error) => {
    console.error(error)
    app.exit(1)
  }
)
