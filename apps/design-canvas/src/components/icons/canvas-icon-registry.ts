export type CanvasIconPart = {
  d: string
  fill?: string
  fillOpacity?: number
  stroke?: string
  strokeWidth?: number
  fillRule?: "nonzero" | "evenodd"
}

export type CanvasIconDefinition = string | readonly CanvasIconPart[]

export const canvasIconRegistry = {
  select: "M3 2l10 8-4.7.7 2.1 4-2.2 1.1-2.1-4L3 14z",
  hand: "M5.3 9.8V4.2a1.2 1.2 0 0 1 2.4 0v3.4-5.2a1.2 1.2 0 0 1 2.4 0v5.2-4.2a1.2 1.2 0 0 1 2.4 0v4.6-2.4a1.2 1.2 0 0 1 2.4 0v5.1a4.8 4.8 0 0 1-4.8 4.8h-.5a4.8 4.8 0 0 1-3.9-2l-2.2-3a1.3 1.3 0 0 1 2-1.7z",
  scale: "M3 3h4M3 3v4m10-4h-4m4 0v4M3 13h4m-4 0V9m10 4h-4m4 0V9",
  frame: "M5 2H2v3m8-3h4v3M2 10v4h3m9-4v4h-4",
  section: "M2 4h12v10H2zM2 4V2h5v2",
  rectangle: "M2 3h12v10H2z",
  roundedRectangle: "M5 3h6a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3z",
  ellipse: "M14 8a6 5 0 1 1-12 0 6 5 0 1 1 12 0z",
  line: "M3 13 13 3",
  polygon: "M8 2l6 4v5l-6 3-6-3V6z",
  star: "M8 1.8l1.8 3.8 4.2.6-3 3 .7 4.3L8 11.4l-3.7 2.1.7-4.3-3-3 4.2-.6z",
  pen: "M3 13l1-3 7-7 2 2-7 7-3 1zm8-9 2-2 2 2-2 2",
  pencil: "M2 12.5 3.4 9 11 1.4a1.4 1.4 0 0 1 2 0l.6.6a1.4 1.4 0 0 1 0 2L6 11.6 2 12.5zM9.5 3l3.5 3.5",
  text: "M3 5V3h10v2M8 3v10m-3 0h6",
  connector: "M1 5h6v6h8m-3-3 3 3-3 3",
  comment: "M2 3h12v8H8l-3 3v-3H2z",
  eyedropper: "M4 12l7-7 2 2-7 7H4zm7-8 1-1 2 2-1 1",
  chart: "M2 13h12M4 11V7h2v4m3 0V4h2v7m3 0V2h2v9",
  chartPie: "M8 2a6 6 0 1 0 6 6H8zM8 2v6h6",
  zoomIn: "M7 2a5 5 0 1 0 3.5 8.6L14 14l.8-.8-3.5-3.5A5 5 0 0 0 7 2zm0 1.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7zm-.5 2v1.5H5v1h1.5v1.5h1V8H9V7H7.5V5.5z",
  zoomOut: "M7 2a5 5 0 1 0 3.5 8.6L14 14l.8-.8-3.5-3.5A5 5 0 0 0 7 2zm0 1.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7zM5 7h4v1H5z",
  undo: "M7 4 3 8l4 4V9h3a4 4 0 0 1 4 4v1h1v-1a5 5 0 0 0-5-5H7z",
  redo: "M9 4l4 4-4 4V9H6a4 4 0 0 0-4 4v1H1v-1a5 5 0 0 1 5-5h3z",
  panelLeft: "M2 3h12v10H2zM5 3v10M8 6l2 2-2 2",
  panelRight: "M2 3h12v10H2zM11 3v10M8 6l-2 2 2 2",
  more: "M3 8h.01M8 8h.01M13 8h.01",
  chevronDown: "M3 6l5 5 5-5",
  chevronRight: "M6 3l5 5-5 5",
  trash: "M3 5h10m-8 0v8h6V5M6 3h4m-5 5v3m4-3v3",
  close: "M4 4l8 8m0-8-8 8",
  search: "M7 3a4 4 0 1 0 2.8 6.8L13 13m-3-3 3 3",
  lock: "M4 7h8v7H4zM6 7V5a2 2 0 0 1 4 0v2",
  unlock: "M4 7h8v7H4zM6 7V5a2 2 0 0 1 3.5-1.4",
  visible: "M2 8s2.2-4 6-4 6 4 6 4-2.2 4-6 4-6-4-6-4zm6-1.5A1.5 1.5 0 1 0 8 9.5a1.5 1.5 0 0 0 0-3z",
  hidden: "M2 2l12 12M5 5.2C3.1 6.4 2 8 2 8s2.2 4 6 4c1 0 1.9-.2 2.7-.6M8 4c3.8 0 6 4 6 4s-.7 1.3-2 2.4",
  group: "M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4M5 8h6",
  component: "M8 2l6 6-6 6-6-6zM8 5l3 3-3 3-3-3z",
  componentSet: "M8 1l3 3-3 3-3-3zM4 5l3 3-3 3-3-3zM12 5l3 3-3 3-3-3zM8 9l3 3-3 3-3-3z",
  instance: "M8 2l6 6-6 6-6-6z",
  page: "M4 2h6l3 3v9H4zM10 2v4h3",
  artboard: "M6 2v12m4-12v12M2 6h12M2 10h12",
  frameLayer: "M6 2H2v4m8-4h4v4M2 10v4h4m8-4v4h-4",
  boolean: "M8 5h5v8H5V8m0 0H2V2h6v6z",
  vector: "M3 12l4-8 6 7M2 11h2v2H2zM6 3h2v2H6zM12 10h2v2h-2z",
  note: "M3 2h10v8l-4 4H3zM9 14v-4h4",
  horizontal: "M2 2v12m12-12v12M5 5h2v6H5zm4 0h2v6H9z",
  vertical: "M2 2h12M2 14h12M5 5h6v2H5zm0 4h6v2H5z",
  wrap: "M2 4h8a3 3 0 0 1 0 6H5m2-2-2 2 2 2",
  grid: "M2 2h12v12H2zM8 2v12M2 8h12",
  guides: "M3 2v12M8 2v12m5-12v12M2 5h12M2 11h12"
  ,alignLeft: "M2 2v12m3-10h8M5 8h6M5 12h8",
  alignCenterH: "M8 2v12M3 4h10M5 8h6M4 12h8",
  alignRight: "M14 2v12M3 4h11M5 8h9M3 12h11",
  alignTop: "M2 2h12M4 5v8M8 5v6M12 5v8",
  alignCenterV: "M2 8h12M4 3v10M8 5v6M12 3v10",
  alignBottom: "M2 14h12M4 2v9M8 4v7M12 2v9",
  distributeH: "M2 2v12m12-12v12M5 5h2v6H5zm4 0h2v6H9z",
  distributeV: "M2 2h12M2 14h12M5 5h6v2H5zm0 4h6v2H5z",
  tidyUp: "M3 4h4v4H3zm6 0h4v4H9zM3 10h4v4H3zm6 0h4v4H9z",
  flipH: "M8 2v12M3 4l4 4-4 4m10-8-4 4 4 4",
  flipV: "M2 8h12M4 3l4 4 4-4M4 13l4-4 4 4",
  rotateCW: "M12 5V2l3 3-3 3V5a5 5 0 1 0 1 5"
  ,plus: "M8 3v10M3 8h10"
  ,minus: "M3 8h10"
  ,link: "M6 10l4-4m-6 2L3 7a3 3 0 0 1 4-4l1 1m1 5 1 1a3 3 0 0 1-4 4l-1-1"
  ,unlink: "M3 3l10 10M6 10l4-4m-6 2L3 7a3 3 0 0 1 4-4m1 9a3 3 0 0 1-4 1"
  ,corners: "M3 6V3h3M10 3h3v3M13 10v3h-3M6 13H3v-3"
  ,eye: "M2 8s2.2-4 6-4 6 4 6 4-2.2 4-6 4-6-4-6-4zm6-1.5A1.5 1.5 0 1 0 8 9.5a1.5 1.5 0 0 0 0-3z"
  ,eyeOff: "M2 2l12 12M5 5.2C3.1 6.4 2 8 2 8s2.2 4 6 4c1 0 1.9-.2 2.7-.6M8 4c3.8 0 6 4 6 4s-.7 1.3-2 2.4"
  ,alignTextLeft: "M3 3h10M3 6h7M3 9h10M3 12h7"
  ,alignTextCenter: "M3 3h10M5 6h6M3 9h10M5 12h6"
  ,alignTextRight: "M3 3h10M6 6h7M3 9h10M6 12h7"
  ,alignTextJustify: "M3 3h10M3 6h10M3 9h10M3 12h10"
  ,alignTextTop: "M2 3h12M4 5v8M8 5v6M12 5v8"
  ,alignTextMiddle: "M2 8h12M4 3v10M8 5v6M12 3v10"
  ,alignTextBottom: "M2 13h12M4 3v8M8 5v8M12 3v8"
  ,underline: "M3 4h10M3 7h10M4 12h8"
  ,strikethrough: "M3 8h10M5 4h6M5 12h6"
  ,constraintLeft: "M3 2v12M5 4h8M5 8h6M5 12h8"
  ,constraintCenter: "M8 2v12M3 4h10M5 8h6M4 12h8"
  ,constraintRight: "M13 2v12M3 4h10M5 8h8M3 12h10"
  ,constraintStretch: "M3 2v12M13 2v12M5 5h6M5 8h6M5 11h6"
  ,constraintScale: "M3 3h4M3 3v4M13 3h-4M13 3v4M3 13h4M3 13V9M13 13h-4M13 13V9"
  ,clipContent: "M3 3h10v10H3zM3 8h10"
  ,chevronDownSmall: "M4 6l4 4 4-4"
  ,chevronLeft: "M10 3L5 8l5 5"
  ,frameHash: "M5 2v12M11 2v12M2 5h12M2 11h12"
  ,polygonTriangle: "M8 2l6 11H2z"
  ,arrow: "M2 14 14 2m0 0H8m6 0v6"
  ,image: "M2 3h12v10H2zM3.5 11l3-3 2 2 1.5-1.5 2.5 2.5M5 6h.01"
  ,textSerif: "M3 3h10M8 3v10M5 13h6M4 3 3 5M12 3l1 2"
  ,componentDiamonds: "M4 2l2 2-2 2-2-2zM12 2l2 2-2 2-2-2zM4 10l2 2-2 2-2-2zM12 10l2 2-2 2-2-2z",
  booleanCombine: [
    { d: "M3 3h7v7H3z", fill: "currentColor", fillOpacity: .08 },
    { d: "M6 6h7v7H6z", fill: "currentColor", fillOpacity: .18 },
    { d: "M3 3h7v7H3zM6 6h7v7H6z", fill: "none" }
  ],
  booleanUnion: [
    { d: "M3 3h7v3h3v7H6v-3H3z", fill: "currentColor", fillOpacity: .16 },
    { d: "M3 3h7v3h3v7H6v-3H3z", fill: "none" }
  ],
  booleanSubtract: [
    { d: "M3 3h7v7H3z", fill: "currentColor", fillOpacity: .18 },
    { d: "M6 6h7v7H6z", fill: "var(--design-ui-elevated, #fff)", fillOpacity: .96 },
    { d: "M3 3h7v7H3zM6 6h7v7H6z", fill: "none" }
  ],
  booleanIntersect: [
    { d: "M6 6h4v4H6z", fill: "currentColor", fillOpacity: .3 },
    { d: "M3 3h7v7H3zM6 6h7v7H6z", fill: "none" }
  ],
  booleanExclude: [
    { d: "M3 3h7v7H3zM6 6h7v7H6z", fill: "currentColor", fillOpacity: .12 },
    { d: "M3 3h7v7H3zM6 6h7v7H6z", fill: "none" }
  ],
  booleanFlatten: [
    { d: "M3 3h4v4H3zM9 9h4v4H9z", fill: "currentColor", fillOpacity: .14 },
    { d: "M3 3h4v4H3zM9 9h4v4H9zM5 11h6M11 5H5", fill: "none" }
  ],
  editObject: [
    { d: "M5.5 3.5h5M12.5 5.5v5M5.5 12.5h5M3.5 5.5v5", fill: "none" },
    { d: "M2.2 2.2h2.6v2.6H2.2zM11.2 2.2h2.6v2.6h-2.6zM2.2 11.2h2.6v2.6H2.2zM11.2 11.2h2.6v2.6h-2.6z", fill: "var(--design-ui-elevated, #fff)", fillOpacity: .9 }
  ],
  maskHalf: [
    { d: "M8 2a6 6 0 0 0 0 12V2z", fill: "currentColor", fillOpacity: .25, stroke: "none" },
    { d: "M8 2a6 6 0 1 0 0 12a6 6 0 1 0 0-12M8 2v12", fill: "none" }
  ],
  cropContent: "M5 2v9a2 2 0 0 0 2 2h7M2 5h9a2 2 0 0 1 2 2v7",
  chartBar: "M2 13h12M4 11V7h2v4m3 0V4h2v7m3 0V2h2v9",
  chartLine: "M2 13h12M3 10l3-3 2 2 4-5 1 1",
  chartArea: [
    { d: "M2 13h12M3 11l3-4 2 2 4-5 2 9z", fill: "currentColor", fillOpacity: .14, stroke: "none" },
    { d: "M3 11l3-4 2 2 4-5 2 9", fill: "none" }
  ],
  chartDonut: "M8 2a6 6 0 1 0 6 6h-6zM8 2v6h6",
  layers: "M8 2 14 5 8 8 2 5zM2 8l6 3 6-3M2 11l6 3 6-3"
} as const satisfies Record<string, CanvasIconDefinition>

export type CanvasIconName = keyof typeof canvasIconRegistry
