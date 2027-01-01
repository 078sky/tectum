"""Function signature extraction and lexical scope-aware call-site collection for broken_call."""

from __future__ import annotations

import ast
from typing import Any

from _py_types import (
    MATCH_CLS, TRY_TYPES, TYPE_ALIAS_CLS, ScopedNodeVisitor,
    collect_match_pattern_names, collect_target_names, collect_walrus_targets,
    dotted_name, is_main_guard, is_overload_fn, is_type_checking_guard, tc_guard_root,
)

SAFE_SIG_DECS = frozenset({"staticmethod", "classmethod", "property", "lru_cache", "cache", "contextmanager", "asynccontextmanager"})
_PY_SER_FUNCS = frozenset({"asdict", "astuple", "vars", "fields"})
_PY_SER_METHODS = frozenset({"model_dump", "model_dump_json", "to_dict", "dict"})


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


def _extract_bool_default_false_params(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> list[dict[str, Any]]:
    """Return parameters whose default value is literally `False` (positional index or None for kw-only)."""
    pos_params = [*fn.args.posonlyargs, *fn.args.args]
    offset = len(pos_params) - len(fn.args.defaults)
    out = [{"name": pos_params[offset + i].arg, "posIndex": offset + i} for i, d in enumerate(fn.args.defaults) if isinstance(d, ast.Constant) and d.value is False]
    out.extend({"name": p.arg, "posIndex": None} for p, d in zip(fn.args.kwonlyargs, fn.args.kw_defaults) if isinstance(d, ast.Constant) and d.value is False)
    return out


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
    merged: dict[str, Any] = {
        "line": min(prev["line"], nxt["line"]), "kwNames": kw_names,
        "hasVarKw": bool(prev["hasVarKw"] or nxt["hasVarKw"]), "fixedReturnTupleLen": fixed_len,
    }
    prev_b = prev.get("boolDefaultFalseParams") or []
    nxt_b = nxt.get("boolDefaultFalseParams") or []
    if prev_b and nxt_b:
        nxt_keys = {(p["name"], p["posIndex"]) for p in nxt_b}
        both = [p for p in prev_b if (p["name"], p["posIndex"]) in nxt_keys]
        if both:
            merged["boolDefaultFalseParams"] = both
    return merged


def _collect_top_fn_sigs(tree: ast.Module) -> tuple[dict[str, Any], set[str], bool, set[str], set[str], set[str], set[str]]:
    fn_sigs: dict[str, Any] = {}
    imported_names: set[str] = set()
    top_fn_names: set[str] = set()
    top_cls_names: set[str] = set()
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
                top_fn_names.add(st.name)
                decs = {dotted_name(d.func if isinstance(d, ast.Call) else d).split(".")[-1] for d in st.decorator_list}
                if decs - SAFE_SIG_DECS:
                    if st.name in fn_sigs and "reboundLine" not in fn_sigs[st.name]:
                        fn_sigs[st.name]["reboundLine"] = st.lineno
                    else:
                        fn_sigs[st.name] = {"line": st.lineno, "kwNames": [], "hasVarKw": True, "fixedReturnTupleLen": None, "reboundLine": st.lineno}
                    continue
                sig: dict[str, Any] = {
                    "line": st.lineno,
                    "kwNames": [a.arg for a in (*st.args.args, *st.args.kwonlyargs)],
                    "hasVarKw": st.args.kwarg is not None,
                    "fixedReturnTupleLen": _fixed_return_tuple_len(st),
                }
                bparams = _extract_bool_default_false_params(st)
                if bparams:
                    sig["boolDefaultFalseParams"] = bparams
                fn_sigs[st.name] = _merge_sig(fn_sigs[st.name], sig) if (conditional and st.name in fn_sigs) else sig
            elif isinstance(st, ast.ClassDef):
                top_cls_names.add(st.name)
            elif isinstance(st, (ast.Assign, ast.AnnAssign, ast.Expr)):
                bound: set[str] = set()
                if isinstance(st, (ast.Assign, ast.AnnAssign)):
                    for t in (st.targets if isinstance(st, ast.Assign) else [st.target]):
                        collect_target_names(t, bound)
                if st.value is not None:
                    collect_walrus_targets(st.value, bound)
                end_ln = getattr(st, "end_lineno", st.lineno) or st.lineno
                for nm in bound:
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
    return fn_sigs, imported_names, has_star_import, top_fn_names, top_cls_names, tc_names, typing_aliases


class _CallVisitor(ScopedNodeVisitor):
    def __init__(
        self, call_sites: list[dict[str, Any]], imported_names: set[str], has_star_import: bool,
        top_fn_names: set[str], top_cls_names: set[str], tc_names: set[str], typing_aliases: set[str],
    ) -> None:
        super().__init__()
        self.call_sites, self.imported_names, self.has_star_import = call_sites, imported_names, has_star_import
        self.top_fn_names, self.top_cls_names, self.tc_names, self.typing_aliases = top_fn_names, top_cls_names, tc_names, typing_aliases
        self.fn_depth = self.cls_depth = 0
        self._scope_stack: list[str] = ["<module>"]
        self._active_top_fn: str | None = None
        self._active_class: str | None = None
        self._active_method: str | None = None
        self._in_main_guard = self._in_type_checking = False
        self._unpack_calls: dict[int, int] = {}
        self._callee_node_ids: set[int] = set()
        self.local_fn_refs: set[str] = set(); self.main_local_fn_refs: set[str] = set()
        self.non_call_fn_refs: set[str] = set(); self.main_non_call_fn_refs: set[str] = set()
        self.member_refs: set[str] = set(); self.main_member_refs: set[str] = set(); self.main_guard_member_refs: set[str] = set()
        self.fn_local_refs: dict[str, set[str]] = {}; self.fn_non_call_refs: dict[str, set[str]] = {}
        self.fn_member_refs: dict[str, set[str]] = {}; self.fn_subscript_keys: dict[str, set[str]] = {}
        self.fn_type_refs: dict[str, set[str]] = {}; self.serializer_scopes: set[str] = set()
        self.dc_aliases: set[str] = {"dataclasses"}; self.dc_ser_aliases: set[str] = set()
        self.local_dc_aliases: set[str] = set(); self.local_dc_ser_aliases: set[str] = set()

    def _cur_scope(self) -> str:
        return self._scope_stack[-1]

    def _is_tc_if(self, test: ast.expr) -> bool:
        if not is_type_checking_guard(test, self.tc_names, self.typing_aliases):
            return False
        root = tc_guard_root(test)
        return root is None or self.lookup_local_binding(root) != "local"

    def _add_local_fn_ref(self, name: str, is_cls: bool = False) -> None:
        self.fn_local_refs.setdefault(self._cur_scope(), set()).add(name)
        if is_cls or self._in_main_guard:
            return
        (self.main_local_fn_refs if self._active_top_fn == "main" else self.local_fn_refs).add(name)

    def _add_non_call_fn_ref(self, ref: str) -> None:
        self.fn_non_call_refs.setdefault(self._cur_scope(), set()).add(ref)
        if self._in_main_guard:
            return
        (self.main_non_call_fn_refs if self._active_top_fn == "main" else self.non_call_fn_refs).add(ref)

    def _add_member_ref(self, attr: str) -> None:
        if not attr or self._in_type_checking:
            return
        self.fn_member_refs.setdefault(self._cur_scope(), set()).add(attr)
        if self._in_main_guard:
            self.main_guard_member_refs.add(attr)
        elif self._active_top_fn == "main":
            self.main_member_refs.add(attr)
        else:
            self.member_refs.add(attr)

    def _visit_fn_header(self, node: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        for e in (*node.decorator_list, *node.args.defaults, *node.args.kw_defaults):
            if e is not None:
                self.visit(e)
        prev_tc = self._in_type_checking
        self._in_type_checking = True
        for a in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs, node.args.vararg, node.args.kwarg):
            if a is not None and a.annotation is not None:
                self.visit(a.annotation)
        if node.returns is not None:
            self.visit(node.returns)
        self._in_type_checking = prev_tc

    def visit_If(self, node: ast.If) -> None:
        if self.fn_depth == 0 and self.cls_depth == 0 and is_main_guard(node):
            self.visit(node.test)
            prev_m = self._in_main_guard
            self._in_main_guard = True
            self._scope_stack.append("__main__")
            for st in node.body:
                self.visit(st)
            self._scope_stack.pop()
            self._in_main_guard = prev_m
            for st in node.orelse:
                self.visit(st)
            return
        if self._is_tc_if(node.test):
            prev_tc = self._in_type_checking
            self._in_type_checking = True
            for st in node.body:
                self.visit(st)
            self._in_type_checking = prev_tc
            for st in node.orelse:
                self.visit(st)
            return
        self.generic_visit(node)

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        self._visit_fn_header(node)
        saved, imp_key, fn_bound = self.enter_fn_scope(node, self.tc_names, self.typing_aliases)
        prev_top, prev_method = self._active_top_fn, self._active_method
        prev_ldc, prev_ldcs = self.local_dc_aliases, self.local_dc_ser_aliases
        prev_tc, prev_ta = set(self.tc_names), set(self.typing_aliases)
        self.local_dc_aliases, self.local_dc_ser_aliases = prev_ldc - fn_bound, prev_ldcs - fn_bound
        parent_sc = self._scope_stack[-1]
        if self.fn_depth == 0 and self.cls_depth == 0 and parent_sc == "<module>":
            self._active_top_fn = node.name
            new_sc = node.name
        elif self._active_class is not None and self._active_method is None:
            self._active_method = node.name
            new_sc = f"{self._active_class}.{node.name}" if parent_sc == "<module>" else f"{parent_sc}.{node.name}"
        else:
            new_sc = f"{parent_sc}.<locals>.{node.name}"
        self._scope_stack.append(new_sc)
        self.fn_depth += 1
        for st in node.body:
            self.visit(st)
        self.fn_depth -= 1
        self._scope_stack.pop()
        self._active_top_fn, self._active_method = prev_top, prev_method
        self.local_dc_aliases, self.local_dc_ser_aliases = prev_ldc, prev_ldcs
        self.tc_names, self.typing_aliases = prev_tc, prev_ta
        self.exit_fn_scope(saved, imp_key)

    visit_AsyncFunctionDef = visit_FunctionDef

    def _visit_class_stmts(self, stmts: list[ast.stmt], cls_bound: set[str], cls_globs: set[str]) -> None:
        for st in stmts:
            if isinstance(st, ast.Global):
                cls_globs.update(st.names)
                cls_bound.difference_update(st.names)
                continue
            if isinstance(st, ast.If):
                if self._is_tc_if(st.test):
                    prev_tc = self._in_type_checking
                    self._in_type_checking = True
                    self._visit_class_stmts(st.body, cls_bound, cls_globs)
                    self._in_type_checking = prev_tc
                    self._visit_class_stmts(st.orelse, cls_bound, cls_globs)
                    continue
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
        for e in (*node.decorator_list, *node.bases, *(kw.value for kw in node.keywords)):
            self.visit(e)
        cls_bound: set[str] = set()
        cls_globs: set[str] = set()
        prev_cls, prev_method = self._active_class, self._active_method
        self._active_class, self._active_method = node.name, None
        pushed_sc = self._scope_stack[-1] != "<module>"
        if pushed_sc:
            self._scope_stack.append(f"{self._scope_stack[-1]}.<locals>.{node.name}")
        self.cls_depth += 1
        self.scopes.append((cls_bound, True))
        self._visit_class_stmts(node.body, cls_bound, cls_globs)
        self.scopes.pop()
        self.cls_depth -= 1
        if pushed_sc:
            self._scope_stack.pop()
        self._active_class, self._active_method = prev_cls, prev_method

    def _visit_lambda_body(self, body: ast.AST) -> None:
        self.fn_depth += 1
        self.visit(body)
        self.fn_depth -= 1

    def visit_Lambda(self, node: ast.Lambda) -> None:
        self.visit_lambda_scoped(node, self._visit_lambda_body)

    def visit_Import(self, node: ast.Import) -> None:
        if self._in_type_checking:
            return
        tgt = self.local_dc_aliases if self.fn_depth > 0 else self.dc_aliases
        for a in node.names:
            al = a.asname or a.name
            if a.name == "dataclasses":
                tgt.add(al)
            elif a.name in ("typing", "typing_extensions"):
                self.typing_aliases.add(al)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        if self._in_type_checking or node.level != 0:
            return
        if node.module == "dataclasses":
            tgt = self.local_dc_ser_aliases if self.fn_depth > 0 else self.dc_ser_aliases
            for a in node.names:
                if a.name in _PY_SER_FUNCS:
                    tgt.add(a.asname or a.name)
        elif node.module in ("typing", "typing_extensions"):
            for a in node.names:
                if a.name == "TYPE_CHECKING":
                    self.tc_names.add(a.asname or a.name)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        if not self._in_type_checking:
            bucket = self.fn_type_refs.setdefault(self._cur_scope(), set())
            for sub in ast.walk(node.annotation):
                if isinstance(sub, ast.Name):
                    bucket.add(sub.id)
                elif isinstance(sub, ast.Attribute):
                    dn = dotted_name(sub)
                    bucket.add(dn or sub.attr)
                elif isinstance(sub, ast.Constant) and isinstance(sub.value, str) and sub.value.isidentifier():
                    bucket.add(sub.value)
        self.visit(node.target)
        if node.value is not None:
            self.visit(node.value)

    def visit_Assign(self, node: ast.Assign) -> None:
        call_node = node.value.value if isinstance(node.value, ast.Await) else node.value
        if isinstance(call_node, ast.Call) and len(node.targets) == 1:
            tgt = node.targets[0]
            if isinstance(tgt, (ast.Tuple, ast.List)) and not any(isinstance(e, ast.Starred) for e in tgt.elts):
                self._unpack_calls[id(call_node)] = len(tgt.elts)
        self.generic_visit(node)

    def _mark_callee_chain(self, expr: ast.AST) -> None:
        cur: ast.AST = expr
        while isinstance(cur, ast.Attribute):
            self._callee_node_ids.add(id(cur))
            cur = cur.value
        if isinstance(cur, ast.Name):
            self._callee_node_ids.add(id(cur))

    def _is_serializer_call(self, fn: ast.expr, mod: str) -> bool:
        if isinstance(fn, ast.Name):
            return (
                (fn.id in self.local_dc_ser_aliases and self.lookup_local_binding(fn.id) != "local")
                or ((fn.id in _PY_SER_FUNCS or fn.id in self.dc_ser_aliases) and not self.is_shadowed(fn.id))
            )
        if not isinstance(fn, ast.Attribute):
            return False
        if fn.attr in _PY_SER_METHODS:
            return True
        if fn.attr not in _PY_SER_FUNCS:
            return False
        mod_root = mod.split(".")[0] if mod else ""
        return (
            (mod in self.local_dc_aliases and self.lookup_local_binding(mod_root) != "local")
            or ((mod in self.dc_aliases or mod.split(".")[-1] == "dataclasses") and not self.is_shadowed(mod_root))
        )

    def visit_Call(self, node: ast.Call) -> None:
        mod, nm = "", ""
        if isinstance(node.func, ast.Name):
            nm = node.func.id
        elif isinstance(node.func, ast.Attribute):
            dn = dotted_name(node.func.value)
            if dn:
                mod, nm = dn, node.func.attr
        if not self._in_type_checking:
            if isinstance(node.func, ast.Name) and node.func.id in ("getattr", "hasattr") and not self.is_shadowed(node.func.id) and len(node.args) >= 2 and isinstance(node.args[1], ast.Constant) and isinstance(node.args[1].value, str):
                self._add_member_ref(node.args[1].value)
            if isinstance(node.func, ast.Attribute) and node.func.attr in ("get", "pop") and node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str) and node.args[0].value:
                self.fn_subscript_keys.setdefault(self._cur_scope(), set()).add(node.args[0].value)
            if self._is_serializer_call(node.func, mod):
                self.serializer_scopes.add(self._cur_scope())
        if nm and not self._in_type_checking:
            shadow_key = mod.split(".")[0] if mod else nm
            binding = self.lookup_local_binding(shadow_key)
            if binding != "local":
                self._mark_callee_chain(node.func)
                if not mod and binding == "none":
                    if nm in self.top_fn_names and nm != self._active_top_fn:
                        self._add_local_fn_ref(nm)
                    elif nm in self.top_cls_names:
                        self._add_local_fn_ref(nm, is_cls=True)
                kws = [kw.arg for kw in node.keywords if kw.arg is not None]
                ul = self._unpack_calls.get(id(node))
                if binding == "import" or kws or ul is not None or self.has_star_import or (nm in self.top_fn_names or nm in self.imported_names if not mod else shadow_key in self.imported_names):
                    has_var_args = any(isinstance(a, ast.Starred) for a in node.args)
                    non_false_kws = [kw.arg for kw in node.keywords if kw.arg is not None and not (isinstance(kw.value, ast.Constant) and kw.value.value is False)]
                    false_pos = [] if has_var_args else [i for i, a in enumerate(node.args) if isinstance(a, ast.Constant) and a.value is False]
                    cs: dict[str, Any] = {
                        "line": node.lineno, "module": mod, "name": nm, "kwArgs": kws, "unpackLen": ul,
                        "inFn": self.fn_depth > 0, "scope": self._cur_scope(),
                        "posArgCount": sum(1 for a in node.args if not isinstance(a, ast.Starred)),
                    }
                    if has_var_args: cs["hasVarArgs"] = True
                    if any(kw.arg is None for kw in node.keywords): cs["hasVarKw"] = True
                    if non_false_kws: cs["nonFalseKwArgs"] = non_false_kws
                    if false_pos: cs["falsePosIndices"] = false_pos
                    self.call_sites.append(cs)
        self.generic_visit(node)

    def visit_Subscript(self, node: ast.Subscript) -> None:
        if isinstance(node.ctx, ast.Load) and not self._in_type_checking and isinstance(node.slice, ast.Constant) and isinstance(node.slice.value, str) and node.slice.value:
            self.fn_subscript_keys.setdefault(self._cur_scope(), set()).add(node.slice.value)
        self.generic_visit(node)

    def visit_Attribute(self, node: ast.Attribute) -> None:
        if isinstance(node.ctx, ast.Load):
            is_self_rec = (
                self._active_method is not None
                and node.attr == self._active_method
                and isinstance(node.value, ast.Name)
                and node.value.id in ("self", "cls", self._active_class)
            )
            if not is_self_rec:
                self._add_member_ref(node.attr)
        if id(node) not in self._callee_node_ids and isinstance(node.ctx, ast.Load) and not self._in_type_checking:
            dn = dotted_name(node.value)
            if dn:
                root = dn.split(".")[0]
                binding = self.lookup_local_binding(root)
                if binding == "import":
                    self.fn_non_call_refs.setdefault(self._cur_scope(), set()).add(f"{dn}.{node.attr}")
                    self._mark_callee_chain(node.value)
                elif binding == "none" and root in self.imported_names:
                    self._add_non_call_fn_ref(f"{dn}.{node.attr}")
                    self._mark_callee_chain(node.value)
        self.generic_visit(node)

    def visit_Name(self, node: ast.Name) -> None:
        if id(node) not in self._callee_node_ids and isinstance(node.ctx, ast.Load) and not self._in_type_checking:
            binding = self.lookup_local_binding(node.id)
            if binding == "import":
                self.fn_non_call_refs.setdefault(self._cur_scope(), set()).add(node.id)
            elif binding == "none":
                if node.id in self.top_fn_names and node.id != self._active_top_fn:
                    self._add_local_fn_ref(node.id)
                    self._add_non_call_fn_ref(node.id)
                elif node.id in self.top_cls_names:
                    self._add_local_fn_ref(node.id, is_cls=True)
                elif node.id in self.imported_names or self.has_star_import:
                    self._add_non_call_fn_ref(node.id)


def _freeze_ref_map(raw: dict[str, set[str]]) -> dict[str, list[str]]:
    return {k: sorted(v) for k, v in sorted(raw.items()) if v}


def collect_fn_sigs_and_calls(tree: ast.Module) -> dict[str, Any]:
    """Collect module-level function signatures, scope-filtered call sites, and local/member refs."""
    fn_sigs, imported_names, has_star_import, top_fn_names, top_cls_names, tc_names, typing_aliases = _collect_top_fn_sigs(tree)
    call_sites: list[dict[str, Any]] = []
    vis = _CallVisitor(call_sites, imported_names, has_star_import, top_fn_names, top_cls_names, tc_names, typing_aliases)
    vis.visit(tree)
    return {
        "fnSigs": fn_sigs, "callSites": call_sites,
        "localFnRefs": sorted(vis.local_fn_refs), "mainLocalFnRefs": sorted(vis.main_local_fn_refs),
        "nonCallFnRefs": sorted(vis.non_call_fn_refs), "mainNonCallFnRefs": sorted(vis.main_non_call_fn_refs),
        "memberRefs": sorted(vis.member_refs), "mainMemberRefs": sorted(vis.main_member_refs),
        "mainGuardMemberRefs": sorted(vis.main_guard_member_refs),
        "fnLocalRefs": _freeze_ref_map(vis.fn_local_refs), "fnNonCallRefs": _freeze_ref_map(vis.fn_non_call_refs),
        "fnMemberRefs": _freeze_ref_map(vis.fn_member_refs), "fnSubscriptKeys": _freeze_ref_map(vis.fn_subscript_keys),
        "fnTypeRefs": _freeze_ref_map(vis.fn_type_refs), "serializerScopes": sorted(vis.serializer_scopes),
    }
