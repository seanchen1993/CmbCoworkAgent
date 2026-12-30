import { expect, it, vi } from "vitest"
import { processFiles } from "./session"
import { outputFormats } from "./runner"
const runtime = {
  generation: "v1",
  root: "/private",
  python: "/private/bin",
  modules: { docx: "1" },
  available: { numpy: "2" },
  extra: undefined as string | undefined
}
const source = "sensitive script"
const args = { generation: "v1", source, inputs: [], outputs: [] }
const data = { format: "txt", bytes: Buffer.from("private input") }
const done = { choices: [{ finish_reason: "stop", message: { content: "done" } }] }
function call(id: string, params: unknown, name = "run_file_program") {
  return {
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          content: "private text",
          reasoning_content: "private thoughts",
          tool_calls: [
            { id, type: "function", function: { name, arguments: JSON.stringify(params) } }
          ]
        }
      }
    ]
  }
}
function setup(...replies: unknown[]) {
  return {
    resolve: vi.fn(async () => runtime),
    signal: new AbortController().signal,
    check: vi.fn(),
    skills: vi.fn<(formats: string[]) => Promise<string>>(async () => ""),
    enable: vi.fn(async () => {}),
    deliver: vi.fn(async () => true),
    complete: vi.fn(async () => replies.shift()),
    run: vi.fn(async () => ({ report: 1, artifacts: [] as (typeof data & { key: string })[] }))
  }
}
it("keeps the isolated protocol private, supports zero-input creation and iterative verification", async () => {
  const host = setup(
    call(
      "q",
      { modules: ["docx", "numpy", "constructor"], skills: ["xlsx"] },
      "load_workspace_dependencies"
    ),
    call("a", { ...args, outputs: [{ key: "demo", format: "txt" }] }),
    call("b", { ...args, inputs: [{ ref: "a1", as: "again" }] }),
    done
  )
  host.run.mockResolvedValueOnce({ report: 1, artifacts: [{ key: "demo", ...data }] })
  expect(await processFiles(host, "make", [])).toEqual({ answer: "done", saved: 1, runs: 2 })
  expect(host.skills.mock.calls).toEqual([[["xlsx"]]])
  expect(host.run).toHaveBeenLastCalledWith(
    runtime,
    expect.objectContaining({ inputs: [{ as: "again", ...data }] }),
    host.signal
  )
  const sent = JSON.stringify(host.complete.mock.calls)
  expect(sent).toContain("按用户问题自主选择")
  expect(sent).toContain("safety_checked")
  expect(sent).not.toMatch(/reopened|栅格化/)
  expect(sent).toContain("当前 generation")
  expect(sent).toContain("inputs[别名]")
  expect(sent).not.toMatch(/同一脚本内一次导入依赖|enhanced=true/)
  for (const s of [
    "private input",
    "private text",
    "private thoughts",
    "/private",
    "private.invalid"
  ])
    expect(sent).not.toContain(s)
  expect(host.enable).toHaveBeenCalledWith("v1")
})
it.each(outputFormats)(
  "does not activate skills for %s artifacts or their reuse",
  async (format) => {
    const output = { key: "sample", format }
    const host = setup(
      call("create", { ...args, outputs: [output] }),
      call("verify", { ...args, inputs: [{ ref: "a1", as: "tmp" }] }),
      done
    )
    host.run.mockResolvedValueOnce({ report: 1, artifacts: [{ ...output, bytes: data.bytes }] })
    await processFiles(host, "inspect", [{ ...data, format: "docx" }])
    expect(host.skills.mock.calls).toEqual([[["docx"]]])
    expect(host.run).toHaveBeenCalledTimes(2)
  }
)

it("only selects the granted inputs, in model order", async () => {
  const host = setup(
    call("a", {
      ...args,
      inputs: [
        { ref: "r2", as: "other" },
        { ref: "r1", as: "start" }
      ]
    }),
    done
  )
  const second = { ...data, format: "csv" }
  await processFiles(host, "compare", [data, second])
  expect(host.run).toHaveBeenCalledWith(
    runtime,
    expect.objectContaining({
      inputs: [
        { ...second, as: "other" },
        { ...data, as: "start" }
      ]
    }),
    host.signal
  )
})
it("rejects stale, forged or undeclared grants and duplicate aliases", async () => {
  for (const p of [
    { generation: "old" },
    { path: "/" },
    { inputs: [{ ref: "r7", as: "x" }] },
    {
      inputs: [
        { ref: "r1", as: "x" },
        { ref: "r1", as: "x" }
      ]
    }
  ]) {
    const host = setup(call("a", { ...args, ...p }), done)
    await processFiles(host, "p", [data])
    expect(host.run).not.toHaveBeenCalled()
  }
})
it("never replays a consumed tool id", async () => {
  const host = setup(call("a", args), call("a", args))
  await expect(processFiles(host, "p", [])).rejects.toThrow()
  expect(host.run).toHaveBeenCalledTimes(1)
})
it("only activates local C when its modules are requested, then rejects stale code", async () => {
  const host = setup(
    call("one", { modules: ["docx"] }, "load_workspace_dependencies"),
    call("two", { modules: ["numpy"] }, "load_workspace_dependencies"),
    call("old", args),
    done
  )
  host.enable.mockImplementation(async () => {
    host.resolve.mockResolvedValue({
      ...runtime,
      generation: "v2",
      extra: "/private/extra",
      modules: { ...runtime.modules, ...runtime.available }
    })
  })
  await processFiles(host, "p", [])
  expect(host.skills).not.toHaveBeenCalled()
  expect(host.enable).toHaveBeenCalledTimes(1)
  expect(host.run).not.toHaveBeenCalled()
  expect(JSON.stringify(host.complete.mock.calls)).not.toContain("/private")
})
it("drops the entire response when revoked mid-call or malformed", async () => {
  const bad = call("a", args)
  bad.choices[0].message.tool_calls.push(bad.choices[0].message.tool_calls[0])
  for (const reply of [bad, call("a", args)]) {
    const host = setup()
    host.complete.mockImplementation(async () => {
      if (reply !== bad)
        host.check.mockImplementation(() => {
          throw Error("revoked")
        })
      return reply
    })
    await expect(processFiles(host, "p", [data])).rejects.toThrow()
    expect(host.run).not.toHaveBeenCalled()
    expect(host.deliver).not.toHaveBeenCalled()
  }
})

it("keeps explicitly requested skills when generating a different output format", async () => {
  const host = setup(
    call("ask", { modules: [], skills: ["png", "jsonl", "zip"] }, "load_workspace_dependencies"),
    call("write", { ...args, outputs: [{ key: "final", format: "txt" }] }),
    done
  )
  host.skills.mockImplementation(async (formats: string[]) => formats.join(","))
  host.run.mockResolvedValue({ report: 1, artifacts: [{ ...data, key: "final" }] })
  await processFiles(host, "convert", [])
  const withGuide = (text: string) =>
    expect.objectContaining({
      messages: expect.arrayContaining([
        expect.objectContaining({ role: "system", content: expect.stringContaining(text) })
      ])
    })
  expect(host.complete).toHaveBeenNthCalledWith(2, withGuide("png,jsonl,zip"))
  expect(host.complete).toHaveBeenNthCalledWith(3, withGuide("png,jsonl,zip"))
  expect(host.skills.mock.calls).toEqual([[["png", "jsonl", "zip"]]])
  expect(host.deliver).toHaveBeenCalledOnce()
})

it("accounts for outputs separately when originals exceed 64 MiB", async () => {
  const host = setup(call("compute", args), done)
  const bytes = Buffer.alloc(65 * 1024 ** 2)
  const result = await processFiles(host, "count", [{ format: "csv", bytes }])
  expect(result.runs).toBe(1)
})

it("retains the total output cap even for small inputs", async () => {
  const outputs = Array.from({ length: 4 }, (_, i) => ({ key: "k" + i, format: "txt" }))
  const host = setup(...["one", "two", "three"].map((id) => call(id, { ...args, outputs })), done)
  const bytes = Buffer.alloc(32 * 1024 ** 2)
  host.run.mockResolvedValue({
    report: 1,
    artifacts: outputs.map((output) => ({ ...output, bytes }))
  })
  await expect(processFiles(host, "write", [data])).rejects.toThrow("output_limit")
  expect(host.run).toHaveBeenCalledTimes(3)
  expect(host.deliver).not.toHaveBeenCalled()
})
