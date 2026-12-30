"""Run after format-native.ps1 with the same directory. Requires Pillow,
python-docx, openpyxl, python-pptx and reportlab. Generates synthetic data only.
"""
import json
import random
import string
import sys
import zipfile
from pathlib import Path

from docx import Document
from openpyxl import Workbook
from PIL import Image
from pptx import Presentation
from pptx.chart.data import ChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches
from reportlab.pdfgen import canvas

root = Path(sys.argv[1])
files = root / 'files'
expected = json.loads((root / 'native.json').read_text('utf8'))
assert set(expected) == {p.name for p in files.iterdir()}
rng = random.SystemRandom()


def marks(name):
    entry = expected[name] = {
        k: k.upper() + '_' + str(rng.randrange(100000, 1000000))
        for k in ('head', 'mid', 'tail')
    }
    return list(entry.values())


def records(name, count):
    h, m, t = marks(name)
    for i in range(count):
        check = {0: h, count // 2: m, count - 1: t}.get(i, '')
        yield f'REC_{i+1:03} {check} ' + ' '.join(
            ''.join(rng.choices(string.ascii_lowercase, k=9)) for _ in range(105)
        )


exts = """c conf cpp cs css csv go htm html ini java js json jsonl jsx kt log md php properties
ps1 py rb rs sh sql swift toml ts tsv tsx txt vue xml yaml yml""".split()
for name in [f'data.{ext}' for ext in exts] + [
    'README', '.env', 'upper.MD', 'BOM.txt', 'wide.txt', 'GBK.txt', 'GBK.py'
]:
    keys = marks(name)
    data = '\n'.join('数据核对 ' + key for key in keys)
    if name in ('data.htm', 'data.html'):
        data = f'<html><body>{data}<script>MATRIX_SCRIPT_SECRET</script></body></html>'
    if name in ('data.json', 'data.jsonl'):
        data = json.dumps(keys)
    if name in ('data.tsv', 'data.csv'):
        data = ('\t' if name.endswith('tsv') else ',').join(keys)
    enc = {'GBK': 'gbk', 'BOM': 'utf-8-sig', 'wide': 'utf-16'}.get(name.split('.')[0], 'utf8')
    (files / name).write_bytes(data.encode(enc))

(files / 'long.txt').write_text('\n'.join(records('long.txt', 155)), encoding='utf8')
for ext in ('docx', 'xlsx', 'pdf', 'pptx'):
    name = 'broken.' + ext
    expected[name] = {}
    (files / name).write_bytes(b'PK\x03\x04\x00\xff\x00\x00')
expected['zero.txt'] = {}
(files / 'zero.txt').touch()
expected['bundle.zip'] = {}
with zipfile.ZipFile(files / 'bundle.zip', 'w') as z:
    z.writestr('test.txt', 'MATRIX_HIDDEN_VALUE')

for ext in ('bmp', 'gif', 'jpeg', 'jpg', 'png', 'tiff', 'webp'):
    name = 'sample.' + ext
    expected[name] = {}
    Image.new('RGB', (96, 96), 'blue').save(files / name)

colors = []
for i in range(40):
    path = root / f'page{i}.png'
    Image.new('RGB', (96, 96), 'blue' if i in (2, 39) else (255, i, 0)).save(path)
    colors.append(str(path))

for name in ('long.pptx', 'mixed.pptx', 'many.pptx', 'charts.pptx', 'hidden.pptx', 'images.pptx'):
    deck = Presentation()
    count = {'many.pptx': 40, 'long.pptx': 145}.get(name, 3)
    if name == 'images.pptx':
        rows = [''] * 3
        expected[name] = {}
    elif name == 'many.pptx':
        h, m, t = marks(name)
        rows = [f"PAGE_{i+1} " + {0: h, 20: m, 39: t}.get(i, '') for i in range(count)]
    else:
        rows = list(records(name, count)) if count > 3 else marks(name)
    for i, row in enumerate(rows):
        slide = deck.slides.add_slide(deck.slide_layouts[6])
        shapes = slide.shapes
        if name == 'hidden.pptx' and i == 1:
            slide._element.set('show', '0')
        if name == 'charts.pptx' and i == 1:
            data = ChartData()
            data.categories = ['A', row, 'C']
            data.add_series('Total', (1, 2, 3))
            shapes.add_chart(XL_CHART_TYPE.COLUMN_CLUSTERED, 0, 0, Inches(6), Inches(4), data)
        elif name == 'mixed.pptx' and i == 1:
            shapes.add_table(2, 2, 0, 0, Inches(6), Inches(2)).table.cell(0, 1).text = row
        elif row:
            if name == 'mixed.pptx':
                shapes = shapes.add_group_shape().shapes
            shapes.add_textbox(0, 0, Inches(9), Inches(6)).text = row
        if name in ('images.pptx', 'mixed.pptx', 'many.pptx'):
            slide.shapes.add_picture(colors[1 if name == "many.pptx" and i == 2 else i], 0, Inches(4))
        slide.notes_slide.notes_text_frame.text = 'MATRIX_HIDDEN_VALUE'
    deck.save(files / name)

for name in ('openpyxl.xlsx', 'formulas.xlsx', 'long.xlsx', 'sheets.xlsx'):
    wb = Workbook()
    sheet = wb.active
    if name == 'long.xlsx':
        for row in records(name, 155):
            sheet.append([row])
    else:
        h, m, t = marks(name)
        sheet['A1'] = h
        if name == 'sheets.xlsx':
            sheet = wb.create_sheet()
            private = wb.create_sheet()
            private['A1'] = 'MATRIX_HIDDEN_VALUE'
            private.sheet_state = 'hidden'
        sheet.merge_cells('B2:D2')
        sheet['B2'] = m
        if name == 'formulas.xlsx':
            sheet['A3'] = '=3+5'
        if name == 'sheets.xlsx':
            sheet = wb.create_sheet()
        sheet['A5'] = t
    wb.save(files / name)

doc = Document()
h, m, t = marks('table.docx')
doc.add_paragraph(h)
doc.add_table(2, 2).cell(1, 1).text = m
doc.add_paragraph(t)
doc.save(files / 'table.docx')
doc = Document()
for row in records('long.docx', 155):
    doc.add_paragraph(row)
doc.save(files / 'long.docx')

for name in ('data.pdf', 'scanned.pdf', 'long.pdf'):
    pdf = canvas.Canvas(str(files / name))
    if name == 'scanned.pdf':
        expected[name] = {}
        for i in range(3):
            pdf.drawImage(colors[i], 0, 0, 590, 842)
            pdf.showPage()
    else:
        for row in (records(name, 143) if name == 'long.pdf' else marks(name)):
            for j in range(0, len(row), 72):
                pdf.drawString(12, 810 - j / 4, row[j:j + 72])
            pdf.showPage()
    pdf.save()

assert len(expected) == 87 and set(expected) == {p.name for p in files.iterdir()}
# The matrix builds this Word sample per run using the shared Node fixture.
marks('cropped-text.docx')
(root / 'expected.json').write_text(json.dumps(expected, indent=2), encoding='utf8')
