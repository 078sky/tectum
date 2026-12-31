"""Python lexical scope analysis: undefined names, module-defined symbols, dynamic exports, and exact body hashes."""

from __future__ import annotations

import ast
import builtins
import hashlib
from typing import Any

from _py_types import (
    MATCH_CLS,
    TRY_TYPES,
    TYPE_ALIAS_CLS,
    ScopedNodeVisitor,
    collect_local_bindings,
    collect_match_pattern_names,
    collect_target_names,
    collect_walrus_targets,
    dotted_name,
    is_type_checking_guard,
)

_PY_BUILTINS = frozenset(dir(builtins)) | frozenset({
    "__file__", "__name__", "__doc__", "__package__", "__spec__", "__path__",
    "__all__", "__annotations__", "__builtins__", "__cached__", "__loader__",
    "__debug__", "__class__", "WindowsError", "FileNotFoundError",
    "PermissionError", "TimeoutError", "ModuleNotFoundError", "RecursionError",
    "StopAsyncIteration", "EncodingWarning", "BaseExceptionGroup", "ExceptionGroup",
})

_MODULE_DUNDERS = frozenset({
    "__name__", "__file__", "__doc__", "__package__", "__spec__", "__path__",
    "__all__", "__annotations__", "__loader__", "__cached__", "__builtins__",
})


def compute_exact_body_hash(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> str | None:
    """Compute a formatting/comment/docstring/name-independent SHA-256 hash of a Python function body."""
    body = list(fn.body)
    if body and isinstance(body[0], ast.Expr) and isinstance(body[0].value, ast.Constant) and isinstance(body[0].value.value, str):
        body = body[1:]
    if not body:
        return None
    payload = "\n".join(ast.dump(st, include_attributes=False) for st in body)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:24]


def _is_globals_call(node: ast.AST | None) -> bool:
    return isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id == "globals" and not node.args


def _is_sys_modules_self(node: ast.AST | None) -> bool:
    return (
        isinstance(node, ast.Subscript)
        and dotted_name(node.value) == "sys.modules"
        and isinstance(node.slice, ast.Name)
        and node.slice.id == "__name__"
    )


def _has_dynamic_namespace_mutation(tree: ast.Module) -> bool:
    for n in ast.walk(tree):
        if isinstance(n, ast.Call):
            if isinstance(n.func, ast.Attribute) and _is_globals_call(n.func.value) and n.func.attr in ("update", "setdefault", "pop"):
                return True
            if isinstance(n.func, ast.Name) and n.func.id == "setattr" and n.args and _is_sys_modules_self(n.args[0]):
                return True
        elif isinstance(n, (ast.Assign, ast.AugAssign)):
            tgts = n.targets if isinstance(n, ast.Assign) else [n.target]
            for t in tgts:
                if _is_sys_modules_self(t):
                    return True
                if isinstance(t, ast.Subscript) and _is_globals_call(t.value):
                    return True
    return False


def _has_top_level_exec(stmts: list[ast.stmt]) -> bool:
    for st in stmts:
        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        for n in ast.walk(st):
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "exec":
                return True
    return False


def _collect_block_bindings(
    stmts: list[ast.stmt],
    out: set[str],
    tc_names: set[str],
    typing_aliases: set[str],
    *,
    include_type_checking: bool,
    detect_star_and_getattr: bool,
) -> tuple[bool, bool]:
    """Collect names bound in a statement block (module or class body) without crossing def/class/lambda."""
    has_star = False
    has_getattr = False
    for st in stmts:
        if isinstance(st, ast.Import):
            for a in st.names:
                al = a.asname or a.name.split(".")[0]
                out.add(al)
                if a.name in ("typing", "typing_extensions"):
                    typing_aliases.add(a.asname or a.name)
        elif isinstance(st, ast.ImportFrom):
            mod = st.module or ""
            lvl = st.level or 0
            for a in st.names:
                if a.name == "*":
                    if detect_star_and_getattr:
                        has_star = True
                else:
                    al = a.asname or a.name
                    out.add(al)
                    if mod in ("typing", "typing_extensions") and lvl == 0 and a.name == "TYPE_CHECKING":
                        tc_names.add(al)
        elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out.add(st.name)
            if detect_star_and_getattr and st.name == "__getattr__":
                has_getattr = True
        elif isinstance(st, ast.ClassDef):
            out.add(st.name)
        elif TYPE_ALIAS_CLS is not None and isinstance(st, TYPE_ALIAS_CLS):
            if isinstance(st.name, ast.Name):
                out.add(st.name.id)
        elif isinstance(st, ast.Assign):
            for t in st.targets:
                collect_target_names(t, out)
            collect_walrus_targets(st.value, out)
        elif isinstance(st, ast.AnnAssign):
            collect_target_names(st.target, out)
            if st.value is not None:
                collect_walrus_targets(st.value, out)
        elif isinstance(st, ast.AugAssign):
            collect_target_names(st.target, out)
            collect_walrus_targets(st.value, out)
        elif isinstance(st, (ast.For, ast.AsyncFor)):
            collect_target_names(st.target, out)
            collect_walrus_targets(st.iter, out)
            s1, g1 = _collect_block_bindings(st.body, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
            s2, g2 = _collect_block_bindings(st.orelse, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
            has_star = has_star or s1 or s2
            has_getattr = has_getattr or g1 or g2
        elif isinstance(st, (ast.With, ast.AsyncWith)):
            for item in st.items:
                collect_walrus_targets(item.context_expr, out)
                collect_target_names(item.optional_vars, out)
            s1, g1 = _collect_block_bindings(st.body, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
            has_star = has_star or s1
            has_getattr = has_getattr or g1
        elif isinstance(st, ast.If):
            collect_walrus_targets(st.test, out)
            if is_type_checking_guard(st.test, tc_names, typing_aliases) and not include_type_checking:
                s2, g2 = _collect_block_bindings(st.orelse, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
                has_star = has_star or s2
                has_getattr = has_getattr or g2
            else:
                s1, g1 = _collect_block_bindings(st.body, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
                s2, g2 = _collect_block_bindings(st.orelse, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
                has_star = has_star or s1 or s2
                has_getattr = has_getattr or g1 or g2
        elif isinstance(st, ast.While):
            collect_walrus_targets(st.test, out)
            s1, g1 = _collect_block_bindings(st.body, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
            s2, g2 = _collect_block_bindings(st.orelse, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
            has_star = has_star or s1 or s2
            has_getattr = has_getattr or g1 or g2
        elif isinstance(st, TRY_TYPES):
            for block in (st.body, st.orelse, st.finalbody):
                sb, gb = _collect_block_bindings(block, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
                has_star = has_star or sb
                has_getattr = has_getattr or gb
            for h in st.handlers:
                if h.name:
                    out.add(h.name)
                sh, gh = _collect_block_bindings(h.body, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
                has_star = has_star or sh
                has_getattr = has_getattr or gh
        elif MATCH_CLS is not None and isinstance(st, MATCH_CLS):
            collect_walrus_targets(st.subject, out)
            for mc in st.cases:
                collect_match_pattern_names(mc.pattern, out)
                if mc.guard is not None:
                    collect_walrus_targets(mc.guard, out)
                sm, gm = _collect_block_bindings(mc.body, out, tc_names, typing_aliases, include_type_checking=include_type_checking, detect_star_and_getattr=detect_star_and_getattr)
                has_star = has_star or sm
                has_getattr = has_getattr or gm
        else:
            collect_walrus_targets(st, out)
    return has_star, has_getattr


def _collect_assigned_globals(tree: ast.Module) -> set[str]:
    """Collect names declared `global x` and assigned inside any function so lazy globals never false-positive."""
    assigned: set[str] = set()
    for n in ast.walk(tree):
        if not isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        globs: set[str] = set()
        written: set[str] = set()
        stack: list[ast.AST] = list(n.body)
        while stack:
            cur = stack.pop()
            if isinstance(cur, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                continue
            if isinstance(cur, ast.Global):
                globs.update(cur.names)
            elif isinstance(cur, ast.Assign):
                for t in cur.targets:
                    collect_target_names(t, written)
            elif isinstance(cur, (ast.AnnAssign, ast.AugAssign)):
                collect_target_names(cur.target, written)
            elif isinstance(cur, (ast.For, ast.AsyncFor)):
                collect_target_names(cur.target, written)
            elif isinstance(cur, (ast.With, ast.AsyncWith)):
                for item in cur.items:
                    collect_target_names(item.optional_vars, written)
            elif isinstance(cur, ast.NamedExpr):
                collect_target_names(cur.target, written)
            stack.extend(ast.iter_child_nodes(cur))
        assigned.update(globs & written)
    return assigned


def _type_param_names(node: ast.AST) -> set[str]:
    tps = getattr(node, "type_params", None)
    if not tps:
        return set()
    out: set[str] = set()
    for tp in tps:
        nm = getattr(tp, "name", None)
        if isinstance(nm, str) and nm:
            out.add(nm)
    return out


def collect_module_defined_names(tree: ast.Module, static_all_exports: set[str]) -> tuple[list[str], bool]:
    """Collect all names defined/imported at module level and whether the module has dynamic exports."""
    defined: set[str] = set(_MODULE_DUNDERS)
    tc_names: set[str] = set()
    typing_aliases: set[str] = set()
    has_star, has_getattr = _collect_block_bindings(
        tree.body,
        defined,
        tc_names,
        typing_aliases,
        include_type_checking=True,
        detect_star_and_getattr=True,
    )
    defined.update(static_all_exports)
    defined.update(_collect_assigned_globals(tree))
    has_dynamic = has_star or has_getattr or _has_dynamic_namespace_mutation(tree) or _has_top_level_exec(tree.body)
    return sorted(defined), has_dynamic


class _UndefinedNameVisitor(ScopedNodeVisitor):
    def __init__(self, mod_bound: set[str], tc_names: set[str], typing_aliases: set[str]) -> None:
        super().__init__()
        self.mod_bound = mod_bound
        self.tc_names = tc_names
        self.typing_aliases = typing_aliases
        self.scope_names: list[str] = []
        self.hits: list[dict[str, Any]] = []
        self._seen: set[tuple[str, str, int]] = set()
        self._depth_fn = 0
        self._depth_cls = 0

    def _cur_scope(self) -> str:
        return ".".join(self.scope_names) if self.scope_names else "<module>"

    def _is_bound(self, name: str) -> bool:
        return name in _PY_BUILTINS or name in self.mod_bound or self.is_shadowed(name)

    def visit_If(self, node: ast.If) -> None:
        if is_type_checking_guard(node.test, self.tc_names, self.typing_aliases):
            for st in node.orelse:
                self.visit(st)
            return
        self.generic_visit(node)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        self.visit(node.target)
        if node.value is not None:
            self.visit(node.value)

    def visit_TypeAlias(self, node: ast.AST) -> None:
        return

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        for dec in node.decorator_list:
            self.visit(dec)
        for dft in (*node.args.defaults, *node.args.kw_defaults):
            if dft is not None:
                self.visit(dft)
        saved = self.scopes
        self.scopes = [(sc, False) for sc, is_cls in saved if not is_cls]
        tp = _type_param_names(node)
        if tp:
            self.scopes.append((tp, False))
        self.scopes.append((collect_local_bindings(node), False))
        self.scope_names.append(node.name)
        self._depth_fn += 1
        for st in node.body:
            self.visit(st)
        self._depth_fn -= 1
        self.scope_names.pop()
        self.scopes = saved

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        for dec in node.decorator_list:
            self.visit(dec)
        tp = _type_param_names(node)
        if tp:
            self.scopes.append((tp, False))
        for b in node.bases:
            self.visit(b)
        for kw in node.keywords:
            self.visit(kw.value)
        cls_bound: set[str] = set()
        _collect_block_bindings(
            node.body,
            cls_bound,
            set(self.tc_names),
            set(self.typing_aliases),
            include_type_checking=False,
            detect_star_and_getattr=False,
        )
        for st in node.body:
            if isinstance(st, ast.Global):
                cls_bound.difference_update(st.names)
        self.scopes.append((cls_bound, True))
        self.scope_names.append(node.name)
        self._depth_cls += 1
        for st in node.body:
            self.visit(st)
        self._depth_cls -= 1
        self.scope_names.pop()
        self.scopes.pop()
        if tp:
            self.scopes.pop()

    def _visit_lambda_body(self, body: ast.AST) -> None:
        self._depth_fn += 1
        self.visit(body)
        self._depth_fn -= 1

    def visit_Lambda(self, node: ast.Lambda) -> None:
        self.visit_lambda_scoped(node, self._visit_lambda_body)

    def visit_Name(self, node: ast.Name) -> None:
        if not isinstance(node.ctx, ast.Load):
            return
        if self._is_bound(node.id):
            return
        scope = self._cur_scope()
        key = (scope, node.id, node.lineno)
        if key not in self._seen:
            self._seen.add(key)
            self.hits.append({"name": node.id, "line": node.lineno, "scope": scope})


def collect_undefined_names(tree: ast.Module) -> list[dict[str, Any]]:
    """Return deduplicated undefined Name loads in a Python module (0-FP: skips star-import / exec / globals-mutating files)."""
    mod_bound: set[str] = set()
    tc_names: set[str] = set()
    typing_aliases: set[str] = set()
    has_star, _ = _collect_block_bindings(
        tree.body,
        mod_bound,
        tc_names,
        typing_aliases,
        include_type_checking=False,
        detect_star_and_getattr=True,
    )
    if has_star or _has_dynamic_namespace_mutation(tree) or _has_top_level_exec(tree.body):
        return []
    mod_bound.update(_collect_assigned_globals(tree))
    vis = _UndefinedNameVisitor(mod_bound, tc_names, typing_aliases)
    vis.visit(tree)
    vis.hits.sort(key=lambda h: (int(h["line"]), str(h["name"]), str(h["scope"])))
    return vis.hits
