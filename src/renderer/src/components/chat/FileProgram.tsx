import { FILE_PROGRAM_INPUT_MIB, FILE_OUTPUT_MIB, FILE_OUTPUT_TOTAL_MIB } from "../../../../shared/file-program-limits"
import { useEffect, useRef, useState } from "react"
import { FileCode2 } from "lucide-react"

export function FileProgram({ model }: { model: string }) {
  const [ready, setReady] = useState(false)
  const [busy, setBusy] = useState(false)
  const [prompt, setPrompt] = useState("")
  const [status, setStatus] = useState("")
  const panel = useRef<HTMLDialogElement>(null)
  const active = useRef("")
  const cancel = () => {
    if (active.current)
      void window.electron.fileProgram(active.current, "cancel", "", "").catch(() => {})
  }
  useEffect(() => {
    void window.electron
      .fileProgramAvailable?.()
      .then(setReady)
      .catch(() => {})
    return cancel
  }, [])
  if (!ready) return null
  const send = async (op: "select" | "generate") => {
    if (active.current) return
    active.current = crypto.randomUUID()
    setBusy(true)
    setStatus("正在处理…")
    try {
      setStatus(await window.electron.fileProgram(active.current, op, model, prompt))
    } catch {
      setStatus("无法连接文件处理服务。")
    } finally {
      active.current = ""
      setBusy(false)
    }
  }
  return (
    <>
      <button
        type="button"
        title="文件编程"
        aria-label="文件编程"
        onClick={() => panel.current?.showModal()}
        className="rounded-md p-1.5 text-muted-foreground hover:bg-muted"
      >
        <FileCode2 className="size-4" />
      </button>
      <dialog
        ref={panel}
        onCancel={(e) => {
          if (busy) {
            e.preventDefault()
            cancel()
          }
        }}
        onClose={() => {
          setPrompt("")
          setStatus("")
        }}
        className="m-auto w-[32rem] max-w-[90vw] rounded-xl border bg-background p-5 text-sm text-foreground backdrop:bg-black/40"
        onKeyDown={(event) => event.stopPropagation()}
      >
        <h2 className="text-base font-semibold">文件编程</h2>
        <p className="my-3 whitespace-normal text-muted-foreground">
          独立任务，仅使用下方说明和重新选择的整份文件。不会继承聊天记录或附件。每批最多 32
          个文件，合计不超过 {FILE_PROGRAM_INPUT_MIB} MiB。本地输出每份最多 {FILE_OUTPUT_MIB} MiB，
          累计最多 {FILE_OUTPUT_TOTAL_MIB} MiB。关闭后清空结果。
        </p>
        <textarea
          aria-label="文件任务说明"
          maxLength={8000}
          disabled={busy}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          placeholder="描述任务、选件顺序及核对要求"
          className="h-28 w-full rounded-md border bg-transparent p-2"
        />
        <div
          role="status"
          className="my-3 max-h-56 overflow-y-auto whitespace-pre-wrap break-words"
        >
          {status}
        </div>
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            disabled={busy || !prompt.trim()}
            onClick={() => void send("select")}
          >
            选择文件并处理
          </button>
          <button
            type="button"
            disabled={busy || !prompt.trim()}
            onClick={() => void send("generate")}
          >
            无附件生成
          </button>
          <button
            type="button"
            className="ml-auto"
            onClick={() => (busy ? cancel() : panel.current?.close())}
          >
            {busy ? "取消任务" : "关闭"}
          </button>
        </div>
      </dialog>
    </>
  )
}
