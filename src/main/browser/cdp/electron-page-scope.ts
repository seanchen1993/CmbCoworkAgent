import type { WebContents } from "electron"

const debuggerUsers = new WeakMap<WebContents, { users: number; attachedHere: boolean }>()

function useDebugger(contents: WebContents): () => void {
  let entry = debuggerUsers.get(contents)
  if (!entry) {
    const attachedHere = !contents.debugger.isAttached()
    if (attachedHere) contents.debugger.attach("1.3")
    entry = { users: 0, attachedHere }
    debuggerUsers.set(contents, entry)
  }
  const owner = entry
  owner.users++
  return () => {
    if (--owner.users) return
    debuggerUsers.delete(contents)
    if (owner.attachedHere && !contents.isDestroyed() && contents.debugger.isAttached())
      contents.debugger.detach()
  }
}

export async function withPageDebugger<T>(
  contents: WebContents,
  run: (debug: Electron.Debugger) => Promise<T>
): Promise<T> {
  const release = useDebugger(contents)
  try {
    return await run(contents.debugger)
  } finally {
    release()
  }
}
