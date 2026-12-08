import { createHash } from "node:crypto"
import { join } from "node:path"
import { getStorageControlDir } from "./location"

export function hookRoutingDirectory(): string {
  return join(getStorageControlDir(), "git-ingress")
}

export function hookRoutingPipe(control: string): string {
  const key = createHash("sha256").update(control.toLowerCase()).digest("hex").slice(0, 32)
  return "\\\\.\\pipe\\cmb-storage-hooks-" + key
}

/** This fragment runs in the standalone Node helper installed in Git repositories.
 * A lease covers the entire capture; the short pipe lock only protects admission.
 * The OS drops the named pipe if its owner crashes. */
export function standaloneHookRouting(
  root: string,
  control?: string,
  datasetId?: string,
  identity?: string
): string {
  const bound = JSON.stringify(root)
  if (!control)
    return `let EVENTS_DIR = path.join(${bound}, "git-hooks", "events")
const admitWriter = async () => () => {}
const frozenEvents = () => undefined
const markCaptureError = () => {}`
  return `// cmb-storage-router-v1
const boundRoot = ${bound}
const control = ${JSON.stringify(control)}
const pipeName = ${JSON.stringify(hookRoutingPipe(control))}
const initialId = ${JSON.stringify(datasetId ?? null)}
const initialIdentity = ${JSON.stringify(identity ?? null)}
function validateRoot(root, expectedId, expectedIdentity) {
  if (expectedIdentity) {
    const st = fs.lstatSync(root, {bigint:true})
    if (!st.isDirectory() || fs.realpathSync.native(root).toLowerCase() !== path.resolve(root).toLowerCase() ||
        String(st.dev) + ":" + String(st.ino) !== expectedIdentity) throw new Error("Git storage location changed")
  }
  if (expectedId) {
    const marker = JSON.parse(fs.readFileSync(path.join(root, ".cmb-storage-dataset-v1.json"), "utf8"))
    if (marker.datasetId !== expectedId) throw new Error("Git storage volume changed")
  }
}
const net = require("node:net")
const gate = () => new Promise((resolve, reject) => {
  const server = net.createServer(socket => socket.destroy())
  server.once("error", reject)
  server.listen(pipeName, () => resolve(server))
})
let EVENTS_DIR, originalEvents
const frozenEvents = () => originalEvents
const markCaptureError = () => {
  try {
    const route = JSON.parse(fs.readFileSync(path.join(control, "route.json"), "utf8"))
    if (route.phase !== "spool" || !route.roots.includes(boundRoot)) return
    const file = path.join(control, "capture-failed-" + route.queue)
    const fd = fs.openSync(file, "r+")
    try {
      const record = Buffer.from("1 " + crypto.randomUUID() + " " + Date.now() + " " + process.argv[2])
      fs.writeSync(fd, record, 0, record.length, 0)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
  } catch {}
}
async function admitWriter() {
  let server
  while (!server) {
    try { server = await gate() } catch (error) {
      if (error.code !== "EADDRINUSE") throw error
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }
  try {
    let route
    try { route = JSON.parse(fs.readFileSync(path.join(control, "route.json"), "utf8")) }
    catch (error) { if (error.code !== "ENOENT") throw error }
    const bound = route && route.roots.some(root => path.resolve(root).toLowerCase() === boundRoot.toLowerCase())
    if (bound && initialId && initialId !== route.datasetId) throw new Error("Git storage dataset changed")
    if (bound && route.phase === "spool") {
      if (!/^queue-[a-f0-9-]{36}$/.test(route.queue)) throw new Error("Invalid Git ingress queue")
      EVENTS_DIR = path.join(control, route.queue)
      validateRoot(route.source, route.datasetId, route.identity)
      originalEvents = path.join(route.source, "git-hooks", "events")
    } else {
      const root = bound ? route.authority : boundRoot
      validateRoot(root, bound ? route.datasetId : initialId, bound ? route.identity : initialIdentity)
      EVENTS_DIR = path.join(root, "git-hooks", "events")
    }
    const writers = path.join(control, "writers")
    fs.mkdirSync(writers, {recursive:true})
    const lease = path.join(writers, process.pid + "-" + crypto.randomUUID())
    fs.writeFileSync(lease, "", {flag:"wx"})
    return () => fs.unlinkSync(lease)
  } catch {
    // No lease exists on admission failure. Record the gap before releasing the
    // gate, while this exact spool is still authoritative.
    markCaptureError()
    return undefined
  } finally { await new Promise(resolve => server.close(resolve)) }
}`
}
