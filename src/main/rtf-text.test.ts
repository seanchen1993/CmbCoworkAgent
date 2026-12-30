import { describe, expect, it } from "vitest"
import { parseRtfText } from "./rtf-text"

const read = (rtf: string) => parseRtfText(Buffer.from(rtf, "latin1"))
const raw = String.raw

describe("RTF visible text", () => {
  it("reads Word's GBK text runs and Unicode fallback without duplicating the ANSI bytes", () => {
    const rtf =
      raw`{\rtf1\ansi\ansicpg936\uc2{\fonttbl{\f0\fcharset134 private;}}\pard` +
      raw`{\rtlch\fcs1 \loch\af3\dbch\f0 \'d1\'f9\'b1\'be} HEAD\par ` +
      raw`\u20013\'d6\'d0\u27573\'b6\'ce MID\line \uc1\u-10179?\u-8704? TAIL}`
    expect(read(rtf)).toBe("样本 HEAD\n中段 MID\n😀 TAIL")
  })

  it("decodes escapes and honors group-scoped formatting", () => {
    expect(read(raw`{\rtf1\ansi\ansicpg1252 Caf\'e9 \{\b X\}\\Y\tab {\i italic}\par End}`)).toBe(
      "Café {X}\\Y\titalic\nEnd"
    )
  })

  it("excludes invisible text, revisions, fields, object bytes, notes, metadata and unknown destinations", () => {
    const rtf =
      raw`{\rtf1\ansi{\info{\author SECRET}}{\header SECRET}{\footer SECRET}\pard HEAD` +
      raw`{\v SECRET{\v0 SECRET}}{\deleted SECRET}{\revised SECRET}{\webhidden SECRET}` +
      raw`{\field{\*\fldinst HYPERLINK https://host.invalid}{\fldrslt SECRET}}` +
      raw`{\object{\*\objdata SECRET}}{\pict\bin4 }{{}}{\annotation SECRET}{\footnote SECRET}` +
      raw`{\*\future SECRET}{\unknown SECRET} TAIL}`
    expect(read(rtf)).toBe("HEAD TAIL")
  })

  it.each([
    raw`{\rtf1\ansi{\stylesheet{\s1\v private}}\pard\s1 SECRET}`,
    raw`{\rtf1\ansi\ansicpg936\'81}`,
    raw`{\rtf1\ansi\ansicpg999 SECRET}`,
    raw`{\rtf1 HEAD\bin4 data}`,
    raw`{\rtf1 HEAD{\pict\bin9000 x}}`,
    raw`{\rtf1 HEAD\unknown SECRET}`,
    raw`{\rtf1 HEAD}EXTRA`,
    raw`{\rtf1 HEAD`,
    raw`{\rtf1 \u-10179?}`,
    raw`{\rtf1 ` + "{".repeat(130) + "HEAD" + "}".repeat(131)
  ])("rejects unverifiable input %#", (input) => {
    expect(() => read(input)).toThrow("RTF")
  })

  it("checks cancellation while parsing a long stream", () => {
    const input = Buffer.from("{\\rtf1 " + "{\\b text}".repeat(2000) + "}")
    let checks = 0
    expect(() =>
      parseRtfText(input, () => {
        if (++checks > 2) throw new Error("cancel")
      })
    ).toThrow("cancel")
  })
})
