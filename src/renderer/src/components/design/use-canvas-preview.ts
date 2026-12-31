import { useEffect, useRef, useState } from "react"

export function useCanvasPreview(sessionId: string, revision: number | undefined) {
  const [preview, setPreview] = useState<{ sessionId: string; url: string } | null>(null)
  const current = useRef<string | null>(null)

  useEffect(
    () => () => {
      if (current.current) URL.revokeObjectURL(current.current)
      current.current = null
    },
    []
  )

  useEffect(() => {
    if (revision === undefined) return
    let canceled = false
    void window.api?.design?.canvas
      ?.getPreview({ sessionId, revision })
      .then((png) => {
        if (canceled || !png) return
        const url = URL.createObjectURL(new Blob([Uint8Array.from(png)], { type: "image/png" }))
        if (current.current) URL.revokeObjectURL(current.current)
        current.current = url
        setPreview({ sessionId, url })
      })
      .catch(() => undefined)
    return () => {
      canceled = true
    }
  }, [sessionId, revision])

  return revision !== undefined && preview?.sessionId === sessionId ? preview.url : null
}
