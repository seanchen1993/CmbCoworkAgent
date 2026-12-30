import ctypes as c
import errno
import json
import io
from contextlib import redirect_stdout
from pathlib import Path
import sys
import types


# Install before vendor imports and user code. Default EPERM blocks socket,
# clone, exec, ptrace, mount, io_uring and changes to hard limits.
def restrict():
    import resource
    if sys.platform != "darwin":
        resource.setrlimit(resource.RLIMIT_AS, (1024**3, 1024**3))
    for limit, value in [(resource.RLIMIT_CPU, 45 if sys.argv[1] == "check" else 240),
                         (resource.RLIMIT_FSIZE, 64*1024**2), (resource.RLIMIT_NOFILE, 96),
                         (resource.RLIMIT_CORE, 0)]:
        resource.setrlimit(limit, (value, value))
    if sys.platform == "darwin":
        resource.setrlimit(resource.RLIMIT_NPROC, (0, 0))
        return
    lib = c.CDLL("/base/file-sandbox/lib/libseccomp.so.2")
    lib.seccomp_init.restype = c.c_void_p
    ctx = c.c_void_p(lib.seccomp_init(0x50001))
    if not ctx:
        raise RuntimeError()
    for name in """
        read write readv writev close open openat stat fstat lstat newfstatat statx
        lseek pread64 pwrite64 access faccessat getdents64 readlink readlinkat
        mkdir mkdirat rmdir unlink unlinkat rename renameat ftruncate truncate
        getcwd chdir fsync fdatasync fcntl flock dup dup2 dup3 umask
        brk mmap mprotect madvise mremap munmap futex sched_yield sched_getaffinity
        clock_gettime clock_getres gettimeofday nanosleep clock_nanosleep times
        rt_sigaction rt_sigreturn rt_sigprocmask sigaltstack
        getuid geteuid getgid getegid getpid getppid gettid uname sysinfo
        getrandom getrusage getrlimit exit exit_group
    """.split():
        nr = lib.seccomp_syscall_resolve_name(name.encode())
        if nr < 0 or lib.seccomp_rule_add(ctx, 0x7fff0000, nr, 0) != 0:
            raise RuntimeError()
    # Keep ioctl blocked. ENOTTY lets CPython fall back to fcntl for
    # close-on-exec when opening a file via a custom opener (e.g. tempfile).
    ioctl = lib.seccomp_syscall_resolve_name(b"ioctl")
    if ioctl < 0 or lib.seccomp_rule_add(ctx, 0x50000 | errno.ENOTTY, ioctl, 0) != 0:
        raise RuntimeError()
    if lib.seccomp_load(ctx) != 0:
        raise RuntimeError()


def check_image(path, fmt):
    from PIL import Image
    with Image.open(path, formats=["PNG" if fmt == "png" else "JPEG"]) as image:
        if image.width*image.height > 16000000 or getattr(image,"is_animated",False):
            raise ValueError()
        image.load()


def check_office(path, fmt):
    import io
    import re
    import zipfile
    import xml.etree.ElementTree as ET
    from urllib.parse import unquote
    with zipfile.ZipFile(path) as archive:
        names = set()
        total = 0
        for item in archive.infolist():
            name = item.filename
            total += item.file_size
            if total > 128*1024**2:
                sys.exit(79)
            if (len(names) >= 2048 or item.flag_bits & 1 or
                name.lower() in names or name.startswith("/") or ".." in name.split("/") or
                "\\" in name or ":" in name or item.orig_filename != name):
                raise ValueError()
            names.add(name.lower())
            if item.is_dir():
                continue
            data = archive.read(item)
            if name.lower().endswith((".jpg", ".jpeg", ".png")):
                check_image(io.BytesIO(data), name.split(".")[-1].lower())
                continue
            # The bundled python-pptx 1.0.2 template includes one printer settings blob.
            if fmt == "pptx" and name == "ppt/printerSettings/printerSettings1.bin":
                import hashlib
                if hashlib.sha256(data).hexdigest() == "d7768f87e07d29634782e448ece1cddd05a52b9499254222b1190bc8f6dc579e":
                    continue
            if not name.endswith((".rels", ".xml")):
                raise ValueError()
            text = data.decode("utf-8-sig")
            if "<!" in text or "\0" in text:
                raise ValueError()
            if re.search(r"""<\?xml[^>]*encoding\s*=\s*["'](?!utf-8["'])""", text, re.I):
                raise ValueError()
            root = ET.fromstring(text)
            for node in root.iter():
                tag = node.tag.split("}")[-1].lower()
                # Table columns and pivot fields can carry executable formulas
                # outside cell <f> nodes, including namespaced attributes.
                if "formula" in tag or any("formula" in key.split("}")[-1].lower()
                                           for key in node.attrib):
                    raise ValueError()
                if tag in {"f","definedname","fldsimple","ddelink","externalbook",
                           "querytable","webpr","dbpr","olelink","macrosheet","dialogsheet",
                           "instrtext","fldchar","oleobject","object","control","altchunk",
                           "externalreference","connection","hyperlink","script","hlinkclick","hlinkhover"}:
                    raise ValueError()
                if tag == "relationship":
                    target = unquote(node.get("Target", ""))
                    if (node.get("TargetMode","Internal") != "Internal" or not target or
                        ":" in target or "//" in target or "\\" in target):
                        raise ValueError()
                content = node.get("ContentType","").lower()
                if any(term in content for term in ("macro","vba","activex","oleobject")):
                    raise ValueError()
    if fmt == "xlsx":
        from openpyxl import load_workbook
        book = load_workbook(path, keep_links=False)
        if not book.worksheets:
            raise ValueError()
        book.close()
    elif fmt == "docx":
        from docx import Document
        Document(path)
    else:
        from pptx import Presentation
        if not len(Presentation(path).slides):
            raise ValueError()


def verify(path):
    fmt = path.suffix[1:]
    if fmt in ("png","jpg","jpeg"):
        check_image(path, fmt)
    elif fmt == "pdf":
        import pypdfium2 as pdfium
        with pdfium.PdfDocument(path) as doc:
            if not 1 <= len(doc) <= 64:
                raise ValueError()
    elif fmt in ("xlsx","docx","pptx"):
        check_office(path, fmt)
    else:
        text = path.read_bytes().decode("utf-8") if fmt == "jsonl" else path.read_text("utf-8-sig")
        if "\0" in text:
            raise ValueError()
        if fmt == "json":
            json.dumps(json.loads(text), allow_nan=False)
        elif fmt == "jsonl":
            if "\r" in text.replace("\r\n", ""):
                raise ValueError()
            for line in text.removesuffix("\n").split("\n"):
                json.dumps(json.loads(line), allow_nan=False)
        elif fmt in ("csv","tsv"):
            check_delimited(text, "," if fmt == "csv" else "\t")


def check_delimited(text, delimiter):
    import csv
    import io
    import re
    import unicodedata

    # A spreadsheet can ignore the extension and infer its own dialect.
    # Check physical boundaries too, even inside a quoted multiline field.
    normalized = unicodedata.normalize("NFKC", text)
    normalized = re.sub(r"[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]", "", normalized)
    if re.search(r'(?im)^[^\S\n]*(?:"[^\S\n]*)?sep\s*=', normalized) or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", text):
        raise ValueError()
    # Inspect the same physical fields without allocating a full list for large CSVs.
    for part in re.finditer(r"[^,;\t|\r\n]+", normalized):
        value = re.sub(r'^[\s"]+', '', part.group()).rstrip().rstrip('"').rstrip()
        if value.startswith(("=", "+", "-", "@")):
            if not re.fullmatch(r"[+-](?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?", value):
                raise ValueError()
    for row in csv.reader(io.StringIO(text), delimiter=delimiter, strict=True):
        for cell in row:
            if cell.lstrip().startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠")):
                float(cell)


class Console(io.StringIO):
    # Keep memory bounded even for scripts which print entire documents.
    encoding = "utf-8"

    def reconfigure(self, *, encoding=None, **kwargs):
        if encoding:
            import codecs
            codecs.lookup(encoding)

    def write(self, text):
        room = max(0, self.limit + 1 - self.tell())
        super().write(text[:room])
        return len(text)

    def result(self):
        text = self.getvalue()
        if len(json.dumps(text, ensure_ascii=False).encode()) <= self.limit:
            return text
        # Keep a prefix that fits the model's JSON byte budget, including escapes.
        low, high = 0, len(text)
        while low + 1 < high:
            mid = (low + high) // 2
            if len(json.dumps(text[:mid], ensure_ascii=False).encode()) <= self.limit - 100:
                low = mid
            else:
                high = mid
        return text[:low] + "\n[输出已截断，请分段或汇总]"


class ReportTooLarge(OverflowError):
    pass


def report(value):
    global reported
    data = json.dumps(value, ensure_ascii=False, allow_nan=False).encode()
    if len(data) > 65536:
        if not outputs:
            raise ReportTooLarge()
        data = json.dumps("报告过大，未回传内容。需要时请单独汇总。").encode()
    (job_dir / "report").write_bytes(data)
    reported = True


def diagnostic(error, line):
    # Extract facts only. Never copy exception text, paths, data values or locals.
    import re
    info = {"kind": type(error).__name__[:64], "line": line}
    if type(error) is AttributeError:
        info["owner"] = type(error.obj).__name__[:48]
        info["member"] = error.name
    elif type(error) is ModuleNotFoundError:
        info["module"] = error.name
    elif type(error) is TypeError and error.args and type(error.args[0]) is str:
        msg = error.args[0][:256]
        match = re.fullmatch(r"Object of type (\w+) is not JSON serializable", msg)
        if match:
            info["jsonType"] = match[1]
        match = re.search(r"got an unexpected keyword argument '(\w+)'$", msg)
        if not match:
            match = re.match(r"'(\w+)' is an invalid keyword argument for ", msg)
        if match:
            info["keyword"] = match[1]
    return {k: v for k, v in info.items() if k == "line" or
            (type(v) is str and re.fullmatch(r"[a-zA-Z_]\w{0,63}", v, re.ASCII))}


if __name__ == "__main__":
    try:
        if sys.platform != "win32":
            restrict()
    except BaseException:
        sys.exit(70)
    import site
    if sys.platform in ("win32", "darwin"):
        work, base, extra = sys.argv[2:5]
    else:
        work, base, extra = "/", "/base", "/extra"
    job_dir = Path(work)
    sys.path.extend([str(Path(base) / "vendor"), *site.getsitepackages()])
    if extra not in ("-", ""):
        sys.path.append(extra)
    config = json.loads((job_dir / "job").read_bytes())
    outputs = {key: Path(path) for key,path in config["outputs"].items()}
    if sys.platform == "linux":
        # End startup diagnostics before any script or output validation runs.
        import os
        os.write(2, b"\0")
        os.dup2(1, 2)
    if sys.argv[1] == "check":
        try:
            for path in outputs.values():
                verify(path)
        except MemoryError:
            sys.exit(72)
    else:
        if sys.platform == "win32":
            # AppContainer permits scratch files, not subdirectories. CPython
            # treats a denied mkdir as a name collision and retries up to INT_MAX.
            import tempfile
            tempfile.TMP_MAX = min(tempfile.TMP_MAX, 100)
        kit = sys.modules["filekit"] = types.ModuleType("filekit")
        kit.inputs = {key: Path(path) for key,path in config["inputs"].items()}
        kit.output = outputs.__getitem__
        kit.report = report
        reported = False
        console = Console()
        console.limit = config.get('printLimit', 12000)
        scope = {"__name__": "__main__", "inputs": kit.inputs, "report": report, "output": kit.output}
        try:
            with redirect_stdout(console):
                exec(compile(config["source"], "<program>", "exec"), scope)
            if not reported and console.tell():
                report(console.result())
        except MemoryError:
            sys.exit(72)
        except ReportTooLarge:
            sys.exit(74)
        except Exception as error:
            if isinstance(error, OSError):
                if error.errno == errno.EFBIG:
                    sys.exit(77)
                if error.errno == errno.ENOSPC:
                    sys.exit(78)
            # Never serialize exception values, filenames, locals or traceback text.
            line = error.lineno if isinstance(error, SyntaxError) else 0
            frame = error.__traceback__
            while frame:
                if frame.tb_frame.f_code.co_filename == "<program>":
                    line = frame.tb_lineno
                frame = frame.tb_next
            report(diagnostic(error, line))
            sys.exit(71 if isinstance(error, ImportError) else
                     73 if isinstance(error, PermissionError) else 1)
