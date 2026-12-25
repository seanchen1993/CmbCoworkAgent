// Main-process operations are serialized before any asynchronous work. Do not
// swap the interpreter while the task still owns file or package handles.
let state: "idle" | "task" | "updating" = "idle"
export function enterFileTask() {
  if (state !== "idle") return false
  state = "task"
  return true
}
export function leaveFileTask() {
  if (state === "task") state = "idle"
}
export function beginRuntimeUpdate() {
  if (state !== "idle") throw new Error("正在处理文件或更新，请在任务结束后重试。")
  state = "updating"
}
export function runtimeUpdateFailed() {
  if (state === "updating") state = "idle"
}
