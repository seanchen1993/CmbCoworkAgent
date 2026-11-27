import { lstatSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { getCmbCoworkAgentDataRoot } from "../app-data-root"
import { mayUseLegacyDataRoot } from "./runtime-location"

/** These specific stores predate CMB_COWORK_AGENT_HOME and always lived in the user's home.
 * Keep existing deployments' modules reachable until an explicit migration owns that data.
 * Existing home stores keep their previous precedence when both directories exist. */
export function getHistoricallyHomeStore(
  name: "agents" | "lsp-vsix" | "lsp-runtime" | "lsp-data" | "lsp-shared-index" | "browser"
): string {
  if (process.env.CMB_COWORK_AGENT_HOME?.trim() && mayUseLegacyDataRoot()) {
    const previous = join(homedir(), ".cmbcoworkagent", name)
    try {
      lstatSync(previous)
      return previous
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
  }
  return join(getCmbCoworkAgentDataRoot(), name)
}
