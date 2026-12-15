import { readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, relative } from "node:path"

const require = createRequire(import.meta.url)
const dist = dirname(require.resolve("@open-pencil/core"))
const packageFile = join(dist, "../package.json")
if (JSON.parse(readFileSync(packageFile, "utf8")).version !== "0.17.0")
  throw new Error("Canvas gradient extensions require OpenPencil 0.17.0")

const marker = "// cmb-design-gradient-extensions-v1"
const patched = new Map()
function patch(path, edits) {
  const file = join(dist, path)
  let source = readFileSync(file, "utf8")
  if (source.startsWith(marker)) return
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2)
      throw new Error("Could not apply canvas gradient extension to " + path + ": " + before)
    source = source.replace(before, () => after)
  }
  patched.set(file, marker + "\n" + source)
}

patch("figma-api/page-backgrounds.js", [
  [
    'if (backgrounds.length > 1 || backgrounds.some((paint) => paint.type !== "SOLID")) throw new Error("Page backgrounds currently support at most one solid paint");',
    'if (backgrounds.length > 64 || backgrounds.some(paint => paint.type !== "SOLID" && !["GRADIENT_LINEAR", "GRADIENT_RADIAL", "GRADIENT_ANGULAR", "GRADIENT_DIAMOND"].includes(paint.type))) throw new Error("Unsupported page background paint");'
  ],
  [
    "if (backgrounds[0]) rawNodeFields.backgroundColor = structuredClone(backgrounds[0].color);",
    'const base = backgrounds.find(paint => paint.type === "SOLID" && paint.visible);\n\tif (base) rawNodeFields.backgroundColor = structuredClone(base.color);\n\telse delete rawNodeFields.backgroundColor;'
  ]
])
patch("canvas/page/background.js", [
  [
    "import dot_grid_default",
    'import { drawPageGradient } from "./gradient-rendering.mjs";\nimport dot_grid_default'
  ],
  [
    "function paintPageBackground(r, canvas, origin, scale)",
    "function paintPageBackground(r, canvas, origin, scale, graph)"
  ],
  [
    "if (r.pageDotGrid === null) return;",
    `if (graph) {
    canvas.save();
    try {
      canvas.translate(origin.x, origin.y);
      canvas.scale(scale, scale);
      drawPageGradient(r, canvas, graph, r.pageId);
    } finally { canvas.restore(); }
  }
  if (r.pageDotGrid === null) return;`
  ]
])
patch("canvas/renderer/pipeline.js", [["}, r.zoom * r.dpr);", "}, r.zoom * r.dpr, graph);"]])
patch("canvas/renderer/tiles/render.js", [
  [
    "paintPageBackground(renderer, canvas, origin, key.level);",
    "paintPageBackground(renderer, canvas, origin, key.level, graph);"
  ]
])
patch("canvas/renderer/tiles/controller.js", [
  [
    "//#region src/canvas/renderer/tiles/controller.ts",
    'import { pageGradientKey } from "../../page/gradient-rendering.mjs";\n//#region src/canvas/renderer/tiles/controller.ts'
  ],
  [
    "const pageColor = `${r},${g},${b},${a}`;",
    "const pageColor = `${r},${g},${b},${a}:${pageGradientKey(graph, renderer.pageId)}`;"
  ]
])
patch("io/formats/raster/render.js", [
  [
    "//#region src/io/formats/raster/render.ts",
    'import { drawPageGradient, pagePaintBounds } from "../../../canvas/page/gradient-rendering.mjs";\n//#region src/io/formats/raster/render.ts'
  ],
  [
    "setup(canvas);",
    "setup(canvas);\n\t\tif (target.pageBackground) drawPageGradient(renderer, canvas, target.pageBackground, pageId);"
  ],
  [
    "canvas.clear(ck.TRANSPARENT);\n\t\t\tcanvas.scale(options.scale, options.scale);",
    "const background = options.includePageBackground ? getPageColor(graph.getNode(pageId)) : undefined;\n\t\t\tcanvas.clear(background ? ck.Color4f(background.r, background.g, background.b, 1) : ck.TRANSPARENT);\n\t\t\tcanvas.scale(options.scale, options.scale);"
  ],
  [
    "if (!page || page.childIds.length === 0) return null;\n\tconst bounds = computeContentBounds(graph, page.childIds);",
    "if (!page) return null;\n\tconst bounds = computeContentBounds(graph, page.childIds) ?? pagePaintBounds(graph, pageId);"
  ],
  [
    "trimTransparent: options.trimTransparent",
    "pageBackground: options.includePageBackground ? graph : undefined,\n\t\ttrimTransparent: options.trimTransparent"
  ],
  [
    "quality: 100,\n\t\tsetup: (canvas) => {\n\t\t\tcanvas.clear(ck.Color4f(background",
    "quality: 100,\n\t\tpageBackground: graph,\n\t\tsetup: (canvas) => {\n\t\t\tcanvas.clear(ck.Color4f(background"
  ],
  [
    "quality: 100,\n\t\tsetup: (canvas) => {\n\t\t\tcanvas.clear(ck.Color4f(renderer.pageColor",
    "quality: 100,\n\t\tpageBackground: graph,\n\t\tsetup: (canvas) => {\n\t\t\tcanvas.clear(ck.Color4f(renderer.pageColor"
  ]
])
patch("io/formats/raster/headless.js", [
  [
    "useAbsoluteBounds: options.useAbsoluteBounds",
    "useAbsoluteBounds: options.useAbsoluteBounds,\n\t\t\tincludePageBackground: options.includePageBackground"
  ]
])
patch("canvas/text/derived.js", [
  [
    "//#region src/canvas/text/derived.ts",
    'import { makeRunPaint } from "../page/gradient-rendering.mjs";\n//#region src/canvas/text/derived.ts'
  ],
  [
    'paint.type === "SOLID" && (!paint.blendMode || paint.blendMode === "NORMAL")',
    "paintsSavedGlyphs(paint)"
  ],
  ["base;\n\tbyRun", "renderer;\n\tnode;\n\tbyRun"],
  [
    "constructor(base) {\n\t\tthis.base = base;",
    "constructor(renderer, node) {\n\t\tthis.renderer = renderer;\n\t\tthis.node = node;"
  ],
  [
    'if (!fill.visible || fill.type !== "SOLID") continue;\n\t\t\tconst paint = this.base.copy();\n\t\t\tconst color = fill.color;\n\t\t\tpaint.setColorComponents(color.r, color.g, color.b, color.a * fill.opacity);\n\t\t\tpaints.push(paint);',
    "const paint = makeRunPaint(this.renderer, this.node, fill);\n\t\t\tif (paint) paints.push(paint);"
  ],
  [
    'const paintsLayerSpace = fill !== void 0 && fill.type !== "SOLID";\n\tconst runPaints = new StyleRunPaints(r.fillPaint);',
    'const paintsLayerSpace = (fill !== void 0 && fill.type !== "SOLID") || node.styleRuns.some(run => run.style.fills?.some(paint => isGradientFill(paint.type)));\n\tconst runPaints = new StyleRunPaints(r, node);'
  ]
])
patch("canvas/text/paragraph/index.js", [
  [
    "//#region src/canvas/text/paragraph/index.ts",
    'import { makeTextRunPaint } from "../../page/gradient-rendering.mjs";\n//#region src/canvas/text/paragraph/index.ts'
  ],
  [
    "function pushStyleRun(r, builder, node, style, baseColor, baseFontSize, fontFamilies, halfLeading, paintStyle)",
    "function pushStyleRun(r, builder, node, style, baseColor, baseFontSize, fontFamilies, halfLeading, paintStyle, runPaints, runBackground)"
  ],
  [
    "pushParagraphStyle(builder, textStyle, paintStyle);",
    `const foreground = makeTextRunPaint(r, node, style.fills);
  if (foreground) {
    runPaints.push(foreground);
    builder.pushPaintStyle(textStyle, foreground, runBackground());
  } else pushParagraphStyle(builder, textStyle, paintStyle);`
  ],
  [
    "function addStyledRuns(r, builder, node, baseColor, baseFontSize, fontFamilies, halfLeading, paintStyle)",
    "function addStyledRuns(r, builder, node, baseColor, baseFontSize, fontFamilies, halfLeading, paintStyle, runPaints, runBackground)"
  ],
  [
    "pushStyleRun(r, builder, node, style, baseColor, baseFontSize, fontFamilies, halfLeading, paintStyle);",
    "pushStyleRun(r, builder, node, style, baseColor, baseFontSize, fontFamilies, halfLeading, paintStyle, runPaints, runBackground);"
  ],
  [
    "let background;\n\ttry {",
    `let background;
  const runPaints = [];
  const runBackground = () => {
    if (!background) {
      background = new ck.Paint();
      background.setColor(ck.TRANSPARENT);
    }
    return background;
  };
  try {`
  ],
  [
    "else addStyledRuns(r, builder, node, baseColor, baseFontSize, fontFamilies, halfLeading, paintStyle);",
    "else addStyledRuns(r, builder, node, baseColor, baseFontSize, fontFamilies, halfLeading, paintStyle, runPaints, runBackground);"
  ],
  [
    "builder.delete();\n\t\tbackground?.delete();",
    "builder.delete();\n\t\tfor (const paint of runPaints) paint.delete();\n\t\tbackground?.delete();"
  ]
])
patch("canvas/text/preparation/index.js", [
  [
    "!options.foregroundPaint);",
    '!options.foregroundPaint && !node.styleRuns?.some(run => run.style.fills?.some(fill => fill.type.startsWith("GRADIENT_"))));'
  ]
])

const domDist = dirname(require.resolve("@open-pencil/dom-css/export"))
const domPackage = JSON.parse(readFileSync(join(domDist, "../package.json"), "utf8"))
if (domPackage.version !== "0.17.0")
  throw new Error("Canvas codegen gradient extensions require OpenPencil DOM CSS 0.17.0")
const domProjection = relative(dist, join(domDist, "chunks/behaviours/states/layers.js"))
patch(domProjection, [
  [
    "function inlineContent(projection, start, end) {",
    'const cmbPaintStyle = (node) => globalThis[Symbol.for("cmb-design-canvas.codegen-paints")]?.get(node);\nfunction inlineContent(projection, start, end) {'
  ],
  [
    "const css = spanCSS(range.style, !decorated, base);",
    `const css = spanCSS(range.style, !decorated, base);
    const layerPaint = cmbPaintStyle(node);
    const runPaint = layerPaint?.runs?.find(run => from >= run.start && from < run.end);
    if (runPaint) Object.assign(css, runPaint.css);
    else if (layerPaint?.css["background-clip"] === "text" && css.color)
      css["-webkit-text-fill-color"] = "currentcolor";`
  ],
  [
    "addBoxSizing(style);\n\treturn style;\n}\nfunction styleFromTextNode",
    "addBoxSizing(style);\n\treturn Object.assign(style, cmbPaintStyle(node)?.css);\n}\nfunction styleFromTextNode"
  ],
  [
    'style["white-space"] = node.maxLines === 1 ? "nowrap" : "pre-wrap";\n\treturn style;',
    'style["white-space"] = node.maxLines === 1 ? "nowrap" : "pre-wrap";\n\treturn Object.assign(style, cmbPaintStyle(node)?.css);'
  ]
])
for (const [path, source] of patched) writeFileSync(path, source)
const runtime = new URL("./gradient-rendering.mjs", import.meta.url)
const installed = join(dist, "canvas/page/gradient-rendering.mjs")
const content = readFileSync(runtime, "utf8")
let current
try {
  current = readFileSync(installed, "utf8")
} catch (error) {
  if (error.code !== "ENOENT") throw error
}
if (current !== content) writeFileSync(installed, content)
