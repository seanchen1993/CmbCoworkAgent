import { DynamicStructuredTool } from "@langchain/core/tools"
import { z } from "zod"
import {
  designExportBaselineSchema,
  designGetContextSchema,
  designListArtboardsSchema,
  designListSessionsSchema,
  designListSnapshotsSchema,
  designPinSnapshotSchema,
  designReadAssetSchema
} from "../../../shared/design-capability"
import type { DesignCapabilityCaller } from "../../services/design/capabilities/grant-store"
import type { DesignCapabilityService } from "../../services/design/capabilities/service"

const [summaryContextSchema, pagedContextSchema] = designGetContextSchema.options
// Model providers expect tool parameters to have an object at the root.
const contextToolSchema = pagedContextSchema
  .extend({
    section: z.enum([summaryContextSchema.shape.section.value, ...pagedContextSchema.shape.section.options])
  })
  .refine((input) => designGetContextSchema.safeParse(input).success, {
    message: "The summary section does not accept cursor or limit."
  })

const designCapabilityTools = [
  {
    name: "design_list_sessions",
    method: "listSessions",
    description: "List committed design canvas sessions in this thread's workspace. Use nextCursor to continue.",
    schema: designListSessionsSchema
  },
  {
    name: "design_list_artboards",
    method: "listArtboards",
    description: "List committed artboards in a design session. Use the returned revision, page ID, and artboard node IDs to pin a snapshot.",
    schema: designListArtboardsSchema
  },
  {
    name: "design_pin_snapshot",
    method: "pinSnapshot",
    description: "Pin a read-only snapshot of selected artboards from one page at the expected committed revision. Use the returned snapshot ID to read or export the selection.",
    schema: designPinSnapshotSchema
  },
  {
    name: "design_list_snapshots",
    method: "listSnapshots",
    description: "List the active design snapshots available to this thread. Use nextCursor to continue.",
    schema: designListSnapshotsSchema
  },
  {
    name: "design_get_context",
    method: "getContext",
    description: "Read the summary or a page of nodes, components, tokens, or assets from a design snapshot. Use cursor and limit only for paged sections.",
    schema: contextToolSchema
  },
  {
    name: "design_export_baseline",
    method: "exportBaseline",
    description: "Generate baseline code and asset references for authorized nodes in a design snapshot. Returns the result without writing files to the project.",
    schema: designExportBaselineSchema
  },
  {
    name: "design_read_asset",
    method: "readAsset",
    description: "Read a Base64 chunk of an asset listed in the design snapshot's context or baseline. Use nextOffset to continue.",
    schema: designReadAssetSchema
  }
] as const

export const DESIGN_CAPABILITY_TOOL_NAMES = Object.freeze(
  designCapabilityTools.map(({ name }) => name)
)

export function createDesignCapabilityTools({ service, caller, abortSignal }: {
  service: Pick<DesignCapabilityService, (typeof designCapabilityTools)[number]["method"]>
  caller: DesignCapabilityCaller
  abortSignal?: AbortSignal
}) {
  return designCapabilityTools.map(({ name, method, description, schema }) =>
    new DynamicStructuredTool({
      name,
      description,
      schema,
      func: async (input, _runManager, config) => {
        const toolSignal = config?.signal
        const signal = abortSignal && toolSignal && abortSignal !== toolSignal
          ? AbortSignal.any([abortSignal, toolSignal])
          : abortSignal ?? toolSignal
        return service[method](caller, input, signal)
      }
    })
  )
}
