"""Python call-graph and shared-state read/write dataflow extraction with scope shadowing."""

from __future__ import annotations

import ast
from typing import Any

from _py_types import (
    MATCH_CLS, TRY_TYPES, ScopedNodeVisitor,
    collect_args_names, collect_target_names, collect_tc_guards,
    dotted_name, is_main_guard, is_type_checking_guard, tc_guard_root,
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


def unwrap_root_chain(expr: ast.AST) -> tuple[ast.Name, list[str], list[int]] | None:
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
    unwrapped = unwrap_root_chain(expr)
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
        top_syms: set[str],
        top_mods: set[str],
        scope_imps: dict[str, tuple[set[str], set[str]]],
        local_fns: set[str],
        tc_names: set[str],
        typing_aliases: set[str],
        py_calls: list[dict[str, Any]],
        state_refs: list[dict[str, Any]],
        is_test: bool = False,
    ) -> None:
        super().__init__()
        self.imp_stack: list[tuple[set[str], set[str]]] = [(top_syms, top_mods)]
        self.scope_imps = scope_imps
        self.local_fns = local_fns
        self.tc_names, self.typing_aliases = set(tc_names), set(typing_aliases)
        self.py_calls, self.state_refs, self.is_test = py_calls, state_refs, is_test
        self.fn_stack: list[str] = ["<module>"]
        self.scope_stack: list[str] = ["<module>"]
        self.cls_stack: list[str] = []
        self.var_types_stack: list[dict[str, str]] = [{}]
        self.self_attr_types: dict[str, dict[str, str]] = {}
        self.loop_depth = 0
        self.await_calls: set[int] = set()
        self.skip_load_ids: set[int] = set()

    def _is_local_var(self, name: str) -> bool:
        return self.lookup_local_binding(name) == "local"

    def _rec_call(self, recv: str, target: str, line: int, in_loop: bool, is_async: bool) -> None:
        cur_fn, cur_sc = self.fn_stack[-1], self.scope_stack[-1]
        entry: dict[str, Any] = {"fromFn": cur_fn, "recv": recv, "target": target, "line": line, "inLoop": in_loop, "isAsync": is_async}
        if cur_sc != cur_fn:
            entry["impScope"] = cur_sc
        self.py_calls.append(entry)

    def _rec_state(self, recv: str, name: str, line: int, mode: str) -> None:
        if self.is_test:
            return
        cur_fn, cur_sc = self.fn_stack[-1], self.scope_stack[-1]
        entry: dict[str, Any] = {"recv": recv, "name": name, "fn": cur_fn, "line": line, "mode": mode}
        if cur_sc != cur_fn:
            entry["impScope"] = cur_sc
        self.state_refs.append(entry)

    def visit_Import(self, node: ast.Import) -> None:
        for a in node.names:
            if a.name in ("typing", "typing_extensions"):
                self.typing_aliases.add(a.asname or a.name)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        if (node.level or 0) == 0 and node.module in ("typing", "typing_extensions"):
            for a in node.names:
                if a.name == "TYPE_CHECKING":
                    self.tc_names.add(a.asname or a.name)

    def visit_If(self, node: ast.If) -> None:
        if self.scope_stack[-1] == "<module>" and not self.cls_stack and is_main_guard(node):
            self.visit(node.test)
            self.scope_stack.append("__main__")
            for st in node.body:
                self.visit(st)
            self.scope_stack.pop()
            for st in node.orelse:
                self.visit(st)
            return
        if is_type_checking_guard(node.test, self.tc_names, self.typing_aliases):
            root = tc_guard_root(node.test)
            if root is None or not self._is_local_var(root):
                for st in node.orelse:
                    self.visit(st)
                return
        self.generic_visit(node)

    def visit_ClassDef(self, node: ast.ClassDef) -> None:
        self.cls_stack.append(node.name)
        pushed_sc = self.scope_stack[-1] != "<module>"
        if pushed_sc:
            self.scope_stack.append(f"{self.scope_stack[-1]}.<locals>.{node.name}")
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
        if pushed_sc:
            self.scope_stack.pop()
        self.cls_stack.pop()

    def visit_FunctionDef(self, node: ast.FunctionDef) -> None:
        parent_sc = self.scope_stack[-1]
        is_top = parent_sc == "<module>"
        is_direct_cls = bool(self.cls_stack) and (is_top or parent_sc.endswith(f".<locals>.{self.cls_stack[-1]}"))
        lbl = f"{self.cls_stack[-1]}.{node.name}" if (self.cls_stack and is_top) else node.name
        new_sc = lbl if is_top else (f"{parent_sc}.{node.name}" if is_direct_cls else f"{parent_sc}.<locals>.{node.name}")
        saved_scopes, imp_key, _ = self.enter_fn_scope(node, self.tc_names, self.typing_aliases)
        prev_tc, prev_ta = set(self.tc_names), set(self.typing_aliases)
        vt = {a.arg: tn for a in (*node.args.posonlyargs, *node.args.args, *node.args.kwonlyargs) if (tn := _extract_type_name(a.annotation))}
        self.var_types_stack.append(vt)
        cur_s, cur_m = self.imp_stack[-1]
        sc_s, sc_m = self.scope_imps.get(new_sc, (set(), set()))
        self.imp_stack.append((cur_s | sc_s, cur_m | sc_m) if (sc_s or sc_m) else (cur_s, cur_m))
        self.fn_stack.append(lbl)
        self.scope_stack.append(new_sc)
        prev_loop = self.loop_depth
        self.loop_depth = 0
        for b in node.body:
            self.visit(b)
        self.loop_depth = prev_loop
        self.scope_stack.pop()
        self.fn_stack.pop()
        self.imp_stack.pop()
        self.var_types_stack.pop()
        self.tc_names, self.typing_aliases = prev_tc, prev_ta
        self.exit_fn_scope(saved_scopes, imp_key)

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
            imp_syms, imp_mods = self.imp_stack[-1]
            hit = _resolve_imported_target(target, imp_syms, imp_mods, self._is_local_var)
            if hit:
                recv, nm, ids = hit
                self.skip_load_ids.update(ids)
                self._rec_state(recv, nm, line, "write")
        elif isinstance(target, (ast.Tuple, ast.List)):
            for e in target.elts:
                self._record_mutated_target(e, line)

    def visit_Subscript(self, node: ast.Subscript) -> None:
        if not self.is_test and isinstance(node.ctx, (ast.Store, ast.Del)) and id(node) not in self.skip_load_ids:
            imp_syms, imp_mods = self.imp_stack[-1]
            hit = _resolve_imported_target(node.value, imp_syms, imp_mods, self._is_local_var)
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
        is_async, in_loop = id(node) in self.await_calls, self.loop_depth > 0
        imp_syms, imp_mods = self.imp_stack[-1]
        if isinstance(node.func, ast.Name):
            nm = node.func.id
            self.skip_load_ids.add(id(node.func))
            binding = self.lookup_local_binding(nm)
            if (binding == "import" and nm in imp_syms) or (binding == "none" and (nm in imp_syms or nm in self.local_fns)):
                self._rec_call("", nm, node.lineno, in_loop, is_async)
        elif isinstance(node.func, ast.Attribute):
            attr, val = node.func.attr, node.func.value
            mut_hit = _resolve_imported_target(val, imp_syms, imp_mods, self._is_local_var) if attr in STATE_MUT_METHODS else None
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
                    self._rec_call(f"self:{self.cls_stack[-1]}", attr, node.lineno, in_loop, is_async)
                elif isinstance(val, ast.Call) and isinstance(val.func, ast.Name) and val.func.id == "super" and self.cls_stack:
                    self._rec_call(f"super:{self.cls_stack[-1]}", attr, node.lineno, in_loop, is_async)
                elif dn and not self._is_local_var(dn.split(".")[0]) and dn in imp_mods:
                    self.skip_load_ids.add(id(node.func))
                    unw = unwrap_root_chain(val)
                    if unw is not None:
                        self.skip_load_ids.update(unw[2])
                    if dn in imp_syms:
                        self._rec_state("", dn, node.lineno, "read")
                    self._rec_call(dn, attr, node.lineno, in_loop, is_async)
                else:
                    if isinstance(val, ast.Name):
                        vtype = self.var_types_stack[-1].get(val.id) or (None if self._is_local_var(val.id) else self.var_types_stack[0].get(val.id))
                    elif isinstance(val, ast.Call) and not (isinstance(val.func, ast.Name) and self._is_local_var(val.func.id)):
                        vtype = _ctor_type_name(val)
                    elif dn.startswith("self.") and self.cls_stack:
                        vtype = self.self_attr_types.get(self.cls_stack[-1], {}).get(dn[5:])
                    else:
                        vtype = None
                    if vtype:
                        self._rec_call(f"type:{vtype}", attr, node.lineno, in_loop, is_async)
                    elif not attr.startswith("_") and len(attr) >= 5 and attr not in COMMON_BUILTIN_METHODS and not (dn and dn.split(".")[0] in imp_mods):
                        self._rec_call("attr", attr, node.lineno, in_loop, is_async)
        self.generic_visit(node)

    def visit_Attribute(self, node: ast.Attribute) -> None:
        if not self.is_test and id(node) not in self.skip_load_ids and isinstance(node.ctx, ast.Load):
            dn = dotted_name(node.value)
            if dn and dn in self.imp_stack[-1][1] and not self._is_local_var(dn.split(".")[0]):
                unw = unwrap_root_chain(node.value)
                if unw is not None:
                    self.skip_load_ids.update(unw[2])
                self._rec_state(dn, node.attr, node.lineno, "read")
        self.generic_visit(node)

    def visit_Name(self, node: ast.Name) -> None:
        if not self.is_test and id(node) not in self.skip_load_ids and isinstance(node.ctx, ast.Load) and node.id in self.imp_stack[-1][0] and not self._is_local_var(node.id):
            self._rec_state("", node.id, node.lineno, "read")


def collect_py_dataflow(
    tree: ast.Module,
    imports: list[dict[str, Any]],
    is_test: bool = False,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Collect intra/cross-file call records and imported-state read/write refs for GraphIR dataflow."""
    top_syms: set[str] = set()
    top_mods: set[str] = set()
    scope_imps: dict[str, tuple[set[str], set[str]]] = {}
    for imp in imports:
        if imp.get("typeOnly"):
            continue
        if imp.get("local"):
            sc = str(imp.get("scope") or "")
            if not sc:
                continue
            syms, mods = scope_imps.setdefault(sc, (set(), set()))
        else:
            syms, mods = top_syms, top_mods
        nms, als = imp.get("names") or [], imp.get("aliases") or []
        if nms:
            for nm, al in zip(nms, als):
                if nm != "*" and al:
                    syms.add(al)
                    mods.add(al)
        else:
            mod, asnm = str(imp.get("module") or ""), str(imp.get("asname") or "")
            if asnm:
                mods.add(asnm)
            elif mod:
                mods.add(mod)
                mods.add(mod.split(".")[0])
    local_fns: set[str] = set()
    _collect_top_local_fns(tree.body, local_fns)
    tc_names, typing_aliases = collect_tc_guards(tree)
    py_calls: list[dict[str, Any]] = []
    state_refs: list[dict[str, Any]] = []
    _DFVisitor(top_syms, top_mods, scope_imps, local_fns, tc_names, typing_aliases, py_calls, state_refs, is_test=is_test).visit(tree)
    return py_calls, state_refs
