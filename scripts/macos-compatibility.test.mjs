import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import compatibility from "./macos-compatibility.cjs"
import {
  makeMachO,
  putMacFile,
  writeBundlePlist,
  writeBundleRuntime
} from "./test-helpers/macos.mjs"
import macBundle from "./verify-macos-bundle.cjs"

function tempRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "macos-compatibility-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function bundleFixture(t, info) {
  const bundle = join(tempRoot(t), "CMBDevClaw.app")
  const contents = join(bundle, "Contents")
  const resources = join(contents, "Resources")
  writeBundlePlist(t, bundle, info)
  writeBundleRuntime(bundle)
  const executable = putMacFile(join(contents, "MacOS/CMBDevClaw"))
  const ptyRoot = join(resources, "app.asar.unpacked/node_modules/node-pty")
  for (const name of ["pty.node", "spawn-helper"]) {
    putMacFile(join(ptyRoot, "build/Release", name), makeMachO({ version: "11.0" }))
    putMacFile(
      join(ptyRoot, "prebuilds/darwin-x64", name),
      makeMachO({ arch: "x64", version: "13.0" })
    )
  }
  const rg = putMacFile(join(resources, "bin/darwin/rg"))
  return { bundle, resources, executable, rg }
}

test("reads macOS load commands and compares numeric version components", (t) => {
  const root = tempRoot(t)
  const dylibs = ["/usr/lib/libSystem.B.dylib"]
  const rpaths = ["@loader_path/../Frameworks"]
  const binary = putMacFile(join(root, "tool"), makeMachO({ dylibs, rpaths, version: "12.0.1" }))
  assert.deepEqual(compatibility.readMachOSlices(binary), [
    { arch: "arm64", minOS: "12.0.1", dylibs, rpaths }
  ])
  assert.equal(compatibility.compareMacVersions("12.0", "12.0.0"), 0)
  assert.equal(compatibility.compareMacVersions("12.0", "12.0.1"), -1)
  assert.equal(compatibility.compareMacVersions("12.10", "12.2.1"), 1)
  assert.throws(() => compatibility.compareMacVersions("12beta", "12.0"), /Invalid macOS version/)
})

for (const entrySize of [20, 32]) {
  test(`reads universal Mach-O with ${entrySize}-byte slice entries and legacy minimums`, (t) => {
    const table = Buffer.alloc(8 + 2 * entrySize)
    table.writeUInt32BE(entrySize === 20 ? 0xcafebabe : 0xcafebabf, 0)
    table.writeUInt32BE(2, 4)
    const slices = [makeMachO({ arch: "x64", legacy: true, version: "10.15" }), makeMachO()]
    let offset = table.length
    for (const [index, slice] of slices.entries()) {
      const entry = 8 + index * entrySize
      table.writeUInt32BE(slice.readUInt32LE(4), entry)
      if (entrySize === 20) {
        table.writeUInt32BE(offset, entry + 8)
        table.writeUInt32BE(slice.length, entry + 12)
      } else {
        table.writeBigUInt64BE(BigInt(offset), entry + 8)
        table.writeBigUInt64BE(BigInt(slice.length), entry + 16)
      }
      offset += slice.length
    }
    const binary = putMacFile(join(tempRoot(t), "universal"), Buffer.concat([table, ...slices]))
    assert.deepEqual(
      compatibility.readMachOSlices(binary).map(({ arch, minOS }) => [arch, minOS]),
      [
        ["x64", "10.15"],
        ["arm64", "12.0"]
      ]
    )
    const short = putMacFile(binary, Buffer.concat([table, slices[0]]))
    assert.throws(() => compatibility.readMachOSlices(short), /slice outside file/)
  })
}

test("rejects truncated Mach-O headers and invalid load command sizes", (t) => {
  const binary = join(tempRoot(t), "tool")
  putMacFile(binary, makeMachO().subarray(0, 16))
  assert.throws(() => compatibility.readMachOSlices(binary), /invalid slice header/)
  const header = makeMachO()
  header.writeUInt32LE(0, 36)
  putMacFile(binary, header)
  assert.throws(() => compatibility.readMachOSlices(binary), /invalid load command size/)
})

test("accepts a macOS 12.0 bundle containing earlier ARM64 and inactive x64 prebuilds", (t) => {
  const { bundle, executable } = bundleFixture(t)
  assert.equal(macBundle.verifyMacBundle(bundle).executable, executable)
})

for (const version of ["12.0.1", "13.0"]) {
  test(`rejects a launcher targeting macOS ${version}`, (t) => {
    const { bundle, executable } = bundleFixture(t)
    putMacFile(executable, makeMachO({ version }))
    assert.throws(() => macBundle.verifyMacBundle(bundle), {
      message: new RegExp(`minos ${version.replaceAll(".", "\\.")}`)
    })
  })
}

test("rejects the old LaunchServices minimum", (t) => {
  const { bundle } = bundleFixture(t, { LSMinimumSystemVersion: "13.0" })
  assert.throws(
    () => macBundle.verifyMacBundle(bundle),
    /expected LSMinimumSystemVersion 12\.0, got 13\.0/
  )
})

test("checks per-architecture overrides", (t) => {
  const { bundle } = bundleFixture(t, { LSMinimumSystemVersionByArchitecture: { arm64: "13.0" } })
  assert.throws(
    () => macBundle.verifyMacBundle(bundle),
    /LSMinimumSystemVersionByArchitecture\.arm64 13\.0/
  )
  assert.deepEqual(
    compatibility.getPlistMinimums(
      { LSMinimumSystemVersionByArchitecture: { x86_64: "13.0" } },
      "arm64"
    ),
    []
  )
  assert.deepEqual(
    compatibility.getPlistMinimums(
      { LSMinimumSystemVersionPerArchitecture: { x86_64: "13.0" } },
      "x64"
    ),
    [{ key: "LSMinimumSystemVersionPerArchitecture.x86_64", version: "13.0" }]
  )
})

test("rejects Homebrew links and rpaths in bundled ripgrep", (t) => {
  const { bundle, rg } = bundleFixture(t)
  putMacFile(rg, makeMachO({ dylibs: ["/opt/homebrew/opt/pcre2/lib/libpcre2-8.0.dylib"] }))
  assert.throws(
    () => macBundle.verifyMacBundle(bundle),
    /incompatible dylib dependency \/opt\/homebrew\/opt\/pcre2/
  )
  putMacFile(rg, makeMachO({ rpaths: ["@loader_path"] }))
  assert.throws(() => macBundle.verifyMacBundle(bundle), /incompatible rpath @loader_path/)
})

test("rejects a macOS 27.0 helper even outside the expected native module paths", (t) => {
  const { bundle, resources } = bundleFixture(t)
  putMacFile(
    join(resources, "app.asar.unpacked/out/main/codegen-atomic"),
    makeMachO({ version: "27.0" })
  )
  assert.throws(() => macBundle.verifyMacBundle(bundle), /codegen-atomic: arm64 minos 27\.0/)
})

test("passes the platform deployment target, arguments and exit status through the npm wrapper", (t) => {
  const probe = putMacFile(
    join(tempRoot(t), "probe.cjs"),
    `
    if (process.argv[1]?.endsWith("cli.js")) {
      process.stdout.write(JSON.stringify([process.env.MACOSX_DEPLOYMENT_TARGET, ...process.argv.slice(2)]));
      process.exit(23);
    }
  `
  )
  const wrapper = fileURLToPath(new URL("./with-macos-deployment-target.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [wrapper, "electron-builder", "--dir"], {
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_OPTIONS: `--require ${JSON.stringify(probe)}`,
      MACOSX_DEPLOYMENT_TARGET: "13.0"
    }
  })
  assert.equal(result.status, 23, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), [
    process.platform === "darwin" ? "12.0" : "13.0",
    "--dir"
  ])
})
