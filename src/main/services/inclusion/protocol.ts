import type { InclusionDiagnostic, InclusionTool } from "./diagnostics"

export const INCLUSION_EDIT_CONCURRENCY = 3

export interface Position {
  line: number
  character: number
}
export interface CodeRange {
  start: Position
  end: Position
}
export interface Fragment {
  snippet: string
  changed_text: string
  code_range: CodeRange
}
export interface CacheMarker {
  change: string[]
  delete: CodeRange[]
}

export interface EditImages {
  filePath: string
  before: string | Uint8Array
  after: string | Uint8Array
  /** edit_file's actual replacement, including any original line endings. */
  replacement?: string
  /** Obtained from the shell attribution snapshot, including linked worktrees. */
  repository?: { root: string; branch: string }
}

export interface Generation {
  session_id: string
  model: string
  skills?: string[]
  user_id: string
  user_name: string
}
export interface CapturedEdit extends EditImages, Generation {
  time: string
}
export interface Repository {
  repo_name: string
  file_name: string
  branch: string
  git_remote: string
  git_user_name: string
  git_email: string
}
export interface InclusionEvent extends Fragment, Generation, Repository {
  type: "ai"
  source: "devclaw"
  ide_type: "desktop"
  ext_version: string
  language: string
  time: string
  report_id: string
}
export interface WorkerConfig {
  endpoint: string
  dataDir: string
  devAgentCacheDir: string
  version: string
}
export type CaptureRequest = { kind: "capture"; id: number; tool: InclusionTool } & (
  | { edit: CapturedEdit }
  | { spoolPath: string; filePath: string }
)
export type WorkerRequest =
  | CaptureRequest
  | { kind: "settle"; id: number; success: boolean }
  | { kind: "stop" }
export type WorkerReply =
  | { kind: "ready" | "done"; id: number }
  | { kind: "stopped" }
  | InclusionDiagnostic
