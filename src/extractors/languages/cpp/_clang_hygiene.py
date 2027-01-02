"""Clang AST hygiene helpers: call effects, silent-catch detection, ObjC selector recovery, and operator inspection."""

from __future__ import annotations

import ctypes
import re
from typing import Any

from _clang_ffi import (
    CK_CALL_EXPR,
    CK_CLASS_DECL,
    CK_CLASS_TEMPLATE,
    CK_COMPOUND_STMT,
    CK_CONDITIONAL_OPERATOR,
    CK_CSTYLE_CAST_EXPR,
    CK_CXX_CONST_CAST_EXPR,
    CK_CXX_CONSTRUCTOR,
    CK_CXX_DYNAMIC_CAST_EXPR,
    CK_CXX_FOR_RANGE_STMT,
    CK_CXX_FUNCTIONAL_CAST_EXPR,
    CK_CXX_REINTERPRET_CAST_EXPR,
    CK_CXX_STATIC_CAST_EXPR,
    CK_CXX_THIS_EXPR,
    CK_DECL_REF_EXPR,
    CK_FIELD_DECL,
    CK_INIT_LIST_EXPR,
    CK_LAMBDA_EXPR,
    CK_MEMBER_REF_EXPR,
    CK_NAMESPACE,
    CK_OBJC_AT_CATCH_STMT,
    CK_OBJC_IMPL_DECL,
    CK_OBJC_INTERFACE_DECL,
    CK_OBJC_IVAR_DECL,
    CK_OBJC_MESSAGE_EXPR,
    CK_OBJC_SELF_EXPR,
    CK_OBJC_STRING_LITERAL,
    CK_PAREN_EXPR,
    CK_PARM_DECL,
    CK_RETURN_STMT,
    CK_STRING_LITERAL,
    CK_STRUCT_DECL,
    CK_UNEXPOSED_EXPR,
    CK_UNION_DECL,
    CK_VAR_DECL,
    SC_STATIC,
    TOK_COMMENT,
    TOK_IDENT,
    TOK_KEYWORD,
    TOK_LITERAL,
    CXCursor,
    LibClangAPI,
)
from _clang_strip import SHADER_IDENT_RE, decode_c_string_literal, is_string_literal_token

BROAD_CATCH_RE = re.compile(r"(?:\.\.\.|\bstd::exception\b|\bexception\b|\bNSException\b|\bid\b)")
SILENT_BODY_RE = re.compile(
    r"^(?:\(\s*void\s*\)\s*[A-Za-z_]\w*\s*;|static_cast\s*<\s*void\s*>\s*\(\s*[A-Za-z_]\w*\s*\)\s*;"
    r"|return(?:\s+(?:nullptr|NULL|nil|0|false|true|\{\s*\}))?\s*;|continue\s*;|break\s*;)+$"
)
RESOURCE_SPECS: dict[str, tuple[str, tuple[str, ...]]] = {
    "fopen": ("fopen", ("fclose",)),
    "dlopen": ("dlopen", ("dlclose",)),
    "computeCommandEncoderWithDescriptor": ("MTLComputeCommandEncoder", ("endEncoding",)),
    "computeCommandEncoder": ("MTLComputeCommandEncoder", ("endEncoding",)),
    "renderCommandEncoderWithDescriptor": ("MTLRenderCommandEncoder", ("endEncoding",)),
    "renderCommandEncoder": ("MTLRenderCommandEncoder", ("endEncoding",)),
    "blitCommandEncoderWithDescriptor": ("MTLBlitCommandEncoder", ("endEncoding",)),
    "blitCommandEncoder": ("MTLBlitCommandEncoder", ("endEncoding",)),
    "commandBuffer": ("MTLCommandBuffer", ("commit", "enqueue")),
    "commandBufferWithUnretainedReferences": ("MTLCommandBuffer", ("commit", "enqueue")),
}
FS_READ_FUNCS = frozenset({
    "ifstream", "fread", "pread", "preadv", "directory_iterator", "recursive_directory_iterator",
    "dataWithContentsOfFile", "stringWithContentsOfFile", "contentsAtPath",
})
FS_QUAL_READ_FUNCS = frozenset({"read", "readv"})
FS_WRITE_FUNCS = frozenset({
    "ofstream", "fwrite", "pwrite", "pwritev", "fsync", "fdatasync", "unlink",
    "create_directory", "create_directories", "remove_all", "copy_file", "writeToFile", "createFileAtPath",
})
FS_QUAL_WRITE_FUNCS = frozenset({"remove", "rename", "resize_file", "write", "writev"})
POSIX_OPEN_WRITE_FLAGS = frozenset({"O_WRONLY", "O_RDWR", "O_CREAT", "O_TRUNC", "O_APPEND"})
EXEC_FUNCS = frozenset({"system", "popen", "execv", "execve", "execvp", "execl", "execlp", "posix_spawn", "fork"})
HTTP_FUNCS = frozenset({"curl_easy_perform", "curl_multi_perform", "dataTaskWithURL", "dataTaskWithRequest", "downloadTaskWithURL"})
ENV_FUNCS = frozenset({"getenv", "setenv", "unsetenv", "putenv"})
TIMER_FUNCS = frozenset({"sleep_for", "sleep_until", "usleep", "nanosleep", "dispatch_after", "scheduledTimerWithTimeInterval"})
SQL_FUNCS = frozenset({"sqlite3_exec", "sqlite3_prepare_v2", "sqlite3_prepare_v3"})
MUT_METHODS_FALLBACK = frozenset({
    "push_back", "emplace_back", "emplace", "emplace_front", "push_front", "push", "pop",
    "pop_back", "pop_front", "insert", "insert_or_assign", "try_emplace", "erase", "clear",
    "reset", "assign", "resize", "reserve", "swap", "store", "exchange", "fetch_add",
    "fetch_sub", "fetch_or", "fetch_and", "set", "put", "add", "remove", "update", "write",
    "append", "setObject", "addObject", "removeObject", "removeAllObjects", "setValue",
})
MUT_OPERATORS = frozenset({"operator++", "operator--", "operator=", "operator+=", "operator-=", "operator*=", "operator/=", "operator%=", "operator&=", "operator|=", "operator^=", "operator<<=", "operator>>="})
ASYNC_NAMES = frozenset({"dispatch_async", "addCompletedHandler", "completionHandler"})
SMART_PTR_TYPES = ("unique_ptr", "shared_ptr", "scoped_refptr", "CFAutoRelease")
TRANSFER_CALL_NAMES = frozenset({
    "move", "reset", "emplace_back", "push_back", "emplace", "insert",
    "adopt", "take", "transfer", "attach", "setObject", "addObject",
    "make_unique", "make_shared", "unique_ptr", "shared_ptr", "scoped_refptr", "CFAutoRelease",
})
_CAST_WRAP_KINDS = frozenset({
    CK_RETURN_STMT, CK_UNEXPOSED_EXPR, CK_PAREN_EXPR, CK_CSTYLE_CAST_EXPR, CK_INIT_LIST_EXPR,
    CK_CXX_STATIC_CAST_EXPR, CK_CXX_DYNAMIC_CAST_EXPR, CK_CXX_REINTERPRET_CAST_EXPR,
    CK_CXX_CONST_CAST_EXPR, CK_CXX_FUNCTIONAL_CAST_EXPR,
})
FSTREAM_RE = re.compile(r"\b(?:basic_)?fstream\b")
IFSTREAM_RE = re.compile(r"\b(?:basic_)?ifstream\b")
OFSTREAM_RE = re.compile(r"\b(?:basic_)?ofstream\b")


def qualified_parent_chain(api: LibClangAPI, cur: CXCursor) -> tuple[str | None, str]:
    """Return `(owner_type_or_None, qualified_name)` using Clang's semantic parent hierarchy."""
    name = api.cursor_spelling(cur)
    owners: list[str] = []
    ns_parts: list[str] = []
    p = api.lib.clang_getCursorSemanticParent(cur)
    for _ in range(24):
        if p.kind == 0 or p.kind >= 300:
            break
        sp = api.cursor_spelling(p)
        if p.kind in (CK_STRUCT_DECL, CK_CLASS_DECL, CK_UNION_DECL, CK_OBJC_INTERFACE_DECL, CK_OBJC_IMPL_DECL):
            if sp:
                owners.insert(0, sp)
        elif p.kind == CK_NAMESPACE:
            if sp:
                ns_parts.insert(0, sp)
        p = api.lib.clang_getCursorSemanticParent(p)
    full_ns = "::".join(ns_parts)
    if owners:
        owner_q = f"{full_ns}::{'::'.join(owners)}" if full_ns else "::".join(owners)
        return owner_q, f"{owner_q}.{name}" if name else owner_q
    qname = f"{full_ns}::{name}" if (full_ns and name) else name
    return None, qname


def objc_selector_from_tokens(api: LibClangAPI, tu: ctypes.c_void_p, cur: CXCursor) -> tuple[str, str]:
    """Recover `(full_selector, receiver_name)` from Clang tokens of an ObjCMessageExpr when SDK method decls are absent."""
    toks = [(k, tx) for k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(cur)) if k != TOK_COMMENT]
    if len(toks) < 4 or toks[0][1] != "[" or toks[-1][1] != "]":
        return "", ""
    inner = toks[1:-1]
    # Skip receiver expression (either nested `[...]` or identifier/member chain).
    i = 0
    recv = ""
    if inner[0][1] == "[":
        depth = 0
        while i < len(inner):
            if inner[i][1] == "[":
                depth += 1
            elif inner[i][1] == "]":
                depth -= 1
                if depth == 0:
                    i += 1
                    break
            i += 1
        recv = "<expr>"
    else:
        recv = inner[0][1]
        i = 1
        while i + 1 < len(inner) and inner[i][1] in (".", "->", "::"):
            recv += inner[i][1] + inner[i + 1][1]
            i += 2
    if i >= len(inner):
        return "", recv
    if i == len(inner) - 1 and inner[i][0] in (TOK_IDENT, TOK_KEYWORD):
        return inner[i][1], recv
    # Multi-part selector `sel1:arg1 sel2:arg2` at bracket/paren depth 0
    parts: list[str] = []
    pd = bd = brd = 0
    for j in range(i, len(inner)):
        k, tx = inner[j]
        if tx == "(":
            pd += 1
        elif tx == ")":
            pd = max(0, pd - 1)
        elif tx == "[":
            bd += 1
        elif tx == "]":
            bd = max(0, bd - 1)
        elif tx == "{":
            brd += 1
        elif tx == "}":
            brd = max(0, brd - 1)
        elif pd == 0 and bd == 0 and brd == 0 and k in (TOK_IDENT, TOK_KEYWORD) and j + 1 < len(inner) and inner[j + 1][1] == ":":
            parts.append(tx)
    return (":".join(parts) + ":" if parts else ""), recv


def detect_call_effect(
    api: LibClangAPI,
    tu: ctypes.c_void_p,
    leaf: str,
    callee: str,
    args: list[CXCursor],
    is_global_scope: bool,
) -> str | None:
    if leaf == "fopen":
        for a in args[1:2]:
            for k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(a)):
                if k == TOK_LITERAL and is_string_literal_token(tx):
                    mode = decode_c_string_literal(tx)
                    if any(ch in mode for ch in ("w", "a", "+")):
                        return "fs_write"
                    if "r" in mode:
                        return "fs_read"
        return "fs_read"
    if leaf == "open":
        saw_read = False
        for a in args[1:2]:
            for _k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(a)):
                if tx in POSIX_OPEN_WRITE_FLAGS:
                    return "fs_write"
                if tx == "O_RDONLY":
                    saw_read = True
        if saw_read:
            return "fs_read"
        if is_global_scope or callee == "::open":
            return "fs_write" if len(args) >= 3 else "fs_read"
    if leaf == "mmap":
        all_toks = [tx for a in args for _k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(a))]
        if "MAP_ANON" in all_toks or "MAP_ANONYMOUS" in all_toks:
            return None
        if len(args) >= 5:
            fd_txt = "".join(tx for _k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(args[4])))
            if fd_txt == "-1":
                return None
        return "fs_write" if ("MAP_SHARED" in all_toks and "PROT_WRITE" in all_toks) else "fs_read"
    if leaf in SQL_FUNCS:
        for a in args:
            for k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(a)):
                if k == TOK_LITERAL and is_string_literal_token(tx):
                    sql = decode_c_string_literal(tx).lstrip().upper()
                    if sql.startswith(("INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "ALTER", "DROP", "TRUNCATE")):
                        return "db_write"
                    if sql.startswith(("SELECT", "WITH", "EXPLAIN", "PRAGMA")):
                        return "db_read"
        return "db_read"
    if leaf in FS_WRITE_FUNCS:
        return "fs_write"
    if leaf in FS_QUAL_WRITE_FUNCS and (is_global_scope or "filesystem::" in callee or callee.startswith("fs::")):
        return "fs_write"
    if leaf in FS_READ_FUNCS:
        return "fs_read"
    if leaf in FS_QUAL_READ_FUNCS and is_global_scope:
        return "fs_read"
    if leaf in EXEC_FUNCS:
        return "exec"
    if leaf in HTTP_FUNCS or "NSURLSession" in callee or "httplib::" in callee:
        return "http"
    if leaf in ENV_FUNCS:
        return "env"
    if leaf in TIMER_FUNCS:
        return "timer"
    if "NSFileManager" in callee:
        return "fs_write" if re.search(r"create|remove|write|move|copy", leaf, re.IGNORECASE) else "fs_read"
    return None


def binary_op_token(api: LibClangAPI, tu: ctypes.c_void_p, cur: CXCursor) -> str:
    kids = api.children(cur)
    if len(kids) < 2:
        return ""
    lhs_end = api.lib.clang_getRangeEnd(api.lib.clang_getCursorExtent(kids[0]))
    rhs_start = api.lib.clang_getRangeStart(api.lib.clang_getCursorExtent(kids[1]))
    rng = api.lib.clang_getRange(lhs_end, rhs_start)
    for k, tx, *_ in api.tokenize_range(tu, rng):
        if k != TOK_COMMENT and tx in ("=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>="):
            return tx
    return ""


def unary_op_is_mut(api: LibClangAPI, tu: ctypes.c_void_p, cur: CXCursor) -> bool:
    """Return True iff the UnaryOperator itself is `++` or `--` (macro-safe via libclang AST opcode when available)."""
    if api.has_unary_op_kind:
        op = api.cx_str(api.lib.clang_getUnaryOperatorKindSpelling(api.lib.clang_getCursorUnaryOperatorKind(cur)))
        if op:
            return op in ("++", "--")
    cur_rng = api.lib.clang_getCursorExtent(cur)
    kids = api.children(cur)
    if not kids:
        return any(k != TOK_COMMENT and tx in ("++", "--") for k, tx, *_ in api.tokenize_range(tu, cur_rng))
    child_rng = api.lib.clang_getCursorExtent(kids[0])
    _, _, _, c_so = api.spelling_loc(api.lib.clang_getRangeStart(child_rng))
    _, _, _, c_eo = api.spelling_loc(api.lib.clang_getRangeEnd(child_rng))
    for k, tx, _sl, _el, so, eo in api.tokenize_range(tu, cur_rng):
        if k != TOK_COMMENT and tx in ("++", "--") and (eo <= c_so or so >= c_eo):
            return True
    return False


def member_ref_name(api: LibClangAPI, tu: ctypes.c_void_p, node: CXCursor) -> str:
    """Return member name for MemberRefExpr, recovering dependent-scope names from Clang tokens."""
    sp = api.cursor_spelling(node)
    if sp:
        return sp
    toks = [(k, tx) for k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(node)) if k != TOK_COMMENT]
    depth = 0
    last_sep = -1
    for i, (_k, tx) in enumerate(toks):
        if tx in ("(", "["):
            depth += 1
        elif tx in (")", "]"):
            depth = max(0, depth - 1)
        elif depth == 0 and tx in (".", "->"):
            last_sep = i
    if last_sep != -1:
        nxt = last_sep + 1
        if nxt < len(toks) and toks[nxt][1] == "template":
            nxt += 1
        if nxt < len(toks) and toks[nxt][0] == TOK_IDENT:
            return toks[nxt][1]
    return ""


def strip_template_arg_tokens(toks: list[str]) -> list[str]:
    """Drop balanced `<...>` template argument lists and `template` disambiguators from a callee prefix."""
    out: list[str] = []
    depth = 0
    for tx in toks:
        if tx == "<":
            depth += 1
            continue
        if depth > 0:
            if tx == ">":
                depth -= 1
            elif tx == ">>":
                depth = max(0, depth - 2)
            continue
        if tx != "template":
            out.append(tx)
    return out


def detect_silent_catch(
    api: LibClangAPI,
    tu: ctypes.c_void_p,
    cur: CXCursor,
    swallow_spans: list[tuple[int, int]],
) -> dict[str, Any] | None:
    sl, el = api.cursor_range_lines(cur)
    body = next((c for c in api.children(cur) if c.kind == CK_COMPOUND_STMT), None)
    if body is None:
        return None
    all_toks = api.tokenize_range(tu, api.lib.clang_getCursorExtent(cur))
    body_toks = [tx for k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(body)) if k != TOK_COMMENT]
    inner = body_toks[1:-1] if (len(body_toks) >= 2 and body_toks[0] == "{" and body_toks[-1] == "}") else body_toks
    if not inner:
        silent_body = "{}"
    else:
        joined = " ".join(inner)
        if not SILENT_BODY_RE.match(joined):
            return None
        silent_body = joined[:60]

    kw = "@catch" if cur.kind == CK_OBJC_AT_CATCH_STMT else "catch"
    hdr_toks: list[str] = []
    depth = 0
    started = False
    for k, tx, *_ in all_toks:
        if k == TOK_COMMENT:
            continue
        if tx == "(":
            depth += 1
            if not started:
                started = True
                continue
        elif tx == ")":
            depth -= 1
            if started and depth == 0:
                break
        if started:
            hdr_toks.append(tx)
    hdr_str = " ".join(hdr_toks).replace(" :: ", "::").strip()
    if not BROAD_CATCH_RE.search(hdr_str):
        return None
    if any(s <= el and e >= sl for s, e in swallow_spans):
        return None
    return {"line": sl, "handler": f"{kw}({hdr_str})", "body": silent_body}


def extract_strings_ast(
    api: LibClangAPI,
    tu: ctypes.c_void_p,
    cur: CXCursor,
    const_strings: dict[str, str],
    local_var_strings: dict[str, list[str]],
) -> list[str]:
    out: list[str] = []
    seen: set[str] = set()

    def add(v: str) -> None:
        v = v.strip()
        if SHADER_IDENT_RE.match(v) and v not in seen:
            seen.add(v)
            out.append(v)

    def walk(node: CXCursor) -> None:
        if node.kind in (CK_STRING_LITERAL, CK_OBJC_STRING_LITERAL):
            for k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(node)):
                if k == TOK_LITERAL and is_string_literal_token(tx):
                    add(decode_c_string_literal(tx))
            return
        if node.kind == CK_DECL_REF_EXPR:
            nm = api.cursor_spelling(node)
            if nm in const_strings:
                add(const_strings[nm])
            for ls in local_var_strings.get(nm, ()):
                add(ls)
            return
        if node.kind == CK_CONDITIONAL_OPERATOR:
            for ch in api.children(node)[1:]:
                walk(ch)
            return
        for ch in api.children(node):
            walk(ch)

    walk(cur)
    return out


def find_forwarded_param(api: LibClangAPI, cur: CXCursor, param_idx_by_name: dict[str, int]) -> int:
    if cur.kind == CK_CONDITIONAL_OPERATOR:
        for ch in api.children(cur)[1:]:
            hit = find_forwarded_param(api, ch, param_idx_by_name)
            if hit != -1:
                return hit
        return -1
    if cur.kind == CK_DECL_REF_EXPR:
        nm = api.cursor_spelling(cur)
        if nm in param_idx_by_name:
            return param_idx_by_name[nm]
    for ch in api.children(cur):
        hit = find_forwarded_param(api, ch, param_idx_by_name)
        if hit != -1:
            return hit
    return -1


def find_first_kind(api: LibClangAPI, node: CXCursor, target_kind: int) -> CXCursor | None:
    if node.kind == target_kind:
        return node
    for ch in api.children(node):
        hit = find_first_kind(api, ch, target_kind)
        if hit is not None:
            return hit
    return None


def detect_lambda_loader_param(api: LibClangAPI, lmb: CXCursor) -> int:
    lparams: dict[str, int] = {}
    pidx = 0
    for ch in api.children(lmb):
        if ch.kind == CK_PARM_DECL:
            nm = api.cursor_spelling(ch)
            if nm:
                lparams[nm] = pidx
            pidx += 1
    if not lparams:
        return -1

    def scan(node: CXCursor) -> int:
        if node.kind in (CK_CALL_EXPR, CK_OBJC_MESSAGE_EXPR):
            nm = api.cursor_spelling(node).split(":")[0].lower()
            if nm in ("newfunctionwithname", "newfunction", "load_pipeline", "loadpipeline") or "pipeline" in nm or "function" in nm:
                hit = find_forwarded_param(api, node, lparams)
                if hit != -1:
                    return hit
        for ch in api.children(node):
            hit = scan(ch)
            if hit != -1:
                return hit
        return -1

    return scan(lmb)


def collect_var_refs(api: LibClangAPI, node: CXCursor, out: set[str]) -> None:
    if node.kind == CK_DECL_REF_EXPR:
        nm = api.cursor_spelling(node)
        if nm:
            out.add(nm)
    for ch in api.children(node):
        collect_var_refs(api, ch, out)


def is_lhs_member_assign(api: LibClangAPI, cur: CXCursor) -> bool:
    if cur.kind in (CK_MEMBER_REF_EXPR, CK_CXX_THIS_EXPR, CK_OBJC_SELF_EXPR):
        return True
    if cur.kind == CK_DECL_REF_EXPR:
        if api.lib.clang_getCursorReferenced(cur).kind in (CK_FIELD_DECL, CK_OBJC_IVAR_DECL):
            return True
    return any(is_lhs_member_assign(api, ch) for ch in api.children(cur))


def _is_ownership_transfer_call(api: LibClangAPI, call_cur: CXCursor) -> bool:
    """Return True only for explicit ownership transfers (std::move, container insertion, smart-ptr/RAII constructors)."""
    sp = api.cursor_spelling(call_cur)
    if not sp or sp in RESOURCE_SPECS:
        return False
    if sp in TRANSFER_CALL_NAMES:
        return True
    # Only treat uppercase calls as RAII/wrapper constructors when Clang resolves them to a constructor or record type (never PascalCase functions like `ReadHeader(f)`).
    ref = api.lib.clang_getCursorReferenced(call_cur)
    return ref.kind in (CK_CXX_CONSTRUCTOR, CK_CLASS_DECL, CK_STRUCT_DECL, CK_CLASS_TEMPLATE)


def _collect_transferred_return(api: LibClangAPI, node: CXCursor, out: set[str], out_open_lines: set[int]) -> None:
    """Collect variables and inline resource opens directly transferred by `return` or transfer calls (avoiding FNs like `fgetc(f)` or `ReadHeader(f)`)."""
    k = node.kind
    if k == CK_DECL_REF_EXPR:
        nm = api.cursor_spelling(node)
        if nm:
            out.add(nm)
        return
    if k in _CAST_WRAP_KINDS:
        for ch in api.children(node):
            _collect_transferred_return(api, ch, out, out_open_lines)
        return
    if k == CK_CONDITIONAL_OPERATOR:
        for ch in api.children(node)[1:]:
            _collect_transferred_return(api, ch, out, out_open_lines)
        return
    if k == CK_CALL_EXPR:
        sp = api.cursor_spelling(node)
        if sp in RESOURCE_SPECS:
            sl, _ = api.cursor_range_lines(node)
            out_open_lines.add(sl)
        elif _is_ownership_transfer_call(api, node):
            nargs = api.lib.clang_Cursor_getNumArguments(node)
            args = [api.lib.clang_Cursor_getArgument(node, i) for i in range(nargs)] if nargs > 0 else api.children(node)[1:]
            for a in args:
                _collect_transferred_return(api, a, out, out_open_lines)


def prescan_body_flows(
    api: LibClangAPI,
    tu: ctypes.c_void_p,
    body_cur: CXCursor,
    param_idx_by_name: dict[str, int],
    const_strings: dict[str, str],
    is_metal: bool,
    extra_roots: list[CXCursor] | None = None,
) -> dict[str, Any]:
    local_statics: list[dict[str, Any]] = []
    local_static_usrs: set[str] = set()
    local_var_strings: dict[str, list[str]] = {}
    local_lambda_loaders: dict[str, int] = {}
    returned_vars: set[str] = set()
    passed_out_vars: set[str] = set()
    transferred_open_lines: set[int] = set()
    smart_wrapped_spans: list[tuple[int, int]] = []

    def walk(node: CXCursor) -> None:
        k = node.kind
        if k == CK_CXX_FOR_RANGE_STMT:
            kids = api.children(node)
            if len(kids) >= 2:
                loop_var = next((c for c in kids if c.kind == CK_VAR_DECL), None)
                rng_expr = kids[1] if kids[0].kind == CK_VAR_DECL else kids[0]
                if loop_var is not None:
                    lv_name = api.cursor_spelling(loop_var)
                    pidx = find_forwarded_param(api, rng_expr, param_idx_by_name)
                    if lv_name and pidx != -1 and lv_name not in param_idx_by_name:
                        param_idx_by_name[lv_name] = pidx
        elif k == CK_VAR_DECL:
            vname = api.cursor_spelling(node)
            vtype = api.cursor_type_str(node)
            vcanon = api.cursor_canonical_type_str(node)
            vsl, vel = api.cursor_range_lines(node)
            if any(sp in vtype or sp in vcanon for sp in SMART_PTR_TYPES):
                smart_wrapped_spans.append((vsl, vel))
            toks = [tx for tk, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(node)) if tk != TOK_COMMENT]
            prefix = toks[:toks.index(vname)] if vname in toks else toks[:6]
            is_static = api.lib.clang_Cursor_getStorageClass(node) == SC_STATIC or "static" in prefix or "thread_local" in prefix
            is_const = bool(api.lib.clang_isConstQualifiedType(api.lib.clang_getCursorType(node))) or "constexpr" in prefix or "consteval" in prefix
            if is_static and not is_const and not is_metal and vname and not vname.startswith("__"):
                usr = api.scoped_usr(node)
                if usr:
                    local_static_usrs.add(usr)
                local_statics.append({"name": vname, "type": vtype, "line": vsl, "usr": usr})
            kids = api.children(node)
            if kids and vname:
                init_cur = kids[-1]
                lmb = find_first_kind(api, init_cur, CK_LAMBDA_EXPR)
                if lmb is not None:
                    lp = detect_lambda_loader_param(api, lmb)
                    if lp != -1:
                        local_lambda_loaders[vname] = lp
                else:
                    strs = extract_strings_ast(api, tu, init_cur, const_strings, local_var_strings)
                    if strs:
                        local_var_strings[vname] = strs
                    if vname not in param_idx_by_name:
                        pidx = find_forwarded_param(api, init_cur, param_idx_by_name)
                        if pidx != -1:
                            param_idx_by_name[vname] = pidx
        elif k == CK_RETURN_STMT:
            _collect_transferred_return(api, node, returned_vars, transferred_open_lines)
        elif k == CK_CALL_EXPR and _is_ownership_transfer_call(api, node):
            nargs = api.lib.clang_Cursor_getNumArguments(node)
            for ai in range(max(0, nargs)):
                _collect_transferred_return(api, api.lib.clang_Cursor_getArgument(node, ai), passed_out_vars, transferred_open_lines)
        for ch in api.children(node):
            if ch.kind not in (CK_STRUCT_DECL, CK_CLASS_DECL, CK_UNION_DECL):
                walk(ch)

    for root in extra_roots or ():
        walk(root)
    walk(body_cur)
    return {
        "local_statics": local_statics,
        "local_static_usrs": local_static_usrs,
        "local_var_strings": local_var_strings,
        "local_lambda_loaders": local_lambda_loaders,
        "returned_vars": returned_vars,
        "passed_out_vars": passed_out_vars,
        "transferred_open_lines": transferred_open_lines,
        "smart_wrapped_spans": smart_wrapped_spans,
    }
