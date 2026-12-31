// Representative export reconstructed from the supplied node excerpt.
export const pixsoFixture = [
  {
    id: "37:82",
    type: "FRAME",
    name: "编组 11",
    x: 0,
    y: 0,
    width: 1000,
    height: 640,
    absoluteTransform: [
      [1, 0, 0],
      [0, 1, 0]
    ],
    clipsContent: true,
    layoutMode: "HORIZONTAL",
    layoutWrap: "WRAP",
    primaryAxisAlignItems: "MIN",
    counterAxisAlignItems: "CENTER",
    primaryAxisSizingMode: "FIXED",
    counterAxisSizingMode: "AUTO",
    paddingLeft: 16,
    paddingRight: 8,
    paddingTop: 12,
    paddingBottom: 10,
    itemSpacing: 18,
    counterAxisSpacing: 6,
    children: [
      {
        id: "37:83",
        type: "RECTANGLE",
        name: "遮罩图片",
        width: 90,
        height: 56,
        x: 16,
        y: 12,
        isMask: true,
        isMaskShape: true,
        cornerRadius: 8,
        topLeftRadius: 4,
        topRightRadius: 16,
        strokeWeight: 1,
        strokeTopWeight: 0,
        strokeRightWeight: 0,
        strokeBottomWeight: 0,
        strokeLeftWeight: 0,
        strokes: [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }],
        fills: [
          { type: "SOLID", color: { r: 0.8, g: 0.2, b: 0.1 }, opacity: 0.75 },
          { type: "IMAGE", imageHash: "missing-image", scaleMode: "CROP", opacity: 0.6 }
        ]
      },
      {
        id: "37:84",
        type: "GROUP",
        name: "偏移组",
        x: 30,
        y: 10,
        width: 100,
        height: 65,
        layoutPositioning: "ABSOLUTE",
        effects: [
          {
            type: "DROP_SHADOW",
            radius: 4,
            spread: 1,
            offset: { x: 2, y: 3 },
            color: { r: 0, g: 0, b: 0, a: 0.4 }
          },
          { type: "LAYER_BLUR", radius: 5, visible: false }
        ],
        children: [
          {
            id: "37:89",
            type: "VECTOR",
            name: "轮廓",
            x: 40,
            y: 35,
            width: 22,
            height: 20,
            relativeTransform: [
              [1, 0, 70],
              [0, 1, 45]
            ],
            vectorNetwork: {
              vertices: [
                { x: 0, y: 0, handleMirroring: "RIGHT_ANGLE" },
                { x: 22, y: 0 },
                { x: 0, y: 20 }
              ],
              segments: [
                { start: 0, end: 1, tangentStart: { x: 3, y: -2 } },
                { start: 1, end: 2 },
                { start: 2, end: 0 }
              ],
              regions: [
                {
                  windingRule: "EVENODD",
                  loops: [[0, 1, 2]],
                  fills: [{ type: "SOLID", color: { r: 0, g: 0.5, b: 1 } }]
                }
              ]
            },
            vectorPaths: [{ data: "M 0 0 L 9 0 L 9 9 Z", windingRule: "EVENODD" }]
          },
          {
            id: "37:90",
            type: "ELLIPSE",
            name: "圆形",
            x: 11,
            y: 8,
            width: 15,
            height: 15,
            relativeTransform: [
              [1, 0, 11],
              [0, 1, 8]
            ],
            visible: false
          },
          { id: "37:91", type: "RECTANGLE", name: "已移除", removed: true },
          { id: "37:92", type: "RECTANGLE", name: "仅相对坐标", x: 5, y: 6, width: 8, height: 9 }
        ]
      },
      {
        id: "37:101",
        type: "TEXT",
        name: "文本",
        x: 148,
        y: 20,
        width: 100,
        height: 24,
        characters: "文字😀",
        fontSize: 16,
        fontName: { family: "PingFang SC", style: "Medium" },
        strokeCap: "unable",
        lineHeight: { unit: "AUTO" },
        textAlignHorizontal: "CENTER",
        layoutAlign: "INHERIT",
        textAutoResize: "HEIGHT",
        styledTextSegments: [
          {
            start: 0,
            end: 2,
            fontName: { family: "PingFang SC", style: "Regular" },
            letterSpacing: { unit: "PIXELS", value: 2 }
          },
          {
            start: 2,
            end: 4,
            fontName: { family: "Inter", style: "Bold Italic" },
            lineHeight: { unit: "PIXELS", value: 24 }
          }
        ]
      },
      {
        id: "37:117",
        type: "INSTANCE",
        name: "旋转按钮",
        x: 558,
        y: 24,
        width: 32,
        height: 16,
        rotation: 90,
        relativeTransform: [
          [0, 1, 558],
          [-1, 0, 40]
        ],
        layoutPositioning: "ABSOLUTE",
        children: [
          {
            id: "I37:117;34:5724",
            type: "RECTANGLE",
            name: "按钮底色",
            x: 2,
            y: 4,
            width: 22,
            height: 8,
            absoluteTransform: [
              [0, 1, 562],
              [-1, 0, 38]
            ],
            fills: [{ type: "SOLID", color: { r: 1, g: 0.6, b: 0.2 } }]
          }
        ]
      }
    ]
  },
  {
    id: "37:118",
    type: "VECTOR",
    name: "第二画板路径",
    x: 1100,
    y: -20,
    width: 22,
    height: 20,
    vectorPaths: [{ data: "M 0 0 L 22 0 L 22 20 Z", windingRule: "EVENODD" }],
    fills: [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }]
  }
]

const ink = [{ type: "SOLID", color: { r: 0, g: 0, b: 0 } }]
const white = [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }]

function fixtureNetwork(points: number[][], closed: boolean) {
  const count = closed ? points.length : points.length - 1
  const segments = Array.from({ length: count }, (_, start) => ({
    start,
    end: (start + 1) % points.length
  }))
  return {
    vertices: points.map(([x, y]) => ({ x, y })),
    segments,
    regions: closed ? [{ windingRule: "NONZERO", loops: [segments.map(({ start }) => start)] }] : []
  }
}

const sortTriangle = {
  type: "VECTOR",
  width: 5.74,
  height: 4.1,
  absoluteBoundingBox: { width: 5.744140625, height: 4.101806640625 },
  fills: ink,
  vectorNetwork: fixtureNetwork(
    [
      [0, 6.15],
      [4.245, 0],
      [8.49, 6.15]
    ],
    true
  ),
  vectorPaths: [{ data: "M 0 4.1018 L 2.872 0 L 5.7441 4.1018 Z" }]
}

const chevronNetwork = fixtureNetwork(
  [
    [0, 0],
    [8, 8],
    [16, 0]
  ],
  false
)
export const pixsoSortAndChevron = [
  {
    id: "sort-instance",
    type: "INSTANCE",
    width: 16,
    height: 16,
    children: [
      { ...sortTriangle, id: "sort-top", x: 5, y: 2 },
      {
        ...sortTriangle,
        id: "sort-bottom",
        x: 5,
        y: 9.23,
        relativeTransform: [
          [1, 0, 5],
          [0, -1, 13.333333969116211]
        ]
      }
    ]
  },
  {
    id: "chevron-instance",
    type: "INSTANCE",
    width: 16,
    height: 16,
    children: [
      {
        id: "I14:1389;2:64655",
        type: "VECTOR",
        width: 5.33,
        height: 10.67,
        rotation: -90,
        relativeTransform: [
          [0, -1, 10.666666],
          [1, 0, 2.6666665]
        ],
        fills: [],
        strokes: ink,
        strokeWeight: 1.5,
        vectorNetwork: {
          ...chevronNetwork,
          vertices: chevronNetwork.vertices.map((vertex, index) =>
            index === 1 ? vertex : { ...vertex, strokeCap: "ROUND" }
          )
        },
        vectorPaths: [{ data: "M 0 0 L 5.3333 5.3333 L 10.6667 0", windingRule: "EVENODD" }]
      }
    ]
  }
]

function calendarRect(id: string, w: number, h: number, x = 0, y = 0) {
  const width = (w * 2) / 3
  const height = (h * 2) / 3
  return {
    id,
    type: "VECTOR",
    x,
    y,
    width,
    height,
    fills: ink,
    vectorNetwork: fixtureNetwork(
      [
        [0, 0],
        [w, 0],
        [w, h],
        [0, h]
      ],
      true
    ),
    vectorPaths: [{ data: `M 0 0 H ${width} V ${height} H 0 Z` }]
  }
}

export const pixsoCalendar = {
  id: "calendar-instance",
  type: "INSTANCE",
  width: 16,
  height: 16,
  children: [
    {
      id: "calendar-union",
      type: "BOOLEAN_OPERATION",
      x: 1,
      y: 1,
      width: 13.33,
      height: 13.33,
      fills: ink,
      children: [
        {
          id: "2:112144",
          type: "BOOLEAN_OPERATION",
          width: 13.33,
          height: 5.33,
          fills: ink,
          children: [
            calendarRect("calendar-outer", 20, 8),
            calendarRect("calendar-hole", 16, 4, 4 / 3, 4 / 3)
          ]
        },
        calendarRect("calendar-base", 20, 11, 0, 6),
        calendarRect("calendar-stem", 2, 6, 6, 4)
      ]
    }
  ]
}

export function pixsoColumnTable(gap = 0) {
  const column = (id: string, x: number, width: number) => ({
    id,
    type: "INSTANCE",
    name: "表格列数",
    layoutMode: "VERTICAL",
    x,
    y: 0,
    width,
    height: 116,
    fills: [{ ...white[0], visible: false }],
    children: [0, 48].map((y, index) => ({
      id: `I${id};row-${index}`,
      type: "FRAME",
      name: "表列-单元格",
      x: 0,
      y,
      width,
      height: index === 0 ? 48 : 68,
      fills: white
    }))
  })
  return {
    id: "table",
    type: "FRAME",
    x: -2576,
    y: 0,
    width: 680,
    height: 120,
    fills: ink,
    children: [
      column("2:111828", 418.4285888671875, 108),
      column("next-column", 526.4285888671875 + gap, 118)
    ]
  }
}
