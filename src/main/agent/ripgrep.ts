import { execFile } from "node:child_process"
import { delimiter, dirname, isAbsolute, resolve } from "node:path"

const probes = new Map<string, Promise<boolean>>()

export async function ensureBundledMacRipgrepOnPath(binary: string): Promise<boolean> {
  let probe = probes.get(binary)
  if (!probe) {
    probe = new Promise<boolean>((resolve) => {
      execFile(
        binary,
        ["--version"],
        { timeout: 2_000, killSignal: "SIGKILL", maxBuffer: 16_384 },
        (error, stdout) => resolve(!error && /^ripgrep\s/.test(stdout))
      )
    })
    probes.set(binary, probe)
  }

  const available = await probe
  const directory = resolve(dirname(binary))
  // Read PATH after awaiting the shared probe so concurrent callers preserve other edits.
  const original = process.env.PATH
  const entries = original?.split(delimiter) ?? []
  const otherEntries = entries.filter((entry) => !isAbsolute(entry) || resolve(entry) !== directory)
  if (available) process.env.PATH = [directory, ...otherEntries].join(delimiter)
  else if (entries.length !== otherEntries.length) {
    if (otherEntries.length) process.env.PATH = otherEntries.join(delimiter)
    else delete process.env.PATH
  }
  return available
}
