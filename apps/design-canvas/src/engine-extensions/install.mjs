import { createHash, randomUUID } from "node:crypto"
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, relative } from "node:path"

const require = createRequire(import.meta.url)
const dist = dirname(require.resolve("@open-pencil/core"))
const packageFile = join(dist, "../package.json")
if (JSON.parse(readFileSync(packageFile, "utf8")).version !== "0.17.0")
  throw new Error("Canvas rendering extensions require OpenPencil 0.17.0")

const gradientMarker = "// cmb-design-gradient-extensions-v1"
const pixsoMarker = "// cmb-design-pixso-extensions-v1"
const patched = new Map()
function patch(path, edits, marker = gradientMarker) {
  const file = join(dist, path)
  let source = patched.get(file) ?? readFileSync(file, "utf8")
  if (source.startsWith(marker + "\n")) {
    for (const [, after] of edits) {
      if (source.split(after).length !== 2)
        throw new Error("Installed canvas extension has an unexpected replacement in " + path)
    }
    return
  }
  for (const [before, after] of edits) {
    if (source.split(before).length !== 2)
      throw new Error("Could not apply canvas extension to " + path + ": " + before)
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

patch(
  "canvas/strokes/draw.js",
  [
    ["import { strokeAlignShare }", "import { strokeAlignShare, strokeWeightOf }"],
    [
      "if (!stroke.visible) continue;",
      "if (!stroke.visible || !(strokeWeightOf(node, stroke) > 0)) continue;"
    ]
  ],
  pixsoMarker
)
patch(
  "canvas/strokes/dispatch.js",
  [
    [
      "//#region src/canvas/strokes/dispatch.ts",
      `import { textNodeToOutlinePath } from "../text/outlines/glyphs.js";
import { drawOpenVectorWithRoundCaps, strokeTextGlyphs } from "../pixso-rendering.mjs";
//#region src/canvas/strokes/dispatch.ts`
    ],
    [
      'if (node.type === "LINE") {',
      `if (node.type === "TEXT" && !sg?.length) {
      const outline = textNodeToOutlinePath(r, node, true);
      if (!outline) return;
      configureStrokePaint(r, node, stroke, color);
      strokeTextGlyphs(r, canvas, stroke, outline, path =>
        withStrokeDash(r, normalizeDashPattern(stroke.dashPattern), 0, () => canvas.drawPath(path, r.strokePaint))
      );
      return;
    }
    if (!sg && node.cornerRadius === 0 && drawOpenVectorWithRoundCaps(r, canvas, node, stroke, color,
      (path, cap) => drawVectorPathStrokes(r, canvas, [path], { ...stroke, cap }, color, node.strokeMiterLimit),
      { width: stroke.weight, join: getStrokeJoinEntity(r, stroke.join ?? node.strokeJoin), miter_limit: node.strokeMiterLimit }
    )) return;
    if (node.type === "LINE") {`
    ]
  ],
  pixsoMarker
)
patch(
  "canvas/text/outlines/glyphs.js",
  [
    [
      "function shapedOutlines(r, node) {\n\tif (!r.fontProvider || !getTextOutlineSupport(node).supported) return null;",
      "function shapedOutlines(r, node, forStroke = false) {\n\tif (!r.fontProvider || (!forStroke && !getTextOutlineSupport(node).supported)) return null;"
    ],
    [
      "if (!glyph.commands) return null;",
      "if (forStroke && glyph.emojiCodePoints) continue;\n\t\tif (!glyph.commands) return null;"
    ],
    [
      "function textNodeToOutlinePath(r, node) {\n\tconst glyphs = shapedOutlines(r, node) ?? textNodeToOutlineLayout(node)?.glyphs;",
      "function textNodeToOutlinePath(r, node, forStroke = false) {\n\tconst glyphs = shapedOutlines(r, node, forStroke) ?? (forStroke ? null : textNodeToOutlineLayout(node)?.glyphs);"
    ]
  ],
  pixsoMarker
)
patch(
  "canvas/scene.js",
  [
    [
      "//#region src/canvas/scene.ts",
      'import { drawPixsoTableFill } from "./pixso-rendering.mjs";\n//#region src/canvas/scene.ts'
    ],
    [
      "(fill) => r.drawNodeFill(canvas, node, fill)",
      "(fill) => { if (!drawPixsoTableFill(r, canvas, node, graph)) r.drawNodeFill(canvas, node, fill); }"
    ]
  ],
  pixsoMarker
)
patch(
  "canvas/images/adjustments.js",
  [
    [
      "shadows: filters.shadows ?? 0",
      `shadows: filters.shadows ?? 0,
    hueRadians: Number.isFinite(filters.hue) ? Math.max(-1, Math.min(1, filters.hue)) * Math.PI : 0`
    ]
  ],
  pixsoMarker
)
const shaderText = (source) => JSON.stringify(source).slice(1, -1)
patch(
  "canvas/images/adjustments2.js",
  [
    [
      shaderText("uniform float shadows;"),
      shaderText("uniform float shadows;\nuniform float hueRadians;")
    ],
    [
      shaderText("half4 main(float2 position) {"),
      shaderText(`float3 rotateEncodedHue(float3 rgb, float radians) {
  float hi = max(rgb.r, max(rgb.g, rgb.b));
  float lo = min(rgb.r, min(rgb.g, rgb.b));
  float chroma = hi - lo;
  if (chroma < 1e-6) return rgb;
  float sector = hi == rgb.r ? (rgb.g - rgb.b) / chroma
    : hi == rgb.g ? 2.0 + (rgb.b - rgb.r) / chroma : 4.0 + (rgb.r - rgb.g) / chroma;
  float h = sector + radians * (3.0 / 3.141592653589793);
  float3 phase = mod(h + float3(5.0, 3.0, 1.0), 6.0);
  return hi - chroma * clamp(min(phase, 4.0 - phase), 0.0, 1.0);
}

half4 main(float2 position) {`)
    ],
    [
      shaderText(
        "return half4(float4(fromLinearSrgb(decodeSrgb(toEncoded(l))) * color.a, color.a));"
      ),
      shaderText(`float3 encoded = toEncoded(l);
  if (hueRadians != 0.0) encoded = rotateEncodedHue(encoded, hueRadians);
  return half4(float4(fromLinearSrgb(decodeSrgb(encoded)) * color.a, color.a));`)
    ]
  ],
  pixsoMarker
)

function atomicWrite(file, content) {
  const temporary = file + "." + randomUUID() + ".tmp"
  try {
    writeFileSync(temporary, content)
    renameSync(temporary, file)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function patchWoff2Decoder() {
  const coreRequire = createRequire(require.resolve("@open-pencil/core"))
  const packageFile = coreRequire.resolve("woff2-encoder/package.json")
  if (JSON.parse(readFileSync(packageFile, "utf8")).version !== "2.0.0")
    throw new Error("Canvas WOFF2 decoder patch requires woff2-encoder 2.0.0")

  const file = coreRequire.resolve("woff2-encoder/decompress")
  const source = readFileSync(file, "utf8")
  const fingerprint = (content) => createHash("sha256").update(content).digest("hex")
  const upstream = "6910ba38d0a981513b297701d309fa2efc4f67a311815bcc4de5837085d2ee46"
  const installed = "982508b7a5904a58b9905eb84dab598e49a227f89d912d8c80f054e208ef226e"
  const hash = fingerprint(source)
  if (hash === installed) return
  if (hash !== upstream) throw new Error("Unexpected woff2-encoder 2.0.0 decoder source")

  // This pinned build exports one embind function, with std::string input and emscripten::val output.
  const invokerStart = source.indexOf("Ab(A,function(A,I,C,g,B,Q){")
  const invokerEnd = source.indexOf(",I-1),[]})},b:", invokerStart)
  const wrapperStart = source.indexOf(
    "let C=new Promise(A=>{I({onRuntimeInitialized(){A(this)}})});",
    invokerEnd
  )
  if (invokerStart < 0 || invokerEnd <= invokerStart || wrapperStart <= invokerEnd)
    throw new Error("Could not locate the woff2-encoder bindings")

  const runtime = `
function bindWoff2Decompress(name, types, invoker, fn, throwBindingError) {
  const [result, argument] = types;
  if (name !== "decompress" || types.length !== 2 || result.name !== "emscripten::val" ||
      argument.name !== "std::string" || typeof argument.destructorFunction !== "function")
    throw new Error("Unexpected WOFF2 decoder binding");

  return function decompress(input) {
    if (arguments.length !== 1) throwBindingError("decompress expects one argument");
    const inputPointer = argument.toWireType(null, input);
    let resultHandle;
    try {
      resultHandle = invoker(fn, inputPointer);
    } finally {
      argument.destructorFunction(inputPointer);
    }
    return result.fromWireType(resultHandle);
  };
}

let woff2Runtime;
export default async function decompress(input) {
  woff2Runtime ??= Promise.resolve().then(() => I()).catch((cause) => {
    woff2Runtime = undefined;
    throw new Error("Failed to initialize the WOFF2 decoder.", { cause });
  });
  const module = await woff2Runtime;
  const output = module.decompress(input);
  if (!output) throw new Error("Failed to decompress the font data.");
  // Copy before yielding because the next call can reuse the WASM memory.
  return Uint8Array.from(output);
}
`
  const content =
    "// cmb-design-woff2-decoder-v1\n" +
    source.slice(0, invokerStart) +
    "Ab(A,bindWoff2Decompress(A,C,B,Q,P)" +
    source.slice(invokerEnd, wrapperStart) +
    runtime
  if (fingerprint(content) !== installed) throw new Error("Unexpected patched WOFF2 decoder source")
  atomicWrite(file, content)
}

patchWoff2Decoder()

const runtimes = new Map(
  [
    ["gradient-rendering.mjs", "canvas/page/gradient-rendering.mjs"],
    ["pixso-rendering.mjs", "canvas/pixso-rendering.mjs"]
  ].map(([runtime, path]) => [
    join(dist, path),
    readFileSync(new URL("./" + runtime, import.meta.url), "utf8")
  ])
)
for (const [file, content] of runtimes) {
  let current
  try {
    current = readFileSync(file, "utf8")
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  if (current !== content) atomicWrite(file, content)
}
for (const [file, content] of patched) atomicWrite(file, content)
