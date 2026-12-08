// These namespaces are owned by the Bot, Harness, knowledge and IM workspace producers.
const workspace =
  /^(?:design-workspace|(?:designworkbench\/)?requirements\/(?!index\.json(?:\/|$)|settings\.json(?:\/|$))[^/]+|bots\/workspaces\/[^/]+|project-workspaces\/[^/]+|knowledge\/[^/]+\/(?:read|write)|im-inboxes\/[0-9a-f]{32})(?=\/|$)/

function normalizedName(name: string): string {
  const path = name.replace(/\\/g, "/")
  return process.platform === "win32" ? path.toLowerCase() : path
}

export function managedWorkspaceName(name: string): string | undefined {
  return workspace.exec(normalizedName(name))?.[0]
}

export function isManagedWorkspace(name: string): boolean {
  const path = normalizedName(name)
  return (
    path === "bots/workspaces" ||
    path === "project-workspaces" ||
    path === "requirements" ||
    path === "designworkbench/requirements" ||
    workspace.test(path)
  )
}
