import type {
  KanbanTroopNode,
  NamespaceTreeNode,
  ProductRequirement,
  RequirementDetail,
  RequirementDocumentContent,
  RichComponent
} from "./leanstar-requirements"

export const REQUIREMENT_SPACE_MOCK_ENABLED = import.meta.env.DEV
export const REQUIREMENT_SPACE_MOCK_CODE = "MOCK-SPACE-001"

type MockTroopInput = { name: string; deptCode: string; children?: MockTroopInput[] }

function mockTroop(
  { name, deptCode, children = [] }: MockTroopInput,
  parentPath = ""
): KanbanTroopNode {
  const pathName = parentPath ? `${parentPath}/${name}` : name
  return {
    name,
    pathName,
    deptCode,
    subOrganizationWithSpaces: children.map((child) => mockTroop(child, pathName))
  }
}

export const REQUIREMENT_SPACE_MOCK_KANBAN_TREE: KanbanTroopNode[] = [
  mockTroop({
    name: "示例机构",
    deptCode: "mock-root",
    children: [
      {
        name: "示例总行",
        deptCode: "mock-head-office",
        children: [
          {
            name: "示例部门",
            deptCode: "mock-department",
            children: [
              {
                name: "示例中心",
                deptCode: "mock-center",
                children: [
                  {
                    name: "甲团队",
                    deptCode: "mock-team-001",
                    children: [
                      {
                        name: "甲室",
                        deptCode: "mock-room-001",
                        children: [
                          { name: "甲一组", deptCode: "mock-org-001" },
                          { name: "甲二组", deptCode: "mock-org-002" },
                          { name: "甲三组", deptCode: "mock-org-003" },
                          { name: "甲四组", deptCode: "mock-org-004" }
                        ]
                      },
                      {
                        name: "乙室",
                        deptCode: "mock-room-002",
                        children: [
                          { name: "乙一组", deptCode: "mock-org-005" },
                          { name: "乙二组", deptCode: "mock-org-006" }
                        ]
                      }
                    ]
                  },
                  {
                    name: "乙团队",
                    deptCode: "mock-team-002",
                    children: [
                      {
                        name: "丙室",
                        deptCode: "mock-room-003",
                        children: [
                          { name: "丙一组", deptCode: "mock-org-007" },
                          { name: "丙二组", deptCode: "mock-org-008" }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }
    ]
  })
]

export const REQUIREMENT_SPACE_MOCK_NAMESPACE_TREE: NamespaceTreeNode[] = [
  {
    devopsOrgId: "mock-root",
    pathName: "示例组织",
    pathId: "mock-root",
    accessible: false,
    children: [
      {
        devopsOrgId: "mock-department",
        pathName: "示例组织/示例研发部",
        pathId: "mock-root/mock-department",
        orgLevel: "部门",
        accessible: false,
        children: [
          {
            devopsOrgId: "mock-org-001",
            originOrgId: "mock-org-001",
            pathName: "示例组织/示例研发部/示例开发组",
            pathId: "mock-root/mock-department/mock-org-001",
            orgLevel: "组",
            namespaceId: "mock-namespace-001",
            namespaceEnabled: true,
            namespaceType: "IT_GROUP",
            accessible: true,
            selected: true,
            isOrgLeaf: true,
            children: []
          },
          {
            devopsOrgId: "mock-org-002",
            originOrgId: "mock-org-002",
            pathName: "示例组织/示例研发部/示例测试组",
            pathId: "mock-root/mock-department/mock-org-002",
            orgLevel: "组",
            namespaceId: "mock-namespace-002",
            namespaceEnabled: true,
            namespaceType: "IT_GROUP",
            accessible: true,
            isOrgLeaf: true,
            children: []
          }
        ]
      }
    ]
  }
]

export const REQUIREMENT_SPACE_MOCK: ProductRequirement = {
  id: "mock-space-001",
  code: REQUIREMENT_SPACE_MOCK_CODE,
  epicCode: "MOCK-EPIC-001",
  digitalProduct: { name: "Mock 系统" },
  type: "TECH",
  title: "【Mock】需求空间3.0功能验证需求",
  status: "IN_ANALYSIS",
  priority: "P1",
  ownerSapId: "mock-owner-002",
  ownerName: "李四",
  createTime: "2026-11-12T10:30:00",
  functionRequirements: [
    { code: "MOCK-FR-001", title: "富文本附件预览" },
    { code: "MOCK-FR-002", title: "项目模式携带PRD文件" },
    { code: "MOCK-FR-003", title: "继续设计与重置" }
  ]
}

export const REQUIREMENT_SPACE_MOCK_STATUSES = [
  "CREATED",
  "IN_ANALYSIS",
  "TO_BE_SUPPLEMENTED",
  "TO_BE_REVIEWED",
  "IN_REVIEW",
  "REVIEWED",
  "TO_BE_CHECKED",
  "CHECKING",
  "CHECKED_FAILURE",
  "CHECKED_SUCCESS",
  "PROJECT_INITIATING",
  "PROJECT_REJECTED",
  "IN_OPERATION",
  "PARTIALLY_RELEASED",
  "RELEASED",
  "COMPLETED",
  "ARCHIVED",
  "ABANDONED",
  "UNKNOWN",
  "DEVELOPING",
  "CHECKING_SUCCESS"
] as const

export const REQUIREMENT_SPACE_MOCK_ITEMS: ProductRequirement[] =
  REQUIREMENT_SPACE_MOCK_STATUSES.map((status, index) => ({
    ...REQUIREMENT_SPACE_MOCK,
    id: `mock-space-${String(index + 1).padStart(3, "0")}`,
    code: `MOCK-SPACE-${String(index + 1).padStart(3, "0")}`,
    title: `【Mock】${status} 状态需求`,
    status
  }))

export function getRequirementSpaceMockItem(code: string): ProductRequirement | undefined {
  return REQUIREMENT_SPACE_MOCK_ITEMS.find((item) => item.code === code)
}

export const REQUIREMENT_SPACE_MOCK_COMPONENT: RichComponent = {
  id: "mockimage001",
  resourceName: "验证图片",
  resourceVersion: "1",
  type: "IMAGE"
}

export const REQUIREMENT_SPACE_MOCK_DETAIL: RequirementDetail = {
  code: REQUIREMENT_SPACE_MOCK_CODE,
  title: REQUIREMENT_SPACE_MOCK.title,
  description: "用于验证需求空间3.0详情页、设计入口和项目模式文件附件。",
  creatorId: "mock-creator-001",
  creatorName: "章三",
  ownerId: "mock-owner-002",
  ownerName: "李四",
  participants: [
    {
      userId: "mock-participant-003",
      userName: "王五",
      enterpriseId: "mock-enterprise-001",
      relatedCode: REQUIREMENT_SPACE_MOCK_CODE,
      relatedType: "PR",
      participantType: "GENERAL",
      openId: "mock-open-id-003",
      employeeId: "mock-participant-003"
    },
    {
      userId: "mock-participant-004",
      userName: "赵六",
      relatedCode: REQUIREMENT_SPACE_MOCK_CODE,
      relatedType: "PR",
      participantType: "GENERAL",
      employeeId: "mock-participant-004"
    },
    {
      userId: "mock-participant-005",
      userName: "孙七",
      relatedCode: REQUIREMENT_SPACE_MOCK_CODE,
      relatedType: "PR",
      participantType: "GENERAL",
      employeeId: "mock-participant-005"
    },
    {
      userId: "mock-participant-006",
      userName: "周八",
      relatedCode: REQUIREMENT_SPACE_MOCK_CODE,
      relatedType: "PR",
      participantType: "GENERAL",
      employeeId: "mock-participant-006"
    }
  ],
  implementDevopsOrgs: [
    {
      implementDevopsOrgId: "mock-org-001",
      implementDevopsOrgName: "示例开发组",
      implementParentOrgName: "示例研发部",
      pathName: "示例组织/示例研发部/示例开发组"
    }
  ]
}

export const REQUIREMENT_SPACE_MOCK_DOCUMENT: RequirementDocumentContent = {
  code: REQUIREMENT_SPACE_MOCK_CODE,
  title: REQUIREMENT_SPACE_MOCK.title,
  documentTextContent: [
    "# 产品特性需求说明书",
    "",
    "| 文档信息 | 内容 |",
    "| --- | --- |",
    "| 文档编号 | MOCK-SPACE-001 |",
    "| 版本 | V1.0 |",
    "| 申请部门 | 示例业务部 |",
    "| 业务联系人 | 李四 |",
    "| 保密级别 | 内部 |",
    "",
    "## 需求说明",
    "",
    "验证需求空间3.0的列表分页、详情预览、富文本图片及项目模式PRD文件携带功能。",
    "",
    "![验证图片](picmockimage001)"
  ].join("\n"),
  richComponents: [REQUIREMENT_SPACE_MOCK_COMPONENT]
}

export const REQUIREMENT_SPACE_MOCK_DESCRIPTION =
  "这是一张用于验证富文本资源下载、Markdown图片显示和附件描述写入PRD文件的测试图片。"

export function createRequirementSpaceMockImage(): Blob {
  return new Blob(
    [
      '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="320" viewBox="0 0 720 320">',
      '<rect width="720" height="320" rx="24" fill="#eef2ff"/>',
      '<rect x="60" y="64" width="600" height="192" rx="16" fill="#ffffff" stroke="#6366f1" stroke-width="3"/>',
      '<text x="360" y="145" text-anchor="middle" font-family="sans-serif" font-size="30" fill="#312e81">需求空间3.0 富文本图片</text>',
      '<text x="360" y="195" text-anchor="middle" font-family="sans-serif" font-size="20" fill="#6366f1">Mock resource loaded successfully</text>',
      "</svg>"
    ],
    { type: "image/svg+xml" }
  )
}
