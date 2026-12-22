"""Function signature extraction and lexical scope-aware call-site collection for broken_call."""

from __future__ import annotations

import ast
from typing import Any

from _py_types import (
    MATCH_CLS,
    TRY_TYPES,
    TYPE_ALIAS_CLS,
    ScopedNodeVisitor,
    collect_args_names,
    collect_local_bindings,
    collect_match_pattern_names,
    collect_target_names,
    collect_walrus_targets,
    dotted_name,
    is_overload_fn,
    is_type_checking_guard,
)

SAFE_SIG_DECS = frozenset({
    "staticmethod", "classmethod", "property", "lru_cache", "cache", "contextmanager", "asynccontextmanager",
})


def _fixed_return_tuple_len(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> int | None:
    """Return fixed tuple arity if all non-None returns are fixed-length tuples and fn is not a generator."""
    ret_lens: set[int | None] = set()
    stack = list(fn.body)
    while stack:
        n = stack.pop()
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(n, (ast.Yield, ast.YieldFrom)):
            return None
        if isinstance(n, ast.Return):
            if isinstance(n.value, ast.Tuple) and not any(isinstance(e, ast.Starred) for e in n.value.elts):
                ret_lens.add(len(n.value.elts))
            elif n.value is not None:
                ret_lens.add(None)
        stack.extend(ast.iter_child_nodes(n))
    return next(iter(ret_lens)) if len(ret_lens) == 1 else None


def _mark_rebound(fn_sigs: dict[str, Any], name: str, line: int, imported_names: set[str], has_star_import: bool) -> None:
    if name in fn_sigs:
        prev_r = fn_sigs[name].get("reboundLine")
        fn_sigs[name]["reboundLine"] = line if prev_r is None else max(prev_r, line)
    elif name in imported_names or has_star_import:
        fn_sigs[name] = {"line": line, "kwNames": [], "hasVarKw": True, "fixedReturnTupleLen": None, "reboundLine": line}


def _merge_sig(prev: dict[str, Any], nxt: dict[str, Any]) -> dict[str, Any]:
    if "reboundLine" in prev:
        return {"line": min(prev["line"], nxt["line"]), "kwNames": [], "hasVarKw": True, "fixedReturnTupleLen": None, "reboundLine": max(prev["reboundLine"], nxt["line"])}
    kw_names = list(dict.fromkeys([*prev["kwNames"], *nxt["kwNames"]]))
    fixed_len = prev["fixedReturnTupleLen"] if prev["fixedReturnTupleLen"] == nxt["fixedReturnTupleLen"] else None
    return {"line": min(prev["line"], nxt["line"]), "kwNames": kw_names, "hasVarKw": bool(prev["hasVarKw"] or nxt["hasVarKw"]), "fixedReturnTupleLen": fixed_len}


def _collect_top_fn_sigs(tree: ast.Module) -> dict[str, Any]:
    fn_sigs: dict[str, Any] = {}
    imported_names: set[str] = set()
    tc_names: set[str] = set()
    typing_aliases: set[str] = set()
    has_star_import = False

    def _walk(stmts: list[ast.stmt], conditional: bool) -> None:
        nonlocal has_star_import
        for st in stmts:
            if isinstance(st, ast.Import):
                for a in st.names:
                    asnm = a.asname or a.name.split(".")[0]
                    imported_names.add(asnm)
                    if a.name in ("typing", "typing_extensions"):
                        typing_aliases.add(a.asname or a.name)
            elif isinstance(st, ast.ImportFrom):
                mod = st.module or ""
                lvl = st.level or 0
                for a in st.names:
                    if a.name == "*":
                        has_star_import = True
                    else:
                        al = a.asname or a.name
                        imported_names.add(al)
                        if mod in ("typing", "typing_extensions") and lvl == 0 and a.name == "TYPE_CHECKING":
                            tc_names.add(al)
            elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                if is_overload_fn(st):
                    continue
                decs = {dotted_name(d.func if isinstance(d, ast.Call) else d).split(".")[-1] for d in st.decorator_list}
                if decs - SAFE_SIG_DECS:
                    if st.name in fn_sigs and "reboundLine" not in fn_sigs[st.name]:
                        fn_sigs[st.name]["reboundLine"] = st.lineno
                    else:
                        fn_sigs[st.name] = {"line": st.lineno, "kwNames": [], "hasVarKw": True, "fixedReturnTupleLen": None, "reboundLine": st.lineno}
                    continue
                sig = {
                    "line": st.lineno,
                    "kwNames": [a.arg for a in (*st.args.args, *st.args.kwonlyargs)],
                    "hasVarKw": st.args.kwarg is not None,
                    "fixedReturnTupleLen": _fixed_return_tuple_len(st),
                }
                fn_sigs[st.name] = _merge_sig(fn_sigs[st.name], sig) if (conditional and st.name in fn_sigs) else sig
            elif isinstance(st, (ast.Assign, ast.AnnAssign)):
                tgts = st.targets if isinstance(st, ast.Assign) else [st.target]
                bound: set[str] = set()
                for t in tgts:
                    collect_target_names(t, bound)
                if st.value is not None:
                    collect_walrus_targets(st.value, bound)
                end_ln = getattr(st, "end_lineno", st.lineno) or st.lineno
                for nm in bound:
                    _mark_rebound(fn_sigs, nm, end_ln, imported_names, has_star_import)
            elif isinstance(st, ast.Expr):
                bound_w: set[str] = set()
                collect_walrus_targets(st.value, bound_w)
                end_ln = getattr(st, "end_lineno", st.lineno) or st.lineno
                for nm in bound_w:
                    _mark_rebound(fn_sigs, nm, end_ln, imported_names, has_star_import)
            elif isinstance(st, ast.If):
                if is_type_checking_guard(st.test, tc_names, typing_aliases):
                    _walk(st.orelse, True)
                else:
                    _walk(st.body, True)
                    _walk(st.orelse, True)
            elif isinstance(st, TRY_TYPES):
                _walk(st.body, True)
                for h in st.handlers:
                    _walk(h.body, True)
                _walk(st.orelse, True)
                _walk(st.finalbody, conditional)
            elif MATCH_CLS is not None and isinstance(st, MATCH_CLS):
                for mc in st.cases:
                    _walk(mc.body, True)

    _walk(tree.body, False)
    return fn_sigs


class _CallVisitor(ScopedNodeVisitor):
    def __init__(self, call_sites: list[dict[str, Any]]) -> None:
        super().__init__()
        self.call_sites = call_sites
        self.fn_depth = 0
        self._unpack_calls: dict[int, int] = {}

    def _visit_fn_header(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        for d in node.decorator_list:
            self.visit(d)
        for default in (*node.args.defaults, *node.args.kw_defaults):
            if default is not None:
                self.visit(default)
        for arg in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs):
            if arg.annotation is not None:
                self.visit(arg.annotation)
        if node.args.vararg and node.args.vararg.annotation is not None:
            self.visit(node.args.vararg.annotation)
        if node.args.kwarg and node.args.kwarg.annotation is not None:
            self.visit(node.args.kwarg.annotation)
        if node.returns is not None:
            self.visit(node.returns)

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self._visit_fn_header(node)
        saved = self.scopes
        self.scopes = [(sc, False) for sc, is_cls in saved if not is_cls]
        self.scopes.append((collect_local_bindings(node), False))
        self.fn_depth += 1
        for st in node.body:
            self.visit(st)
        self.fn_depth -= 1
        self.scopes = saved

    visit_AsyncFunctionDef = visit_FunctionDef

    def _visit_class_stmts(self, stmts: list[ast.stmt], cls_bound: set[str], cls_globs: set[str]) -> None:
        for st in stmts:
            if isinstance(st, ast.Global):
                cls_globs.update(st.names)
                cls_bound.difference_update(st.names)
                continue
            if isinstance(st, ast.If):
                self.visit(st.test)
                self._visit_class_stmts(st.body, cls_bound, cls_globs)
                self._visit_class_stmts(st.orelse, cls_bound, cls_globs)
                continue
            if isinstance(st, TRY_TYPES):
                self._visit_class_stmts(st.body, cls_bound, cls_globs)
                for h in st.handlers:
                    if h.type is not None:
                        self.visit(h.type)
                    if h.name and h.name not in cls_globs:
                        cls_bound.add(h.name)
                    self._visit_class_stmts(h.body, cls_bound, cls_globs)
                self._visit_class_stmts(st.orelse, cls_bound, cls_globs)
                self._visit_class_stmts(st.finalbody, cls_bound, cls_globs)
                continue
            if MATCH_CLS is not None and isinstance(st, MATCH_CLS):
                self.visit(st.subject)
                for mc in st.cases:
                    self.visit(mc.pattern)
                    pbound: set[str] = set()
                    collect_match_pattern_names(mc.pattern, pbound)
                    cls_bound.update(pbound - cls_globs)
                    if mc.guard is not None:
                        self.visit(mc.guard)
                    self._visit_class_stmts(mc.body, cls_bound, cls_globs)
                continue
            self.visit(st)
            new_names: set[str] = set()
            if isinstance(st, ast.Assign):
                for t in st.targets:
                    collect_target_names(t, new_names)
            elif isinstance(st, (ast.AnnAssign, ast.AugAssign)):
                collect_target_names(st.target, new_names)
            elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                new_names.add(st.name)
            elif TYPE_ALIAS_CLS is not None and isinstance(st, TYPE_ALIAS_CLS) and isinstance(st.name, ast.Name):
                new_names.add(st.name.id)
            elif isinstance(st, (ast.Import, ast.ImportFrom)):
                for al in st.names:
                    if al.name != "*":
                        new_names.add(al.asname or al.name.split(".")[0])
            cls_bound.update(new_names - cls_globs)

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        for d in node.decorator_list:
            self.visit(d)
        for b in node.bases:
            self.visit(b)
        for kw in node.keywords:
            self.visit(kw.value)
        cls_bound: set[str] = set()
        cls_globs: set[str] = set()
        self.scopes.append((cls_bound, True))
        self._visit_class_stmts(node.body, cls_bound, cls_globs)
        self.scopes.pop()

    def visit_Lambda(self, node: ast.Lambda) -> None:
        for default in (*node.args.defaults, *node.args.kw_defaults):
            if default is not None:
                self.visit(default)
        bound: set[str] = set()
        collect_args_names(node.args, bound)
        saved = self.scopes
        self.scopes = [(sc, False) for sc, is_cls in saved if not is_cls]
        self.scopes.append((bound, False))
        self.fn_depth += 1
        self.visit(node.body)
        self.fn_depth -= 1
        self.scopes = saved

    def visit_Assign(self, node: ast.Assign) -> None:
        call_node = node.value.value if isinstance(node.value, ast.Await) else node.value
        if isinstance(call_node, ast.Call) and len(node.targets) == 1:
            tgt = node.targets[0]
            if isinstance(tgt, (ast.Tuple, ast.List)) and not any(isinstance(e, ast.Starred) for e in tgt.elts):
                self._unpack_calls[id(call_node)] = len(tgt.elts)
        self.generic_visit(node)

    def visit_Call(self, node: ast.Call) -> None:
        mod, nm = "", ""
        if isinstance(node.func, ast.Name):
            nm = node.func.id
        elif isinstance(node.func, ast.Attribute):
            dn = dotted_name(node.func.value)
            if dn:
                mod, nm = dn, node.func.attr
        if nm:
            shadow_key = mod.split(".")[0] if mod else nm
            if not self.is_shadowed(shadow_key):
                kws = [kw.arg for kw in node.keywords if kw.arg is not None]
                ul = self._unpack_calls.get(id(node))
                if kws or ul is not None:
                    self.call_sites.append({
                        "line": node.lineno,
                        "module": mod,
                        "name": nm,
                        "kwArgs": kws,
                        "unpackLen": ul,
                        "inFn": self.fn_depth > 0,
                    })
        self.generic_visit(node)


def collect_fn_sigs_and_calls(tree: ast.Module) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Collect module-level function signatures and scope-filtered call sites."""
    fn_sigs = _collect_top_fn_sigs(tree)
    call_sites: list[dict[str, Any]] = []
    _CallVisitor(call_sites).visit(tree)
    return fn_sigs, call_sites
