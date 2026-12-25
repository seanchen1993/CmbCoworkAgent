import AdmZip from "adm-zip"
import XLSX from "xlsx"

const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const packageRelationships = "http://schemas.openxmlformats.org/package/2006/relationships"
const relationship = (id, type, target) =>
  '<Relationship Id="' + id + '" Type="' + office + '/' + type + '" Target="' + target + '"/>'
const relationships = (...entries) =>
  '<Relationships xmlns="' + packageRelationships + '">' + entries.join("") + '</Relationships>'
const add = (zip, path, value) => zip.addFile(path, Buffer.from(value))

export function visualDocx(pngs, { imageOnly = false, missingRelationship = false } = {}) {
  const zip = new AdmZip()
  const image = index => '<w:drawing><wp:inline><wp:docPr id="' + index +
    '" name="Image"/><a:graphic><a:graphicData><pic:pic><pic:blipFill><a:blip r:embed="pic' +
    index + '"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>'
  const p = body => '<w:p><w:r>' + body + '</w:r></w:p>'
  const body = [...pngs.keys()].map(index => {
    const text = imageOnly ? "" : '<w:t>Row ' + (index + 1) + '</w:t>'
    return index === 1
      ? '<w:tbl><w:tr><w:tc>' + p(text + image(index)) + '</w:tc></w:tr></w:tbl>'
      : p(text + image(index))
  }).join("")
  add(zip, "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="png" ContentType="image/png"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  add(zip, "word/document.xml",
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
    'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:r="' + office +
    '"><w:body>' + body + '</w:body></w:document>')
  add(zip, "word/_rels/document.xml.rels", relationships(...pngs.flatMap((png, index) => {
    if (missingRelationship && index === 0) return []
    if (png) add(zip, "word/media/p" + index + ".png", png)
    return [relationship("pic" + index, "image", "media/p" + index + ".png")]
  })))
  return zip.toBuffer()
}

// Static cropped text fixture. The hidden runs must never reach preview, tools or search.
export function croppedWord(texts, corrupt = false, render = false) {
  const record = (type, size, ...fields) => {
    const data = Buffer.alloc(size)
    ;[type, size, ...fields].forEach((v, i) => data.writeInt32LE(v, i * 4))
    return data
  }
  const run = (y, text) => {
    const n = text.length
    const dx = Math.ceil((76 + 2 * n) / 4) * 4
    const step = render ? 60 : 1
    const data = record(84, dx + 4 * n, 5, y - (render ? 64 : 2), 5 + n * step - 1, y + (render ? 15 : 1),
      1, 0, 0, 5, y, n, 76, 4, 0, 0, 10000, render ? 400 : 100, dx)
    data.write(text, 76, "utf16le")
    for (let i = 0; i < n; i++) data.writeInt32LE(step, dx + i * 4)
    return data
  }
  const zip = new AdmZip(visualDocx(texts.map(() => Buffer.from("dummy"))))
  const replace = (part, from, to) =>
    zip.updateFile(part, Buffer.from(zip.readAsText(part).replaceAll(from, to)))
  replace("word/document.xml", "</pic:blipFill>",
    '<a:srcRect l="0" t="30000" r="0" b="30000"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>')
  replace("word/_rels/document.xml.rels", ".png", ".emf")
  replace("[Content_Types].xml", 'Extension="png" ContentType="image/png"',
    'Extension="emf" ContentType="image/x-emf"')
  texts.forEach((text, index) => {
    const header = record(1, 88, 0, 0, 9999, 99, 0, 0, 100000, 1000, 0x464d4520, 0, 0, 6)
    ;[10000, 100, 1000, 10].forEach((v, i) => header.writeInt32LE(v, 72 + i * 4))
    if (render) {
      ;[639, 399, 0, 0, 6400, 4000].forEach((v, i) => header.writeInt32LE(v, 16 + i * 4))
      ;[640, 400, 64, 40].forEach((v, i) => header.writeInt32LE(v, 72 + i * 4))
      header.writeInt32LE(7, 52)
    }
    const visible = run(render ? 222 : 50, text)
    if (corrupt) visible.writeInt32LE(99999, 48)
    const emf = Buffer.concat([header, record(22, 12, 24), run(10, "MATRIX_HIDDEN_VALUE"),
      ...(render ? [record(24, 12, 0xff0000)] : []),
      visible, run(render ? 370 : 90, "PRIVATE"), record(14, 20, 0, 16, 20)])
    emf.writeInt32LE(emf.length, 48)
    zip.deleteFile("word/media/p" + index + ".png")
    zip.addFile("word/media/p" + index + ".emf", emf)
  })
  return zip.toBuffer()
}

// Mixed drawings in the body, including an EMF that must never be expanded.
// Exercise both entry and aggregate limits. Only one of the vector parts is referenced.
export function mixedWordDrawings(first, last, mode = "single") {
  const giant = Buffer.from(first)
  giant.writeUInt32BE(6200, 16)
  giant.writeUInt32BE(4100, 20)
  const zip = new AdmZip(visualDocx([first, null, giant, last]))
  const types = "[Content_Types].xml"
  const rels = "word/_rels/document.xml.rels"
  zip.updateFile(types, Buffer.from(zip.readAsText(types).replace("</Types>",
    '<Default Extension="emf" ContentType="image/x-emf"/></Types>')))
  zip.updateFile(rels, Buffer.from(zip.readAsText(rels).replace("p1.png", "p1.emf")))
  const names = ["word/media/p1.emf"]
  if (mode === "total") names.push("word/media/extra1.emf", "word/media/extra2.emf")
  for (const name of names) zip.addFile(name, Buffer.from("vector"))
  const data = zip.toBuffer()
  if (mode !== "small") {
    for (const name of names) {
      const header = data.lastIndexOf(Buffer.from(name)) - 46
      if (data.readUInt32LE(header) !== 0x02014b50) throw new Error("missing EMF header")
      data.writeUInt32LE((mode === "total" ? 23 : 65) * 1024 * 1024, header + 24)
    }
  }
  return data
}

// The public image comes last. Omitting any hidden anchor must never expose
// the red pixels of that anchor in place of the blue image at A1.
export async function mixedWorkbook() {
  const { default: sharp } = await import("sharp")
  const tile = background => sharp({ create: { width: 15, height: 10, channels: 3, background } }).png().toBuffer()
  const zip = new AdmZip(visualXlsx(await tile("blue")))
  const update = (path, change) => zip.updateFile(path, Buffer.from(change(zip.readAsText(path))))
  const cell = (address, text) => '<c r="' + address + '" t="str"><v>' + text + '</v></c>'
  update("xl/worksheets/sheet1.xml", xml => xml.replaceAll("A1:B1", "A1:D3")
    .replace(/<sheetData>.*?<\/sheetData>/s,
      '<cols><col min="2" max="2" width="0" hidden="1" customWidth="1"/></cols><sheetData>' +
      '<row r="1">' + cell("A1", "PUBLIC_HEADER") + cell("B1", "SECRET_COLUMN") + '</row>' +
      '<row r="2" ht="0" hidden="1">' + cell("A2", "SECRET_ROW") + '</row>' +
      '<row r="3">' + cell("C3", "PUBLIC_TAIL") + cell("D3", "SECRET_COVERED") + '</row></sheetData>' +
      '<mergeCells count="1"><mergeCell ref="C3:D3"/></mergeCells>'))
  zip.addFile("xl/media/private.png", await tile("red"))
  update("xl/drawings/_rels/drawing1.xml.rels", xml => xml.replace("</Relationships>",
    '<Relationship Id="private" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" ' +
    'Target="../media/private.png"/></Relationships>'))
  const anchor = (row, col, index, rel, hidden = false) =>
    '<xdr:oneCellAnchor><xdr:from><xdr:col>' + col + '</xdr:col><xdr:row>' + row + '</xdr:row></xdr:from>' +
    '<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="' + index + '" name="tile"' + (hidden ? ' hidden="1"' : '') +
    '/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="' + rel + '"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor>'
  update("xl/drawings/drawing1.xml", xml => xml.replace(/<xdr:oneCellAnchor>.*?<\/xdr:absoluteAnchor>/s,
    anchor(1, 0, 1, "private") + anchor(0, 1, 2, "private") + anchor(2, 2, 3, "private", true) +
    anchor(0, 0, 4, "pic")))
  return zip.toBuffer()
}

export function visualXlsx(png) {
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Code", 147]]), "Report")
  const zip = new AdmZip(XLSX.write(book, { type: "buffer", bookType: "xlsx" }))
  const sheet = zip.readAsText("xl/worksheets/sheet1.xml")
  add(zip, "xl/worksheets/sheet1.xml", sheet.replace("</worksheet>",
    '<drawing xmlns:r="' + office + '" r:id="drawing1"/></worksheet>'))
  add(zip, "xl/worksheets/_rels/sheet1.xml.rels",
    relationships(relationship("drawing1", "drawing", "../drawings/drawing1.xml")))
  add(zip, "xl/drawings/drawing1.xml",
    '<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" ' +
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="' + office + '">' +
    '<xdr:oneCellAnchor><xdr:from><xdr:col>2</xdr:col><xdr:row>4</xdr:row></xdr:from>' +
    '<xdr:pic><xdr:blipFill><a:blip r:embed="pic"/></xdr:blipFill></xdr:pic></xdr:oneCellAnchor>' +
    '<xdr:absoluteAnchor><xdr:graphicFrame><c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart"/>' +
    '</xdr:graphicFrame></xdr:absoluteAnchor></xdr:wsDr>')
  add(zip, "xl/drawings/_rels/drawing1.xml.rels", relationships(relationship("pic", "image", "../media/p.png")))
  add(zip, "xl/media/p.png", png)
  return zip.toBuffer()
}

/** Real, self-contained page streams with a text layer and red vector figure. */
export function visualPdf(count = 1, scan = false) {
  const ids = Array.from({ length: count }, (_, i) => 4 + 2 * i)
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count " + count + " /Kids [" + ids.map(id => id + " 0 R").join(" ") + "] >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ]
  for (const [index, id] of ids.entries()) {
    const stream = (scan ? "" : "BT /F1 12 Tf 20 160 Td (D3_PAGE_" + (index + 1) + ") Tj ET\n") +
      (scan ? "q 100 0 0 100 20 20 cm BI /W 1 /H 1 /CS /RGB /BPC 8 /F /AHx ID FF0000> EI Q\n"
        : "1 0 0 rg 20 20 100 100 re f\n") +
      (index === 16 ? "0 0 1 rg 200 70 60 60 re f\n" : "")
    objects.push("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] " +
      "/Resources << /Font << /F1 3 0 R >> >> /Contents " + (id + 1) + " 0 R >>",
    "<< /Length " + stream.length + " >>\nstream\n" + stream + "endstream")
  }
  let pdf = "%PDF-1.7\n%D3_HIDDEN\n"
  const xref = ["0000000000 65535 f "]
  for (const object of objects) {
    const offset = pdf.length
    pdf += xref.length + " 0 obj\n" + object + "\nendobj\n"
    xref.push(String(offset).padStart(10, "0") + " 00000 n ")
  }
  return Buffer.from(pdf + "xref\n0 " + xref.length + "\n" + xref.join("\n") +
    "\ntrailer\n<< /Size " + xref.length + " /Root 1 0 R >>\nstartxref\n" + pdf.length + "\n%%EOF\n")
}

export function visualPptx(png, count = 1) {
  const zip = new AdmZip()
  const ids = Array.from({ length: count }, (_, i) => i + 1)
  const ns = ' xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"' +
    ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="' + office + '"'
  const ppt = "application/vnd.openxmlformats-officedocument.presentationml."
  add(zip, "[Content_Types].xml",
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="png" ContentType="image/png"/><Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/ppt/presentation.xml" ContentType="' + ppt + 'presentation.main+xml"/>' +
    ids.map(i => '<Override PartName="/ppt/slides/slide' + i + '.xml" ContentType="' + ppt + 'slide+xml"/>').join("") + '</Types>')
  add(zip, "_rels/.rels", relationships(relationship("doc", "officeDocument", "ppt/presentation.xml")))
  add(zip, "ppt/presentation.xml", '<p:presentation' + ns + '><p:sldIdLst>' +
    ids.map(i => '<p:sldId id="' + (255 + i) + '" r:id="s' + i + '"/>').join("") + '</p:sldIdLst></p:presentation>')
  add(zip, "ppt/_rels/presentation.xml.rels", relationships(
    ...ids.map(i => relationship("s" + i, "slide", "slides/slide" + i + ".xml"))))
  add(zip, "ppt/media/image1.png", png)
  add(zip, "ppt/notesSlides/notesSlide1.xml", '<p:notes' + ns + '><a:t>D3_HIDDEN</a:t></p:notes>')
  for (const i of ids) {
    add(zip, "ppt/slides/slide" + i + ".xml", '<p:sld' + ns + '><p:cSld><p:spTree>' +
      '<p:sp><p:txBody><a:p><a:r><a:t>D3_SLIDE_' + i + '</a:t></a:r></a:p></p:txBody></p:sp>' +
      '<p:pic><p:blipFill><a:blip r:embed="img"/></p:blipFill></p:pic>' +
      '</p:spTree></p:cSld></p:sld>')
    add(zip, "ppt/slides/_rels/slide" + i + ".xml.rels",
      relationships(relationship("img", "image", "../media/image1.png")))
  }
  return zip.toBuffer()
}

// The first object at C2 cannot be opened. C5 is a distinct authored PNG.
export function mixedSheetDrawings(png, first) {
  const zip = new AdmZip(visualXlsx(png))
  const doc = "xl/drawings/drawing1.xml"
  const rels = "xl/drawings/_rels/drawing1.xml.rels"
  const link = '<a:blip r:embed="first"/>'
  const drawing = '<xdr:oneCellAnchor><xdr:from><xdr:col>2</xdr:col><xdr:row>1</xdr:row></xdr:from>' +
    '<xdr:pic><xdr:blipFill>' + (first === "broken" ? "" : link) +
    '</xdr:blipFill></xdr:pic></xdr:oneCellAnchor>'
  zip.updateFile(doc, Buffer.from(zip.readAsText(doc).replace("<xdr:oneCellAnchor>",
    drawing + "<xdr:oneCellAnchor>")))
  const target = first === "emf" ? "first.emf" : "first.png"
  if (first === "emf") add(zip, "xl/media/first.emf", "vector")
  const ref = relationship("first", "image", "../media/" + target)
  const entry = first === "external" ? ref.replace('Target="../media/first.png"',
    'TargetMode="External" Target="https://example.invalid/ignored.png"')
    : first === "missing" ? ""
    : first === "duplicate" ? ref + relationship("first", "image", "../media/p.png") : ref
  zip.updateFile(rels, Buffer.from(zip.readAsText(rels).replace("</Relationships>",
    entry + "</Relationships>")))
  return zip.toBuffer()
}
