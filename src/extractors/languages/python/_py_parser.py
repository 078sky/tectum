"""Unified Python file AST parser assembling GraphIR FileInfo records."""

from __future__ import annotations

import ast
import re
import sys
from typing import Any

from _py_calls import SAFE_SIG_DECS, collect_fn_sigs_and_calls
from _py_dataflow import collect_py_dataflow
from _py_hygiene import body_stmts, collect_hygiene, detect_fn_effects, extract_dynamic_imports, fn_body_span, is_broad_handler, max_nesting, silent_body_label
from _py_local_state import collect_local_states
from _py_scopes import collect_module_defined_names, collect_undefined_names, compute_exact_body_hash
from _py_strip import compute_shingles, count_loc, strip_bom, strip_py
from _py_types import (
    MATCH_CLS, TRY_TYPES, TYPE_ALIAS_CLS, UPPER_ANY_RE, UPPER_RE,
    collect_local_bindings_split, doc_summary, dotted_name, extract_dataclass_info, extract_pydantic_frozen,
    extract_static_all, format_type_params, is_classvar_ann, is_literal_const,
    is_main_guard, is_mutable_expr, is_overload_fn, is_regex_compile_call,
    is_type_checking_guard, is_untyped_dict, make_empty_file_info, unparse_node,
)

CAP_RE = re.compile(r"@capability:\s*([A-Za-z0-9._-]+)")
COUPLED_RE = re.compile(r"COUPLED:\s*(\S[^\n]*)")
HTTP_DECS = frozenset({"get", "post", "put", "patch", "delete", "route", "api_route", "websocket"})
RPC_DECS = frozenset({"tool", "resource", "prompt"})
CLI_DECS = frozenset({"command", "group"})
GPU_JIT_DECS = frozenset({"jit", "njit", "autotune", "heuristics", "kernel"})


# COUPLED: test.path-match keep aligned with isTestFilePath in src/core/glob.ts
_TEST_PATH_RE = re.compile(
    r"(?:^|/)(?:__tests__|tests?|__mocks__|__fixtures__)/|(?:^|/)(?:test_[^/]+\.py|conftest\.py)$|(?:_test|_selftest)\.py$"
)
_REGEX_NAME_RE = re.compile(r"_(?:RE|REGEX|PATTERN)$")
_PUBLIC_DUNDERS = frozenset({"__init__", "__call__", "__new__"})


class _FileParser:
    def __init__(self, tree: ast.Module, rel_path: str, norm_toks: list[tuple[int, str]], swallow_lines: set[int]) -> None:
        self.tree = tree
        self.rel_path = rel_path
        self.norm_toks = norm_toks
        self.tok_lines = [ln for ln, _ in norm_toks]
        self.is_test = bool(_TEST_PATH_RE.search(rel_path.replace("\\", "/")))
        self.swallow_lines = swallow_lines
        self.imports: list[dict[str, Any]] = []
        self.inline_imps: list[dict[str, Any]] = []
        self.types: list[dict[str, Any]] = []
        self.props: list[dict[str, Any]] = []
        self.pub_decls: list[dict[str, Any]] = []
        self.funcs: list[dict[str, Any]] = []
        self.silent_ex: list[dict[str, Any]] = []
        self.pub_consts: list[dict[str, Any]] = []
        self.regex_consts: list[dict[str, Any]] = []
        self.hi_consts: list[dict[str, Any]] = []
        self.doors: list[dict[str, Any]] = []
        self.tc_names: set[str] = set()
        self.typing_aliases: set[str] = set()
        self.mod_state_names: dict[str, tuple[int, str, bool]] = {}
        self.mod_pub_var_idx: dict[str, int] = {}
        self._const_vals: dict[str, set[str]] = {}
        self._const_cond: set[str] = set()
        self.has_static_all, self.all_is_dynamic, self.all_exports = extract_static_all(tree)
        self.rebound_tc = self._find_rebound_tc()

    def _find_rebound_tc(self) -> set[str]:
        rebound: set[str] = set()
        for st in self.tree.body:
            if isinstance(st, (ast.Assign, ast.AnnAssign)):
                tgts = st.targets if isinstance(st, ast.Assign) else [st.target]
                for t in tgts:
                    if isinstance(t, ast.Name) and t.id == "TYPE_CHECKING":
                        rebound.add("TYPE_CHECKING")
        return rebound

    def _is_pub_top(self, name: str) -> bool:
        if self.has_static_all and not self.all_is_dynamic:
            return name in self.all_exports
        return not name.startswith("_")

    def _rec_import(self, st: ast.Import | ast.ImportFrom, type_only: bool, cur_fn: str | None, conditional: bool = False, top_scope: str | None = None) -> None:
        cond_d: dict[str, Any] = {"conditional": True} if conditional else {}
        scope_d: dict[str, Any] = {"scope": top_scope} if (cur_fn is not None and top_scope) else {}
        if isinstance(st, ast.Import):
            for a in st.names:
                asnm = a.asname or ""
                if not type_only and a.name in ("typing", "typing_extensions"):
                    self.typing_aliases.add(asnm or a.name)
                self.imports.append({
                    "module": a.name, "topModule": a.name.split(".")[0], "asname": asnm,
                    "names": [], "aliases": [], "level": 0, "typeOnly": type_only,
                    "local": cur_fn is not None, "line": st.lineno, **scope_d, **cond_d,
                })
                if cur_fn is not None and not type_only:
                    self.inline_imps.append({"line": st.lineno, "function": cur_fn, "module": a.name})
        else:
            mod = st.module or ""
            lvl = st.level or 0
            nms = [a.name for a in st.names]
            als = [a.asname or a.name for a in st.names]
            if not type_only and mod in ("typing", "typing_extensions") and lvl == 0:
                for nm, al in zip(nms, als):
                    if nm == "TYPE_CHECKING":
                        self.tc_names.add(al)
            self.imports.append({
                "module": mod, "topModule": "" if lvl > 0 else (mod.split(".")[0] if mod else ""),
                "asname": "", "names": nms, "aliases": als, "level": lvl, "typeOnly": type_only,
                "local": cur_fn is not None, "line": st.lineno, **scope_d, **cond_d,
            })
            if cur_fn is not None and not type_only:
                self.inline_imps.append({"line": st.lineno, "function": cur_fn, "module": ("." * lvl) + mod})
        if self.rebound_tc:
            self.tc_names.difference_update(self.rebound_tc)

    def _check_silent_handler(self, h: ast.ExceptHandler) -> None:
        bh = is_broad_handler(h)
        lbl = silent_body_label(h.body)
        el = getattr(h, "end_lineno", h.lineno) or h.lineno
        if bh and lbl and not any(h.lineno - 1 <= sl <= el for sl in self.swallow_lines):
            self.silent_ex.append({"line": h.lineno, "handler": bh, "body": lbl})

    def _scan_dynamic_imports(self, st: ast.AST | None, cur_fn: str | None, type_only: bool, cur_scope: str | None = None) -> None:
        imps, inlines = extract_dynamic_imports(st, cur_fn, type_only, cur_scope)
        self.imports.extend(imps)
        self.inline_imps.extend(inlines)

    def _scan_fn_header_imports(self, fn: ast.FunctionDef | ast.AsyncFunctionDef, cur_fn: str | None, type_only: bool, cur_scope: str | None = None) -> None:
        for dec in fn.decorator_list:
            self._scan_dynamic_imports(dec, cur_fn, type_only, cur_scope)
        for dft in (*fn.args.defaults, *fn.args.kw_defaults):
            self._scan_dynamic_imports(dft, cur_fn, type_only, cur_scope)

    def _scan_cls_header_imports(self, cls: ast.ClassDef, cur_fn: str | None, type_only: bool, cur_scope: str | None = None) -> None:
        for dec in cls.decorator_list:
            self._scan_dynamic_imports(dec, cur_fn, type_only, cur_scope)
        for base in cls.bases:
            self._scan_dynamic_imports(base, cur_fn, type_only, cur_scope)
        for kw in cls.keywords:
            self._scan_dynamic_imports(kw.value, cur_fn, type_only, cur_scope)

    def _scan_fn_body(self, fn: ast.FunctionDef | ast.AsyncFunctionDef, cur_fn: str, type_only: bool, cur_scope: str) -> None:
        prev_tc, prev_ta = set(self.tc_names), set(self.typing_aliases)
        non_imp, _ = collect_local_bindings_split(fn, self.tc_names, self.typing_aliases)
        self.tc_names.difference_update(non_imp)
        self.typing_aliases.difference_update(non_imp)
        self._scan_body_hygiene(fn.body, cur_fn, type_only, False, cur_scope)
        self.tc_names, self.typing_aliases = prev_tc, prev_ta

    def _scan_body_hygiene(self, stmts: list[ast.stmt], cur_fn: str | None, type_only: bool = False, conditional: bool = False, top_scope: str | None = None, in_cls: bool = False) -> None:
        for st in stmts:
            if isinstance(st, (ast.Import, ast.ImportFrom)):
                self._rec_import(st, type_only, cur_fn, conditional, top_scope)
            elif isinstance(st, ast.If):
                if cur_fn is None and is_main_guard(st):
                    self.doors.append({"id": f"entrypoint:{self.rel_path}:__main__", "kind": "entrypoint", "file": self.rel_path, "symbol": "__main__", "line": st.lineno, "endLine": getattr(st, "end_lineno", st.lineno) or st.lineno})
                tc_guard = is_type_checking_guard(st.test, self.tc_names, self.typing_aliases)
                self._scan_dynamic_imports(st.test, cur_fn, type_only, top_scope)
                sub_cond = conditional or not tc_guard
                self._scan_body_hygiene(st.body, cur_fn, type_only or tc_guard, sub_cond, top_scope, in_cls)
                self._scan_body_hygiene(st.orelse, cur_fn, type_only, True, top_scope, in_cls)
            elif isinstance(st, TRY_TYPES):
                self._scan_body_hygiene(st.body, cur_fn, type_only, True, top_scope, in_cls)
                for h in st.handlers:
                    if not self.is_test:
                        self._check_silent_handler(h)
                    self._scan_body_hygiene(h.body, cur_fn, type_only, True, top_scope, in_cls)
                self._scan_body_hygiene(st.orelse, cur_fn, type_only, True, top_scope, in_cls)
                self._scan_body_hygiene(st.finalbody, cur_fn, type_only, conditional, top_scope, in_cls)
            elif MATCH_CLS is not None and isinstance(st, MATCH_CLS):
                self._scan_dynamic_imports(st.subject, cur_fn, type_only, top_scope)
                for mc in st.cases:
                    self._scan_dynamic_imports(mc.guard, cur_fn, type_only, top_scope)
                    self._scan_body_hygiene(mc.body, cur_fn, type_only, True, top_scope, in_cls)
            elif isinstance(st, (ast.For, ast.AsyncFor)):
                self._scan_dynamic_imports(st.iter, cur_fn, type_only, top_scope)
                self._scan_body_hygiene(st.body, cur_fn, type_only, conditional, top_scope, in_cls)
                self._scan_body_hygiene(st.orelse, cur_fn, type_only, conditional, top_scope, in_cls)
            elif isinstance(st, ast.While):
                self._scan_dynamic_imports(st.test, cur_fn, type_only, top_scope)
                self._scan_body_hygiene(st.body, cur_fn, type_only, conditional, top_scope, in_cls)
                self._scan_body_hygiene(st.orelse, cur_fn, type_only, conditional, top_scope, in_cls)
            elif isinstance(st, (ast.With, ast.AsyncWith)):
                for item in st.items:
                    self._scan_dynamic_imports(item.context_expr, cur_fn, type_only, top_scope)
                self._scan_body_hygiene(st.body, cur_fn, type_only, conditional, top_scope, in_cls)
            elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self._scan_fn_header_imports(st, cur_fn, type_only, top_scope)
                nested_fn = f"{cur_fn}.{st.name}" if cur_fn else st.name
                nested_sc = f"{top_scope}.{st.name}" if (top_scope and in_cls) else (f"{top_scope}.<locals>.{st.name}" if top_scope else st.name)
                self._scan_fn_body(st, nested_fn, type_only, nested_sc)
            elif isinstance(st, ast.ClassDef):
                self._scan_cls_header_imports(st, cur_fn, type_only, top_scope)
                cls_sc = f"{top_scope}.<locals>.{st.name}" if top_scope else st.name
                self._scan_body_hygiene(st.body, cur_fn, type_only, conditional, cls_sc, True)
            else:
                self._scan_dynamic_imports(st, cur_fn, type_only, top_scope)

    def _collect_fn_doors(self, fn: ast.FunctionDef | ast.AsyncFunctionDef) -> None:
        el = getattr(fn, "end_lineno", fn.lineno) or fn.lineno
        by_id: dict[str, dict[str, Any]] = {d["id"]: d for d in self.doors}
        for d in fn.decorator_list:
            dc = d.func if isinstance(d, ast.Call) else d
            dname = dotted_name(dc).split(".")[-1]
            route = d.args[0].value if isinstance(d, ast.Call) and d.args and isinstance(d.args[0], ast.Constant) and isinstance(d.args[0].value, str) else None
            kind: str | None = None
            rc: str | None = None
            if dname in HTTP_DECS:
                kind = "api"
                rc = f"{dname.upper()} {route}" if route else None
            elif dname in RPC_DECS:
                kind = "rpc"
                rc = route or f"{dname}:{fn.name}"
            elif dname in CLI_DECS:
                kind = "cli"
                rc = route
            if kind is None:
                continue
            did = f"{kind}:{self.rel_path}:{fn.name}:{fn.lineno}"
            prev = by_id.get(did)
            if prev is not None:
                if rc and rc not in str(prev.get("routeOrCommand") or ""):
                    prev["routeOrCommand"] = f"{prev['routeOrCommand']}, {rc}" if prev.get("routeOrCommand") else rc
                continue
            door: dict[str, Any] = {"id": did, "kind": kind, "file": self.rel_path, "symbol": fn.name, "line": fn.lineno, "endLine": el}
            if rc:
                door["routeOrCommand"] = rc
            self.doors.append(door)
            by_id[did] = door

    def _record_fn(self, fn: ast.FunctionDef | ast.AsyncFunctionDef, owner: str | None, owner_pub: bool, top_level: bool) -> None:
        self._scan_fn_header_imports(fn, None, False)
        fn_scope = f"{owner}.{fn.name}" if owner else fn.name
        if is_overload_fn(fn):
            self._scan_fn_body(fn, fn_scope, False, fn_scope)
            return
        is_dunder_pub = owner is not None and owner_pub and fn.name in _PUBLIC_DUNDERS
        is_pub = self._is_pub_top(fn.name) if owner is None else (owner_pub and (not fn.name.startswith("_") or is_dunder_pub))
        access = "public" if is_pub else "private"
        all_args = [*fn.args.posonlyargs, *fn.args.args, *fn.args.kwonlyargs]
        if owner is not None and all_args and all_args[0].arg in ("self", "cls"):
            all_args = all_args[1:]
        el = getattr(fn, "end_lineno", fn.lineno) or fn.lineno
        floc = max(1, el - fn.lineno + 1)
        bstart, bloc = fn_body_span(fn)
        if self.is_test:
            self.funcs.append({
                "name": fn.name, "owner": owner, "ownerPublic": owner_pub, "topLevel": top_level, "access": access,
                "kind": "method" if owner else "function", "sig": "()", "paramTypes": [], "returnType": "unknown",
                "doc": "", "line": fn.lineno, "endLine": el, "loc": floc, "effectiveLoc": floc,
                "bodyLoc": bloc, "bodyStmts": 0, "paramCount": len(all_args),
                "maxNesting": 0, "gpuJit": False, "untypedDictSlots": [],
                "tokenShingles": [], "calls": [], "effects": [],
            })
            self._scan_fn_body(fn, fn_scope, False, fn_scope)
            return
        ptypes: list[str] = []
        pstrs: list[str] = []
        untyped: list[str] = []
        for a in all_args:
            ty = unparse_node(a.annotation) or "unknown"
            ptypes.append(ty)
            pstrs.append(f"{a.arg}: {ty}" if a.annotation else a.arg)
            if is_untyped_dict(a.annotation):
                untyped.append(a.arg)
        ret = unparse_node(fn.returns) or "unknown"
        if is_untyped_dict(fn.returns):
            untyped.append("return")
        tp = format_type_params(fn)
        full_sig = f"{tp}({', '.join(pstrs)}) -> {ret}"
        short_sig = full_sig[:257] + "..." if len(full_sig) > 260 else full_sig
        dec_names = {dotted_name(d.func if isinstance(d, ast.Call) else d).split(".")[-1] for d in fn.decorator_list}
        self._collect_fn_doors(fn)
        for sub in ast.walk(fn):
            if sub is not fn and isinstance(sub, (ast.FunctionDef, ast.AsyncFunctionDef)) and sub.decorator_list:
                self._collect_fn_doors(sub)
        calls, effects = detect_fn_effects(fn)
        mnest = max_nesting(fn)
        bstmts = body_stmts(fn.body)
        shingles = [] if bstmts < 3 else compute_shingles(self.norm_toks, bstart, el, tok_lines=self.tok_lines, skip_def_header=(bstart == fn.lineno))
        exact_hash = compute_exact_body_hash(fn) if (floc >= 6 and bstmts >= 3) else None
        fn_rec: dict[str, Any] = {
            "name": fn.name, "owner": owner, "ownerPublic": owner_pub, "topLevel": top_level, "access": access,
            "kind": "method" if owner else "function", "sig": short_sig, "paramTypes": ptypes, "returnType": ret,
            "doc": doc_summary(fn), "line": fn.lineno, "endLine": el, "loc": floc, "effectiveLoc": floc,
            "bodyLoc": bloc, "bodyStmts": bstmts, "paramCount": len(all_args),
            "maxNesting": mnest, "gpuJit": bool(dec_names & GPU_JIT_DECS), "untypedDictSlots": untyped,
            "tokenShingles": shingles, "calls": calls, "effects": effects,
        }
        if exact_hash:
            fn_rec["exactBodyHash"] = exact_hash
        method_safe_decs = SAFE_SIG_DECS - {"property"}
        if (top_level and (dec_names - SAFE_SIG_DECS)) or (not top_level and (dec_names - method_safe_decs)):
            fn_rec["hasCustomDecorator"] = True
        self.funcs.append(fn_rec)
        if is_pub and not is_dunder_pub:
            self.pub_decls.append({"kind": "method" if owner else "function", "name": f"{owner}.{fn.name}" if owner else fn.name, "sig": f"def {fn.name}{full_sig}", "access": "public", "enclosingNonPublic": False, "line": fn.lineno})
        self._scan_fn_body(fn, fn_scope, False, fn_scope)

    def _add_cls_prop(self, cls_prop_idx: dict[str, int], entry: dict[str, Any]) -> None:
        pnm = entry["name"]
        if pnm not in cls_prop_idx:
            cls_prop_idx[pnm] = len(self.props)
            self.props.append(entry)
            return
        prev = self.props[cls_prop_idx[pnm]]
        if prev["type"] == "<inferred>" and entry["type"] != "<inferred>":
            prev["type"] = entry["type"]
            prev["optional"] = entry["optional"]
        if entry["untypedDictField"]:
            prev["untypedDictField"] = True
        if entry["static"]:
            prev["static"] = True

    def _record_class(self, st: ast.ClassDef) -> None:
        self._scan_cls_header_imports(st, None, False)
        cname = st.name
        is_pub = self._is_pub_top(cname)
        bases = [unparse_node(b) for b in st.bases]
        base_tails = {b.split("[")[0].split(".")[-1] for b in bases}
        is_dc, dc_frozen = extract_dataclass_info(st)
        is_pyd = bool(base_tails & {"BaseModel", "RootModel", "BaseSettings"})
        is_td = "TypedDict" in base_tails
        is_nt = "NamedTuple" in base_tails
        is_enum = bool(base_tails & {"Enum", "IntEnum", "StrEnum", "Flag", "IntFlag"})
        is_model = is_dc or is_pyd or is_td or is_nt or is_enum
        is_frozen = dc_frozen or is_nt or is_enum or (is_pyd and extract_pydantic_frozen(st))
        mnames: list[str] = []
        cls_prop_idx: dict[str, int] = {}

        for mem in st.body:
            if isinstance(mem, (ast.FunctionDef, ast.AsyncFunctionDef)):
                mnames.append(mem.name)
                self._record_fn(mem, cname, is_pub, False)
                if mem.name == "__init__":
                    for n in ast.walk(mem):
                        if isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Attribute) and isinstance(n.target.value, ast.Name) and n.target.value.id == "self":
                            self._add_cls_prop(cls_prop_idx, {"name": n.target.attr, "mut": "var", "type": unparse_node(n.annotation) or "<inferred>", "optional": False, "ownerType": cname, "ownerLine": st.lineno, "static": False, "fileScope": False, "inLocalType": False, "untypedDictField": is_untyped_dict(n.annotation), "line": n.lineno})
                        elif isinstance(n, ast.Assign):
                            for t in n.targets:
                                if isinstance(t, ast.Attribute) and isinstance(t.value, ast.Name) and t.value.id == "self":
                                    self._add_cls_prop(cls_prop_idx, {"name": t.attr, "mut": "var", "type": "<inferred>", "optional": False, "ownerType": cname, "ownerLine": st.lineno, "static": False, "fileScope": False, "inLocalType": False, "untypedDictField": False, "line": n.lineno})
            elif isinstance(mem, ast.AnnAssign) and isinstance(mem.target, ast.Name):
                fnm = mem.target.id
                fty = unparse_node(mem.annotation) or "<inferred>"
                is_cv = is_classvar_ann(mem.annotation)
                is_static = is_cv or (not is_model and is_mutable_expr(mem.value))
                is_const_cv = is_cv and mem.value is not None and is_literal_const(mem.value) and not is_mutable_expr(mem.value)
                mut = "let" if (is_const_cv or (is_frozen and not is_static)) else "var"
                self._add_cls_prop(cls_prop_idx, {"name": fnm, "mut": mut, "type": fty, "optional": "Optional[" in fty or "| None" in fty, "ownerType": cname, "ownerLine": st.lineno, "static": is_static, "fileScope": False, "inLocalType": False, "untypedDictField": is_untyped_dict(mem.annotation), "line": mem.lineno})
                if is_pub and not fnm.startswith("_"):
                    self.pub_decls.append({"kind": "property", "name": f"{cname}.{fnm}", "sig": f"{fnm}: {fty}", "access": "public", "enclosingNonPublic": False, "line": mem.lineno})
                self._scan_dynamic_imports(mem.value, None, False)
            elif isinstance(mem, ast.Assign):
                for t in mem.targets:
                    if isinstance(t, ast.Name) and not t.id.startswith("__") and is_mutable_expr(mem.value) and not is_model:
                        self._add_cls_prop(cls_prop_idx, {"name": t.id, "mut": "var", "type": "<inferred>", "optional": False, "ownerType": cname, "ownerLine": st.lineno, "static": True, "fileScope": False, "inLocalType": False, "untypedDictField": False, "line": mem.lineno})
                self._scan_body_hygiene([mem], None, False)
            else:
                self._scan_body_hygiene([mem], None, False)

        el = getattr(st, "end_lineno", st.lineno) or st.lineno
        tp = format_type_params(st)
        self.types.append({"name": cname, "simpleName": cname, "kind": "class", "access": "public" if is_pub else "private", "bases": bases, "isDataModel": is_model, "isFrozenModel": is_frozen, "local": False, "topLevel": True, "doc": doc_summary(st), "line": st.lineno, "endLine": el, "methodNames": mnames})
        if is_pub:
            hdr = f"class {cname}{tp}({', '.join(bases)})" if bases else f"class {cname}{tp}"
            self.pub_decls.append({"kind": "class", "name": cname, "sig": hdr, "access": "public", "enclosingNonPublic": False, "line": st.lineno})

    def _record_type_alias(self, st: Any) -> None:
        tnm = st.name.id if isinstance(st.name, ast.Name) else unparse_node(st.name)
        is_pub = self._is_pub_top(tnm)
        rhs = unparse_node(st.value)
        tp = format_type_params(st)
        self.types.append({"name": tnm, "simpleName": tnm, "kind": "type", "access": "public" if is_pub else "private", "bases": [], "isDataModel": False, "isFrozenModel": False, "local": False, "topLevel": True, "doc": "", "line": st.lineno, "endLine": getattr(st, "end_lineno", st.lineno) or st.lineno, "methodNames": []})
        if is_pub:
            self.pub_decls.append({"kind": "type", "name": tnm, "sig": f"type {tnm}{tp} = {rhs}", "access": "public", "enclosingNonPublic": False, "line": st.lineno})

    def _record_assign(self, st: ast.Assign | ast.AnnAssign, conditional: bool = False) -> None:
        tgts = st.targets if isinstance(st, ast.Assign) else [st.target]
        ann = st.annotation if isinstance(st, ast.AnnAssign) else None
        val = st.value
        self._scan_dynamic_imports(val, None, False)
        for t in tgts:
            if isinstance(t, ast.Attribute) and is_mutable_expr(val):
                dn = dotted_name(t)
                if "." in dn:
                    owner_cls, attr_nm = dn.rsplit(".", 1)
                    self.props.append({"name": attr_nm, "mut": "var", "type": "<inferred>", "optional": False, "ownerType": owner_cls, "ownerLine": st.lineno, "static": True, "fileScope": False, "inLocalType": False, "untypedDictField": False, "line": st.lineno})
            elif isinstance(t, ast.Name):
                vnm = t.id
                is_pub = self._is_pub_top(vnm)
                ann_s = unparse_node(ann)
                if ann_s in ("TypeAlias", "typing.TypeAlias") and val is not None:
                    rhs = unparse_node(val)
                    self.types.append({"name": vnm, "simpleName": vnm, "kind": "type", "access": "public" if is_pub else "private", "bases": [], "isDataModel": False, "isFrozenModel": False, "local": False, "topLevel": True, "doc": "", "line": st.lineno, "endLine": getattr(st, "end_lineno", st.lineno) or st.lineno, "methodNames": []})
                    if is_pub:
                        self.pub_decls.append({"kind": "type", "name": vnm, "sig": f"type {vnm} = {rhs}", "access": "public", "enclosingNonPublic": False, "line": st.lineno})
                    continue
                if UPPER_ANY_RE.match(vnm) and (is_regex_compile_call(val) or (_REGEX_NAME_RE.search(vnm) and isinstance(val, ast.Constant) and isinstance(val.value, str))):
                    raw_rx = unparse_node(val)
                    self.regex_consts.append({"name": vnm, "value": raw_rx, "valueHash": raw_rx, "line": st.lineno})
                if UPPER_RE.match(vnm) and is_literal_const(val):
                    raw_v = unparse_node(val)
                    self._const_vals.setdefault(vnm, set()).add(raw_v)
                    if conditional:
                        self._const_cond.add(vnm)
                    if is_pub:
                        self.pub_consts.append({"name": vnm, "value": raw_v, "valueHash": raw_v, "line": st.lineno})
                    if isinstance(val, ast.Constant) and isinstance(val.value, str) and len(val.value) >= 16:
                        self.hi_consts.append({"name": vnm, "value": val.value, "valueKey": f"str:{val.value}", "line": st.lineno})
                    if vnm != "__all__":
                        self.mod_state_names[vnm] = (st.lineno, ann_s or "<inferred>", False)
                elif is_mutable_expr(val) and vnm != "__all__":
                    if UPPER_RE.match(vnm):
                        self._const_vals.setdefault(vnm, set()).add("<dynamic>")
                        if conditional:
                            self._const_cond.add(vnm)
                    self.props.append({"name": vnm, "mut": "var", "type": ann_s or "<inferred>", "optional": False, "ownerType": None, "ownerLine": None, "static": False, "fileScope": True, "inLocalType": False, "untypedDictField": is_untyped_dict(ann), "line": st.lineno})
                    self.mod_state_names[vnm] = (st.lineno, ann_s or "<inferred>", True)
                elif vnm != "__all__":
                    if UPPER_RE.match(vnm):
                        self._const_vals.setdefault(vnm, set()).add("<dynamic>")
                        if conditional:
                            self._const_cond.add(vnm)
                    self.mod_state_names[vnm] = (st.lineno, ann_s or "<inferred>", False)
                if is_pub and vnm != "__all__":
                    decl_kind = "const" if (UPPER_RE.match(vnm) and is_literal_const(val)) else "var"
                    decl_sig = f"{vnm}: {ann_s}" if ann is not None else vnm
                    if vnm not in self.mod_pub_var_idx:
                        self.mod_pub_var_idx[vnm] = len(self.pub_decls)
                        self.pub_decls.append({"kind": decl_kind, "name": vnm, "sig": decl_sig, "access": "public", "enclosingNonPublic": False, "line": st.lineno})
                    elif ann is not None and ":" not in self.pub_decls[self.mod_pub_var_idx[vnm]]["sig"]:
                        self.pub_decls[self.mod_pub_var_idx[vnm]]["sig"] = decl_sig

    def walk_top_stmts(self, stmts: list[ast.stmt], conditional: bool = False) -> None:
        for st in stmts:
            if isinstance(st, (ast.Import, ast.ImportFrom)):
                self._rec_import(st, False, None, conditional)
            elif isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef)):
                self._record_fn(st, None, False, True)
            elif isinstance(st, ast.ClassDef):
                self._record_class(st)
            elif TYPE_ALIAS_CLS is not None and isinstance(st, TYPE_ALIAS_CLS):
                self._record_type_alias(st)
            elif isinstance(st, (ast.Assign, ast.AnnAssign)):
                self._record_assign(st, conditional)
            elif isinstance(st, ast.If):
                self._scan_dynamic_imports(st.test, None, False)
                if is_main_guard(st):
                    self.doors.append({"id": f"entrypoint:{self.rel_path}:__main__", "kind": "entrypoint", "file": self.rel_path, "symbol": "__main__", "line": st.lineno, "endLine": getattr(st, "end_lineno", st.lineno) or st.lineno})
                    self._scan_body_hygiene(st.body, None, False, True, "__main__")
                    self.walk_top_stmts(st.orelse, True)
                elif is_type_checking_guard(st.test, self.tc_names, self.typing_aliases):
                    self._scan_body_hygiene(st.body, None, True, conditional)
                    self.walk_top_stmts(st.orelse, True)
                else:
                    self.walk_top_stmts(st.body, True)
                    self.walk_top_stmts(st.orelse, True)
            elif isinstance(st, TRY_TYPES):
                self.walk_top_stmts(st.body, True)
                for h in st.handlers:
                    if not self.is_test:
                        self._check_silent_handler(h)
                    self.walk_top_stmts(h.body, True)
                self.walk_top_stmts(st.orelse, True)
                self.walk_top_stmts(st.finalbody, conditional)
            elif MATCH_CLS is not None and isinstance(st, MATCH_CLS):
                self._scan_dynamic_imports(st.subject, None, False)
                for mc in st.cases:
                    self._scan_dynamic_imports(mc.guard, None, False)
                    self.walk_top_stmts(mc.body, True)
            else:
                self._scan_body_hygiene([st], None, False, conditional)


def parse_py_file(src: str, rel_path: str, keep_stripped: bool) -> dict[str, Any]:
    """Parse a single Python source string into a Tectum GraphIR FileInfo dict."""
    clean = strip_bom(src)
    loc = count_loc(clean)
    is_test = bool(_TEST_PATH_RE.search(rel_path.replace("\\", "/")))
    need_toks = keep_stripped or not is_test or ("@capability" in clean or "COUPLED:" in clean or "allow-swallow" in clean)
    stripped, comments, norm_toks = strip_py(clean, build_stripped=keep_stripped) if need_toks else ("", [], [])
    base = make_empty_file_info(rel_path, loc, None, keep_stripped, stripped)
    base["capabilities"] = [{"id": m.group(1), "line": ln} for ln, c in comments for m in (CAP_RE.search(c),) if m]
    coupled: list[dict[str, Any]] = []
    for ln, c in comments:
        m = COUPLED_RE.search(c)
        if m:
            note = m.group(1).strip()
            parts = note.split()
            if parts:
                coupled.append({"id": parts[0], "line": ln, "note": note})
    base["coupled"] = coupled
    swallow_lines = {ln for ln, c in comments if "allow-swallow" in c}
    try:
        tree = ast.parse(clean, filename=rel_path)
    except (SyntaxError, ValueError, RecursionError) as exc:
        if isinstance(exc, SyntaxError):
            loc_suffix = f" (line {exc.lineno})" if exc.lineno is not None else ""
            py_hint = f" (running Python {sys.version_info[0]}.{sys.version_info[1]}; set TECTUM_PYTHON to Python 3.10+ for modern syntax)" if sys.version_info < (3, 10) else ""
            base["parseError"] = f"SyntaxError: {exc.msg}{loc_suffix}{py_hint}"
        else:
            base["parseError"] = f"{type(exc).__name__}: {exc}"
        return base

    parser = _FileParser(tree, rel_path, norm_toks, swallow_lines)
    parser.walk_top_stmts(tree.body, False)
    dyn_consts = {nm for nm in parser._const_cond if len(parser._const_vals.get(nm, ())) > 1}
    if dyn_consts:
        parser.pub_consts = [c for c in parser.pub_consts if c["name"] not in dyn_consts]
        parser.hi_consts = [c for c in parser.hi_consts if c["name"] not in dyn_consts]

    if parser.has_static_all and not parser.all_is_dynamic and parser.all_exports:
        for imp in parser.imports:
            if imp.get("typeOnly"):
                continue
            mod = str(imp.get("module") or "")
            for orig, al in zip(imp.get("names") or [], imp.get("aliases") or []):
                if al in parser.all_exports:
                    parser.pub_decls.append({"kind": "reexport", "name": al, "sig": f"from {mod} import {orig} as {al}", "access": "public", "enclosingNonPublic": False, "line": int(imp.get("line", 1))})

    if is_test:
        call_info: dict[str, Any] = {"fnSigs": {}, "callSites": []}
        local_states, state_candidates = [], []
        priv_imps, sys_path, user_paths, miss_ctx, unclosed = [], [], [], [], []
        undef_names: list[dict[str, Any]] = []
    else:
        call_info = collect_fn_sigs_and_calls(tree)
        local_states, state_candidates = collect_local_states(tree, rel_path, parser.mod_state_names)
        priv_imps, sys_path, user_paths, miss_ctx, unclosed = collect_hygiene(tree)
        undef_names = collect_undefined_names(tree)
    mod_defined_names, has_dyn_exports = collect_module_defined_names(
        tree,
        parser.all_exports if (parser.has_static_all and not parser.all_is_dynamic) else set(),
    )
    py_calls, py_state_refs = collect_py_dataflow(tree, parser.imports, is_test=is_test)

    base.update({
        "imports": parser.imports, "types": parser.types, "typeStoredProps": parser.props,
        "publicDecls": parser.pub_decls, "functions": parser.funcs, "silentExcepts": parser.silent_ex,
        "inlineImports": parser.inline_imps, "publicConstants": parser.pub_consts,
        "highEntropyConstants": parser.hi_consts, "fnSigs": call_info["fnSigs"], "callSites": call_info["callSites"],
        "missingCtxManagers": miss_ctx, "unclosedResources": unclosed, "privateImports": priv_imps,
        "sysPathMutations": sys_path, "hardcodedUserPaths": user_paths, "doors": parser.doors,
        "localStates": local_states, "pyStateCandidates": state_candidates,
        "pyCalls": py_calls, "pyStateRefs": py_state_refs,
    })
    for ref_key in (
        "localFnRefs", "mainLocalFnRefs", "nonCallFnRefs", "mainNonCallFnRefs",
        "memberRefs", "mainMemberRefs", "mainGuardMemberRefs",
        "fnLocalRefs", "fnNonCallRefs", "fnMemberRefs", "fnSubscriptKeys", "fnTypeRefs", "serializerScopes",
    ):
        vals = call_info.get(ref_key)
        if vals:
            base[ref_key] = vals
    if parser.has_static_all and not parser.all_is_dynamic:
        base["explicitAll"] = sorted(parser.all_exports)
    if undef_names:
        base["undefinedNames"] = undef_names
    base["moduleDefinedNames"] = mod_defined_names
    if has_dyn_exports:
        base["hasDynamicExports"] = True
    if parser.regex_consts:
        base["regexConstants"] = parser.regex_consts
    return base
