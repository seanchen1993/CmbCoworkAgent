import {
  createRequirementSpaceMockImage,
  REQUIREMENT_SPACE_MOCK_COMPONENT,
  REQUIREMENT_SPACE_MOCK_DESCRIPTION,
  REQUIREMENT_SPACE_MOCK_DETAIL,
  REQUIREMENT_SPACE_MOCK_DOCUMENT,
  REQUIREMENT_SPACE_MOCK_ENABLED,
  REQUIREMENT_SPACE_MOCK_KANBAN_TREE,
  REQUIREMENT_SPACE_MOCK_NAMESPACE_TREE,
  REQUIREMENT_SPACE_MOCK_ITEMS,
  getRequirementSpaceMockItem
} from "./leanstar-requirements.mock"

const LEANSTAR_GATEWAY_URL = import.meta.env.VITE_LEANSTAR_REVIEW_GATEWAY_URL?.trim() || ""

export type ProductRequirement = {
  id?: string | number
  code: string
  title: string
  status?: string
  priority?: string
  owner?: string | { id?: string; name?: string }
  ownerSapId?: string
  ownerName?: string
  createTime?: string
  updateTime?: string
  updatedAt?: string
  functionList?: ProductRequirementFunction[]
  functionRequirements?: ProductRequirementFunction[]
}

export type ProductRequirementFunction = {
  id?: string
  code: string
  title: string
  status?: string
  priority?: string
}

export type ImplementationDetail = {
  id?: string
  frCode?: string
  subFrCode?: string
  title: string
  implementDevopsOrgId?: string
  frStatus?: string
  subFrStatus?: string
  projectCode?: string
  frOwner?: string
  priority?: string
}

// /detail 接口返回的“需求整体详情”。规格未列举具体字段，仅给出用途，故以宽松索引签名承载。
export type RequirementDetail = {
  code?: string
  title?: string
  description?: string
  creatorId?: string | null
  creatorName?: string | null
  ownerId?: string | null
  ownerName?: string | null
  participants?: Array<{
    userId?: string | null
    userName?: string | null
    enterpriseId?: string | null
    relatedCode?: string | null
    relatedType?: string | null
    participantType?: string | null
    openId?: string | null
    employeeId?: string | null
  }>
  implementDevopsOrgs?: Array<{
    implementDevopsOrgId?: string | null
    implementDevopsOrgName?: string | null
    implementParentOrgName?: string | null
    pathName?: string | null
  }>
  [key: string]: unknown
}

export type RequirementDocumentContent = {
  code?: string
  title?: string
  type?: string
  requirementVersion?: string | null
  digitalProductId?: string
  digitalProductName?: string
  documentTextContent?: string
  zhaohuDocId?: string | null
  prType?: string
  frType?: string | null
  richComponents?: RichComponent[]
}

export type RichComponent = {
  id: string
  resourceName: string
  resourceVersion?: string | null
  type?: string
}

// 实施功能（subFr）的唯一标识，优先 subFrCode，回退 frCode。
export function getDetailCode(detail?: ImplementationDetail): string {
  return detail?.subFrCode || detail?.frCode || detail?.id || ""
}

export type NamespaceTreeNode = {
  devopsOrgId: string
  originOrgId?: string
  pathName: string
  pathId: string
  orgLevel?: string
  isOrgLeaf?: boolean
  namespaceId?: string
  namespaceEnabled?: boolean
  namespaceType?: string
  memberType?: string
  roleCode?: string
  selected?: boolean
  expandable?: boolean
  accessible?: boolean
  inaccessibleReason?: string
  children?: NamespaceTreeNode[]
}

export type KanbanTroopNode = {
  name: string
  pathName: string
  deptCode: string
  subOrganizationWithSpaces?: KanbanTroopNode[]
}

type PageResponse<T> = {
  content?: T[]
  total?: number
  totalElements?: number
}

type ApiPageResponse<T> = PageResponse<T> & {
  body?: PageResponse<T>
}

type ApiDetailResponse = {
  returnCode?: string
  errorMsg?: string
  body?: RequirementDetail | null
}

type ApiDocumentContentResponse = {
  returnCode?: string
  errorMsg?: string | null
  body?: RequirementDocumentContent | null
}

type DeliveryRequirementsResponse = {
  returnCode?: string
  errorMsg?: string | null
  body?: PageResponse<ProductRequirement>
}

type MultimodalComponentResponse = {
  returnCode?: string
  errorMsg?: string | null
  body?: Array<{ componentId: string; parsedSuccess?: boolean; parsedText?: string }>
}

type NamespaceTreeResponse = {
  namespaceTreeList?: NamespaceTreeNode[]
}

type KanbanTroopsResponse = { kanbanUserOrgList?: KanbanTroopNode[] }

const DELIVERY_PLANNING_BASE_URL =
  import.meta.env.VITE_DELIVERY_PLANNING_BASE_URL?.trim().replace(/\/$/, "") || ""
const KANBAN_TROOPS_PATH =
  "/delivery-planning/leanstar-api/kanban/kanban/troops/hierarchic/v2?type=KANBAN"
const KANBAN_TROOPS_CACHE_PREFIX = "leanstar:kanban-troops:v1:"

const NAMESPACE_TREE_CACHE_PREFIX = "leanstar:namespace-tree:v1:"

function namespaceTreeCacheKey(userId: string): string {
  return `${NAMESPACE_TREE_CACHE_PREFIX}${userId}`
}

function readNamespaceTreeCache(userId: string): NamespaceTreeResponse | null {
  if (!userId || typeof window === "undefined") return null
  try {
    const cached = window.localStorage.getItem(namespaceTreeCacheKey(userId))
    if (!cached) return null
    const parsed: unknown = JSON.parse(cached)
    return parsed &&
      typeof parsed === "object" &&
      "namespaceTreeList" in parsed &&
      Array.isArray(parsed.namespaceTreeList)
      ? (parsed as NamespaceTreeResponse)
      : null
  } catch {
    return null
  }
}

function writeNamespaceTreeCache(userId: string, tree: NamespaceTreeResponse): void {
  if (!userId || typeof window === "undefined" || !Array.isArray(tree.namespaceTreeList)) return
  try {
    window.localStorage.setItem(namespaceTreeCacheKey(userId), JSON.stringify(tree))
  } catch {
    // Storage may be unavailable or full; the network response remains usable.
  }
}

function leanstarApiError(code: string, message?: string | null): Error & { code: string } {
  return Object.assign(new Error(message || `Leanstar 请求失败：${code}`), { code })
}

async function getToken(): Promise<string> {
  const userInfo = await window.api.models.getUserInfo()
  const token = userInfo?.ystIdToken?.trim()
  if (!token) throw new Error("请先登录一事通")
  return token
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await getToken()
  if (!LEANSTAR_GATEWAY_URL && !path.startsWith("https://"))
    throw new Error("未配置 Leanstar 网关地址")
  const response = await fetch(
    path.startsWith("https://") ? path : `${LEANSTAR_GATEWAY_URL}${path}`,
    {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(init.headers || {})
      }
    }
  )

  if (!response.ok) {
    const message = await response.text().catch(() => "")
    throw new Error(`Leanstar 请求失败（${response.status}）：${message || response.statusText}`)
  }
  return (await response.json()) as T
}

async function requestFile(path: string, body: unknown): Promise<Blob> {
  const token = await getToken()
  if (!LEANSTAR_GATEWAY_URL) throw new Error("未配置 Leanstar 网关地址")
  const response = await fetch(`${LEANSTAR_GATEWAY_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(body)
  })
  if (!response.ok) throw new Error(`下载富文本资源失败（${response.status}）`)
  const contentType = response.headers.get("content-type") || ""
  if (contentType.includes("application/json")) {
    const result = (await response.json()) as { returnCode?: string; errorMsg?: string }
    throw leanstarApiError(result.returnCode || "UNKNOWN", result.errorMsg || "下载富文本资源失败")
  }
  return response.blob()
}

export const leanstarRequirementsApi = {
  getKanbanTroops(userId = ""): Promise<KanbanTroopsResponse> {
    if (REQUIREMENT_SPACE_MOCK_ENABLED) {
      return Promise.resolve({ kanbanUserOrgList: REQUIREMENT_SPACE_MOCK_KANBAN_TREE })
    }
    if (!DELIVERY_PLANNING_BASE_URL) return Promise.reject(new Error("未配置交付规划服务地址"))
    if (userId && typeof window !== "undefined") {
      try {
        const cached = window.localStorage.getItem(`${KANBAN_TROOPS_CACHE_PREFIX}${userId}`)
        if (cached) {
          const parsed = JSON.parse(cached) as KanbanTroopsResponse
          if (Array.isArray(parsed?.kanbanUserOrgList)) return Promise.resolve(parsed)
        }
      } catch {
        // Invalid or unavailable storage does not prevent loading the organizations.
      }
    }
    return request<KanbanTroopsResponse>(`${DELIVERY_PLANNING_BASE_URL}${KANBAN_TROOPS_PATH}`).then(
      (result) => {
        if (!Array.isArray(result.kanbanUserOrgList)) {
          throw new Error("组织列表返回数据无效")
        }
        if (userId && typeof window !== "undefined") {
          try {
            window.localStorage.setItem(
              `${KANBAN_TROOPS_CACHE_PREFIX}${userId}`,
              JSON.stringify(result)
            )
          } catch {
            // Storage may be unavailable or full.
          }
        }
        return result
      }
    )
  },
  listProductRequirements(
    domainId: string,
    domainType: string
  ): Promise<PageResponse<ProductRequirement>> {
    return request<ApiPageResponse<ProductRequirement>>(
      "/api/requirement/product-requirements/page",
      {
        method: "POST",
        body: JSON.stringify({
          pageIndex: 1,
          pageSize: 15,
          domain: { id: domainId, type: domainType }
        })
      }
    ).then((result) => result.body ?? result)
  },

  listDeliveryRequirements(
    implementGroupDevopsOrgId: string,
    page = 1,
    size = 15,
    keywords = "",
    productRequirementStatus: string[] = []
  ): Promise<PageResponse<ProductRequirement>> {
    if (REQUIREMENT_SPACE_MOCK_ENABLED && implementGroupDevopsOrgId.startsWith("mock-org-")) {
      const groupIndex = Number(implementGroupDevopsOrgId.slice("mock-org-".length)) - 1
      const items = REQUIREMENT_SPACE_MOCK_ITEMS.filter((_, index) => index % 8 === groupIndex)
        .filter(
          (item) =>
            !productRequirementStatus.length || productRequirementStatus.includes(item.status ?? "")
        )
        .filter((item) => {
          const ownerId = typeof item.owner === "string" ? item.owner : (item.owner?.id ?? "")
          return `${item.code} ${item.title} ${item.ownerName ?? ""} ${item.ownerSapId ?? ""} ${ownerId}`
            .toLocaleLowerCase()
            .includes(keywords.trim().toLocaleLowerCase())
        })
      return Promise.resolve({
        content: items.slice((page - 1) * size, page * size),
        total: items.length
      })
    }
    return request<DeliveryRequirementsResponse>("/api/delivery/requirements", {
      method: "POST",
      body: JSON.stringify({
        implementGroupDevopsOrgId,
        category: "BY_REQUIREMENT",
        keywords,
        productRequirementStatus,
        page,
        size
      })
    }).then((result) => {
      if (result.returnCode && result.returnCode !== "SUC0000") {
        throw leanstarApiError(result.returnCode, result.errorMsg || "查询需求列表失败")
      }
      const resultPage = result.body ?? { content: [], total: 0 }
      const total = resultPage.totalElements ?? resultPage.total ?? 0
      return {
        ...resultPage,
        content: resultPage.content ?? [],
        total
      }
    })
  },

  getImplementationDetail(code: string): Promise<{ subFrs?: ImplementationDetail[] }> {
    if (REQUIREMENT_SPACE_MOCK_ENABLED && getRequirementSpaceMockItem(code)) {
      return Promise.resolve({ subFrs: [] })
    }
    return request<{ subFrs?: ImplementationDetail[] }>(
      `/api/requirement/product-requirements/${encodeURIComponent(code)}/impl-detail`,
      { method: "GET" }
    )
  },

  // 第三步：需求整体详情
  getRequirementDetail(code: string): Promise<RequirementDetail | null> {
    const mockItem = REQUIREMENT_SPACE_MOCK_ENABLED ? getRequirementSpaceMockItem(code) : undefined
    if (mockItem) {
      return Promise.resolve({ ...REQUIREMENT_SPACE_MOCK_DETAIL, code, title: mockItem.title })
    }
    return request<RequirementDetail | ApiDetailResponse>(
      `/api/requirement/product-requirements/${encodeURIComponent(code)}/detail`,
      { method: "GET" }
    ).then((result) => {
      if (result && typeof result === "object" && "returnCode" in result) {
        const response = result as ApiDetailResponse
        if (response.returnCode && response.returnCode !== "SUC0000") {
          throw leanstarApiError(response.returnCode, response.errorMsg)
        }
        return response.body ?? null
      }
      return result as RequirementDetail
    })
  },

  getRequirementDocumentContent(code: string): Promise<RequirementDocumentContent | null> {
    const mockItem = REQUIREMENT_SPACE_MOCK_ENABLED ? getRequirementSpaceMockItem(code) : undefined
    if (mockItem) {
      return Promise.resolve({ ...REQUIREMENT_SPACE_MOCK_DOCUMENT, code, title: mockItem.title })
    }
    return request<ApiDocumentContentResponse>(
      `/api/requirement/document-content/${encodeURIComponent(code)}`,
      { method: "GET" }
    ).then((result) => {
      if (result.returnCode && result.returnCode !== "SUC0000") {
        throw leanstarApiError(result.returnCode, result.errorMsg)
      }
      return result.body ?? null
    })
  },

  downloadRichComponent(component: RichComponent, requirementCode: string): Promise<Blob> {
    if (
      REQUIREMENT_SPACE_MOCK_ENABLED &&
      Boolean(getRequirementSpaceMockItem(requirementCode)) &&
      component.id === REQUIREMENT_SPACE_MOCK_COMPONENT.id
    ) {
      return Promise.resolve(createRequirementSpaceMockImage())
    }
    return requestFile("/api/requirement/download-zhaohu-doc-component", {
      componentId: component.id,
      resourceName: component.resourceName,
      requirementCode
    })
  },

  getMultimodalComponentDescriptions(components: RichComponent[]): Promise<Map<string, string>> {
    if (
      REQUIREMENT_SPACE_MOCK_ENABLED &&
      components.some((component) => component.id === REQUIREMENT_SPACE_MOCK_COMPONENT.id)
    ) {
      return Promise.resolve(
        new Map([[REQUIREMENT_SPACE_MOCK_COMPONENT.id, REQUIREMENT_SPACE_MOCK_DESCRIPTION]])
      )
    }
    const typeMap: Record<string, string> = {
      IMAGE: "IMAGE",
      MIND: "MIND",
      MIND_MAP: "MIND",
      思维导图: "MIND",
      FLOW_CHART: "FLOW_CHART",
      FLOWCHART: "FLOW_CHART",
      流程图: "FLOW_CHART",
      图片: "IMAGE"
    }
    const supported = components
      .map((component) => ({
        componentId: component.id,
        componentType: typeMap[(component.type || "").toUpperCase()],
        version: component.resourceVersion || undefined
      }))
      .filter((component) => Boolean(component.componentType))
    if (!supported.length) return Promise.resolve(new Map())
    return request<MultimodalComponentResponse>(
      "/api/requirement/document-content/multimodal-component",
      { method: "POST", body: JSON.stringify({ components: supported }) }
    ).then((result) => {
      if (result.returnCode && result.returnCode !== "SUC0000") {
        throw leanstarApiError(result.returnCode, result.errorMsg)
      }
      return new Map(
        (result.body ?? [])
          .filter((item) => item.parsedSuccess && item.parsedText)
          .map((item) => [item.componentId, item.parsedText || ""])
      )
    })
  },

  getNamespaceTree(userId = ""): Promise<NamespaceTreeResponse> {
    const cached = readNamespaceTreeCache(userId)
    const treePromise = cached
      ? Promise.resolve(cached)
      : request<NamespaceTreeResponse>("/api/leanstar/namespaces/tree", { method: "GET" }).then(
          (result) => {
            writeNamespaceTreeCache(userId, result)
            return result
          }
        )
    return treePromise
      .then((result) => ({
        ...result,
        namespaceTreeList: REQUIREMENT_SPACE_MOCK_ENABLED
          ? [...(result.namespaceTreeList ?? []), ...REQUIREMENT_SPACE_MOCK_NAMESPACE_TREE]
          : result.namespaceTreeList
      }))
      .catch((error: unknown) => {
        if (REQUIREMENT_SPACE_MOCK_ENABLED) {
          return { namespaceTreeList: REQUIREMENT_SPACE_MOCK_NAMESPACE_TREE }
        }
        throw error
      })
  },

  clearNamespaceTreeCache(userId: string): void {
    if (!userId || typeof window === "undefined") return
    try {
      window.localStorage.removeItem(namespaceTreeCacheKey(userId))
    } catch {
      // Storage may be unavailable.
    }
  }
}

export type RequirementDomain = {
  id: string
  type: "DIGITAL_PRODUCT" | "IT_GROUP" | "TROOP"
  name: string
}
export type RequirementDomainSelection = {
  domain: RequirementDomain
  epicRequirementCode?: string
  epicRequirementTitle?: string
}

export async function listRequirementDigitalProducts(): Promise<RequirementDomain[]> {
  if (import.meta.env.DEV)
    return [
      { id: "DP202212210012", type: "DIGITAL_PRODUCT", name: "市场W+" },
      { id: "DP202212210013", type: "DIGITAL_PRODUCT", name: "客户服务平台" },
      { id: "DP202212210014", type: "DIGITAL_PRODUCT", name: "数字运营平台" }
    ]
  const result = await request<{
    returnCode?: string
    errorMsg?: string
    body?: { content?: Array<{ id: string; name: string }> }
  }>("/api/requirement/digital-products/person/page", {
    method: "POST",
    body: JSON.stringify({ pageIndex: 1, pageSize: 50 })
  })
  if (result.returnCode !== "SUC0000") throw new Error(result.errorMsg || "获取系统列表失败")
  return (result.body?.content ?? []).map(({ id, name }) => ({ id, name, type: "DIGITAL_PRODUCT" }))
}

async function loadRequirementItGroups(): Promise<{
  groups: RequirementDomain[]
  current?: RequirementDomain
}> {
  const userInfo = await window.api.models.getUserInfo()
  if (import.meta.env.DEV) {
    const groups: RequirementDomain[] = [
      { id: "mock-namespace-001", type: "IT_GROUP", name: "示例开发组" },
      { id: "mock-namespace-002", type: "IT_GROUP", name: "示例测试组" }
    ]
    return { groups, current: groups[userInfo?.originOrgId === "mock-org-002" ? 1 : 0] }
  }
  const tree = await leanstarRequirementsApi.getNamespaceTree(
    userInfo?.sapId?.trim() || userInfo?.ystId?.trim() || ""
  )
  const groups: RequirementDomain[] = []
  let current: RequirementDomain | undefined
  const visit = (nodes: NamespaceTreeNode[]): void => {
    for (const node of nodes) {
      if (node.namespaceType === "IT_GROUP" && node.namespaceId && node.accessible !== false) {
        const group: RequirementDomain = {
          id: node.namespaceId,
          type: "IT_GROUP",
          name: node.pathName
        }
        groups.push(group)
        if (userInfo?.originOrgId?.trim() && node.originOrgId === userInfo.originOrgId.trim())
          current = group
      }
      visit(node.children ?? [])
    }
  }
  visit(tree.namespaceTreeList ?? [])
  return { groups, current }
}

export async function listRequirementItGroups(): Promise<RequirementDomain[]> {
  const { groups, current } = await loadRequirementItGroups()
  return current ? [current, ...groups.filter((group) => group.id !== current.id)] : groups
}

export async function getCurrentRequirementItGroup(): Promise<RequirementDomain> {
  const { current } = await loadRequirementItGroups()
  if (!current) throw new Error("当前用户机构没有对应的技改组")
  return current
}

export async function listRequirement2gTroops(): Promise<RequirementDomain[]> {
  if (import.meta.env.DEV)
    return [
      { id: "100024", type: "TROOP", name: "示例技术团队" },
      { id: "100025", type: "TROOP", name: "示例研发团队" }
    ]
  const result = await request<{
    returnCode?: string
    errorMsg?: string
    body?: Array<{ troopId: string; name: string }>
  }>("https://leanstar-ai-gateway.paasuat.cmbchina.cn/api/requirement-2g/spaces")
  if (result.returnCode !== "SUC0000") throw new Error(result.errorMsg || "获取机构失败")
  return (result.body ?? [])
    .filter((item) => item.troopId)
    .map((item) => ({ id: item.troopId, type: "TROOP", name: item.name || item.troopId }))
}

export async function listRequirement2gEpics(
  troopId: string
): Promise<Array<{ code: string; title: string }>> {
  if (import.meta.env.DEV)
    return [{ code: `IT${troopId}-E27`, title: "团体金融工作台2026云转型应用优化" }]
  const result = await request<{ result?: Array<{ key: string; title: string }> }>(
    "https://leanstar-ai-gateway.paasuat.cmbchina.cn/api/requirement-2g/requirement-planing/epics-in-paging-by-conditions?pageNum=1&pageSize=200",
    {
      method: "POST",
      body: JSON.stringify({
        troopId,
        condition: {
          epicStatus: ["CREATED", "CHECKING", "CHECKED_SUCCESS", "CHECKED_FAILURE", "IN_OPERATION"]
        }
      })
    }
  )
  return (result.result ?? []).map((item) => ({ code: item.key, title: item.title }))
}

export async function listRequirementEpics(
  domain: RequirementDomain
): Promise<Array<{ code: string; title: string }>> {
  if (import.meta.env.DEV) {
    const mock: Record<string, Array<{ code: string; title: string }>> = {
      DP202212210012: [{ code: "E2604-0058", title: "市场W+优化2026" }],
      DP202212210013: [{ code: "E2604-0059", title: "客户服务体验提升" }],
      DP202212210014: [{ code: "E2604-0060", title: "数字运营能力升级" }],
      "mock-namespace-001": [{ code: "IT2604-001", title: "示例开发组技改专题" }],
      "mock-namespace-002": [{ code: "IT2604-002", title: "示例测试组技改专题" }]
    }
    return mock[domain.id] ?? []
  }
  const result = await request<{
    returnCode?: string
    errorMsg?: string
    body?: { content?: Array<{ code: string; title: string }> }
  }>("/api/requirement/epic-requirements/page", {
    method: "POST",
    body: JSON.stringify({
      pageIndex: 1,
      pageSize: 50,
      domain: { id: domain.id, type: domain.type }
    })
  })
  if (result.returnCode !== "SUC0000") throw new Error(result.errorMsg || "获取专题列表失败")
  return result.body?.content ?? []
}
