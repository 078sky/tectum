"""Python call-graph and shared-state read/write dataflow extraction with scope shadowing."""

from __future__ import annotations

import ast
from typing import Any

from _py_types import (
    MATCH_CLS,
    TRY_TYPES,
    UPPER_ANY_RE,
    ScopedNodeVisitor,
    collect_args_names,
    collect_local_bindings,
    collect_target_names,
    dotted_name,
    walk_shallow,
)

STATE_MUT_METHODS = frozenset({
    "append", "extend", "insert", "pop", "popitem", "remove", "clear", "update", "setdefault", "add", "discard", "put", "write",
})
STATE_READ_MUT_METHODS = frozenset({"pop", "popitem", "setdefault"})
COMMON_BUILTIN_METHODS = frozenset({
    "append", "extend", "insert", "pop", "remove", "clear", "update", "setdefault", "discard", "copy", "items",
    "values", "keys", "split", "rsplit", "splitlines", "strip", "lstrip", "rstrip", "lower", "upper", "title",
    "replace", "format", "encode", "decode", "startswith", "endswith", "index", "count", "rindex", "rfind",
    "isdigit", "isalpha", "isalnum", "isspace", "isupper", "islower", "zfill", "center", "ljust", "rjust",
    "write", "writelines", "read", "readline", "readlines", "close", "flush", "seek", "tell",
    "match", "search", "findall", "finditer", "subn", "fullmatch", "group", "groups", "groupdict",
    "debug", "warning", "error", "critical", "exception", "fatal", "log",
    "union", "intersection", "difference", "issubset", "issuperset", "popitem",
    "isoformat", "strftime", "strptime", "timestamp", "utcnow", "today",
    "exists", "is_file", "is_dir", "mkdir", "unlink", "rmdir", "resolve", "relative_to", "read_text", "write_text",
    "basename", "dirname", "abspath", "realpath", "normpath", "splitext", "expanduser", "isfile", "isdir", "islink",
    "makedirs", "listdir", "scandir", "getenv", "dumps", "loads", "hexdigest", "digest", "acquire", "release", "start", "sleep",
    "assertEqual", "assertTrue", "assertFalse", "assertIn", "assertNotIn", "assertRaises", "assertIsNone",
    "assertIsNotNone", "assertDictEqual", "assertListEqual", "assert_called", "assert_called_once",
    "assert_called_with", "assert_called_once_with", "assert_not_called",
})


def _extract_type_name(ann: ast.AST | None) -> str | None:
    """Extract primary class/type identifier from a Python type annotation (unwrapping Optional/Union/Generics)."""
    if ann is None:
        return None
    if isinstance(ann, ast.Name):
        return None if ann.id in ("None", "Any", "object") else ann.id
    if isinstance(ann, ast.Attribute):
        return ann.attr
    if isinstance(ann, ast.Constant) and isinstance(ann.value, str):
        raw = ann.value.strip().split("|")[0].strip().split("[")[0].strip().split(".")[-1].strip()
        return raw if raw.isidentifier() and raw not in ("None", "Any", "object") else None
    if isinstance(ann, ast.BinOp) and isinstance(ann.op, ast.BitOr):
        return _extract_type_name(ann.left) or _extract_type_name(ann.right)
    if isinstance(ann, ast.Subscript):
        base = dotted_name(ann.value).split(".")[-1]
        if base in ("Optional", "Annotated", "Final", "ClassVar", "Union"):
            if isinstance(ann.slice, ast.Tuple):
                for elt in ann.slice.elts:
                    t = _extract_type_name(elt)
                    if t:
                        return t
                return None
            return _extract_type_name(ann.slice)
        return _extract_type_name(ann.value)
    return None


def _ctor_type_name(expr: ast.AST | None) -> str | None:
    """Extract class name from a constructor-style call `ClassName(...)` or `mod.ClassName(...)`."""
    if not isinstance(expr, ast.Call):
        return None
    tail = expr.func.id if isinstance(expr.func, ast.Name) else (expr.func.attr if isinstance(expr.func, ast.Attribute) else "")
    return tail if (len(tail) >= 2 and tail[0].isupper() and not tail.isupper()) else None


def _unwrap_root_chain(expr: ast.AST) -> tuple[ast.Name, list[str], list[int]] | None:
    """Unwrap nested Subscript/Attribute chain to (root_name, leading_attrs_before_subscript, node_ids)."""
    steps: list[ast.AST] = []
    cur: ast.AST = expr
    while isinstance(cur, (ast.Subscript, ast.Attribute)):
        steps.append(cur)
        cur = cur.value
    if not isinstance(cur, ast.Name):
        return None
    chain_ids = [id(s) for s in steps] + [id(cur)]
    lead_attrs: list[str] = []
    for step in reversed(steps):
        if isinstance(step, ast.Attribute):
            lead_attrs.append(step.attr)
        else:
            break
    return cur, lead_attrs, chain_ids


def _resolve_imported_target(
    expr: ast.AST,
    imp_syms: set[str],
    imp_mods: set[str],
    is_shadowed: Any,
) -> tuple[str, str, list[int]] | None:
    unwrapped = _unwrap_root_chain(expr)
    if unwrapped is None:
        return None
    root_node, lead_attrs, chain_ids = unwrapped
    root = root_node.id
    if is_shadowed(root):
        return None
    if lead_attrs:
        for i in range(len(lead_attrs) - 1, -1, -1):
            mod_cand = root if i == 0 else f"{root}.{'.'.join(lead_attrs[:i])}"
            if mod_cand in imp_mods:
                return mod_cand, lead_attrs[i], chain_ids
    if root in imp_syms:
        return "", root, chain_ids
    return None


def _collect_top_local_fns(stmts: list[ast.stmt], out: set[str]) -> None:
    for st in stmts:
        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
            out.add(st.name)
        elif isinstance(st, ast.If):
            _collect_top_local_fns(st.body, out)
            _collect_top_local_fns(st.orelse, out)
        elif isinstance(st, TRY_TYPES):
            _collect_top_local_fns(st.body, out)
            for h in st.handlers:
                _collect_top_local_fns(h.body, out)
            _collect_top_local_fns(st.orelse, out)
            _collect_top_local_fns(st.finalbody, out)
        elif MATCH_CLS is not None and isinstance(st, MATCH_CLS):
            for mc in st.cases:
                _collect_top_local_fns(mc.body, out)


class _DFVisitor(ScopedNodeVisitor):
    def __init__(
        self,
        imp_syms: set[str],
        imp_mods: set[str],
        local_fns: set[str],
        py_calls: list[dict[str, Any]],
        state_refs: list[dict[str, Any]],
        is_test: bool = False,
    ) -> None:
        super().__init__()
        self.imp_syms = imp_syms
        self.imp_mods = imp_mods
        self.local_fns = local_fns
        self.py_calls = py_calls
        self.state_refs = state_refs
        self.is_test = is_test
        self.fn_stack: list[str] = ["<module>"]
        self.cls_stack: list[str] = []
        self.var_types_stack: list[dict[str, str]] = [{}]
        self.self_attr_types: dict[str, dict[str, str]] = {}
        self.loop_depth = 0
        self.await_calls: set[int] = set()
        self.skip_load_ids: set[int] = set()

    def _rec_state(self, recv: str, name: str, line: int, mode: str) -> None:
        if not self.is_test:
            self.state_refs.append({"recv": recv, "name": name, "fn": self.fn_stack[-1], "line": line, "mode": mode})

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self.cls_stack.append(node.name)
        cls_bound: set[str] = set()
        self.scopes.append((cls_bound, True))
        for st in node.body:
            self.visit(st)
            if isinstance(st, ast.Assign):
                for t in st.targets:
                    collect_target_names(t, cls_bound)
            elif isinstance(st, (ast.AnnAssign, ast.AugAssign)):
                collect_target_names(st.target, cls_bound)
            elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                cls_bound.add(st.name)
        self.scopes.pop()
        self.cls_stack.pop()

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        lbl = f"{self.cls_stack[-1]}.{node.name}" if (self.cls_stack and self.fn_stack[-1] == "<module>") else node.name
        saved_scopes = self.scopes
        self.scopes = [(sc, False) for sc, is_cls in saved_scopes if not is_cls]
        self.scopes.append((collect_local_bindings(node), False))
        vt: dict[str, str] = {}
        for a in [*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs]:
            tn = _extract_type_name(a.annotation)
            if tn:
                vt[a.arg] = tn
        self.var_types_stack.append(vt)
        self.fn_stack.append(lbl)
        prev_loop = self.loop_depth
        self.loop_depth = 0
        for b in node.body:
            self.visit(b)
        self.loop_depth = prev_loop
        self.fn_stack.pop()
        self.var_types_stack.pop()
        self.scopes = saved_scopes

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_Lambda(self, node: ast.Lambda) -> None:
        bound: set[str] = set()
        collect_args_names(node.args, bound)
        saved_scopes = self.scopes
        self.scopes = [(sc, False) for sc, is_cls in saved_scopes if not is_cls]
        self.scopes.append((bound, False))
        self.visit(node.body)
        self.scopes = saved_scopes

    def visit_For(self, node: ast.For) -> None:
        self.visit(node.iter)
        self.visit(node.target)
        self.loop_depth += 1
        for b in node.body:
            self.visit(b)
        for b in node.orelse:
            self.visit(b)
        self.loop_depth -= 1

    visit_AsyncFor = visit_For

    def visit_While(self, node: ast.While) -> None:
        self.visit(node.test)
        self.loop_depth += 1
        for b in node.body:
            self.visit(b)
        for b in node.orelse:
            self.visit(b)
        self.loop_depth -= 1

    def visit_Await(self, node: ast.Await) -> None:
        if isinstance(node.value, ast.Call):
            self.await_calls.add(id(node.value))
        self.generic_visit(node)

    def _record_mutated_target(self, target: ast.AST, line: int) -> None:
        if isinstance(target, ast.Attribute):
            hit = _resolve_imported_target(target, self.imp_syms, self.imp_mods, self.is_shadowed)
            if hit:
                recv, nm, ids = hit
                self.skip_load_ids.update(ids)
                self._rec_state(recv, nm, line, "write")
        elif isinstance(target, (ast.Tuple, ast.List)):
            for e in target.elts:
                self._record_mutated_target(e, line)

    def visit_Subscript(self, node: ast.Subscript) -> None:
        if not self.is_test and isinstance(node.ctx, (ast.Store, ast.Del)) and id(node) not in self.skip_load_ids:
            hit = _resolve_imported_target(node.value, self.imp_syms, self.imp_mods, self.is_shadowed)
            if hit:
                recv, nm, ids = hit
                self.skip_load_ids.add(id(node))
                self.skip_load_ids.update(ids)
                self._rec_state(recv, nm, node.lineno, "write")
        self.generic_visit(node)

    def _bind_var_type(self, target: ast.AST, tname: str | None) -> None:
        if not tname:
            return
        if isinstance(target, ast.Name):
            self.var_types_stack[-1][target.id] = tname
        elif isinstance(target, ast.Attribute) and isinstance(target.value, ast.Name) and target.value.id == "self" and self.cls_stack:
            self.self_attr_types.setdefault(self.cls_stack[-1], {})[target.attr] = tname

    def visit_Assign(self, node: ast.Assign) -> None:
        ctor_t = _ctor_type_name(node.value)
        for t in node.targets:
            self._record_mutated_target(t, node.lineno)
            self._bind_var_type(t, ctor_t)
        self.generic_visit(node)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        if node.value is not None:
            self._record_mutated_target(node.target, node.lineno)
        self._bind_var_type(node.target, _extract_type_name(node.annotation) or _ctor_type_name(node.value))
        self.generic_visit(node)

    def visit_AugAssign(self, node: ast.AugAssign) -> None:
        self._record_mutated_target(node.target, node.lineno)
        self.generic_visit(node)

    def visit_Delete(self, node: ast.Delete) -> None:
        for t in node.targets:
            self._record_mutated_target(t, node.lineno)
        self.generic_visit(node)

    def visit_Call(self, node: ast.Call) -> None:
        is_async = id(node) in self.await_calls
        in_loop = self.loop_depth > 0
        cur_fn = self.fn_stack[-1]
        if isinstance(node.func, ast.Name):
            nm = node.func.id
            self.skip_load_ids.add(id(node.func))
            if not self.is_shadowed(nm) and (nm in self.imp_syms or nm in self.local_fns):
                self.py_calls.append({"fromFn": cur_fn, "recv": "", "target": nm, "line": node.lineno, "inLoop": in_loop, "isAsync": is_async})
        elif isinstance(node.func, ast.Attribute):
            attr = node.func.attr
            val = node.func.value
            mut_hit = _resolve_imported_target(val, self.imp_syms, self.imp_mods, self.is_shadowed) if attr in STATE_MUT_METHODS else None
            if mut_hit is not None:
                recv, nm, ids = mut_hit
                self.skip_load_ids.add(id(node.func))
                self.skip_load_ids.update(ids)
                self._rec_state(recv, nm, node.lineno, "write")
                if attr in STATE_READ_MUT_METHODS:
                    self._rec_state(recv, nm, node.lineno, "read")
            else:
                dn = dotted_name(val)
                if dn in ("self", "cls") and self.cls_stack:
                    self.py_calls.append({"fromFn": cur_fn, "recv": f"self:{self.cls_stack[-1]}", "target": attr, "line": node.lineno, "inLoop": in_loop, "isAsync": is_async})
                elif isinstance(val, ast.Call) and isinstance(val.func, ast.Name) and val.func.id == "super" and self.cls_stack:
                    self.py_calls.append({"fromFn": cur_fn, "recv": f"super:{self.cls_stack[-1]}", "target": attr, "line": node.lineno, "inLoop": in_loop, "isAsync": is_async})
                elif dn and not self.is_shadowed(dn.split(".")[0]) and dn in self.imp_mods:
                    self.skip_load_ids.add(id(node.func))
                    unw = _unwrap_root_chain(val)
                    if unw is not None:
                        self.skip_load_ids.update(unw[2])
                    if dn in self.imp_syms:
                        self._rec_state("", dn, node.lineno, "read")
                    self.py_calls.append({"fromFn": cur_fn, "recv": dn, "target": attr, "line": node.lineno, "inLoop": in_loop, "isAsync": is_async})
                else:
                    vtype: str | None = None
                    if isinstance(val, ast.Name):
                        vtype = self.var_types_stack[-1].get(val.id)
                    elif dn.startswith("self.") and self.cls_stack:
                        vtype = self.self_attr_types.get(self.cls_stack[-1], {}).get(dn[5:])
                    if vtype:
                        self.py_calls.append({"fromFn": cur_fn, "recv": f"type:{vtype}", "target": attr, "line": node.lineno, "inLoop": in_loop, "isAsync": is_async})
                    elif not attr.startswith("_") and len(attr) >= 5 and attr not in COMMON_BUILTIN_METHODS and not (dn and dn.split(".")[0] in self.imp_mods):
                        self.py_calls.append({"fromFn": cur_fn, "recv": "attr", "target": attr, "line": node.lineno, "inLoop": in_loop, "isAsync": is_async})
        self.generic_visit(node)

    def visit_Attribute(self, node: ast.Attribute) -> None:
        if not self.is_test and id(node) not in self.skip_load_ids and isinstance(node.ctx, ast.Load):
            dn = dotted_name(node.value)
            if dn and dn in self.imp_mods and not self.is_shadowed(dn.split(".")[0]):
                unw = _unwrap_root_chain(node.value)
                if unw is not None:
                    self.skip_load_ids.update(unw[2])
                self._rec_state(dn, node.attr, node.lineno, "read")
        self.generic_visit(node)

    def visit_Name(self, node: ast.Name) -> None:
        if not self.is_test and id(node) not in self.skip_load_ids and isinstance(node.ctx, ast.Load) and node.id in self.imp_syms and not self.is_shadowed(node.id):
            self._rec_state("", node.id, node.lineno, "read")


def collect_py_dataflow(
    tree: ast.Module,
    imports: list[dict[str, Any]],
    is_test: bool = False,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Collect intra/cross-file call records and imported-state read/write refs for GraphIR dataflow."""
    imp_syms: set[str] = set()
    imp_mods: set[str] = set()
    for imp in imports:
        if imp.get("typeOnly"):
            continue
        nms = imp.get("names") or []
        als = imp.get("aliases") or []
        if nms:
            for nm, al in zip(nms, als):
                if nm != "*" and al:
                    imp_syms.add(al)
                    imp_mods.add(al)
        else:
            mod = str(imp.get("module") or "")
            asnm = str(imp.get("asname") or "")
            if asnm:
                imp_mods.add(asnm)
            elif mod:
                imp_mods.add(mod)
                imp_mods.add(mod.split(".")[0])
    local_fns: set[str] = set()
    _collect_top_local_fns(tree.body, local_fns)
    py_calls: list[dict[str, Any]] = []
    state_refs: list[dict[str, Any]] = []
    _DFVisitor(imp_syms, imp_mods, local_fns, py_calls, state_refs, is_test=is_test).visit(tree)
    return py_calls, state_refs


def _fn_globals(fn_node: ast.FunctionDef | ast.AsyncFunctionDef, rw: dict[str, Any]) -> set[str]:
    return {nm for n in walk_shallow(fn_node) if isinstance(n, ast.Global) for nm in n.names if nm in rw}


class _LocalStateVisitor(ScopedNodeVisitor):
    """Track local reads/writes to module-level state across top-level, functions, classes, and nested scopes."""

    def __init__(self, rel_path: str, rw: dict[str, tuple[list[dict[str, Any]], list[dict[str, Any]]]]) -> None:
        super().__init__()
        self.rel_path, self.rw = rel_path, rw
        self.fn_stack: list[str] = ["<module>"]
        self.cls_stack: list[str] = []
        self.globs: set[str] = set()
        self.in_fn = 0
        self.skip_load_ids: set[int] = set()

    def _rec(self, name: str, line: int, is_write: bool) -> None:
        self.rw[name][1 if is_write else 0].append({"file": self.rel_path, "fn": self.fn_stack[-1], "line": line, "mode": "write" if is_write else "read"})

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        for expr in (*node.decorator_list, *node.args.defaults, *node.args.kw_defaults):
            if expr is not None:
                self.visit(expr)
        lbl = f"{self.cls_stack[-1]}.{node.name}" if (self.cls_stack and self.fn_stack[-1] == "<module>") else node.name
        saved_scopes, prev_globs = self.scopes, self.globs
        self.scopes = [(sc, False) for sc, is_cls in saved_scopes if not is_cls]
        self.scopes.append((collect_local_bindings(node), False))
        self.globs = (prev_globs if self.in_fn > 0 else set()) | _fn_globals(node, self.rw)
        self.fn_stack.append(lbl)
        self.in_fn += 1
        for b in node.body:
            self.visit(b)
        self.in_fn -= 1
        self.fn_stack.pop()
        self.globs, self.scopes = prev_globs, saved_scopes

    visit_AsyncFunctionDef = visit_FunctionDef

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        for expr in (*node.decorator_list, *node.bases, *(kw.value for kw in node.keywords)):
            self.visit(expr)
        self.cls_stack.append(node.name)
        cls_bound: set[str] = set()
        self.scopes.append((cls_bound, True))
        for st in node.body:
            self.visit(st)
            if isinstance(st, ast.Assign):
                for t in st.targets:
                    collect_target_names(t, cls_bound)
            elif isinstance(st, (ast.AnnAssign, ast.AugAssign)):
                collect_target_names(st.target, cls_bound)
            elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                cls_bound.add(st.name)
        self.scopes.pop()
        self.cls_stack.pop()

    def _visit_lambda_body(self, body: ast.AST) -> None:
        self.in_fn += 1
        self.visit(body)
        self.in_fn -= 1

    def visit_Lambda(self, node: ast.Lambda) -> None:
        self.visit_lambda_scoped(node, self._visit_lambda_body)

    def _mark_target(self, target: ast.AST, line: int) -> None:
        if isinstance(target, ast.Name) and target.id in self.globs and not self.is_shadowed(target.id):
            self.skip_load_ids.add(id(target))
            self._rec(target.id, line, True)
        elif isinstance(target, ast.Attribute):
            unw = _unwrap_root_chain(target)
            if unw is not None and unw[0].id in self.rw and not self.is_shadowed(unw[0].id):
                self.skip_load_ids.update(unw[2])
                self._rec(unw[0].id, line, True)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for e in target.elts:
                self._mark_target(e, line)

    def visit_Subscript(self, node: ast.Subscript) -> None:
        if isinstance(node.ctx, (ast.Store, ast.Del)) and id(node) not in self.skip_load_ids:
            unw = _unwrap_root_chain(node.value)
            if unw is not None and unw[0].id in self.rw and not self.is_shadowed(unw[0].id):
                self.skip_load_ids.add(id(node))
                self.skip_load_ids.update(unw[2])
                self._rec(unw[0].id, node.lineno, True)
        self.generic_visit(node)

    def visit_Assign(self, node: ast.Assign) -> None:
        is_mod_top = self.in_fn == 0 and not self.cls_stack
        for t in node.targets:
            if not (is_mod_top and isinstance(t, ast.Name) and t.id in self.rw):
                self._mark_target(t, node.lineno)
                self.visit(t)
        self.visit(node.value)

    def visit_AnnAssign(self, node: ast.AnnAssign) -> None:
        is_mod_top = self.in_fn == 0 and not self.cls_stack
        if node.value is not None:
            if not (is_mod_top and isinstance(node.target, ast.Name) and node.target.id in self.rw):
                self._mark_target(node.target, node.lineno)
                self.visit(node.target)
            self.visit(node.value)

    def visit_AugAssign(self, node: ast.AugAssign) -> None:
        self._mark_target(node.target, node.lineno)
        self.generic_visit(node)

    def visit_Delete(self, node: ast.Delete) -> None:
        for t in node.targets:
            self._mark_target(t, node.lineno)
        self.generic_visit(node)

    def visit_Call(self, node: ast.Call) -> None:
        if isinstance(node.func, ast.Attribute) and node.func.attr in STATE_MUT_METHODS:
            unw = _unwrap_root_chain(node.func.value)
            if unw is not None and unw[0].id in self.rw and not self.is_shadowed(unw[0].id):
                self.skip_load_ids.add(id(node.func))
                self.skip_load_ids.update(unw[2])
                self._rec(unw[0].id, node.lineno, True)
                if node.func.attr in STATE_READ_MUT_METHODS:
                    self._rec(unw[0].id, node.lineno, False)
        self.generic_visit(node)

    def visit_Name(self, node: ast.Name) -> None:
        if id(node) not in self.skip_load_ids and isinstance(node.ctx, ast.Load) and node.id in self.rw and not self.is_shadowed(node.id):
            self._rec(node.id, node.lineno, False)


def collect_local_states(
    tree: ast.Module,
    rel_path: str,
    mod_state_names: dict[str, tuple[int, str, bool]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Collect local state nodes and cross-module state candidates (for 0-local-writer state holders)."""
    if not mod_state_names:
        return [], []
    rw: dict[str, tuple[list[dict[str, Any]], list[dict[str, Any]]]] = {k: ([], []) for k in mod_state_names}
    _LocalStateVisitor(rel_path, rw).visit(tree)

    local_states: list[dict[str, Any]] = []
    state_candidates: list[dict[str, Any]] = []
    for nm, (ln, ty, is_mut_ctor) in sorted(mod_state_names.items()):
        writers = rw[nm][1]
        kind = "cache" if "cache" in nm.lower() else ("store" if "store" in nm.lower() else ("singleton" if not is_mut_ctor else "global_var"))
        node_obj = {"id": f"state:{rel_path}:{nm}", "name": nm, "file": rel_path, "line": ln, "kind": kind, "type": ty, "readers": rw[nm][0][:20], "writers": writers[:20]}
        if not writers and (not is_mut_ctor or UPPER_ANY_RE.match(nm)):
            state_candidates.append(node_obj)
        else:
            local_states.append(node_obj)
    return local_states, state_candidates
