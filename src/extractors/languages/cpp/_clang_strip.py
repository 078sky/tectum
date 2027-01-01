"""Clang-tokenizer-powered stripping, comments/tags, preprocessor scanning, and body shingles."""

from __future__ import annotations

import ctypes
import hashlib
import re
from typing import Any

from _clang_ffi import TOK_COMMENT, TOK_IDENT, TOK_KEYWORD, TOK_LITERAL, TOK_PUNCT, TU_LEX_ONLY, LibClangAPI

_CAP_RE = re.compile(r"@capability:\s*([A-Za-z0-9._-]+)")
_COUPLED_RE = re.compile(r"COUPLED:\s*(\S[^\n]*)")
_SWALLOW_RE = re.compile(r"\ballow-swallow\b", re.IGNORECASE)
PERSONAL_PATH_RE = re.compile(
    r"(?:/Users/(?!(?:foo|bar|user|test|example|demo)/)[A-Za-z0-9._-]+/"
    r"|/home/(?!(?:project|node|app|user|foo|bar|test|example|demo|agent|op|runner|ubuntu)/)[A-Za-z0-9._-]+/"
    r"|[A-Za-z]:\\Users\\(?!(?:foo|bar|user|test|example|demo|runneradmin)\\)[A-Za-z0-9._-]+\\"
    r"|/(?:tmp|var/tmp)/(?!(?:test|demo|example|foo|bar))[A-Za-z0-9._-]+)"
)
SHADER_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{2,}$")
RAW_STR_RE = re.compile(r'^(?:u8|u|U|L)?R"([^()\s\\]{0,16})\(([\s\S]*)\)\1"$')

SHINGLE_PRESERVED_KW = frozenset({
    "if", "else", "for", "while", "do", "switch", "case", "default", "return", "break",
    "continue", "goto", "try", "catch", "throw", "co_await", "co_yield", "co_return",
    "sizeof", "alignof", "decltype", "typeid", "noexcept", "requires", "static_assert",
    "delete", "new", "const", "constexpr", "auto", "nullptr", "true", "false", "this",
    "self", "super", "nil", "YES", "NO", "struct", "class", "enum", "using", "namespace",
    "template", "typename", "kernel", "vertex", "fragment", "mesh", "object",
    "device", "constant", "thread", "threadgroup", "threadgroup_imageblock",
})

METAL_STAGES = frozenset({"kernel", "vertex", "fragment", "mesh", "object"})


def decode_c_string_literal(raw: str) -> str:
    """Decode a C/C++/ObjC string literal token from clang_tokenize into its string content."""
    s = raw.strip()
    if s.startswith("@"):
        s = s[1:]
    rm = RAW_STR_RE.match(s)
    if rm:
        return rm.group(2)
    for pfx in ("u8", "u", "U", "L"):
        if s.startswith(pfx + '"'):
            s = s[len(pfx):]
            break
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        inner = s[1:-1]
        inner = inner.replace("\\n", "\n").replace("\\t", "\t").replace("\\r", "\r")
        inner = inner.replace('\\"', '"').replace("\\\\", "\\")
        return inner
    return s


def is_string_literal_token(text: str) -> bool:
    """Return True iff a Clang CXToken_Literal token is a string literal (not numeric or char)."""
    if not text:
        return False
    if text[0] == '"':
        return True
    if text.startswith('@"'):
        return True
    return any(text.startswith(p) for p in ('u8"', 'u"', 'U"', 'L"', 'R"', 'u8R"', 'uR"', 'UR"', 'LR"'))


def is_char_literal_token(text: str) -> bool:
    if not text:
        return False
    if text[0] == "'":
        return True
    return any(text.startswith(p) for p in ("u8'", "u'", "U'", "L'"))


def mask_from_clang_tokens(src: str, tokens: list[tuple[int, str, int, int, int, int]]) -> str:
    """Mask comment and string/char literal byte spans returned by clang_tokenize while preserving newlines."""
    src_bytes = src.encode("utf-8")
    out = bytearray(src_bytes)
    n = len(out)
    for kind, text, _sl, _el, so, eo in tokens:
        if kind == TOK_COMMENT:
            for pos in range(max(0, so), min(n, eo)):
                if out[pos] != 10:
                    out[pos] = 32
        elif kind == TOK_LITERAL and (is_string_literal_token(text) or is_char_literal_token(text)):
            # Preserve surrounding quotes/delimiters? Replace interior with spaces, keeping newlines intact.
            start = max(0, so)
            end = min(n, eo)
            if end - start >= 2:
                for pos in range(start, end):
                    if out[pos] != 10:
                        out[pos] = 32
    return out.decode("utf-8", errors="replace")


def strip_with_clang(api: LibClangAPI, idx: ctypes.c_void_p, src: str, rel_path: str) -> str:
    """Strip comments and string literals using Clang's official lexer (clang_tokenize)."""
    if not src:
        return ""
    raw_bytes = src.encode("utf-8")
    is_objc = rel_path.lower().endswith((".mm", ".m"))
    args = ["-x", "objective-c++" if is_objc else "c++", "-std=c++20", "-nostdinc", "-nostdinc++", "-ferror-limit=0", "-Wno-everything"]
    tu = api.parse_tu(idx, rel_path, args, unsaved=(rel_path, raw_bytes), options=TU_LEX_ONLY)
    if tu is None:
        return src
    try:
        tokens = api.tokenize_file(tu, rel_path, len(raw_bytes))
        return mask_from_clang_tokens(src, tokens)
    finally:
        api.dispose_tu(tu)


def extract_comment_metadata(
    tokens: list[tuple[int, str, int, int, int, int]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[tuple[int, int]]]:
    """Extract @capability, COUPLED, and allow-swallow tags from Clang CXToken_Comment tokens."""
    caps: list[dict[str, Any]] = []
    coupled: list[dict[str, Any]] = []
    swallow_spans: list[tuple[int, int]] = []
    for kind, text, sl, el, _so, _eo in tokens:
        if kind != TOK_COMMENT:
            continue
        cm = _CAP_RE.search(text)
        if cm:
            caps.append({"id": cm.group(1), "line": sl})
        km = _COUPLED_RE.search(text)
        if km:
            raw_note = km.group(1).split("*/", 1)[0].strip()
            parts = raw_note.split(None, 1)
            if parts:
                coupled.append({"id": parts[0], "line": sl, "note": parts[1].strip() if len(parts) > 1 else ""})
        if _SWALLOW_RE.search(text):
            swallow_spans.append((sl, el))
    return caps, coupled, swallow_spans


def scan_raw_tokens_metadata(
    src: str,
    tokens: list[tuple[int, str, int, int, int, int]],
    is_metal: bool,
) -> dict[str, Any]:
    """Extract cross-platform #include/#import (outside #if 0), #if 0 dead line ranges, C++20 module directives, and file string literals from Clang's official token stream."""
    raw_includes: list[dict[str, Any]] = []
    module_exports: list[str] = []
    module_imports: list[dict[str, Any]] = []
    file_string_lits: list[dict[str, Any]] = []
    seen_lits: set[str] = set()
    dead_lines: set[int] = set()
    host_name_shaders: list[dict[str, Any]] = []

    # Group non-comment tokens by line to inspect preprocessor directives and module headers accurately.
    by_line: dict[int, list[tuple[int, str, int, int, int, int]]] = {}
    for tok in tokens:
        if tok[0] != TOK_COMMENT:
            by_line.setdefault(tok[2], []).append(tok)

    # Track #if 0 ... #else ... #endif dead lines cleanly using Clang's own tokenized directives.
    if_stack: list[tuple[bool, bool, int]] = []  # (is_if0, in_dead_branch, start_line)
    dead_depth = 0
    for ln in sorted(by_line):
        ltoks = by_line[ln]
        if ltoks and ltoks[0][1] == "#":
            kw = ltoks[1][1] if len(ltoks) > 1 else ""
            if kw in ("if", "ifdef", "ifndef"):
                expr = "".join(t[1] for t in ltoks[2:])
                is_if0 = kw == "if" and expr in ("0", "(0)")
                if_stack.append((is_if0, is_if0, ln))
                if is_if0:
                    dead_depth += 1
                    dead_lines.add(ln)
                elif dead_depth > 0:
                    dead_lines.add(ln)
            elif kw in ("elif", "else"):
                if if_stack:
                    was_if0, was_dead, start_ln = if_stack[-1]
                    if was_dead:
                        dead_depth -= 1
                    now_dead = was_if0 and kw == "elif" and "".join(t[1] for t in ltoks[2:]) in ("0", "(0)")
                    if not was_if0 and dead_depth > 0:
                        now_dead = False
                    if_stack[-1] = (was_if0, now_dead, start_ln)
                    if now_dead:
                        dead_depth += 1
                    if now_dead or dead_depth > 0:
                        dead_lines.add(ln)
            elif kw == "endif":
                if if_stack:
                    _was_if0, was_dead, _sl = if_stack.pop()
                    if was_dead:
                        dead_depth -= 1
                        dead_lines.add(ln)
                    elif dead_depth > 0:
                        dead_lines.add(ln)
            elif dead_depth == 0 and kw in ("include", "import") and len(ltoks) >= 3:
                rest = ltoks[2:]
                if rest[0][1] == "<":
                    parts: list[str] = []
                    for t in rest[1:]:
                        if t[1] == ">":
                            break
                        parts.append(t[1])
                    raw_inc = "".join(parts).strip()
                    if raw_inc:
                        raw_includes.append({"raw": raw_inc, "angled": True, "isObjcImport": kw == "import", "line": ln})
                elif rest[0][0] == TOK_LITERAL and is_string_literal_token(rest[0][1]):
                    raw_inc = decode_c_string_literal(rest[0][1]).strip()
                    if raw_inc:
                        raw_includes.append({"raw": raw_inc, "angled": False, "isObjcImport": kw == "import", "line": ln})
            elif dead_depth > 0:
                dead_lines.add(ln)
            continue

        if dead_depth > 0:
            dead_lines.add(ln)
            continue

        # Collect file-level identifier-like string literals for non-metal shader dispatch tables.
        if not is_metal:
            for k, txt, tln, _el, _so, _eo in ltoks:
                if k == TOK_LITERAL and is_string_literal_token(txt):
                    val = decode_c_string_literal(txt).strip()
                    if SHADER_IDENT_RE.match(val) and val not in seen_lits:
                        seen_lits.add(val)
                        file_string_lits.append({"value": val, "line": tln})

        # Collect ObjC `@import Module;` directives from Clang's official token stream (avoids slow Clang PCM builds).
        texts = [t[1] for t in ltoks]
        if len(texts) >= 3 and texts[0] == "@" and texts[1] == "import":
            semi = texts.index(";", 2) if ";" in texts[2:] else len(texts)
            mod_name = "".join(texts[2:semi]).strip()
            if mod_name:
                module_imports.append({"name": mod_name, "isPartition": False, "line": ln})

        # Detect C++20 module / import statements on top-level lines.
        if texts and texts[0] in ("export", "module", "import"):
            is_exp = texts[0] == "export"
            idx0 = 1 if is_exp else 0
            if idx0 < len(texts) and texts[idx0] in ("module", "import") and ";" in texts[idx0:]:
                semi = texts.index(";", idx0)
                spec = texts[idx0 + 1:semi]
                if texts[idx0] == "module" and spec:
                    mname = "".join(spec)
                    if is_exp:
                        module_exports.append(mname)
                    else:
                        module_imports.append({"name": mname, "isPartition": False, "line": ln})
                elif texts[idx0] == "import" and spec:
                    if len(spec) == 1 and is_string_literal_token(spec[0]):
                        raw_includes.append({"raw": decode_c_string_literal(spec[0]), "angled": False, "isObjcImport": False, "line": ln})
                    elif len(spec) >= 3 and spec[0] == "<" and spec[-1] == ">":
                        raw_includes.append({"raw": "".join(spec[1:-1]), "angled": True, "isObjcImport": False, "line": ln})
                    else:
                        mname = "".join(spec)
                        module_imports.append({"name": mname, "isPartition": mname.startswith(":"), "line": ln})

        # Detect Metal 3 explicit [[host_name("...")]] kernel instantiations from Clang tokens.
        if is_metal and "host_name" in texts:
            for j in range(len(ltoks) - 4):
                if (
                    ltoks[j][1] == "host_name"
                    and ltoks[j + 1][1] == "("
                    and ltoks[j + 2][0] == TOK_LITERAL
                    and is_string_literal_token(ltoks[j + 2][1])
                ):
                    hname = decode_c_string_literal(ltoks[j + 2][1]).strip()
                    if hname:
                        stage = "kernel"
                        for st in METAL_STAGES:
                            if st in texts:
                                stage = st
                                break
                        host_name_shaders.append({"name": hname, "stage": stage, "line": ln})

    # Include any blank/comment lines strictly enclosed between dead lines inside #if 0 blocks.
    _fill_dead_gaps(src, by_line, dead_lines)

    return {
        "rawIncludes": raw_includes,
        "moduleExports": module_exports,
        "moduleImports": module_imports,
        "fileStringLiterals": file_string_lits,
        "deadLines": dead_lines,
        "hostNameShaders": host_name_shaders,
    }


def _fill_dead_gaps(src: str, by_line: dict[int, list[Any]], dead_lines: set[int]) -> None:
    """Ensure blank or comment-only lines inside a #if 0 ... #endif region are also marked dead."""
    if not dead_lines:
        return
    lines = src.splitlines()
    stack: list[bool] = []
    dead = 0
    for idx, line in enumerate(lines, start=1):
        s = line.lstrip()
        if s.startswith("#"):
            ltoks = by_line.get(idx, [])
            kw = ltoks[1][1] if len(ltoks) > 1 and ltoks[0][1] == "#" else ""
            if kw in ("if", "ifdef", "ifndef"):
                expr = "".join(t[1] for t in ltoks[2:])
                is_zero = kw == "if" and expr in ("0", "(0)")
                stack.append(is_zero)
                if is_zero:
                    dead += 1
                    dead_lines.add(idx)
                elif dead > 0:
                    dead_lines.add(idx)
            elif kw in ("else", "elif"):
                if stack:
                    was_dead = stack[-1]
                    if was_dead:
                        dead -= 1
                    stack[-1] = False
                    if dead > 0:
                        dead_lines.add(idx)
            elif kw == "endif":
                if stack:
                    was_dead = stack.pop()
                    if was_dead:
                        dead -= 1
                        dead_lines.add(idx)
                    elif dead > 0:
                        dead_lines.add(idx)
            elif dead > 0:
                dead_lines.add(idx)
        elif dead > 0:
            dead_lines.add(idx)


def adapt_source_for_libclang(
    src: str,
    tokens: list[tuple[int, str, int, int, int, int]],
    is_metal: bool,
    has_cpp_modules: bool,
) -> bytes | None:
    """Produce a line-preserving unsaved buffer ONLY when Metal 3 [[kernel]]/[[host_name]] or unbuilt C++20 module syntax needs stock-libclang adaptation."""
    needs_metal_attr = is_metal and any(
        i + 2 < len(tokens)
        and tokens[i][1] == "["
        and tokens[i + 1][1] == "["
        and tokens[i + 2][1] in (*METAL_STAGES, "host_name", "threadgroup")
        for i in range(len(tokens))
    )
    needs_objc_at_import = not is_metal and any(
        i + 1 < len(tokens) and tokens[i][1] == "@" and tokens[i + 1][1] == "import"
        for i in range(len(tokens))
    )
    if not needs_metal_attr and not has_cpp_modules and not needs_objc_at_import:
        return None

    lines = src.splitlines(keepends=True)
    by_line: dict[int, list[tuple[int, str, int, int, int, int]]] = {}
    for tok in tokens:
        if tok[0] != TOK_COMMENT:
            by_line.setdefault(tok[2], []).append(tok)

    out_lines: list[str] = []
    for ln, raw_line in enumerate(lines, start=1):
        nl = "\n" if raw_line.endswith("\n") else ""
        ltoks = by_line.get(ln, [])
        texts = [t[1] for t in ltoks]
        if needs_objc_at_import and len(texts) >= 3 and texts[0] == "@" and texts[1] == "import":
            out_lines.append(nl)
            continue
        if has_cpp_modules and texts:
            if (texts[0] == "export" and len(texts) > 1 and texts[1] in ("module", "import")) or texts[0] in ("module", "import"):
                if ";" in texts:
                    out_lines.append(nl)
                    continue
            if texts[0] == "export" and len(texts) > 1:
                pos = raw_line.find("export")
                if pos != -1:
                    raw_line = raw_line[:pos] + "      " + raw_line[pos + 6:]
        if needs_metal_attr and ltoks:
            if "host_name" in texts and texts[0] == "template":
                out_lines.append(nl)
                continue
            if "[[threadgroup(" in raw_line:
                raw_line = raw_line.replace("[[threadgroup(", "[[__metal_tg(")
            for st in METAL_STAGES:
                pat = f"[[{st}]]"
                if pat in raw_line:
                    raw_line = raw_line.replace(pat, st)
        out_lines.append(raw_line)
    return "".join(out_lines).encode("utf-8")


def compute_clang_shingles(
    tokens: list[tuple[int, str, int, int, int, int]],
    dead_lines: set[int],
    k: int = 8,
) -> list[str]:
    """Compute k-shingle hashes over a function body's Clang token stream (excluding comments, PP directives, and #if 0 dead lines)."""
    norm: list[str] = []
    # Filter out comments, preprocessor directive lines, and dead #if 0 lines.
    pp_lines: set[int] = set()
    first_on_line: dict[int, str] = {}
    for kind, text, sl, _el, _so, _eo in tokens:
        if kind != TOK_COMMENT and sl not in first_on_line:
            first_on_line[sl] = text
            if text == "#":
                pp_lines.add(sl)

    filtered = [
        (kind, text)
        for kind, text, sl, _el, _so, _eo in tokens
        if kind != TOK_COMMENT and sl not in pp_lines and sl not in dead_lines
    ]
    # Strip outer `{` and `}` of CompoundStmt if present.
    if len(filtered) >= 2 and filtered[0][1] == "{" and filtered[-1][1] == "}":
        filtered = filtered[1:-1]

    i = 0
    n = len(filtered)
    while i < n:
        kind, text = filtered[i]
        if kind == TOK_PUNCT and text == "::" and i + 1 < n and filtered[i + 1][0] in (TOK_IDENT, TOK_KEYWORD):
            j = i + 1
            while j + 2 < n and filtered[j + 1][1] == "::" and filtered[j + 2][0] in (TOK_IDENT, TOK_KEYWORD):
                j += 2
            leaf = filtered[j][1]
            norm.append(leaf if leaf in SHINGLE_PRESERVED_KW else "ID")
            i = j + 1
            continue
        if kind in (TOK_IDENT, TOK_KEYWORD):
            j = i
            while j + 2 < n and filtered[j + 1][1] == "::" and filtered[j + 2][0] in (TOK_IDENT, TOK_KEYWORD):
                j += 2
            leaf = filtered[j][1]
            norm.append(leaf if leaf in SHINGLE_PRESERVED_KW else "ID")
            i = j + 1
            continue
        if kind == TOK_LITERAL:
            if is_string_literal_token(text):
                norm.append("STR")
            elif is_char_literal_token(text):
                norm.append("CHAR")
            else:
                norm.append("NUM")
        else:
            norm.append(text)
        i += 1

    if len(norm) < k:
        return []
    out: list[str] = []
    for idx in range(len(norm) - k + 1):
        out.append(hashlib.sha1("|".join(norm[idx:idx + k]).encode("utf-8")).hexdigest()[:12])  # noqa: S324
    return out


def compute_exact_body_hash(
    tokens: list[tuple[int, str, int, int, int, int]],
    dead_lines: set[int],
) -> str | None:
    """Compute a whitespace/comment-invariant SHA-1 hash of a function body for short exact-clone detection."""
    pp_lines: set[int] = set()
    first_on_line: dict[int, str] = {}
    for kind, text, sl, _el, _so, _eo in tokens:
        if kind != TOK_COMMENT and sl not in first_on_line:
            first_on_line[sl] = text
            if text == "#":
                pp_lines.add(sl)
    kept = [
        text
        for kind, text, sl, _el, _so, _eo in tokens
        if kind != TOK_COMMENT and sl not in pp_lines and sl not in dead_lines
    ]
    if len(kept) >= 2 and kept[0] == "{" and kept[-1] == "}":
        kept = kept[1:-1]
    if len(kept) < 12:
        return None
    return hashlib.sha1("\x1f".join(kept).encode("utf-8")).hexdigest()[:16]  # noqa: S324
