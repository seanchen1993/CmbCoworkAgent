import { describe, expect, it } from "vitest"
import {
  applyDeployUnitInputChange,
  applyDeployUnitSelection,
  createEmptyDeployUnitRow,
  generateKnowledgeDialogContent,
  isKnowledgeDialogDirty,
  maskLeanToken,
  validateKnowledgeDialogForm
} from "./knowledge-dialog-utils"
import type { HarnessDeployUnitSearchItem } from "@/types"

const unitA: HarnessDeployUnitSearchItem = {
  deployUnit: "APP-ORDER-01",
  deployUnitName: "订单核心服务",
  ownerId: "u1",
  ownerName: "张三"
}

const unitB: HarnessDeployUnitSearchItem = {
  deployUnit: "APP-PAY-02",
  deployUnitName: "支付核心服务",
  ownerId: "u2",
  ownerName: "李四"
}

describe("knowledge-dialog-utils", () => {
  it("masks lean token safely for display without altering raw token", () => {
    expect(maskLeanToken("")).toBe("-")
    expect(maskLeanToken("abc12")).toBe("•••••")
    expect(maskLeanToken("sdsds3fsc")).toBe("sd•••••sc")
    expect(maskLeanToken("sdsds3fscsdf")).toBe("sdsd••••csdf")
  })

  it("fills only deployUnit code (not Chinese name) and keeps cached search results for quick re-selection", () => {
    const row = {
      ...createEmptyDeployUnitRow("row-1"),
      deployUnitSearch: "APP",
      deployUnits: [unitA, unitB],
      deployUnitSearched: true,
      deployUnitPopoverOpen: true,
      pipeline: "old-pipe",
      baseLabel: "v1",
      targetLabel: "v2"
    }

    const { nextRow, changed } = applyDeployUnitSelection(row, unitA)
    expect(changed).toBe(true)
    expect(nextRow.deployUnit).toBe("APP-ORDER-01")
    expect(nextRow.deployUnitName).toBe("订单核心服务")
    // Input displays only code, never Chinese name
    expect(nextRow.deployUnitSearch).toBe("APP-ORDER-01")
    // Cached search results stay available so user can re-select another unit directly
    expect(nextRow.deployUnits).toEqual([unitA, unitB])
    expect(nextRow.deployUnitPopoverOpen).toBe(false)
    expect(nextRow.pipeline).toBe("")
    expect(nextRow.baseLabel).toBe("")
    expect(nextRow.targetLabel).toBe("")

    // Re-selecting the same unit does not wipe downstream selections
    const rowWithPipeline = {
      ...nextRow,
      pipeline: "pipe-1",
      baseLabel: "L1",
      targetLabel: "L2",
      deployUnitPopoverOpen: true
    }
    const sameSelect = applyDeployUnitSelection(rowWithPipeline, unitA)
    expect(sameSelect.changed).toBe(false)
    expect(sameSelect.nextRow.pipeline).toBe("pipe-1")
    expect(sameSelect.nextRow.baseLabel).toBe("L1")
    expect(sameSelect.nextRow.targetLabel).toBe("L2")
    expect(sameSelect.nextRow.deployUnitPopoverOpen).toBe(false)

    // Switching directly to unitB from cached list updates code and resets downstream fields
    const switched = applyDeployUnitSelection(rowWithPipeline, unitB)
    expect(switched.changed).toBe(true)
    expect(switched.nextRow.deployUnit).toBe("APP-PAY-02")
    expect(switched.nextRow.deployUnitSearch).toBe("APP-PAY-02")
    expect(switched.nextRow.deployUnits).toEqual([unitA, unitB])
    expect(switched.nextRow.pipeline).toBe("")
  })

  it("clears selected deployUnit and downstream fields cleanly when editing input text", () => {
    const selected = {
      ...createEmptyDeployUnitRow("row-1"),
      deployUnit: "APP-ORDER-01",
      deployUnitName: "订单核心服务",
      deployUnitSearch: "APP-ORDER-01",
      deployUnits: [unitA, unitB],
      pipeline: "pipe-1",
      baseLabel: "L1",
      targetLabel: "L2"
    }

    const { nextRow, clearedSelection } = applyDeployUnitInputChange(selected, "APP-ORDER-")
    expect(clearedSelection).toBe(true)
    expect(nextRow.deployUnit).toBe("")
    expect(nextRow.deployUnitName).toBe("")
    expect(nextRow.deployUnitSearch).toBe("APP-ORDER-")
    expect(nextRow.pipeline).toBe("")
    expect(nextRow.baseLabel).toBe("")
    expect(nextRow.targetLabel).toBe("")
  })

  it("validates fields in exact order with clear target message and field metadata", () => {
    const emptyRow = createEmptyDeployUnitRow("row-1")
    expect(validateKnowledgeDialogForm([emptyRow], ["kb-1", "kb-2"], "")).toEqual({
      kind: "target",
      message: "请选择要沉淀的公共系统约束"
    })

    expect(validateKnowledgeDialogForm([emptyRow], ["kb-1"], "")).toEqual({
      kind: "row",
      rowId: "row-1",
      field: "deployUnit",
      message: "第1行：请选择发布单元"
    })

    const readyRow = {
      ...emptyRow,
      deployUnit: "APP-ORDER-01",
      pipeline: "pipe-1",
      baseLabel: "L1",
      targetLabel: "L2"
    }
    expect(validateKnowledgeDialogForm([readyRow], ["kb-1"], "")).toBeNull()
  })

  it("preserves exact generated content format with full unmasked token", () => {
    const row = {
      ...createEmptyDeployUnitRow("row-1"),
      deployUnit: "APP-ORDER-01",
      pipeline: "pipe-1",
      baseLabel: "L1",
      targetLabel: "L2"
    }

    expect(generateKnowledgeDialogContent(" BOTTEST ", " sdsds3fscsdf ", [row])).toBe(
      `帮我同步知识库，参数如下：
- 项目编号：BOTTEST
- 精益平台token：sdsds3fscsdf
- labelList[0]：
- 流水线编号：pipe-1
- 发布单元编码：APP-ORDER-01
- 基础label：L1
- 目标label：L2`
    )
  })

  it("tracks dirty state for accidental-close protection", () => {
    const emptyRow = createEmptyDeployUnitRow("row-1")
    expect(isKnowledgeDialogDirty([emptyRow], "")).toBe(false)
    expect(isKnowledgeDialogDirty([emptyRow], "kb-1")).toBe(true)
    expect(isKnowledgeDialogDirty([{ ...emptyRow, deployUnitSearch: "AB" }], "")).toBe(true)
    expect(isKnowledgeDialogDirty([emptyRow, createEmptyDeployUnitRow("row-2")], "")).toBe(true)
  })
})
