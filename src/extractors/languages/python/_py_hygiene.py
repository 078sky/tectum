"""Python hygiene checks: user paths, resources, context managers, private imports, nesting, effects."""

from __future__ import annotations

import ast
import re
from typing import Any

from _py_types import MATCH_CLS, TRY_TYPES, dotted_name, unparse_node, walk_shallow

USER_PATH_RE = re.compile(
    r"(?:file:///(?:Users/(?!(?:foo|bar|user|test|example|demo|Shared)/)|home/(?!(?:project|node|app|user|foo|bar|test|example|demo|agent|op|runner|ubuntu)/)|(?:mnt|root)/)[^\s\"')>]+"
    r"|/Users/(?!(?:foo|bar|user|test|example|demo|Shared)/)[A-Za-z0-9._-]+/"
    r"|/home/(?!(?:project|node|app|user|foo|bar|test|example|demo|agent|op|runner|ubuntu)/)[A-Za-z0-9._-]+/"
    r"|[A-Za-z]:\\Users\\(?!(?:foo|bar|user|test|example|demo|runneradmin|Public|Default)\\)[A-Za-z0-9._-]+\\)"
)

FILE_MODES = frozenset({"r", "rb", "rt", "w", "wb", "wt", "a", "ab", "at", "x", "xb", "r+", "rb+", "w+", "wb+"})
_EXTRA_COMPOUND = tuple(t for t in (getattr(ast, "TryStar", None), MATCH_CLS) if t is not None)
NEST_NODES = (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try, *_EXTRA_COMPOUND)
RESOURCE_ACQUIRERS = frozenset({
    "open", "os.open", "mmap.mmap", "ThreadPoolExecutor", "ProcessPoolExecutor", "socket.socket", "sqlite3.connect",
})
FN_UNCLOSED_NAMES = frozenset({
    "open", "urlopen", "urllib.request.urlopen", "NamedTemporaryFile", "tempfile.NamedTemporaryFile",
})
NT_PUBLIC_ATTRS = frozenset({"_fields", "_field_defaults", "_replace", "_asdict", "_make"})
SYS_PATH_MUT_METHODS = frozenset({"insert", "append", "extend", "pop", "remove", "clear"})
BROAD_EXC_NAMES = frozenset({"Exception", "BaseException"})
CLEANUP_METHODS = frozenset({"__enter__", "__exit__", "__aenter__", "__aexit__", "close", "aclose", "shutdown", "dispose", "cleanup"})
_CONTAINER_STORE_METHODS = frozenset({"append", "add", "extend", "insert", "setdefault", "update"})


def max_nesting(node: ast.AST, depth: int = 0) -> int:
    best = depth
    for ch in ast.iter_child_nodes(node):
        if isinstance(ch, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        is_elif = isinstance(node, ast.If) and isinstance(ch, ast.If) and len(node.orelse) == 1 and node.orelse[0] is ch
        nd = depth if is_elif else (depth + 1 if isinstance(ch, NEST_NODES) else depth)
        best = max(best, max_nesting(ch, nd))
    return best


def fn_body_span(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> tuple[int, int]:
    """Return `(body_start_line, body_loc)` excluding multi-line `def` signatures and leading docstrings."""
    el = getattr(fn, "end_lineno", fn.lineno) or fn.lineno
    stmts = fn.body
    if stmts and isinstance(stmts[0], ast.Expr) and isinstance(stmts[0].value, ast.Constant) and isinstance(stmts[0].value.value, str):
        stmts = stmts[1:]
    if not stmts:
        return el + 1, 1
    first = stmts[0]
    decs = getattr(first, "decorator_list", None) or ()
    bstart = min([first.lineno, *(d.lineno for d in decs)])
    return bstart, max(1, el - bstart + 1)


def body_stmts(stmts: list[ast.stmt]) -> int:
    total = 0
    for st in stmts:
        if isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant) and isinstance(st.value.value, str):
            continue
        total += 1
        for attr in ("body", "orelse", "finalbody"):
            sub = getattr(st, attr, None)
            if isinstance(sub, list) and sub and isinstance(sub[0], ast.stmt) and not isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                total += body_stmts(sub)
        for h in getattr(st, "handlers", ()) or ():
            total += body_stmts(h.body)
        for c in getattr(st, "cases", ()) or ():
            total += body_stmts(c.body)
    return total


def silent_body_label(body: list[ast.stmt]) -> str | None:
    if len(body) != 1:
        return None
    st = body[0]
    if isinstance(st, ast.Pass):
        return "pass"
    if isinstance(st, ast.Continue):
        return "continue"
    if isinstance(st, ast.Break):
        return "break"
    if isinstance(st, ast.Expr) and isinstance(st.value, ast.Constant) and st.value.value is Ellipsis:
        return "..."
    if isinstance(st, ast.Return):
        v = st.value
        if v is None or (isinstance(v, ast.Constant) and v.value in (None, False, "", 0)):
            return f"return {unparse_node(v) or 'None'}"
        if isinstance(v, (ast.List, ast.Dict, ast.Tuple, ast.Set)) and len(getattr(v, "elts", getattr(v, "keys", []))) == 0:
            return f"return {unparse_node(v)}"
    return None


def is_broad_handler(h: ast.ExceptHandler) -> str | None:
    if h.type is None:
        return "except:"
    if isinstance(h.type, ast.Name) and h.type.id in BROAD_EXC_NAMES:
        return h.type.id
    if isinstance(h.type, ast.Tuple):
        for e in h.type.elts:
            if isinstance(e, ast.Name) and e.id in BROAD_EXC_NAMES:
                return e.id
    return None


def _open_mode_effects(call: ast.Call, is_method: bool) -> tuple[bool, bool]:
    """Return `(is_read, is_write)` for `open(path, mode)` or `path.open(mode)` calls."""
    mode_arg: ast.AST | None = None
    pos_idx = 0 if is_method else 1
    if len(call.args) > pos_idx:
        mode_arg = call.args[pos_idx]
    else:
        mode_arg = next((kw.value for kw in call.keywords if kw.arg == "mode"), None)
    if isinstance(mode_arg, ast.Constant) and isinstance(mode_arg.value, str):
        mode = mode_arg.value
        has_plus = "+" in mode
        has_write = any(ch in mode for ch in ("w", "a", "x"))
        return (not has_write or has_plus), (has_write or has_plus)
    return True, False


def _os_open_flag_effects(call: ast.Call) -> tuple[bool, bool]:
    """Return `(is_read, is_write)` for `os.open(path, flags)` calls."""
    flag_arg = call.args[1] if len(call.args) > 1 else next((kw.value for kw in call.keywords if kw.arg == "flags"), None)
    txt = unparse_node(flag_arg) if flag_arg is not None else ""
    is_write = any(tok in txt for tok in ("O_WRONLY", "O_RDWR", "O_CREAT", "O_TRUNC", "O_APPEND"))
    is_read = ("O_WRONLY" not in txt) or ("O_RDWR" in txt)
    return is_read, is_write


def detect_fn_effects(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> tuple[list[str], list[str]]:
    calls: list[str] = []
    seen_calls: set[str] = set()
    effects: set[str] = set()
    for n in walk_shallow(fn):
        if isinstance(n, ast.Call):
            dn = dotted_name(n.func)
            if dn and dn not in seen_calls:
                seen_calls.add(dn)
                calls.append(dn)
            low = dn.lower()
            last = low.split(".")[-1]
            if last in ("execute", "executemany", "fetchall", "fetchone", "query", "select") and any(k in low for k in ("cur", "conn", "db", "session", "sql")):
                effects.add("db_read")
            if last in ("commit", "insert", "delete", "add_all", "bulk_save_objects") and any(k in low for k in ("cur", "conn", "db", "session", "sql")):
                effects.add("db_write")
            if any(low.startswith(p) for p in ("requests.", "httpx.", "urllib.request.", "aiohttp.")):
                effects.add("http")
            if low == "os.open":
                is_r, is_w = _os_open_flag_effects(n)
                if is_r:
                    effects.add("fs_read")
                if is_w:
                    effects.add("fs_write")
            elif last == "open":
                is_r, is_w = _open_mode_effects(n, isinstance(n.func, ast.Attribute))
                if is_r:
                    effects.add("fs_read")
                if is_w:
                    effects.add("fs_write")
            elif last in ("read_text", "read_bytes", "listdir", "scandir", "glob", "rglob") or low in ("os.pread", "os.preadv", "os.read"):
                effects.add("fs_read")
            if last in ("write_text", "write_bytes", "mkdir", "unlink", "rmdir") or low in ("os.pwrite", "os.pwritev", "os.write", "os.fsync", "os.fdatasync") or low.startswith((
                "shutil.copy", "shutil.move", "shutil.rmtree", "shutil.make_archive",
                "os.remove", "os.unlink", "os.makedirs", "os.mkdir", "os.rmdir", "os.rename", "os.replace",
            )):
                effects.add("fs_write")
            if low.startswith(("subprocess.", "os.system", "os.popen", "os.exec")):
                effects.add("exec")
            if low.startswith("os.getenv") or low == "os.environ.get":
                effects.add("env")
            if low in ("time.sleep", "asyncio.sleep"):
                effects.add("timer")
        elif isinstance(n, ast.Subscript) and dotted_name(n.value) == "os.environ":
            effects.add("env")
    return calls[:40], sorted(effects)


def _collect_transferred_return(expr: ast.AST | None, returned_vars: set[str], safe_calls: set[int]) -> None:
    if expr is None:
        return
    if isinstance(expr, ast.Name):
        returned_vars.add(expr.id)
    elif isinstance(expr, ast.Call):
        if _is_unclosed_open_call(expr) is not None:
            safe_calls.add(id(expr))
        elif (isinstance(expr.func, ast.Name) and expr.func.id[:1].isupper()) or (
            isinstance(expr.func, ast.Attribute) and expr.func.attr[:1].isupper()
        ):
            for arg in (*expr.args, *(kw.value for kw in expr.keywords)):
                _collect_transferred_return(arg, returned_vars, safe_calls)
    elif isinstance(expr, (ast.Tuple, ast.List, ast.Set)):
        for elt in expr.elts:
            _collect_transferred_return(elt, returned_vars, safe_calls)
    elif isinstance(expr, ast.Dict):
        for v in expr.values:
            _collect_transferred_return(v, returned_vars, safe_calls)
    elif isinstance(expr, ast.IfExp):
        _collect_transferred_return(expr.body, returned_vars, safe_calls)
        _collect_transferred_return(expr.orelse, returned_vars, safe_calls)


def _collect_safe_resource_calls(nodes: list[ast.AST], class_has_cleanup: bool, allow_returned: bool) -> set[int]:
    safe_calls: set[int] = set()
    closed_vars: set[str] = set()
    returned_vars: set[str] = set()
    self_owned_vars: set[str] = set()
    for n in nodes:
        if isinstance(n, (ast.With, ast.AsyncWith)):
            for item in n.items:
                for sub in ast.walk(item.context_expr):
                    if isinstance(sub, ast.Call):
                        safe_calls.add(id(sub))
        elif isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute):
            if n.func.attr in ("close", "aclose", "shutdown", "dispose", "cleanup"):
                if isinstance(n.func.value, ast.Name):
                    closed_vars.add(n.func.value.id)
                elif isinstance(n.func.value, ast.Attribute):
                    closed_vars.add(dotted_name(n.func.value))
            elif n.func.attr in ("enter_context", "enter_async_context"):
                for arg in n.args:
                    for sub in ast.walk(arg):
                        if isinstance(sub, ast.Call):
                            safe_calls.add(id(sub))
            elif (
                class_has_cleanup
                and n.func.attr in _CONTAINER_STORE_METHODS
                and isinstance(n.func.value, ast.Attribute)
                and isinstance(n.func.value.value, ast.Name)
                and n.func.value.value.id == "self"
            ):
                for arg in (*n.args, *(kw.value for kw in n.keywords)):
                    for sub in ast.walk(arg):
                        if isinstance(sub, ast.Name):
                            self_owned_vars.add(sub.id)
                        elif isinstance(sub, ast.Call):
                            safe_calls.add(id(sub))
        elif allow_returned and isinstance(n, ast.Return) and n.value is not None:
            _collect_transferred_return(n.value, returned_vars, safe_calls)
        elif class_has_cleanup and isinstance(n, (ast.Assign, ast.AnnAssign)) and n.value is not None:
            tgts = n.targets if isinstance(n, ast.Assign) else [n.target]
            for t in tgts:
                if (
                    isinstance(t, ast.Subscript)
                    and isinstance(t.value, ast.Attribute)
                    and isinstance(t.value.value, ast.Name)
                    and t.value.value.id == "self"
                ):
                    for sub in ast.walk(n.value):
                        if isinstance(sub, ast.Name):
                            self_owned_vars.add(sub.id)
                        elif isinstance(sub, ast.Call):
                            safe_calls.add(id(sub))
    for n in nodes:
        if isinstance(n, (ast.Assign, ast.AnnAssign)) and isinstance(n.value, ast.Call):
            tgts = n.targets if isinstance(n, ast.Assign) else [n.target]
            for t in tgts:
                if isinstance(t, ast.Name) and (
                    t.id in closed_vars
                    or (allow_returned and t.id in returned_vars)
                    or (class_has_cleanup and t.id in self_owned_vars)
                ):
                    safe_calls.add(id(n.value))
                elif isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                    if class_has_cleanup or dotted_name(t) in closed_vars:
                        safe_calls.add(id(n.value))
    return safe_calls


def _is_unclosed_open_call(call: ast.Call) -> str | None:
    dn = dotted_name(call.func)
    if dn in FN_UNCLOSED_NAMES:
        return dn
    if isinstance(call.func, ast.Attribute) and call.func.attr == "open":
        mode_arg = call.args[0] if call.args else next((kw.value for kw in call.keywords if kw.arg == "mode"), None)
        if isinstance(mode_arg, ast.Constant) and isinstance(mode_arg.value, str) and mode_arg.value in FILE_MODES:
            return f"{dotted_name(call.func.value) or 'path'}.open"
    return None


def _check_fn_unclosed(
    fn: ast.FunctionDef | ast.AsyncFunctionDef,
    label: str,
    out: list[dict[str, Any]],
    class_has_cleanup: bool = False,
) -> None:
    nodes = walk_shallow(fn)
    safe_calls = _collect_safe_resource_calls(nodes, class_has_cleanup, allow_returned=True)
    for n in nodes:
        if isinstance(n, ast.Call) and id(n) not in safe_calls:
            res = _is_unclosed_open_call(n)
            if res:
                out.append({"line": n.lineno, "function": label, "resource": res})


def _collect_docstring_ids(tree: ast.Module) -> set[int]:
    ids: set[int] = set()
    for n in ast.walk(tree):
        if isinstance(n, (ast.Module, ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and n.body:
            first = n.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant) and isinstance(first.value.value, str):
                ids.add(id(first.value))
    return ids


def _check_top_defs_hygiene(
    stmts: list[ast.stmt],
    miss_ctx: list[dict[str, Any]],
    unclosed: list[dict[str, Any]],
) -> None:
    for st in stmts:
        if isinstance(st, ast.ClassDef):
            mnames = {m.name for m in st.body if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef))}
            has_cleanup = bool(mnames & CLEANUP_METHODS)
            if not has_cleanup:
                acquired: list[str] = []
                for m in st.body:
                    if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef)) and m.name == "__init__":
                        nodes = walk_shallow(m)
                        safe_calls = _collect_safe_resource_calls(nodes, class_has_cleanup=False, allow_returned=False)
                        for n in nodes:
                            if isinstance(n, ast.Call) and id(n) not in safe_calls:
                                dn = dotted_name(n.func)
                                if dn in RESOURCE_ACQUIRERS and dn not in acquired:
                                    acquired.append(dn)
                if acquired:
                    miss_ctx.append({"line": st.lineno, "className": st.name, "resources": acquired})
            for m in st.body:
                if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef)):
                    _check_fn_unclosed(m, f"{st.name}.{m.name}", unclosed, has_cleanup)
        elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
            _check_fn_unclosed(st, st.name, unclosed, False)
        elif isinstance(st, ast.If):
            _check_top_defs_hygiene(st.body, miss_ctx, unclosed)
            _check_top_defs_hygiene(st.orelse, miss_ctx, unclosed)
        elif isinstance(st, TRY_TYPES):
            _check_top_defs_hygiene(st.body, miss_ctx, unclosed)
            for h in st.handlers:
                _check_top_defs_hygiene(h.body, miss_ctx, unclosed)
            _check_top_defs_hygiene(st.orelse, miss_ctx, unclosed)
            _check_top_defs_hygiene(st.finalbody, miss_ctx, unclosed)
        elif MATCH_CLS is not None and isinstance(st, MATCH_CLS):
            for mc in st.cases:
                _check_top_defs_hygiene(mc.body, miss_ctx, unclosed)


def collect_hygiene(
    tree: ast.Module,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Collect private imports, sys.path mutations, hardcoded user paths, missing context managers, and unclosed resources."""
    priv_imps: list[dict[str, Any]] = []
    sys_path: list[dict[str, Any]] = []
    user_paths: list[dict[str, Any]] = []
    miss_ctx: list[dict[str, Any]] = []
    unclosed: list[dict[str, Any]] = []
    docstring_ids = _collect_docstring_ids(tree)

    for n in ast.walk(tree):
        if isinstance(n, ast.ImportFrom):
            mod = ("." * (n.level or 0)) + (n.module or "")
            for a in n.names:
                if a.name.startswith("_") and not (a.name.startswith("__") and a.name.endswith("__")) and a.name != "_" and a.name not in NT_PUBLIC_ATTRS:
                    priv_imps.append({"line": n.lineno, "module": mod, "name": a.name})
        elif isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute):
            if dotted_name(n.func.value) == "sys.path" and n.func.attr in SYS_PATH_MUT_METHODS:
                sys_path.append({"line": n.lineno, "op": f"sys.path.{n.func.attr}"})
        elif isinstance(n, (ast.Assign, ast.AugAssign)):
            tgts = n.targets if isinstance(n, ast.Assign) else [n.target]
            for t in tgts:
                if dotted_name(t) == "sys.path" or (isinstance(t, ast.Subscript) and dotted_name(t.value) == "sys.path"):
                    sys_path.append({"line": n.lineno, "op": "sys.path="})
        elif isinstance(n, ast.Constant) and isinstance(n.value, str) and id(n) not in docstring_ids:
            m = USER_PATH_RE.search(n.value)
            if m:
                user_paths.append({"line": n.lineno, "sample": m.group(0).strip()[:60]})

    _check_top_defs_hygiene(tree.body, miss_ctx, unclosed)
    return priv_imps, sys_path, user_paths, miss_ctx, unclosed


def extract_dynamic_imports(
    node: ast.AST | None,
    cur_fn: str | None,
    type_only: bool,
    cur_scope: str | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Extract importlib.import_module / import_module / __import__ calls from node and shallow descendants."""
    if node is None:
        return [], []
    imps: list[dict[str, Any]] = []
    inline_imps: list[dict[str, Any]] = []
    scope_d: dict[str, Any] = {"scope": cur_scope} if (cur_fn is not None and cur_scope) else {}
    for n in (node, *walk_shallow(node)):
        if not isinstance(n, ast.Call):
            continue
        dn = dotted_name(n.func)
        if dn not in ("importlib.import_module", "import_module", "__import__"):
            continue
        if not (n.args and isinstance(n.args[0], ast.Constant) and isinstance(n.args[0].value, str)):
            continue
        spec = n.args[0].value
        lvl = len(spec) - len(spec.lstrip("."))
        mod = spec[lvl:]
        pkg_arg: str | None = None
        if lvl > 0 and dn != "__import__":
            if len(n.args) >= 2 and isinstance(n.args[1], ast.Constant) and isinstance(n.args[1].value, str):
                pkg_arg = n.args[1].value
            else:
                for kw in n.keywords:
                    if kw.arg == "package" and isinstance(kw.value, ast.Constant) and isinstance(kw.value.value, str):
                        pkg_arg = kw.value.value
        if lvl > 0 and pkg_arg:
            pkg_parts = pkg_arg.split(".")
            keep = len(pkg_parts) - (lvl - 1)
            if keep > 0:
                mod = ".".join([*pkg_parts[:keep], *([mod] if mod else [])])
                lvl = 0
        imps.append({
            "module": mod, "topModule": "" if lvl > 0 else (mod.split(".")[0] if mod else ""), "asname": "",
            "names": [], "aliases": [], "level": lvl, "typeOnly": type_only,
            "local": cur_fn is not None, "line": n.lineno, **scope_d,
        })
        if cur_fn is not None and not type_only:
            inline_imps.append({"line": n.lineno, "function": cur_fn, "module": spec})
    return imps, inline_imps


_HTTP_DECS = frozenset({"get", "post", "put", "patch", "delete", "route", "api_route", "websocket"})
_RPC_DECS = frozenset({"tool", "resource", "prompt"})
_CLI_DECS = frozenset({"command", "group"})


def collect_fn_doors(fn: ast.FunctionDef | ast.AsyncFunctionDef, rel_path: str, doors: list[dict[str, Any]]) -> None:
    """Append API/RPC/CLI decorator entry doors from a Python function definition."""
    el = getattr(fn, "end_lineno", fn.lineno) or fn.lineno
    by_id: dict[str, dict[str, Any]] = {d["id"]: d for d in doors}
    for d in fn.decorator_list:
        dc = d.func if isinstance(d, ast.Call) else d
        dname = dotted_name(dc).split(".")[-1]
        route = d.args[0].value if isinstance(d, ast.Call) and d.args and isinstance(d.args[0], ast.Constant) and isinstance(d.args[0].value, str) else None
        kind: str | None = None
        rc: str | None = None
        if dname in _HTTP_DECS:
            kind = "api"
            rc = f"{dname.upper()} {route}" if route else None
        elif dname in _RPC_DECS:
            kind = "rpc"
            rc = route or f"{dname}:{fn.name}"
        elif dname in _CLI_DECS:
            kind = "cli"
            rc = route
        if kind is None:
            continue
        did = f"{kind}:{rel_path}:{fn.name}:{fn.lineno}"
        prev = by_id.get(did)
        if prev is not None:
            if rc and rc not in str(prev.get("routeOrCommand") or ""):
                prev["routeOrCommand"] = f"{prev['routeOrCommand']}, {rc}" if prev.get("routeOrCommand") else rc
            continue
        door: dict[str, Any] = {"id": did, "kind": kind, "file": rel_path, "symbol": fn.name, "line": fn.lineno, "endLine": el}
        if rc:
            door["routeOrCommand"] = rc
        doors.append(door)
        by_id[did] = door
