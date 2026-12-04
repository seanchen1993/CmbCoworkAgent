import { useState } from "react"

export type CodeFile = { filename: string; content: string }

export function CodeModal({
  initialFiles,
  onConfirm,
  onClose,
}: {
  initialFiles: CodeFile[]
  onConfirm: (files: CodeFile[]) => void
  onClose: () => void
}) {
  const [files, setFiles] = useState<CodeFile[]>(initialFiles)
  const [selectedIdx, setSelectedIdx] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [editingName, setEditingName] = useState(false)
  const [uploading, setUploading] = useState(false)

  const selected = files[selectedIdx]

  const mergeCodeFiles = (incoming: CodeFile[]) => {
    setFiles((prev) => {
      const merged = [...prev]
      incoming.forEach((nf) => {
        const existing = merged.findIndex((f) => f.filename === nf.filename)
        if (existing >= 0) merged[existing] = nf
        else merged.push(nf)
      })
      return merged
    })
  }

  const handleUploadClick = async () => {
    const result = await window.api.file.selectCode()
    if (result.canceled || result.filePaths.length === 0) return
    setUploading(true)
    try {
      const results = await Promise.all(result.filePaths.map((fp) => window.api.file.readText(fp)))
      const loaded: CodeFile[] = results
        .filter((r): r is { success: true; filename: string; content: string } => r.success && !!r.filename)
        .map((r) => ({ filename: r.filename, content: r.content }))
      if (loaded.length > 0) mergeCodeFiles(loaded)
    } finally {
      setUploading(false)
    }
  }

  const readFileAsText = (file: File): Promise<CodeFile> =>
    new Promise((resolve) => {
      const reader = new FileReader()
      reader.onload = (e) => resolve({ filename: file.name, content: e.target?.result as string ?? "" })
      reader.readAsText(file)
    })

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    setDragging(false)
    if (!e.dataTransfer.files.length) return
    const loaded = await Promise.all(Array.from(e.dataTransfer.files).map(readFileAsText))
    mergeCodeFiles(loaded)
  }

  const addBlankFile = () => {
    const name = `untitled-${files.length + 1}.ts`
    setFiles((prev) => [...prev, { filename: name, content: "" }])
    setSelectedIdx(files.length)
    setEditingName(true)
  }

  const removeFile = (idx: number) => {
    setFiles((prev) => prev.filter((_, i) => i !== idx))
    setSelectedIdx((prev) => Math.max(0, prev >= idx ? prev - 1 : prev))
  }

  const updateContent = (content: string) => {
    setFiles((prev) => prev.map((f, i) => i === selectedIdx ? { ...f, content } : f))
  }

  const updateFilename = (filename: string) => {
    setFiles((prev) => prev.map((f, i) => i === selectedIdx ? { ...f, filename } : f))
  }

  const totalLines = files.reduce((acc, f) => acc + f.content.split("\n").length, 0)

  const extColor: Record<string, string> = {
    tsx: "#3178c6",
    ts: "#3178c6",
    jsx: "#f7a41d",
    js: "#f7a41d",
    css: "#264de4",
    scss: "#c6538c",
    py: "#3572a5",
    vue: "#41b883",
    html: "#e34c26",
    json: "#a0522d",
    md: "var(--muted-foreground)",
  }
  const getColor = (name: string) => extColor[name.split(".").pop()?.toLowerCase() ?? ""] ?? "var(--muted-foreground)"
  const confirmedFiles = files.filter((f) => f.content.trim())

  return (
    <div
      data-cmb-modal-dialog="true"
      className="bg-black/40"
      style={{ position: "fixed", inset: 0, display: "flex", alignItems: "center", justifyContent: "center", zIndex: 1000 }}
      onClick={onClose}
      onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
      onDragLeave={() => setDragging(false)}
      onDrop={(e) => { e.preventDefault(); setDragging(false); handleDrop(e) }}
    >
      <div
        style={{ background: "var(--background-secondary)", borderRadius: 16, width: 820, height: 580, display: "flex", flexDirection: "column", boxShadow: "0 12px 48px rgba(0,0,0,0.22)", border: dragging ? "2px dashed var(--primary)" : "2px solid var(--border)", overflow: "hidden" }}
        onClick={(e) => e.stopPropagation()}
        onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
        onDragLeave={(e) => { e.stopPropagation(); setDragging(false) }}
        onDrop={(e) => { e.stopPropagation(); handleDrop(e) }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 20px", borderBottom: "1px solid var(--border)", background: "var(--background-elevated)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <span style={{ fontSize: 18 }}>🗂️</span>
            <span style={{ fontSize: 15, fontWeight: 600, color: "var(--foreground)" }}>关联代码</span>
            {files.length > 0 && <span style={{ fontSize: 12, color: "var(--muted-foreground)", background: "var(--border)", borderRadius: 4, padding: "2px 7px" }}>{files.length} 个文件 · {totalLines} 行</span>}
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button
              onClick={handleUploadClick}
              disabled={uploading}
              style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 14px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--background-elevated)", fontSize: 13, cursor: uploading ? "default" : "pointer", fontFamily: "inherit", fontWeight: 500, color: "var(--foreground)", opacity: uploading ? 0.6 : 1 }}
            >
              {uploading ? "⏳ 读取中..." : "⬆ 上传文件"}
            </button>
            <button
              onClick={addBlankFile}
              style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 14px", borderRadius: 8, border: "none", background: "var(--foreground)", fontSize: 13, cursor: "pointer", fontFamily: "inherit", fontWeight: 500, color: "var(--background)" }}
            >
              ＋ 粘贴代码
            </button>
            <button onClick={onClose} style={{ background: "none", border: "none", fontSize: 20, cursor: "pointer", color: "var(--muted-foreground)", lineHeight: 1, padding: "0 4px" }}>×</button>
          </div>
        </div>

        <div style={{ flex: 1, display: "flex", overflow: "hidden" }}>
          <div style={{ width: 200, borderRight: "1px solid var(--border)", background: "var(--background-elevated)", display: "flex", flexDirection: "column", overflow: "hidden" }}>
            <div style={{ flex: 1, overflowY: "auto", padding: "8px 0" }}>
              {files.length === 0 ? (
                <div style={{ padding: "24px 16px", textAlign: "center", color: "var(--muted-foreground)", fontSize: 12, lineHeight: 1.6 }}>
                  上传文件或<br />点击「粘贴代码」
                </div>
              ) : files.map((f, i) => (
                <div
                  key={`${f.filename}-${i}`}
                  onClick={() => { setSelectedIdx(i); setEditingName(false) }}
                  style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", cursor: "pointer", background: i === selectedIdx ? "var(--background-secondary)" : "transparent", borderLeft: i === selectedIdx ? "3px solid var(--foreground)" : "3px solid transparent" }}
                >
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-background px-1 py-px text-[10px] font-bold uppercase text-foreground">
                    <span aria-hidden="true" className="size-1.5 rounded-full" style={{ backgroundColor: getColor(f.filename) }} />
                    {f.filename.split(".").pop()?.slice(0, 4) ?? "txt"}
                  </span>
                  <span style={{ fontSize: 12, color: "var(--foreground)", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={f.filename}>{f.filename}</span>
                  <button
                    type="button"
                    aria-label={`移除 ${f.filename}`}
                    className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded text-sm leading-none text-foreground transition-colors hover:bg-background-interactive focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-foreground"
                    onClick={(e) => { e.stopPropagation(); removeFile(i) }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          </div>

          {selected ? (
            <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 14px", borderBottom: "1px solid var(--border)", background: "var(--background)" }}>
                {editingName ? (
                  <input
                    autoFocus
                    value={selected.filename}
                    onChange={(e) => updateFilename(e.target.value)}
                    onBlur={() => setEditingName(false)}
                    onKeyDown={(e) => { if (e.key === "Enter") setEditingName(false) }}
                    style={{ flex: 1, border: "1px solid var(--primary)", borderRadius: 6, padding: "4px 8px", fontSize: 13, fontFamily: "monospace", outline: "none", background: "var(--background-elevated)", color: "var(--foreground)" }}
                  />
                ) : (
                  <span
                    onClick={() => setEditingName(true)}
                    title="点击重命名"
                    style={{ fontSize: 13, fontFamily: "monospace", color: "var(--foreground)", cursor: "text", padding: "4px 0", borderBottom: "1px dashed var(--border-emphasis)" }}
                  >
                    {selected.filename}
                  </span>
                )}
                <span style={{ fontSize: 11, color: "var(--muted-foreground)", marginLeft: "auto" }}>{selected.content.split("\n").length} 行</span>
              </div>
              <div style={{ flex: 1, display: "flex", overflow: "hidden", fontFamily: "monospace", fontSize: 12 }}>
                <div style={{ padding: "12px 8px 12px 12px", background: "var(--background-secondary)", color: "var(--muted-foreground)", textAlign: "right", userSelect: "none", lineHeight: "20px", overflowY: "hidden", minWidth: 40, fontSize: 11 }} aria-hidden>
                  {selected.content.split("\n").map((_, i) => (
                    <div key={i}>{i + 1}</div>
                  ))}
                </div>
                <textarea
                  value={selected.content}
                  onChange={(e) => updateContent(e.target.value)}
                  placeholder="在这里粘贴或编辑代码..."
                  spellCheck={false}
                  style={{ flex: 1, padding: "12px", border: "none", outline: "none", resize: "none", fontFamily: "monospace", fontSize: 12, lineHeight: "20px", background: "var(--background-elevated)", color: "var(--foreground)", overflowY: "auto" }}
                />
              </div>
            </div>
          ) : (
            <div
              style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12, color: "var(--muted-foreground)" }}
              onDragOver={(e) => { e.preventDefault(); setDragging(true) }}
              onDrop={handleDrop}
            >
              <span style={{ fontSize: 40 }}>⬆</span>
              <p style={{ margin: 0, fontSize: 14, color: "var(--muted-foreground)", textAlign: "center", lineHeight: 1.6 }}>将代码文件拖拽到此处<br /><span style={{ fontSize: 12 }}>或点击右上角「上传文件」</span></p>
            </div>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 20px", borderTop: "1px solid var(--border)", background: "var(--background-elevated)" }}>
          <span style={{ fontSize: 12, color: "var(--muted-foreground)" }}>支持 .ts .tsx .js .jsx .css .py .vue .html 等</span>
          <div style={{ display: "flex", gap: 8 }}>
            <button onClick={onClose} style={{ padding: "8px 18px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--background-elevated)", color: "var(--foreground)", fontSize: 13, cursor: "pointer", fontFamily: "inherit" }}>取消</button>
            <button
              onClick={() => onConfirm(confirmedFiles)}
              disabled={confirmedFiles.length === 0}
              style={{ padding: "8px 20px", borderRadius: 8, border: "none", background: confirmedFiles.length > 0 ? "var(--foreground)" : "var(--border-emphasis)", color: confirmedFiles.length > 0 ? "var(--background)" : "var(--muted-foreground)", fontSize: 13, cursor: confirmedFiles.length > 0 ? "pointer" : "default", fontFamily: "inherit", fontWeight: 500 }}
            >
              确认关联 {confirmedFiles.length > 0 ? `(${confirmedFiles.length} 个文件)` : ""}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
