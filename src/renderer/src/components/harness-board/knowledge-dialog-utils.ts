import type {
  KnowledgeBaseListItem,
  KnowledgeBaseType
} from "../../../../shared/knowledge-base-types"
import type {
  HarnessDeployUnitSearchItem,
  HarnessPipelineLabelItem,
  HarnessPipelineQueryItem
} from "@/types"

export const MAX_KNOWLEDGE_DIALOG_ROWS = 10
export const DEPLOY_UNIT_SEARCH_MIN_CHARS = 2

export interface DeployUnitRowState {
  id: string
  deployUnit: string
  deployUnitName: string
  deployUnitSearch: string
  deployUnits: HarnessDeployUnitSearchItem[]
  deployUnitHasMore: boolean
  deployUnitSearched: boolean
  loadingDeployUnits: boolean
  deployUnitPopoverOpen: boolean
  deployUnitError: string | null
  deployUnitActiveIndex: number
  pipeline: string
  pipelineAlias: string
  pipelines: HarnessPipelineQueryItem[]
  loadingPipelines: boolean
  pipelineError: string | null
  baseLabel: string
  targetLabel: string
  labels: HarnessPipelineLabelItem[]
  loadingLabels: boolean
  labelError: string | null
}

export type KnowledgeDialogFieldName = "deployUnit" | "pipeline" | "baseLabel" | "targetLabel"

export type KnowledgeDialogValidationIssue =
  | {
      kind: "target"
      message: string
    }
  | {
      kind: "row"
      rowId: string
      field: KnowledgeDialogFieldName
      message: string
    }

export function createEmptyDeployUnitRow(id: string): DeployUnitRowState {
  return {
    id,
    deployUnit: "",
    deployUnitName: "",
    deployUnitSearch: "",
    deployUnits: [],
    deployUnitHasMore: false,
    deployUnitSearched: false,
    loadingDeployUnits: false,
    deployUnitPopoverOpen: false,
    deployUnitError: null,
    deployUnitActiveIndex: -1,
    pipeline: "",
    pipelineAlias: "",
    pipelines: [],
    loadingPipelines: false,
    pipelineError: null,
    baseLabel: "",
    targetLabel: "",
    labels: [],
    loadingLabels: false,
    labelError: null
  }
}

export function maskLeanToken(token: string): string {
  const trimmed = token.trim()
  if (!trimmed) return "-"
  if (trimmed.length <= 6) {
    return "•".repeat(trimmed.length)
  }
  if (trimmed.length <= 10) {
    return `${trimmed.slice(0, 2)}${"•".repeat(trimmed.length - 4)}${trimmed.slice(-2)}`
  }
  return `${trimmed.slice(0, 4)}${"•".repeat(Math.min(8, trimmed.length - 8))}${trimmed.slice(-4)}`
}

export function hasRowContent(row: DeployUnitRowState): boolean {
  return Boolean(
    row.deployUnit ||
    row.deployUnitSearch.trim() ||
    row.pipeline ||
    row.baseLabel ||
    row.targetLabel
  )
}

export function isKnowledgeDialogDirty(rows: DeployUnitRowState[], targetId: string): boolean {
  if (targetId) return true
  if (rows.length > 1) return true
  return rows.some(hasRowContent)
}

export function applyDeployUnitInputChange(
  row: DeployUnitRowState,
  value: string
): { nextRow: DeployUnitRowState; clearedSelection: boolean } {
  const clearedSelection = Boolean(row.deployUnit && value !== row.deployUnit)
  if (clearedSelection) {
    return {
      clearedSelection: true,
      nextRow: {
        ...row,
        deployUnit: "",
        deployUnitName: "",
        deployUnitSearch: value,
        deployUnits: [],
        deployUnitHasMore: false,
        deployUnitSearched: false,
        deployUnitError: null,
        deployUnitPopoverOpen: false,
        deployUnitActiveIndex: -1,
        pipeline: "",
        pipelineAlias: "",
        pipelines: [],
        loadingPipelines: false,
        pipelineError: null,
        baseLabel: "",
        targetLabel: "",
        labels: [],
        loadingLabels: false,
        labelError: null
      }
    }
  }

  return {
    clearedSelection: false,
    nextRow: {
      ...row,
      deployUnitSearch: value,
      deployUnits: row.deployUnit ? row.deployUnits : [],
      deployUnitHasMore: row.deployUnit ? row.deployUnitHasMore : false,
      deployUnitSearched: row.deployUnit ? row.deployUnitSearched : false,
      deployUnitError: null,
      deployUnitPopoverOpen: false,
      deployUnitActiveIndex: -1
    }
  }
}

export function applyDeployUnitSelection(
  row: DeployUnitRowState,
  unit: HarnessDeployUnitSearchItem
): { nextRow: DeployUnitRowState; changed: boolean } {
  const changed = row.deployUnit !== unit.deployUnit
  if (!changed) {
    return {
      changed: false,
      nextRow: {
        ...row,
        deployUnitSearch: unit.deployUnit,
        deployUnitName: unit.deployUnitName || row.deployUnitName,
        deployUnitPopoverOpen: false,
        deployUnitActiveIndex: -1
      }
    }
  }

  return {
    changed: true,
    nextRow: {
      ...row,
      deployUnit: unit.deployUnit,
      deployUnitName: unit.deployUnitName || "",
      // 输入框仅保留发布单元编码，不拼入中文名；同时保留候选列表便于再次快速切换
      deployUnitSearch: unit.deployUnit,
      deployUnitPopoverOpen: false,
      deployUnitError: null,
      deployUnitActiveIndex: -1,
      pipeline: "",
      pipelineAlias: "",
      pipelines: [],
      loadingPipelines: false,
      pipelineError: null,
      baseLabel: "",
      targetLabel: "",
      labels: [],
      loadingLabels: false,
      labelError: null
    }
  }
}

export function validateKnowledgeDialogForm(
  rows: DeployUnitRowState[],
  knowledgeBaseIds: string[],
  targetId: string
): KnowledgeDialogValidationIssue | null {
  if (knowledgeBaseIds.length > 1 && !targetId) {
    return {
      kind: "target",
      message: "请选择要沉淀的公共系统约束"
    }
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    if (!row.deployUnit) {
      return {
        kind: "row",
        rowId: row.id,
        field: "deployUnit",
        message: `第${i + 1}行：请选择发布单元`
      }
    }
    if (!row.pipeline) {
      return {
        kind: "row",
        rowId: row.id,
        field: "pipeline",
        message: `第${i + 1}行：请选择流水线`
      }
    }
    if (!row.baseLabel) {
      return {
        kind: "row",
        rowId: row.id,
        field: "baseLabel",
        message: `第${i + 1}行：请选择基础Label`
      }
    }
    if (!row.targetLabel) {
      return {
        kind: "row",
        rowId: row.id,
        field: "targetLabel",
        message: `第${i + 1}行：请选择目标Label`
      }
    }
  }

  return null
}

export function generateKnowledgeDialogContent(
  projectNumber: string,
  leanToken: string,
  rows: DeployUnitRowState[]
): string {
  let content = `帮我同步知识库，参数如下：
- 项目编号：${projectNumber.trim()}
- 精益平台token：${leanToken.trim()}`

  rows.forEach((row, index) => {
    content += `
- labelList[${index}]：
- 流水线编号：${row.pipeline}
- 发布单元编码：${row.deployUnit}
- 基础label：${row.baseLabel}
- 目标label：${row.targetLabel}`
  })

  return content
}

export function isSelectableKnowledgeBase(
  item: KnowledgeBaseListItem,
  knowledgeType: KnowledgeBaseType
): boolean {
  return (
    item.visibility === "visible" &&
    item.knowledgeType === knowledgeType &&
    item.workspaces.some((entry) => entry.role === "read" && entry.localValid)
  )
}
