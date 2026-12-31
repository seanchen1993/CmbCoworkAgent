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
        : "1 0 0 rg 20 20 100 100 re f\n")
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
