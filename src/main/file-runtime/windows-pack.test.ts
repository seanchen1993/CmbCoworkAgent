import "./windows-fixture"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { createRuntimeDiscovery } from "./environment"
import { runFileProgram, programErrorCode } from "./runner"
import { withRuntimeSnapshot } from "./trust"
import { runWindowsProgram } from "./windows"

// A test-only signed stage and public key, supplied by the Windows packaging test.
const fixture = process.env.CMB_WINDOWS_TEST_PACK
it.skipIf(process.platform !== "win32" || !fixture)(
  "runs the signed Windows B and optional C under LPAC",
  async () => {
    vi.stubGlobal(
      "__CMB_RUNTIME_PUBLIC_KEY__",
      await readFile(join(fixture!, "TEST-ONLY.pem"), "utf8")
    )
    try {
      const signal = new AbortController().signal
      const discovery = createRuntimeDiscovery(join(fixture!, "stage"), signal)
      const base = await discovery.discover()
      expect(base.extra).toBeUndefined()
      expect(base.available.pandas).toBeTruthy()
      const formats = ["docx", "pptx", "xlsx"]
      const office = await runFileProgram(
        base,
        {
          inputs: [],
          outputs: formats.map((format) => ({ key: format, format })),
          source: `
import filekit,sys,subprocess,socket,importlib.util
from docx import Document
from pptx import Presentation
from openpyxl import Workbook, load_workbook
assert importlib.util.find_spec("numpy") is None
assert importlib.util.find_spec("pandas") is None
for op in [lambda:subprocess.run([sys.executable,"-V"]),lambda:socket.create_connection(("127.0.0.1",1),1)]:
    try: op()
    except OSError as e: assert isinstance(e, PermissionError) or e.winerror == 367
    else: raise RuntimeError()
d=Document()
d.add_paragraph("hello")
d.save(filekit.output("docx"))
p=Presentation()
p.slides.add_slide(p.slide_layouts[6])
p.save(filekit.output("pptx"))
w=Workbook()
w.active.append([17])
w.save(filekit.output("xlsx"))
filekit.report([Document(filekit.output("docx")).paragraphs[0].text,len(Presentation(filekit.output("pptx")).slides),load_workbook(filekit.output("xlsx")).active["A1"].value])
`
        },
        signal
      )
      expect(office.report).toEqual(["hello", 1, 17])
      expect(office.artifacts.map((v) => v.format)).toEqual(formats)
      await discovery.enable(base.generation)
      const extended = await discovery.discover()
      expect(extended.extra).toBeTruthy()
      expect(extended.generation).not.toBe(base.generation)
      const data = await runFileProgram(
        extended,
        {
          source:
            'import filekit, pandas as pd; filekit.report(int(pd.read_csv(filekit.inputs["rows"]).amount.sum()))',
          inputs: [{ as: "rows", format: "csv", bytes: Buffer.from("amount\n4\n7\n") }],
          outputs: []
        },
        signal
      )
      expect(data.report).toBe(11)
      await withRuntimeSnapshot(base, signal, async (sealed) => {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 4000)
        try {
          expect(
            await runWindowsProgram(
              sealed,
              { inputs: [], outputs: [], source: "while True: pass" },
              controller.signal
            ).catch(programErrorCode)
          ).toBe("cancelled")
        } finally {
          clearTimeout(timer)
        }
      })
    } finally {
      vi.unstubAllGlobals()
    }
  },
  300000
)
