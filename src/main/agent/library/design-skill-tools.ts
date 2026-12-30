import fs from "node:fs"
import fsp from "node:fs/promises"
import path from "node:path"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { DynamicStructuredTool } from "@langchain/core/tools"
import { z } from "zod"

const execFileAsync = promisify(execFile)
const MAX_SCRIPT_OUTPUT = 256 * 1024
const MAX_ASSET_FILES = 256
const MAX_ASSET_BYTES = 32 * 1024 * 1024

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function realPath(candidate: string): string {
  return fs.realpathSync(path.resolve(candidate))
}

function safeChild(root: string, relative: string): string {
  if (!relative || path.isAbsolute(relative) || relative.includes("\\")) throw new Error("技能资源路径必须是相对路径")
  const target = path.resolve(root, relative)
  if (!isInside(root, target)) throw new Error("技能资源路径越界")
  return target
}

function assertRegularFile(filePath: string): void {
  const stat = fs.lstatSync(filePath)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("技能资源不允许使用符号链接")
}

function assertSafeDestination(root: string, destination: string): void {
  if (fs.existsSync(destination) && fs.lstatSync(destination).isSymbolicLink())
    throw new Error("技能资源目标路径不允许使用符号链接")
  let parent = path.dirname(destination)
  while (!fs.existsSync(parent)) {
    const next = path.dirname(parent)
    if (next === parent) break
    parent = next
  }
  const realParent = realPath(parent)
  if (!isInside(root, realParent)) throw new Error("技能资源目标路径越界")
}

async function copyTree(source: string, destination: string, counters: { files: number; bytes: number }): Promise<void> {
  const entries = await fsp.readdir(source, { withFileTypes: true })
  for (const entry of entries) {
    const sourcePath = path.join(source, entry.name)
    const destinationPath = path.join(destination, entry.name)
    if (entry.isSymbolicLink()) throw new Error(`技能资源不可为符号链接：${entry.name}`)
    if (entry.isDirectory()) {
      await fsp.mkdir(destinationPath, { recursive: true })
      await copyTree(sourcePath, destinationPath, counters)
      continue
    }
    if (!entry.isFile()) continue
    assertRegularFile(sourcePath)
    const stat = await fsp.stat(sourcePath)
    counters.files += 1
    counters.bytes += stat.size
    if (counters.files > MAX_ASSET_FILES || counters.bytes > MAX_ASSET_BYTES)
      throw new Error("技能资源超出 staging 数量或大小限制")
    await fsp.mkdir(path.dirname(destinationPath), { recursive: true })
    await fsp.copyFile(sourcePath, destinationPath)
  }
}

export function createDesignSkillSupportTools(input: {
  skillRoot: string
  stageRoot: string
  abortSignal?: AbortSignal
}): DynamicStructuredTool[] {
  const skillRoot = realPath(input.skillRoot)
  const stageRoot = realPath(input.stageRoot)
  const scriptsRoot = safeChild(skillRoot, "scripts")
  const assetsRoots = [safeChild(skillRoot, "assets"), safeChild(skillRoot, "references")]

  const runScript = new DynamicStructuredTool({
    name: "run_skill_support_script",
    description: "Run one trusted support script from the selected skill scripts directory. Arguments are JSON scalar values, the working directory is the private design staging root, and output files must remain inside that root.",
    schema: z.object({
      scriptPath: z.string().min(1).max(512),
      args: z.array(z.union([z.string(), z.number(), z.boolean()])).max(32).default([])
    }),
    func: async ({ scriptPath, args }) => {
      input.abortSignal?.throwIfAborted()
      const scriptCandidate = safeChild(scriptsRoot, scriptPath)
      if (!fs.existsSync(scriptCandidate)) throw new Error("技能支持脚本不存在")
      if (fs.lstatSync(scriptCandidate).isSymbolicLink()) throw new Error("技能支持脚本不允许使用符号链接")
      const script = realPath(scriptCandidate)
      if (!isInside(scriptsRoot, script)) throw new Error("脚本必须位于技能 scripts 目录")
      assertRegularFile(script)
      const extension = path.extname(script).toLowerCase()
      const command = extension === ".py" ? "python3" : extension === ".js" || extension === ".mjs" ? process.execPath : ""
      if (!command) throw new Error("仅支持 Python 或 JavaScript 技能支持脚本")
      const commandArgs = extension === ".py" ? [script, ...args.map(String)] : [script, ...args.map(String)]
      const result = await execFileAsync(command, commandArgs, {
        cwd: stageRoot,
        shell: false,
        timeout: 60_000,
        maxBuffer: MAX_SCRIPT_OUTPUT,
        signal: input.abortSignal
      })
      return JSON.stringify({ stdout: result.stdout, stderr: result.stderr }, null, 2)
    }
  })

  const stageAssets = new DynamicStructuredTool({
    name: "stage_skill_assets",
    description: "Copy selected local assets from the skill assets or references directory into the private design staging root.",
    schema: z.object({
      sourcePath: z.string().min(1).max(512),
      destinationPath: z.string().min(1).max(512)
    }),
    func: async ({ sourcePath, destinationPath }) => {
      input.abortSignal?.throwIfAborted()
      const sourceCandidate = safeChild(skillRoot, sourcePath)
      if (fs.lstatSync(sourceCandidate).isSymbolicLink()) throw new Error("技能资源不允许使用符号链接")
      const source = realPath(sourceCandidate)
      if (!assetsRoots.some((root) => isInside(root, source))) throw new Error("只能复制技能 assets 或 references 目录中的资源")
      const destination = safeChild(stageRoot, destinationPath)
      if (!isInside(stageRoot, destination)) throw new Error("技能资源目标路径越界")
      assertSafeDestination(stageRoot, destination)
      const stat = fs.lstatSync(source)
      if (stat.isSymbolicLink()) throw new Error("技能资源不允许使用符号链接")
      const counters = { files: 0, bytes: 0 }
      if (stat.isDirectory()) {
        await fsp.mkdir(destination, { recursive: true })
        await copyTree(source, destination, counters)
      } else {
        assertRegularFile(source)
        counters.files = 1
        counters.bytes = stat.size
        if (counters.bytes > MAX_ASSET_BYTES) throw new Error("技能资源超出 staging 大小限制")
        await fsp.mkdir(path.dirname(destination), { recursive: true })
        await fsp.copyFile(source, destination)
      }
      return JSON.stringify({ files: counters.files, bytes: counters.bytes, destinationPath }, null, 2)
    }
  })

  return [runScript, stageAssets]
}
