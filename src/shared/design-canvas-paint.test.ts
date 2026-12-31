import { describe, expect, it } from "vitest"
import { parseCanvasPaint } from "./design-canvas-paint"
import { cssGradient, parseCssGradient, splitCss } from "./design-css-gradient"

const red = { r: 1, g: 0, b: 0, a: 0.55 }
const blue = { r: 0, g: 0, b: 1, a: 1 }
const matrix = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 }
const box = { width: 200, height: 100 }

describe("design canvas gradients", () => {
  it("stable-sorts hard stops and validates affine transforms, limits and stroke geometry", () => {
    const origin = {
      type: "GRADIENT_LINEAR",
      gradientTransform: matrix,
      gradientStops: [
        { color: blue, position: 1 },
        { color: red, position: 0 },
        { color: blue, position: 0 }
      ]
    }
    expect(parseCanvasPaint(origin).gradientStops?.map((stop) => stop.color)).toEqual([
      red,
      blue,
      blue
    ])
    expect(() =>
      parseCanvasPaint({ ...origin, gradientTransform: { ...matrix, m11: 0 } })
    ).toThrow()
    expect(() =>
      parseCanvasPaint({ ...origin, gradientStops: Array(65).fill(origin.gradientStops[0]) })
    ).toThrow()
    expect(() => parseCanvasPaint({ ...origin, opacity: -0.1 })).toThrow()
    expect(() => parseCanvasPaint({ ...origin, weight: 2 })).toThrow()
    expect(() => parseCanvasPaint({ ...origin, weight: 2, cap: "unsupported" }, true)).toThrow()
    expect(
      parseCanvasPaint({ ...origin, weight: 2, align: "CENTER", dashPattern: [2, 1] }, true)
    ).toMatchObject({ align: "CENTER", weight: 2, dashPattern: [2, 1] })
    expect(parseCanvasPaint({ color: "#AA0010" })).toMatchObject({
      type: "SOLID",
      opacity: 1,
      visible: true
    })
  })

  it("parses nested color functions, hard stops, pixel stops, radial sizes and conic angles", () => {
    const layers = splitCss(
      'url("a,b.png"), linear-gradient(90deg, rgba(255,0,0,.55) 20px, #fff 20px, rgb(0 0 255 / 100%))',
      "comma"
    )
    expect(layers).toHaveLength(2)
    const linear = parseCssGradient(layers[1], box)!
    expect(linear.gradientStops.map((stop) => stop.position)).toEqual([0.1, 0.1, 1])
    expect(linear.gradientStops[0].color).toEqual(red)
    expect(cssGradient(linear, box)).toContain("linear-gradient(90deg")
    const radial = parseCssGradient(
      "radial-gradient(ellipse 80px 32px at 25% 70%, white, rgba(0,0,255,.5))",
      box
    )!
    expect(cssGradient(radial, box)).toContain("80px 32px at 25% 70%")
    const conic = parseCssGradient(
      "conic-gradient(from 0.25turn at center, red 90deg, blue 1turn)",
      box
    )!
    expect(conic.gradientStops.map((stop) => stop.position)).toEqual([0.25, 1])
    expect(cssGradient(conic, box)).toContain("conic-gradient(from 90deg")
    expect(cssGradient({ ...radial, type: "GRADIENT_DIAMOND" }, box)).toBeUndefined()
    expect(
      cssGradient({ ...radial, gradientTransform: { ...radial.gradientTransform, m01: 0.3 } }, box)
    ).toBeUndefined()
    expect(
      parseCssGradient("linear-gradient(red, url(https://example.test/x))", box)
    ).toBeUndefined()
  })
})
