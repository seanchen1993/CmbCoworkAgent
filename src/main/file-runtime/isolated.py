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


# This runs in a separate, read-only sandbox. Inspect security-sensitive
# metadata only. Never execute model code, render pages or rewrite outputs.
class UnsafeOutput(ValueError):
    pass


def safe_link(value):
    from urllib.parse import urlsplit
    url = urlsplit(value)
    return (url.scheme in ("http", "https") and url.hostname and
            url.username is None and "\\" not in value)


def check_image(path, fmt):
    from PIL import Image
    with Image.open(path, formats=["PNG" if fmt == "png" else "JPEG"]) as image:
        if image.width * image.height > 16000000 or getattr(image, "is_animated", False):
            raise UnsafeOutput(83)


def check_office_xml(data):
    import re
    from urllib.parse import unquote
    from xml.parsers import expat

    # A streaming parser avoids building a worksheet tree. Expat resolves
    # character references; disallow DTDs before processing any declarations.
    parser = expat.ParserCreate(namespace_separator="}")
    fields = [[]]  # Word fields can nest and one instruction can span many runs.
    formula_depth = 0
    formula = []
    capture = None

    def reject(*_):
        raise UnsafeOutput(80)

    def local(name):
        return name.rsplit("}", 1)[-1].lower()

    def formula_operand(match):
        # A workbook qualifier is external, whether quoted or not. Excel sheet
        # names cannot contain brackets. A table column alone has no trailing !.
        token = match[0]
        if token.endswith("!") and "[" in token:
            raise UnsafeOutput(81)
        return " "

    def check_formula(value):
        # Scan strings, quoted sheet qualifiers and table columns together:
        # punctuation inside one name is not a function call or DDE operator.
        code = re.sub(r'''"(?:[^"]|"")*"|'(?:[^']|'')*'!|\[[^\[\]]+\](?:[\w.]*!)?''',
                      formula_operand, value)
        if re.search(r"(?i)\||"
                     r"(?<![a-z0-9_])(?:WEBSERVICE|RTD|CALL|"
                     r"REGISTER(?:\.ID)?|EXEC|EVALUATE|RUN|DDE|HYPERLINK|IMAGE|SQL\.REQUEST|"
                     r"FORMULA(?:\.FILL)?|SET\.NAME|FOPEN|FWRITE|SEND\.KEYS|ON\.TIME)\s*\(", code):
            raise UnsafeOutput(81)

    def check_field(value):
        # The command comes first. For example, Link can be a MERGEFIELD name.
        if re.search(r"(?i)^\s*(?:DDE(?:AUTO)?|INCLUDETEXT|INCLUDEPICTURE|LINK|DATABASE|"
                     r"MACROBUTTON|RD)\b|(?:file|javascript|data|ms-msdt):|\\\\", value):
            raise UnsafeOutput(81)
        link = re.match(r'(?i)\s*HYPERLINK\s+"?([^\s"]+)', value)
        if link and link[1].lower() != r"\l" and not safe_link(link[1]):
            raise UnsafeOutput(81)

    def start(name, attrs):
        nonlocal capture, formula_depth
        tag = local(name)
        # Extended spreadsheet validation wraps xm:f inside x14:formula1/2.
        if capture is not None and not (capture is formula and tag == "f"):
            reject()
        if tag in {"ddelink", "externalbook", "querytable", "webpr", "dbpr", "olelink",
                   "macrosheet", "dialogsheet", "oleobject", "object", "control", "altchunk",
                   "externalreference", "connection", "script", "attachedtemplate"}:
            reject()
        # OMML m:f is a mathematical fraction, not spreadsheet code.
        if tag == "definedname" or "formula" in tag or (tag == "f" and not name.endswith("/math}f")):
            formula_depth += 1
            capture = formula
        elif tag in {"instrtext", "delinstrtext"}:
            capture = fields[-1]
        for key, value in attrs.items():
            key = local(key)
            if "formula" in key:
                check_formula(value)
            elif key == "instr":
                check_field(value)
            elif key == "fldchartype":
                if value == "begin":
                    fields.append([])
                elif value in ("separate", "end"):
                    check_field("".join(fields[-1]))
                    fields[-1].clear()
                    if value == "end" and len(fields) > 1:
                        fields.pop()
            elif key == "contenttype" and re.search("macro|vba|activex|oleobject", value, re.I):
                reject()
            elif key == "action" and re.search("macro|program|ole|file:", unquote(value), re.I):
                reject()
        if tag == "relationship":
            target = unquote(attrs.get("Target", ""))
            kind = attrs.get("Type", "").lower().rsplit("/", 1)[-1]
            if kind in {"vbaproject", "oleobject", "control", "attachedtemplate", "externallink"}:
                reject()
            if attrs.get("TargetMode", "Internal") != "Internal":
                if kind != "hyperlink" or not safe_link(target):
                    raise UnsafeOutput(81)
            elif not target or ":" in target or "//" in target or "\\" in target:
                raise UnsafeOutput(81)

    def end(name):
        nonlocal capture, formula_depth
        if capture is formula:
            formula_depth -= 1
            if formula_depth:
                return
            check_formula("".join(formula))
            formula.clear()
        capture = None

    parser.StartDoctypeDeclHandler = reject
    parser.StartElementHandler = start
    parser.EndElementHandler = end
    parser.CharacterDataHandler = lambda text: capture.append(text) if capture is not None else None
    parser.Parse(data, True)
    for parts in fields:
        check_field("".join(parts))


def check_office(path, fmt, remaining=None):
    import hashlib
    import zipfile
    embedded = remaining is not None
    if not embedded:
        remaining = [128 * 1024**2, 2048]
    with zipfile.ZipFile(path) as archive:
        names = set()
        for item in archive.infolist():
            name = item.filename.lower()
            remaining[0] -= item.file_size
            remaining[1] -= 1
            if min(remaining) < 0:
                sys.exit(79)
            if (item.flag_bits & 1 or name in names or name.startswith("/") or
                ".." in name.split("/") or "\\" in name or ":" in name or
                item.orig_filename != item.filename):
                raise UnsafeOutput(80)
            names.add(name)
            if item.is_dir():
                continue
            if name.endswith((".jpg", ".jpeg", ".png")):
                with archive.open(item) as image:
                    check_image(image, name.rsplit(".", 1)[1])
            elif name.endswith((".rels", ".xml")):
                check_office_xml(archive.read(item))
            elif not embedded and name.endswith(".xlsx") and "/embeddings/" in name:
                # Native charts can include a local workbook. Share the archive budget.
                check_office(io.BytesIO(archive.read(item)), "xlsx", remaining)
            elif fmt == "pptx" and name == "ppt/printersettings/printersettings1.bin":
                if hashlib.sha256(archive.read(item)).hexdigest() != "d7768f87e07d29634782e448ece1cddd05a52b9499254222b1190bc8f6dc579e":
                    raise UnsafeOutput(80)
            else:
                raise UnsafeOutput(80)
        if "[content_types].xml" not in names:
            raise ValueError()


def check_pdf(path):
    from pypdf import PdfReader
    from pypdf.generic import IndirectObject
    # Resolve compressed object dictionaries too. Do not extract text, walk
    # rendered pages, decode page content or impose any page-count policy.
    with path.open("rb") as stream:
        doc = PdfReader(stream)
        if doc.is_encrypted:
            raise UnsafeOutput(82)
        pending = [doc.trailer["/Root"]]
        seen = set()
        while pending:
            obj = pending.pop()
            if isinstance(obj, IndirectObject):
                key = (obj.idnum, obj.generation)
                if key in seen:
                    continue
                seen.add(key)
                obj = obj.get_object()
            if isinstance(obj, dict):
                action = obj["/S"] if "/S" in obj else None
                opening = obj["/OpenAction"] if "/OpenAction" in obj else None
                if (any(k in obj for k in ("/JS", "/JavaScript", "/EmbeddedFiles", "/EF", "/AA",
                                           "/XFA", "/RichMediaContent")) or
                        ("/Type" in obj and obj["/Type"] in ("/EmbeddedFile", "/Filespec")) or
                        (isinstance(opening, dict) and opening.get("/S") != "/GoTo") or
                        action in ("/JavaScript", "/Launch", "/SubmitForm", "/ImportData", "/GoToR",
                                   "/GoToE", "/Rendition", "/Movie", "/Sound", "/GoTo3DView") or
                        (action == "/URI" and not safe_link(str(obj["/URI"])))):
                    raise UnsafeOutput(82)
                pending.extend(value for key, value in obj.items() if key != "/Contents")
            elif isinstance(obj, list):
                pending.extend(obj)


def check_output(path):
    fmt = path.suffix[1:]
    if fmt in ("png", "jpg", "jpeg"):
        check_image(path, fmt)
    elif fmt == "pdf":
        check_pdf(path)
    elif fmt in ("xlsx", "docx", "pptx"):
        check_office(path, fmt)
    elif fmt in ("csv", "tsv"):
        with path.open(encoding="utf-8-sig", newline="") as stream:
            for line in stream:
                check_delimited(line)
    else:
        raise ValueError()


def check_delimited(text):
    import re
    import unicodedata

    # Spreadsheet programs may infer a different dialect. Guard the physical
    # field boundaries without enforcing a particular CSV grammar or row shape.
    normalized = unicodedata.normalize("NFKC", text)
    normalized = re.sub(r"[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]", "", normalized)
    if re.search(r'(?im)^[^\S\n]*(?:"[^\S\n]*)?sep\s*=', normalized) or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", text):
        raise UnsafeOutput(84)
    for part in re.finditer(r"[^,;\t|\r\n]+", normalized):
        value = re.sub(r'^[\s"]+', '', part.group()).rstrip().rstrip('"').rstrip()
        if value.startswith(("=", "+", "-", "@")):
            if not re.fullmatch(r"[+-](?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?", value):
                raise UnsafeOutput(84)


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
                check_output(path)
        except UnsafeOutput as error:
            sys.exit(error.args[0])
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
