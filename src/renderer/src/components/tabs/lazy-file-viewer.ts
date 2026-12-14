import { lazy } from "react"

// Share React's resolved component when the same file is opened from another panel.
export const LazyFileViewer = lazy(() =>
  import("@/components/tabs/FileViewer").then(({ FileViewer }) => ({ default: FileViewer }))
)
