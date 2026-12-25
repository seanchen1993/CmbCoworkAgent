# Fixed export pass in a fresh sandbox. Only rendered RGB pixels cross
# from the program's document into the file delivered to the user.
import math
import pypdfium2 as pdfium

for key, source in inputs.items():
    pages = []
    with pdfium.PdfDocument(source) as document:
        if not 1 <= len(document) <= 64:
            raise ValueError()
        remaining = 32_000_000
        for page in document:
            width, height = (math.ceil(n * 1.5) for n in page.get_size())
            remaining -= width * height
            if min(width, height) < 1 or max(width, height) > 8192 or remaining < 0:
                raise ValueError()
            bitmap = page.render(scale=1.5, draw_annots=False)
            pages.append(bitmap.to_pil().convert("RGB"))
            bitmap.close()
            page.close()
    pages[0].save(output(key), "PDF", save_all=True, append_images=pages[1:],
                  resolution=108, quality=90, title="")
