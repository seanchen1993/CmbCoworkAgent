import { useState } from "react"
import { DesignCodegenDialog } from "./DesignCodegenDialog"

export function DesignCodegenEntry({
  sessionId,
  disabled
}: {
  sessionId: string
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button
        type="button"
        className="design-chrome-control design-chrome-primary"
        disabled={disabled || !window.api.design.describeScope || !window.api.design.attachToThread}
        onClick={() => setOpen(true)}
      >
        生成代码
      </button>
      {open && <DesignCodegenDialog sessionId={sessionId} onClose={() => setOpen(false)} />}
    </>
  )
}
