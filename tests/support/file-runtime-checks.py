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


class StaticOutputs(unittest.TestCase):
    def test_plain_table(self):
        checks["check_office"](table(), "xlsx")

    def test_table_formulas(self):
        for field in ("calculatedColumnFormula", "totalsRowFormula"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                checks["check_office"](table(**{field: TableFormula(attr_text="1+1")}), "xlsx")

    def test_pivot_attribute(self):
        buf = table()
        with ZipFile(buf, "a") as archive:
            archive.writestr("xl/pivotCache/pivotCacheDefinition1.xml",
                             '<cacheField name="a" formula="1+1"/>')
        with self.assertRaises(ValueError):
            checks["check_office"](buf, "xlsx")

    def test_regional_separators(self):
        for body in ["sep=;\nlabel;=1+1", "a; +1+1", 'a,"@test"', "a\t＝1+1"]:
            with self.subTest(body=body), self.assertRaises(ValueError):
                checks["check_delimited"](body, ",")
        checks["check_delimited"]("a,b\n1,-2.5", ",")


if __name__ == "__main__":
    unittest.main()
