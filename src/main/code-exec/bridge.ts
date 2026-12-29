import { LocalCallBridge } from "../local-call-bridge"
import type { McpCapabilityService } from "../mcp/capability-types"

export class CodeExecBridge extends LocalCallBridge {
  constructor(capabilityService: McpCapabilityService) {
    super(capabilityService, Infinity, true)
  }
}
