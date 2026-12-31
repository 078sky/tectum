"""Comment/string stripping, shingle tokenization, and accurate LOC counting for Python."""

from __future__ import annotations

import bisect
import hashlib
import io
import tokenize

PY_KEYWORDS = frozenset(
    "def async class if elif else for while return yield try except finally with raise in is not and or None True False".split()
)

_TEMPLATE_START_TOKS = frozenset(
    t for t in (
        getattr(tokenize, "FSTRING_START", None),
        getattr(tokenize, "TSTRING_START", None),
    )
    if t is not None
)

STRING_TOK_TYPES = frozenset(
    t for t in (
        tokenize.STRING,
        getattr(tokenize, "FSTRING_START", None),
        getattr(tokenize, "FSTRING_MIDDLE", None),
        getattr(tokenize, "FSTRING_END", None),
        getattr(tokenize, "TSTRING_START", None),
        getattr(tokenize, "TSTRING_MIDDLE", None),
        getattr(tokenize, "TSTRING_END", None),
    )
    if t is not None
)


def strip_bom(src: str) -> str:
    """Strip a single leading UTF-8 BOM (U+FEFF) if present."""
    return src[1:] if src.startswith("\ufeff") else src


def count_loc(src: str) -> int:
    """Count physical Python source lines without splitting on form-feed or Unicode line separators."""
    clean = strip_bom(src)
    if not clean:
        return 0
    return len(io.StringIO(clean, newline=None).readlines())


def strip_py(src: str, build_stripped: bool = True) -> tuple[str, list[tuple[int, str]], list[tuple[int, str]]]:
    """Mask Python comments and string/f-string/t-string literals while preserving line geometry."""
    clean = strip_bom(src)
    comments: list[tuple[int, str]] = []
    norm_toks: list[tuple[int, str]] = []
    out_chars = [list(ln) for ln in io.StringIO(clean, newline=None).readlines()] if build_stripped else []
    try:
        for tok in tokenize.generate_tokens(io.StringIO(clean, newline=None).readline):
            t, s, (sl, sc), (el, ec) = tok.type, tok.string, tok.start, tok.end
            if t == tokenize.COMMENT:
                comments.append((sl, s))
                if build_stripped and 1 <= sl <= len(out_chars):
                    row = out_chars[sl - 1]
                    for c in range(sc, min(ec, len(row))):
                        row[c] = " "
            elif t in STRING_TOK_TYPES:
                if t == tokenize.STRING or t in _TEMPLATE_START_TOKS:
                    norm_toks.append((sl, "STR"))
                if build_stripped:
                    for ln_i in range(max(1, sl), min(el, len(out_chars)) + 1):
                        row = out_chars[ln_i - 1]
                        c0 = sc if ln_i == sl else 0
                        c1 = ec if ln_i == el else len(row)
                        for c in range(c0, min(c1, len(row))):
                            if row[c] not in "\r\n":
                                row[c] = " "
            elif t == tokenize.NAME:
                norm_toks.append((sl, s if s in PY_KEYWORDS else "ID"))
            elif t == tokenize.NUMBER:
                norm_toks.append((sl, "NUM"))
            elif t == tokenize.OP:
                norm_toks.append((sl, s))
    except (tokenize.TokenError, IndentationError):
        pass  # allow-swallow partial token stream preserved on syntax-broken source
    stripped = "".join("".join(r) for r in out_chars) if build_stripped else ""
    return stripped, comments, norm_toks


def compute_shingles(
    norm_toks: list[tuple[int, str]],
    start_l: int,
    end_l: int,
    k: int = 10,
    tok_lines: list[int] | None = None,
    skip_def_header: bool = False,
) -> list[str]:
    """Compute k-gram blake2b token shingles for functions in [start_l, end_l] using O(log T) line slicing."""
    if start_l > end_l:
        return []
    if tok_lines is not None:
        lo = bisect.bisect_left(tok_lines, start_l)
        hi = bisect.bisect_right(tok_lines, end_l)
        toks = [norm_toks[i][1] for i in range(lo, hi)]
    else:
        toks = [t for ln, t in norm_toks if start_l <= ln <= end_l]
    if skip_def_header and toks:
        depth = 0
        seen_def = False
        cut = -1
        for idx, tok in enumerate(toks):
            if tok == "def":
                seen_def = True
            elif seen_def:
                if tok in ("(", "[", "{"):
                    depth += 1
                elif tok in (")", "]", "}"):
                    depth = max(0, depth - 1)
                elif tok == ":" and depth == 0:
                    cut = idx + 1
                    break
        if cut > 0:
            toks = toks[cut:]
    if len(toks) < k:
        return []
    return [
        hashlib.blake2b("|".join(toks[i : i + k]).encode(), digest_size=6).hexdigest()
        for i in range(len(toks) - k + 1)
    ]
