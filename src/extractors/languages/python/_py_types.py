"""Shared Python AST utilities, type/model inspection, and lexical scope-binding helpers."""

from __future__ import annotations

import ast
import re
from typing import Any

UPPER_RE = re.compile(r"^[A-Z][A-Z0-9_]{2,}$")
UPPER_ANY_RE = re.compile(r"^_?[A-Z][A-Z0-9_]{2,}$")

TRY_TYPES = tuple(t for t in (ast.Try, getattr(ast, "TryStar", None)) if t is not None)
MATCH_CLS = getattr(ast, "Match", None)
MATCH_AS_CLS = getattr(ast, "MatchAs", None)
MATCH_STAR_CLS = getattr(ast, "MatchStar", None)
MATCH_MAPPING_CLS = getattr(ast, "MatchMapping", None)
TYPE_ALIAS_CLS = getattr(ast, "TypeAlias", None)

MUTABLE_CALL_CTORS = frozenset({
    "dict", "list", "set", "defaultdict", "OrderedDict", "deque", "Counter", "bytearray",
    "ChainMap", "WeakValueDictionary", "WeakKeyDictionary", "WeakSet", "SimpleNamespace",
    "BytesIO", "StringIO", "Queue", "LifoQueue", "PriorityQueue", "SimpleQueue",
})


def make_empty_file_info(rel_path: str, loc: int, parse_error: str | None, keep_stripped: bool, stripped: str = "") -> dict[str, Any]:
    info: dict[str, Any] = {
        "path": rel_path, "language": "python", "layer": None, "module": None, "packageName": None,
        "loc": loc, "parseError": parse_error, "capabilities": [], "coupled": [],
        "imports": [], "types": [], "typeStoredProps": [], "publicDecls": [], "functions": [],
        "silentExcepts": [], "inlineImports": [], "publicConstants": [], "highEntropyConstants": [],
        "fnSigs": {}, "callSites": [], "missingCtxManagers": [], "unclosedResources": [],
        "privateImports": [], "sysPathMutations": [], "hardcodedUserPaths": [], "untypedAnyUsages": [],
        "doors": [], "localStates": [],
    }
    if keep_stripped:
        info["stripped"] = stripped
    return info


def unparse_fallback(node: ast.AST) -> str:
    """Minimal Python 3.8 fallback unparser for annotations and literal constants."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        base = unparse_fallback(node.value)
        return f"{base}.{node.attr}" if base else node.attr
    if isinstance(node, ast.Constant):
        return repr(node.value)
    if isinstance(node, ast.UnaryOp):
        if isinstance(node.op, ast.USub):
            return f"-{unparse_fallback(node.operand)}"
        if isinstance(node.op, ast.UAdd):
            return f"+{unparse_fallback(node.operand)}"
        return ""
    if isinstance(node, ast.List):
        return f"[{', '.join(unparse_fallback(e) for e in node.elts)}]"
    if isinstance(node, ast.Subscript):
        sl = node.slice.value if hasattr(ast, "Index") and isinstance(node.slice, ast.Index) else node.slice
        return f"{unparse_fallback(node.value)}[{unparse_fallback(sl)}]"
    if isinstance(node, ast.Tuple):
        return ", ".join(unparse_fallback(e) for e in node.elts)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr):
        return f"{unparse_fallback(node.left)} | {unparse_fallback(node.right)}"
    if isinstance(node, ast.Compare) and len(node.ops) == 1 and isinstance(node.ops[0], ast.Eq) and len(node.comparators) == 1:
        return f"{unparse_fallback(node.left)} == {unparse_fallback(node.comparators[0])}"
    return ""


def unparse_node(node: ast.AST | None) -> str:
    """Safely unparse an AST node across Python 3.8+."""
    if node is None:
        return ""
    if hasattr(ast, "unparse"):
        try:
            return ast.unparse(node)
        except (ValueError, TypeError, RecursionError, AttributeError):
            return ""
    return unparse_fallback(node)


def dotted_name(node: ast.AST | None) -> str:
    """Return dotted identifier chain for Name/Attribute nodes, else empty string."""
    if isinstance(node, ast.Name):
        return node.id
    if isinstance(node, ast.Attribute):
        p = dotted_name(node.value)
        return f"{p}.{node.attr}" if p else node.attr
    return ""


def walk_shallow(root: ast.AST) -> list[ast.AST]:
    """Return descendant AST nodes without descending into nested functions or classes."""
    out: list[ast.AST] = []
    stack = list(ast.iter_child_nodes(root))
    while stack:
        n = stack.pop()
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            continue
        out.append(n)
        stack.extend(ast.iter_child_nodes(n))
    return out


def is_main_guard(st: ast.If) -> bool:
    u = unparse_node(st.test).replace('"', "'")
    return u in ("__name__ == '__main__'", "'__main__' == __name__")


def is_type_checking_guard(test: ast.expr, tc_names: set[str], typing_aliases: set[str]) -> bool:
    if isinstance(test, ast.Name) and test.id in tc_names:
        return True
    if isinstance(test, ast.Attribute) and test.attr == "TYPE_CHECKING" and isinstance(test.value, ast.Name) and test.value.id in typing_aliases:
        return True
    return False


def tc_guard_root(test: ast.expr) -> str | None:
    if isinstance(test, ast.Name):
        return test.id
    if isinstance(test, ast.Attribute) and isinstance(test.value, ast.Name):
        return test.value.id
    return None


def collect_tc_guards(tree: ast.Module) -> tuple[set[str], set[str]]:
    """Collect module-level TYPE_CHECKING alias names and typing module aliases (excluding rebound TYPE_CHECKING)."""
    tc_names: set[str] = set()
    typing_aliases: set[str] = set()
    rebound: set[str] = set()
    for st in tree.body:
        if isinstance(st, ast.Import):
            for a in st.names:
                if a.name in ("typing", "typing_extensions"):
                    typing_aliases.add(a.asname or a.name)
        elif isinstance(st, ast.ImportFrom) and (st.level or 0) == 0 and st.module in ("typing", "typing_extensions"):
            for a in st.names:
                if a.name == "TYPE_CHECKING":
                    tc_names.add(a.asname or a.name)
        elif isinstance(st, (ast.Assign, ast.AnnAssign)):
            tgts = st.targets if isinstance(st, ast.Assign) else [st.target]
            for t in tgts:
                if isinstance(t, ast.Name):
                    rebound.add(t.id)
    tc_names.difference_update(rebound)
    typing_aliases.difference_update(rebound)
    return tc_names, typing_aliases


def is_untyped_dict(ann: ast.AST | None, _depth: int = 0, _in_dict: bool = False) -> bool:
    """Detect untyped dict/Mapping annotations (and Any inside dict/Mapping values), safely handling forward-ref strings and deep unions."""
    if ann is None or _depth > 64:
        return False
    if isinstance(ann, ast.Constant) and isinstance(ann.value, str):
        try:
            ann = ast.parse(ann.value, mode="eval").body
        except (SyntaxError, ValueError, RecursionError):
            return False
    if isinstance(ann, ast.Name):
        return ann.id in ("dict", "Dict") or (_in_dict and ann.id == "Any")
    if isinstance(ann, ast.Attribute):
        return ann.attr == "Dict" or (_in_dict and ann.attr == "Any")
    if isinstance(ann, ast.Subscript):
        base = dotted_name(ann.value).split(".")[-1]
        sl = ann.slice.value if hasattr(ast, "Index") and isinstance(ann.slice, ast.Index) else ann.slice
        if base in ("dict", "Dict", "Mapping", "MutableMapping"):
            if isinstance(sl, ast.Tuple) and len(sl.elts) == 2:
                return is_untyped_dict(sl.elts[1], _depth + 1, True)
            return is_untyped_dict(sl, _depth + 1, True)
        if base == "Annotated":
            elts = sl.elts if isinstance(sl, ast.Tuple) else [sl]
            return bool(elts) and is_untyped_dict(elts[0], _depth + 1, _in_dict)
        if base in ("Optional", "Union", "list", "List", "Sequence", "Iterable", "tuple", "Tuple"):
            elts = sl.elts if isinstance(sl, ast.Tuple) else [sl]
            return any(is_untyped_dict(e, _depth + 1, _in_dict) for e in elts)
    if isinstance(ann, ast.BinOp) and isinstance(ann.op, ast.BitOr):
        return is_untyped_dict(ann.left, _depth + 1, _in_dict) or is_untyped_dict(ann.right, _depth + 1, _in_dict)
    return False


def is_classvar_ann(ann: ast.AST | None) -> bool:
    """Check whether an annotation AST node is typing.ClassVar / ClassVar[...]."""
    if ann is None:
        return False
    if isinstance(ann, ast.Constant) and isinstance(ann.value, str):
        try:
            ann = ast.parse(ann.value, mode="eval").body
        except (SyntaxError, ValueError, RecursionError):
            return False
    if isinstance(ann, ast.Subscript):
        return dotted_name(ann.value).split(".")[-1] == "ClassVar"
    return dotted_name(ann).split(".")[-1] == "ClassVar"


def is_mutable_expr(val: ast.AST | None) -> bool:
    if val is None:
        return False
    if isinstance(val, (ast.Dict, ast.List, ast.Set, ast.ListComp, ast.DictComp, ast.SetComp)):
        return True
    if isinstance(val, ast.Call):
        fn = dotted_name(val.func).split(".")[-1]
        return fn in MUTABLE_CALL_CTORS
    return False


def is_regex_compile_call(val: ast.AST | None) -> bool:
    if isinstance(val, ast.Call):
        dn = dotted_name(val.func)
        if (dn in ("re.compile", "regex.compile") or (dn == "compile" and len(val.args) <= 2)) and val.args:
            return isinstance(val.args[0], ast.Constant) and isinstance(val.args[0].value, str)
    return False


def is_literal_const(val: ast.AST | None) -> bool:
    if isinstance(val, ast.Constant):
        return isinstance(val.value, (str, int, float, bool))
    if isinstance(val, ast.UnaryOp) and isinstance(val.op, (ast.USub, ast.UAdd)) and isinstance(val.operand, ast.Constant):
        return isinstance(val.operand.value, (int, float))
    return is_regex_compile_call(val)


def doc_summary(node: ast.AST) -> str:
    doc = ast.get_docstring(node) or ""  # type: ignore[arg-type]
    return doc.strip().splitlines()[0].strip()[:140] if doc.strip() else ""


def format_type_params(node: ast.AST) -> str:
    """Format PEP 695 type_params (Python 3.12+) if present on a function/class/TypeAlias."""
    tps = getattr(node, "type_params", None)
    if not tps:
        return ""
    parts = [unparse_node(tp) for tp in tps]
    clean = [p for p in parts if p]
    return f"[{', '.join(clean)}]" if clean else ""


def is_overload_fn(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    return any(dotted_name(d.func if isinstance(d, ast.Call) else d).split(".")[-1] == "overload" for d in fn.decorator_list)


def extract_dataclass_info(cls: ast.ClassDef) -> tuple[bool, bool]:
    for dec in cls.decorator_list:
        if isinstance(dec, ast.Name) and dec.id == "dataclass":
            return True, False
        if isinstance(dec, ast.Attribute) and dec.attr == "dataclass":
            return True, False
        if isinstance(dec, ast.Call):
            dn = dotted_name(dec.func).split(".")[-1]
            if dn == "dataclass":
                frozen = any(kw.arg == "frozen" and isinstance(kw.value, ast.Constant) and kw.value.value is True for kw in dec.keywords)
                return True, frozen
    return False, False


def _config_dict_or_call_frozen(v: ast.AST | None) -> bool:
    if isinstance(v, ast.Call):
        return any(kw.arg == "frozen" and isinstance(kw.value, ast.Constant) and kw.value.value is True for kw in v.keywords)
    if isinstance(v, ast.Dict):
        for k, dv in zip(v.keys, v.values):
            if isinstance(k, ast.Constant) and k.value == "frozen" and isinstance(dv, ast.Constant) and dv.value is True:
                return True
    return False


def extract_pydantic_frozen(cls: ast.ClassDef) -> bool:
    for kw in cls.keywords:
        if kw.arg == "frozen" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
            return True
    for st in cls.body:
        if isinstance(st, ast.Assign):
            if any(isinstance(t, ast.Name) and t.id == "model_config" for t in st.targets) and _config_dict_or_call_frozen(st.value):
                return True
        elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.target.id == "model_config":
            if _config_dict_or_call_frozen(st.value):
                return True
        elif isinstance(st, ast.ClassDef) and st.name == "Config":
            for cst in st.body:
                tgt_id, val = "", None
                if isinstance(cst, ast.Assign) and len(cst.targets) == 1 and isinstance(cst.targets[0], ast.Name):
                    tgt_id, val = cst.targets[0].id, cst.value
                elif isinstance(cst, ast.AnnAssign) and isinstance(cst.target, ast.Name):
                    tgt_id, val = cst.target.id, cst.value
                if tgt_id == "frozen" and isinstance(val, ast.Constant) and val.value is True:
                    return True
                if tgt_id == "allow_mutation" and isinstance(val, ast.Constant) and val.value is False:
                    return True
    return False


def extract_static_all(tree: ast.Module) -> tuple[bool, bool, set[str]]:
    has_all, dynamic = False, False
    names: set[str] = set()
    for st in tree.body:
        val = None
        if isinstance(st, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "__all__" for t in st.targets):
            has_all, val = True, st.value
            names.clear()
        elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name) and st.target.id == "__all__" and st.value is not None:
            has_all, val = True, st.value
            names.clear()
        elif isinstance(st, ast.AugAssign) and isinstance(st.target, ast.Name) and st.target.id == "__all__" and isinstance(st.op, ast.Add):
            has_all, val = True, st.value
        elif isinstance(st, ast.Expr) and isinstance(st.value, ast.Call) and isinstance(st.value.func, ast.Attribute):
            if isinstance(st.value.func.value, ast.Name) and st.value.func.value.id == "__all__":
                has_all = True
                m = st.value.func.attr
                if m == "append" and st.value.args and isinstance(st.value.args[0], ast.Constant) and isinstance(st.value.args[0].value, str):
                    names.add(st.value.args[0].value)
                elif m == "extend" and st.value.args and isinstance(st.value.args[0], (ast.List, ast.Tuple, ast.Set)):
                    if all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in st.value.args[0].elts):
                        names.update(e.value for e in st.value.args[0].elts)  # type: ignore[misc]
                    else:
                        dynamic = True
                else:
                    dynamic = True
                continue
        if val is not None:
            if isinstance(val, (ast.List, ast.Tuple, ast.Set)) and all(isinstance(e, ast.Constant) and isinstance(e.value, str) for e in val.elts):
                names.update(e.value for e in val.elts)  # type: ignore[misc]
            else:
                dynamic = True
    return has_all, dynamic, names


def collect_target_names(node: ast.AST | None, out: set[str]) -> None:
    if isinstance(node, ast.Name):
        out.add(node.id)
    elif isinstance(node, (ast.Tuple, ast.List)):
        for e in node.elts:
            collect_target_names(e, out)
    elif isinstance(node, ast.Starred):
        collect_target_names(node.value, out)


def collect_args_names(args: ast.arguments, out: set[str]) -> None:
    for a in [*args.posonlyargs, *args.args, *args.kwonlyargs]:
        out.add(a.arg)
    if args.vararg:
        out.add(args.vararg.arg)
    if args.kwarg:
        out.add(args.kwarg.arg)


def collect_match_pattern_names(pattern: ast.AST | None, out: set[str]) -> None:
    """Collect bound target names from a Python 3.10+ match pattern AST."""
    if pattern is None:
        return
    stack = [pattern]
    while stack:
        n = stack.pop()
        if MATCH_AS_CLS is not None and isinstance(n, MATCH_AS_CLS) and n.name:
            out.add(n.name)
        elif MATCH_STAR_CLS is not None and isinstance(n, MATCH_STAR_CLS) and n.name:
            out.add(n.name)
        elif MATCH_MAPPING_CLS is not None and isinstance(n, MATCH_MAPPING_CLS) and n.rest:
            out.add(n.rest)
        stack.extend(ast.iter_child_nodes(n))


def collect_walrus_targets(node: ast.AST, out: set[str]) -> None:
    """Hoist PEP 572 NamedExpr targets out of comprehensions/expressions without crossing def/class/lambda."""
    stack: list[ast.AST] = [node]
    while stack:
        n = stack.pop()
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)):
            continue
        if isinstance(n, ast.NamedExpr):
            collect_target_names(n.target, out)
        stack.extend(ast.iter_child_nodes(n))


def collect_local_bindings_split(
    fn: ast.FunctionDef | ast.AsyncFunctionDef,
    tc_names: set[str] | None = None,
    typing_aliases: set[str] | None = None,
) -> tuple[set[str], set[str]]:
    """Return (non_import_bindings, import_only_bindings) lexically bound inside fn (skipping TYPE_CHECKING bodies & explicit globals)."""
    non_imp: set[str] = set()
    imp_bound: set[str] = set()
    eff_tc = set(tc_names or ())
    eff_ta = set(typing_aliases or ())
    collect_args_names(fn.args, non_imp)
    globs: set[str] = set()
    stack: list[ast.AST] = list(reversed(fn.body))
    while stack:
        n = stack.pop()
        if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            non_imp.add(n.name)
            continue
        if isinstance(n, ast.Lambda):
            continue
        if isinstance(n, (ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp)):
            collect_walrus_targets(n, non_imp)
            continue
        if isinstance(n, ast.If) and is_type_checking_guard(n.test, eff_tc, eff_ta):
            root = tc_guard_root(n.test)
            if root is None or root not in non_imp:
                stack.extend(reversed(n.orelse))
                continue
        if isinstance(n, ast.Global):
            globs.update(n.names)
        elif isinstance(n, ast.Assign):
            for t in n.targets:
                collect_target_names(t, non_imp)
        elif isinstance(n, (ast.AnnAssign, ast.AugAssign)):
            collect_target_names(n.target, non_imp)
        elif isinstance(n, (ast.For, ast.AsyncFor)):
            collect_target_names(n.target, non_imp)
        elif isinstance(n, (ast.With, ast.AsyncWith)):
            for item in n.items:
                collect_target_names(item.optional_vars, non_imp)
        elif isinstance(n, ast.ExceptHandler) and n.name:
            non_imp.add(n.name)
        elif isinstance(n, ast.NamedExpr):
            collect_target_names(n.target, non_imp)
        elif MATCH_AS_CLS is not None and isinstance(n, MATCH_AS_CLS) and n.name:
            non_imp.add(n.name)
        elif MATCH_STAR_CLS is not None and isinstance(n, MATCH_STAR_CLS) and n.name:
            non_imp.add(n.name)
        elif MATCH_MAPPING_CLS is not None and isinstance(n, MATCH_MAPPING_CLS) and n.rest:
            non_imp.add(n.rest)
        elif TYPE_ALIAS_CLS is not None and isinstance(n, TYPE_ALIAS_CLS) and isinstance(n.name, ast.Name):
            non_imp.add(n.name.id)
        elif isinstance(n, ast.Import):
            for al in n.names:
                if al.name != "*":
                    nm = al.asname or al.name.split(".")[0]
                    imp_bound.add(nm)
                    if al.name in ("typing", "typing_extensions"):
                        eff_ta.add(al.asname or al.name)
        elif isinstance(n, ast.ImportFrom):
            for al in n.names:
                if al.name != "*":
                    nm = al.asname or al.name.split(".")[0]
                    imp_bound.add(nm)
                    if (n.level or 0) == 0 and n.module in ("typing", "typing_extensions") and al.name == "TYPE_CHECKING":
                        eff_tc.add(nm)
        stack.extend(reversed(list(ast.iter_child_nodes(n))))
    non_imp.difference_update(globs)
    imp_bound.difference_update(globs)
    imp_bound.difference_update(non_imp)
    return non_imp, imp_bound


def collect_local_bindings(fn: ast.FunctionDef | ast.AsyncFunctionDef) -> set[str]:
    """Collect all names lexically bound inside fn (excluding explicit `global` names)."""
    non_imp, imp_only = collect_local_bindings_split(fn)
    return non_imp | imp_only


class ScopedNodeVisitor(ast.NodeVisitor):
    """Base AST visitor maintaining lexical scope stack across comprehensions and match/case."""

    def __init__(self) -> None:
        self.scopes: list[tuple[set[str], bool]] = []
        self._imp_by_scope: dict[int, set[str]] = {}

    def is_shadowed(self, name: str) -> bool:
        return any(name in sc or name in self._imp_by_scope.get(id(sc), ()) for sc, _ in self.scopes)

    def lookup_local_binding(self, name: str) -> str:
        """Return innermost lexical binding kind for `name`: 'local', 'import', or 'none'."""
        for sc, _ in reversed(self.scopes):
            if name in sc:
                return "local"
            if name in self._imp_by_scope.get(id(sc), ()):
                return "import"
        return "none"

    def enter_fn_scope(
        self,
        node: ast.FunctionDef | ast.AsyncFunctionDef,
        tc_names: set[str] | None = None,
        typing_aliases: set[str] | None = None,
    ) -> tuple[list[tuple[set[str], bool]], int | None, set[str]]:
        non_imp, imp_only = collect_local_bindings_split(node, tc_names, typing_aliases)
        saved = self.scopes
        self.scopes = [(sc, False) for sc, is_cls in saved if not is_cls]
        self.scopes.append((non_imp, False))
        if imp_only:
            self._imp_by_scope[id(non_imp)] = imp_only
            return saved, id(non_imp), non_imp | imp_only
        return saved, None, non_imp

    def exit_fn_scope(self, saved: list[tuple[set[str], bool]], imp_key: int | None) -> None:
        if imp_key is not None:
            self._imp_by_scope.pop(imp_key, None)
        self.scopes = saved

    def _visit_comp(self, node: ast.ListComp | ast.SetComp | ast.DictComp | ast.GeneratorExp) -> None:
        if node.generators:
            self.visit(node.generators[0].iter)
        bound: set[str] = set()
        self.scopes.append((bound, False))
        for idx, g in enumerate(node.generators):
            if idx > 0:
                self.visit(g.iter)
            collect_target_names(g.target, bound)
            self.visit(g.target)
            for cond in g.ifs:
                self.visit(cond)
        if isinstance(node, ast.DictComp):
            self.visit(node.key)
            self.visit(node.value)
        else:
            self.visit(node.elt)
        self.scopes.pop()

    visit_ListComp = _visit_comp
    visit_SetComp = _visit_comp
    visit_DictComp = _visit_comp
    visit_GeneratorExp = _visit_comp

    def visit_lambda_scoped(self, node: ast.Lambda, body_visitor: object = None) -> None:
        for expr in (*node.args.defaults, *node.args.kw_defaults):
            if expr is not None:
                self.visit(expr)
        bound: set[str] = set()
        collect_args_names(node.args, bound)
        collect_walrus_targets(node.body, bound)
        saved = self.scopes
        self.scopes = [(sc, False) for sc, is_cls in saved if not is_cls]
        self.scopes.append((bound, False))
        if callable(body_visitor):
            body_visitor(node.body)
        else:
            self.visit(node.body)
        self.scopes = saved

    def visit_Match(self, node: ast.AST) -> None:
        subject = getattr(node, "subject", None)
        if subject is not None:
            self.visit(subject)
        for mc in getattr(node, "cases", ()):
            self.visit(mc.pattern)
            pbound: set[str] = set()
            collect_match_pattern_names(mc.pattern, pbound)
            self.scopes.append((pbound, False))
            if mc.guard is not None:
                self.visit(mc.guard)
            for st in mc.body:
                self.visit(st)
            self.scopes.pop()


