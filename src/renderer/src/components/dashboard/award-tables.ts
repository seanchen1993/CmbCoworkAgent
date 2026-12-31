import type {
  AwardActivity,
  AwardAsset,
  AwardCode,
  AwardEfficiency,
  AwardKnowledge,
  AwardOrganization,
  AwardRange,
  AwardReport
} from "../../../../shared/dashboard-awards"
import type { DashboardExcelCell, DashboardExcelSheet } from "../../../../shared/dashboard-excel"
import { formatProjectDate } from "../../../../shared/project-metric-calendar"

export type AwardView = "skill" | "plugin" | "person" | "room" | "group"
export interface AwardSort {
  column: string
  desc: boolean
}
export type AwardSorts = Partial<Record<AwardView, AwardSort>>
type Value = string | number | null
type Row = Record<string, Value>
export type AwardDisplay = Omit<AwardReport, "teams" | "skills" | "plugins"> & {
  skills: AssetRow[]
  plugins: AssetRow[]
  teams: (AwardOrganization & { contributed: number; coverage: number })[]
}
export type AssetRow = AwardAsset & { title: string; author: string; organization: string }
export interface AwardTable {
  name: string
  header: string[]
  rows: Row[]
  sort: AwardSort
}
const rates = new Set([
  "Commit 采纳率（总量）",
  "Push 采纳率（总量）",
  "Commit 采纳率（提交）",
  "Push 采纳率（提交）"
])
const collator = new Intl.Collator("zh-CN", { numeric: true })
function code(c: AwardCode | null) {
  return {
    "AI 生成行数": c?.generatedLines ?? null,
    "Commit 采纳行数": c?.adoptedLines ?? null,
    "Push 入库行数": c?.pushedAdoptedLines ?? null,
    "Commit 采纳率（总量）": c?.inclusiveAdoptionRate ?? null,
    "Push 采纳率（总量）": c?.inclusivePushedAdoptionRate ?? null,
    "Commit 采纳率（提交）": c?.measuredAdoptionRate ?? null,
    "Push 采纳率（提交）": c?.pushedAdoptionRate ?? null,
    全部有效生成行数: c?.inclusiveEffectiveGeneratedLines ?? null,
    已测量有效生成行数: c?.effectiveGeneratedLines ?? null,
    "已 Push 有效生成行数": c?.pushedEffectiveGeneratedLines ?? null
  }
}
function knowledge(k: AwardKnowledge | null) {
  return {
    "知识沉淀总数（累计）": k?.totalNum ?? null,
    "知识沉淀数（近一个月）": k?.recentNum ?? null,
    "更新活跃知识数（近一个月）": k?.updateActiveNum ?? null,
    "阅读活跃知识数（近一个月）": k?.readActiveNum ?? null
  }
}
function activity(a: AwardActivity) {
  return {
    插件种类数: a.plugins,
    插件主对话轮次: a.pluginCalls,
    新建项目数: a.created,
    使用项目数: a.projects,
    涉及特性数: a.features,
    非项目主对话轮次: a.chatTurns,
    对话模式关联项目数: a.chatProjects
  }
}
function efficiency(e: AwardEfficiency, prefix = "") {
  return {
    [prefix + "精益项目数"]: e.samples,
    [prefix + "功能点"]: e.points,
    [prefix + "缺陷数"]: e.bugs,
    [prefix + "平均缺陷密度"]: e.density,
    [prefix + "平均发起 ST 耗时（工作日）"]: e.stDays,
    [prefix + "ST 有效项目数"]: e.stSamples
  }
}

function compare(a: Value, b: Value, desc: boolean) {
  const missingA = a == null || a === "",
    missingB = b == null || b === ""
  if (missingA || missingB) return Number(missingA) - Number(missingB)
  return (
    (desc ? -1 : 1) *
    (typeof a === "number" && typeof b === "number"
      ? a - b
      : collator.compare(String(a), String(b)))
  )
}
function table<T>(
  name: string,
  items: T[],
  row: (r: T) => Row,
  header: string[],
  primary: string,
  sort?: AwardSort
): AwardTable {
  const order = sort && header.includes(sort.column) ? sort : { column: primary, desc: true }
  const rows = items.map(row)
  rows.sort(
    (a, b) =>
      compare(a[order.column], b[order.column], order.desc) ||
      compare(a[header[0]], b[header[0]], false) ||
      compare(a[header[1]], b[header[1]], false)
  )
  return { name, header, rows, sort: order }
}
export function buildAwardTables(report: AwardDisplay, sorts: AwardSorts) {
  const teams = (group: boolean) => {
    const columns = (r?: AwardDisplay["teams"][number]) => ({
      室: r?.shi ?? "",
      ...(group ? { 组: r?.group ?? "" } : {}),
      使用人数: r?.userCount ?? 0,
      使用次数: r?.usageCount ?? 0,
      人均使用次数: r?.userCount ? r.perCapitaUsage : null,
      超过人均人数: r?.aboveAvgUserCount ?? 0,
      贡献技能数: r?.contributed ?? 0,
      技能覆盖室数: r?.coverage ?? 0,
      "Skill 使用人数": r?.activity.skillUsers ?? 0,
      "Skill 种类数": r?.distinctSkillsUsed ?? 0,
      "Skill 使用次数": r?.skillUsageCount ?? 0,
      插件使用人数: r?.activity.pluginUsers ?? 0,
      ...activity(r?.activity ?? emptyActivity),
      ...knowledge(r?.knowledge ?? null),
      ...code(r?.codeStats ?? null),
      ...efficiency(r?.smart ?? emptyEfficiency, "智能化·"),
      ...efficiency(r?.regular ?? emptyEfficiency, "常规·")
    })
    return table(
      group ? "标杆团队奖-组" : "标杆团队奖-室",
      report.teams.filter((r) => Boolean(r.group) === group),
      columns,
      Object.keys(columns()),
      "使用次数",
      sorts[group ? "group" : "room"]
    )
  }
  const assets = (plugin: boolean) => {
    const columns = (r?: AssetRow) => ({
      [plugin ? "插件" : "技能"]: r?.title ?? "",
      构建者: r?.author ?? "",
      "所属室 / 组": r?.organization ?? "",
      使用人数: r?.userCount ?? 0,
      跨室数: r?.crossOrgCount ?? 0,
      "是否跨≥2室": (r?.crossOrgCount ?? 0) >= 2 ? "是" : "否",
      [plugin ? "主对话轮次" : "调用数"]: r?.callCount ?? 0,
      ...(plugin ? { 新建项目数: r?.created ?? 0 } : {}),
      涉及项目数: r?.projects ?? 0,
      涉及特性数: r?.features ?? 0,
      ...code(r?.codeStats ?? null)
    })
    return table(
      plugin ? "技能贡献奖-Plugin" : "技能贡献奖-Skill",
      plugin ? report.plugins : report.skills,
      columns,
      Object.keys(columns()),
      plugin ? "主对话轮次" : "Push 采纳率（提交）",
      sorts[plugin ? "plugin" : "skill"]
    )
  }
  const person = (p?: AwardDisplay["people"][number]) => ({
    用户: p?.userName ?? "",
    员工号: p?.sapId ?? "",
    室: p?.upperOrgLv1 ?? "",
    组: p?.upperOrgLv0 ?? "",
    调用数: p?.callCount ?? 0,
    "Skill 种类数": p?.skillCount ?? 0,
    "Skill 使用次数": p?.skillUsageCount ?? 0,
    ...activity(p?.activity ?? emptyActivity),
    "Bot 对话轮次": p?.bot?.chatRuns ?? null,
    绑定招乎群聊数: p?.bot?.zhaohuGroupBindings ?? null,
    交办任务数: p?.bot?.assignedWorks ?? null,
    工具调用: p?.toolCallCount ?? 0,
    会话数: p?.threadCount ?? 0,
    ...code(p?.codeStats ?? null),
    ...efficiency(p?.efficiency ?? emptyEfficiency),
    ...knowledge(p?.knowledge ?? null)
  })
  return {
    skill: assets(false),
    plugin: assets(true),
    person: table(
      "技能应用奖",
      report.people,
      person,
      Object.keys(person()),
      "调用数",
      sorts.person
    ),
    room: teams(false),
    group: teams(true)
  }
}
const emptyEfficiency: AwardEfficiency = {
  samples: 0,
  points: null,
  bugs: null,
  density: null,
  stDays: null,
  stSamples: 0
}
const emptyActivity: AwardActivity = {
  created: 0,
  projects: 0,
  features: 0,
  plugins: 0,
  pluginCalls: 0,
  pluginUsers: 0,
  skillUsers: 0,
  chatProjects: 0,
  chatTurns: 0
}
export function formatAwardValue(column: string, value: Value) {
  if (value == null || value === "") return "—"
  if (typeof value === "string") return value
  if (rates.has(column)) return (value * 100).toFixed(2) + "%"
  return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 })
}
function excelCell(column: string, value: Value): DashboardExcelCell {
  if (value == null || value === "") return undefined
  if (typeof value === "number" && rates.has(column)) return { value, numberFormat: "0.00%" }
  return value
}
export function awardSheets(
  report: AwardDisplay,
  tables: ReturnType<typeof buildAwardTables>,
  range: AwardRange,
  rooms: string[]
): DashboardExcelSheet[] {
  const result: DashboardExcelSheet[] = Object.values(tables).map(({ header, rows, name }) => ({
    name,
    header,
    autoFilter: true,
    rows: rows.map((r) => header.map((h) => excelCell(h, r[h])))
  }))
  const columns = Object.keys(code(null))
  result.push(
    {
      name: "项目明细",
      autoFilter: true,
      header: [
        "DevClaw 项目 ID",
        "项目名称",
        "插件",
        "创建人",
        "创建人工号",
        "室",
        "组",
        "创建时间（北京时间）",
        "本期新建",
        "精益项目编号",
        "本期有执行",
        "涉及特性数",
        "主对话轮次",
        ...columns
      ],
      rows: report.projects.map((p) => {
        const metrics: Row = code(p.codeStats)
        return [
          p.id,
          p.name,
          p.plugin,
          p.creator,
          p.creatorId,
          p.room,
          p.group,
          Number.isFinite(Date.parse(p.createdAt))
            ? formatProjectDate(Date.parse(p.createdAt))
            : undefined,
          Number.isFinite(Date.parse(p.createdAt)) ? (p.created ? "是" : "否") : undefined,
          p.prjCode,
          p.executed ? "是" : "否",
          p.features,
          p.turns,
          ...columns.map((c) => excelCell(c, metrics[c]))
        ]
      })
    },
    {
      name: "研发效能明细",
      autoFilter: true,
      header: [
        "精益项目编号",
        "项目名称",
        "实施室",
        "实施组",
        "项目类型",
        "关联的 App 创建人工号",
        "功能点",
        "缺陷数",
        "立项日期",
        "首次 ST 发起日期",
        "发起 ST 耗时（工作日）"
      ],
      rows: report.lean.map((p) => [
        p.prjCode,
        p.prjName,
        p.roomName,
        p.groupName,
        p.developmentMode === "devclaw" ? "智能化" : "常规",
        p.creatorIds.join("、"),
        p.notAdjustFuns ?? undefined,
        p.bugNum ?? undefined,
        p.createDate ?? undefined,
        p.firstStStartDate ?? undefined,
        p.testLeadDays ?? undefined
      ])
    },
    {
      name: "统计口径",
      header: ["统计项", "说明"],
      rows: [
        [
          "评奖周期（北京时间）",
          formatProjectDate(Date.parse(range.from)) +
            " 至 " +
            formatProjectDate(Date.parse(range.to))
        ],

        ["室范围", rooms.join("、") || "当前权限范围内全部室"],
        [
          "人员口径",
          "按员工号（sapId）统计。缺少有效员工号的活动保留在组织和项目汇总中，不计入个人排名和使用人数。"
        ],
        [
          "项目口径",
          "排除已标记的测试项目，含归档及未绑定精益的项目。创建按创建时间，使用按周期内有执行记录的项目 ID，特性按项目 ID 与特性标识去重。"
        ],
        [
          "项目明细",
          "列出本期新建、执行、产出代码或关联本期精益样本的项目。项目数请按对应条件统计。"
        ],
        [
          "Skill",
          "同名跨版本合并，使用按本轮记录，代码允许继承。多技能和插件可能共同归因，不跨行相加。"
        ],
        ["团队技能贡献", "按市场上传时间与作者组织归属，覆盖室数按本期使用过这些技能的室去重。"],
        ["插件", "项目模式中按插件名合并版本，使用人数与轮次按主动主对话计算。"],
        ["对话模式", "统计非项目主动主对话，关联项目按当前根会话绑定的项目编号去重。"],
        [
          "代码",
          "Commit、Push 分别按对应采纳行数计算。总量分母为全部有效生成行，提交分母分别为已测量、已 Push 有效生成行。"
        ],
        [
          "研发效能",
          "沿用开发完成日期口径，按精益项目编号去重，项目或普通对话有效绑定即智能化。个人按 App 创建人归属，团队按精益项目实施组织归属。"
        ],
        [
          "平均发起 ST 耗时",
          "立项至首次 ST 发起的平均工作日，仅计日期有效的项目。缺陷密度按有效样本每百功能点的缺陷数计算。"
        ],
        [
          "知识沉淀",
          "按外部接口的累计和近一个月指标展示，不随评奖周期变化。阅读活跃按知识条数统计。"
        ],
        ["缺失值", "空白表示无可用数据或不适用，0 表示有明确统计结果。"],
        ...report.warnings.map((w) => ["提示", w])
      ]
    }
  )
  return result
}
