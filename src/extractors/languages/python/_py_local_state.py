"""Python module-level local state read/write tracking across functions, classes, and nested scopes."""

from __future__ import annotations

import ast
from typing import Any

from _py_dataflow import STATE_MUT_METHODS, STATE_READ_MUT_METHODS, unwrap_root_chain
from _py_types import UPPER_ANY_RE, ScopedNodeVisitor, collect_local_bindings, collect_target_names, walk_shallow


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
            unw = unwrap_root_chain(target)
            if unw is not None and unw[0].id in self.rw and not self.is_shadowed(unw[0].id):
                self.skip_load_ids.update(unw[2])
                self._rec(unw[0].id, line, True)
        elif isinstance(target, (ast.Tuple, ast.List)):
            for e in target.elts:
                self._mark_target(e, line)

    def visit_Subscript(self, node: ast.Subscript) -> None:
        if isinstance(node.ctx, (ast.Store, ast.Del)) and id(node) not in self.skip_load_ids:
            unw = unwrap_root_chain(node.value)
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
            unw = unwrap_root_chain(node.func.value)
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
