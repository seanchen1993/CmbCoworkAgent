"""Host-independent regression fixtures for the output checker. No model code runs."""
from io import BytesIO
from pathlib import Path
from runpy import run_path
import unittest
from zipfile import ZipFile

from openpyxl import Workbook
from openpyxl.worksheet.table import Table, TableColumn, TableFormula

checks = run_path(str(Path(__file__).resolve().parents[2] / "src/main/file-runtime/isolated.py"))


def table(**formula):
    book = Workbook()
    book.active.append(["a", "b"])
    book.active.append([1, 2])
    columns = [TableColumn(id=1, name="a"), TableColumn(id=2, name="b", **formula)]
    book.active.add_table(Table(displayName="T", ref="A1:B2", tableColumns=columns))
    buf = BytesIO()
    book.save(buf)
    return buf


class OutputSafety(unittest.TestCase):
    def test_plain_table(self):
        checks["check_office"](table(), "xlsx")

    def test_table_formulas(self):
        for field in ("calculatedColumnFormula", "totalsRowFormula"):
            checks["check_office"](table(**{field: TableFormula(attr_text="1+1")}), "xlsx")
            with self.subTest(field=field), self.assertRaises(checks["UnsafeOutput"]):
                checks["check_office"](table(**{field: TableFormula(attr_text="WEBSERVICE(A1)")}), "xlsx")

    def test_pivot_attribute(self):
        buf = table()
        with ZipFile(buf, "a") as archive:
            archive.writestr("xl/pivotCache/pivotCacheDefinition1.xml",
                             '<cacheField name="a" formula="RTD(1)"/>')
        with self.assertRaises(ValueError):
            checks["check_office"](buf, "xlsx")

    def test_filter_and_active_content(self):
        book = Workbook()
        sheet = book.active
        sheet.append(["label", "value"])
        sheet.append(["sample", "=SUM(1,2)"])
        sheet.auto_filter.ref = "A1:B2"
        buf = BytesIO()
        book.save(buf)
        checks["check_office"](buf, "xlsx")
        with ZipFile(buf, "a") as archive:
            archive.writestr("xl/vbaProject.bin", b"macro")
        with self.assertRaises(checks["UnsafeOutput"]):
            checks["check_office"](buf, "xlsx")

    def test_local_names_with_formula_punctuation(self):
        for title in ("Run (2)", "Image (2)", "East | West", "O'Brien | Report"):
            with self.subTest(title=title):
                book = Workbook()
                sheet = book.active
                sheet.title = title
                sheet.append(["label", "value"])
                sheet.append(["sample", 1])
                sheet.auto_filter.ref = sheet.dimensions
                buf = BytesIO()
                book.save(buf)
                checks["check_office"](buf, "xlsx")
        scan = checks["check_office_xml"]
        scan("<f>SUM(Items[Run (2)],Items[Sales | 2026],'O''Brien | Report'!A1)</f>")
        for formula in ("RUN('Run (2)'!A1)", "IMAGE(Items[Image (2)])",
                        "cmd|'topic'!A1", "'[1]O''Brien | Report'!A1",
                        """SUM('A"B'!A1,WEBSERVICE(A1),'A"B'!A1)"""):
            with self.subTest(formula=formula), self.assertRaises(checks["UnsafeOutput"]):
                scan(f"<f>{formula}</f>")

    def test_only_dangerous_fields(self):
        scan = checks["check_office_xml"]
        scan(b'<fldSimple instr="PAGE"/>')
        scan(br'<fldSimple instr="MERGEFIELD Link \* MERGEFORMAT"/>')
        scan(br'<fldSimple instr="REF Link \h"/>')
        scan(b'<f>IF(Items[[#This Row],[Name]]=Sheet2!A1,1,0)</f>')
        scan(b'<f>Items[Name]&amp;Sheet2!A1</f>')
        scan(b'<f>TEXTJOIN("|",1,A2:B4)</f>')
        for xml in [b'<f>cmd|something!A1</f>', b'<f>WEBSER&#86;ICE(A1)</f>',
                    b'<definedName>[1]Sheet1!A1</definedName>',
                    b"<f>'[rates.xlsx]Last-quarter data'!A1</f>",
                    b'<fldSimple instr=" LINK Excel.Sheet"/>',
                    b'<p><instrText>DD</instrText><instrText>EAUTO cmd</instrText></p>',
                    b'<Relationship Type="hyperlink" TargetMode="External" Target="file:///a"/>',
                    b'<!DOCTYPE data><data/>']:
            with self.subTest(xml=xml), self.assertRaises(checks["UnsafeOutput"]):
                scan(xml)

    def test_independent_and_split_word_fields(self):
        from docx import Document
        from docx.oxml import parse_xml
        from docx.oxml.ns import nsdecls

        def document(fields):
            buf = BytesIO()
            doc = Document()
            doc.add_paragraph()._p.append(parse_xml(
                f'<w:r {nsdecls("w", "m")}><m:oMath><m:f><m:num/><m:den/></m:f></m:oMath></w:r>'))
            doc.add_paragraph()._p.extend(parse_xml(f'<w:p {nsdecls("w")}>{fields}</w:p>'))
            doc.save(buf)
            return buf

        page = '<w:fldSimple w:instr="PAGE"/>'
        checks["check_office"](document(page), "docx")
        for blocked in ['<w:fldSimple w:instr="INCLUDETEXT https://example.org"/>',
                        '<w:r><w:fldChar w:fldCharType="begin"/></w:r>'
                        '<w:r><w:instrText>INCLUDE</w:instrText></w:r>'
                        '<w:r><w:instrText>TEXT https://example.org</w:instrText></w:r>'
                        '<w:r><w:fldChar w:fldCharType="end"/></w:r>']:
            with self.assertRaises(checks["UnsafeOutput"]) as error:
                checks["check_office"](document(page + blocked), "docx")
            self.assertEqual(error.exception.args, (81,))

    def test_nested_validation_formula(self):
        template = '<formula1 xmlns:x="urn:x"><x:f>{}</x:f></formula1>'
        checks["check_office_xml"](template.format("Sheet2!A1:A10"))
        with self.assertRaises(checks["UnsafeOutput"]):
            checks["check_office_xml"](template.format("WEBSERVICE(A1)"))

    def test_regional_separators(self):
        for body in ["sep=;\nlabel;=1+1", "a; +1+1", 'a,"@test"', "a\t＝1+1"]:
            with self.subTest(body=body), self.assertRaises(ValueError):
                checks["check_delimited"](body)
        checks["check_delimited"]("a,b\n1,-2.5")
        checks["check_delimited"]('a,"partial')


if __name__ == "__main__":
    unittest.main()
