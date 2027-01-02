"""libclang AST top-level declaration collector for C++20, Objective-C++, and Metal."""

from __future__ import annotations

import ctypes
import hashlib
import re
from typing import Any

from _clang_body import analyze_function_body
from _clang_ffi import (
    CK_ANNOTATE_ATTR,
    CK_CLASS_DECL,
    CK_CLASS_TEMPLATE,
    CK_CLASS_TEMPLATE_PARTIAL,
    CK_COMPOUND_STMT,
    CK_CONCEPT_DECL,
    CK_CXX_CONSTRUCTOR,
    CK_CXX_CONVERSION,
    CK_CXX_DESTRUCTOR,
    CK_CXX_METHOD,
    CK_DECL_REF_EXPR,
    CK_ENUM_DECL,
    CK_FUNCTION_DECL,
    CK_FUNCTION_TEMPLATE,
    CK_INCLUSION_DIRECTIVE,
    CK_LINKAGE_SPEC,
    CK_MACRO_DEFINITION,
    CK_MEMBER_REF,
    CK_MEMBER_REF_EXPR,
    CK_MODULE_IMPORT,
    CK_NAMESPACE,
    CK_OBJC_CATEGORY_DECL,
    CK_OBJC_CATEGORY_IMPL_DECL,
    CK_OBJC_CLASS_METHOD_DECL,
    CK_OBJC_IMPL_DECL,
    CK_OBJC_INSTANCE_METHOD_DECL,
    CK_OBJC_INTERFACE_DECL,
    CK_OBJC_PROTOCOL_DECL,
    CK_OVERLOADED_DECL_REF,
    CK_PARM_DECL,
    CK_STRUCT_DECL,
    CK_TYPE_ALIAS_DECL,
    CK_TYPE_ALIAS_TEMPLATE,
    CK_TYPE_REF,
    CK_TYPEDEF_DECL,
    CK_UNION_DECL,
    CK_VAR_DECL,
    SC_EXTERN,
    SC_STATIC,
    TOK_COMMENT,
    TOK_LITERAL,
    CXCursor,
    LibClangAPI,
)
from _clang_hygiene import SMART_PTR_TYPES, member_ref_name, qualified_parent_chain
from _clang_strip import PERSONAL_PATH_RE, decode_c_string_literal, is_string_literal_token
from _clang_types import (
    access_from_cx,
    clean_doc,
    extract_enum_or_concept,
    extract_objc_impl,
    extract_objc_interface,
    extract_record,
    format_clang_type,
    record_is_non_public,
)

CONST_NAME_RE = re.compile(r"^(?:[A-Z][A-Z0-9_]{2,}|k[A-Z][A-Za-z0-9_]{3,})$")
NUM_SUFFIX_RE = re.compile(r"\b(0[xXbB][0-9a-fA-F']+|\d[\d']*(?:\.[\d']*)?(?:[eE][+-]?\d+)?)[uUlLfF]+\b")
NUM_VAL_RE = re.compile(r"^[+-]?(?:0[xXbB][0-9a-fA-F']+|[\d']+(?:\.[\d']+)?(?:[eE][+-]?\d+)?[uUlLfF]*|true|false)$")
TEST_PATH_RE = re.compile(
    r"(?:^|/)(?:__tests__|tests|test|__mocks__|__fixtures__)/|(?:^|/)test_|"
    r"(?:_tests?|\.test|Tests?)\.(?:c|cpp|cc|cxx|mm|m)$"
)
HEADER_EXTS = (".h", ".hpp", ".hh", ".hxx", ".inl", ".ipp", ".metalh")


def is_test_rel(rel_path: str) -> bool:
    return bool(TEST_PATH_RE.search(rel_path.replace("\\", "/")))


def is_header_rel(rel_path: str) -> bool:
    low = rel_path.lower()
    return any(low.endswith(ext) for ext in HEADER_EXTS)


def classify_state_kind(name: str, type_str: str) -> str:
    low = f"{name} {type_str}".lower()
    if "cache" in low:
        return "cache"
    if any(k in low for k in ("store", "registry", "pool")):
        return "store"
    if any(k in low for k in ("singleton", "instance", "shared")):
        return "singleton"
    return "global_var"


def normalize_const_val(val: str, is_str: bool) -> str:
    return val if is_str else re.sub(r"\s+", " ", NUM_SUFFIX_RE.sub(r"\1", val)).strip()


def _metal_stage_from_cursor(api: LibClangAPI, cur: CXCursor) -> str | None:
    for ch in api.children(cur):
        if ch.kind == CK_ANNOTATE_ATTR:
            sp = api.cursor_spelling(ch)
            if sp.startswith("tectum:metal:"):
                return sp.split(":")[2]
    return None


def _collect_parse_error(api: LibClangAPI, tu: ctypes.c_void_p, main_abs: str) -> str | None:
    for i in range(int(api.lib.clang_getNumDiagnostics(tu))):
        diag = api.lib.clang_getDiagnostic(tu, i)
        try:
            if int(api.lib.clang_getDiagnosticSeverity(diag)) < 3:
                continue
            dloc = api.lib.clang_getDiagnosticLocation(diag)
            fname, ln, _, _ = api.expansion_loc(dloc)
            if not (api.lib.clang_Location_isFromMainFile(dloc) or fname == main_abs or (fname and api.realpath_cached(fname) == main_abs)):
                continue
            cat = api.cx_str(api.lib.clang_getDiagnosticCategoryName(api.lib.clang_getDiagnosticCategory(diag)))
            msg = api.cx_str(api.lib.clang_getDiagnosticSpelling(diag))
            if cat not in ("Lexical or Preprocessor Issue", "Parse Issue"):
                continue
            if "file not found" in msg or "module '" in msg or "use of '@import'" in msg or "cannot find protocol" in msg:
                continue
            return f"SyntaxError (L{ln}): {msg}"
        finally:
            api.lib.clang_disposeDiagnostic(diag)
    return None


class DeclCollector:
    """Walks a libclang TranslationUnit cursor to emit GraphIR declarations and analyze function bodies."""

    def __init__(
        self,
        api: LibClangAPI,
        tu: ctypes.c_void_p,
        rel_path: str,
        main_abs: str,
        dialect: str,
        src: str,
        caps: list[dict[str, Any]],
        coupled: list[dict[str, Any]],
        swallow_spans: list[tuple[int, int]],
        raw_meta: dict[str, Any],
    ) -> None:
        self.api = api
        self.tu = tu
        self.rel_path = rel_path
        self.main_abs = main_abs
        self.dialect = dialect
        self.is_metal = dialect == "metal"
        self.is_test = is_test_rel(rel_path)
        self.src = src
        self.swallow_spans = swallow_spans
        self.dead_lines: set[int] = raw_meta["deadLines"]
        self.raw_includes: list[dict[str, Any]] = list(raw_meta["rawIncludes"])
        self.module_exports: list[str] = list(raw_meta["moduleExports"])
        self.module_imports: list[dict[str, Any]] = list(raw_meta["moduleImports"])
        self.file_string_lits: list[dict[str, Any]] = list(raw_meta["fileStringLiterals"])
        self.caps = caps
        self.coupled = coupled
        self.imports: list[dict[str, Any]] = []
        self.includes: list[dict[str, Any]] = []
        self.seen_includes: set[tuple[str, int]] = set()
        self.types: list[dict[str, Any]] = []
        self.seen_type_keys: set[str] = set()
        self.stored_props: list[dict[str, Any]] = []
        self.public_decls: list[dict[str, Any]] = []
        self.functions: list[dict[str, Any]] = []
        self.public_consts: list[dict[str, Any]] = []
        self.high_entropy_consts: list[dict[str, Any]] = []
        self.silent_excepts: list[dict[str, Any]] = []
        self.inline_imports: list[dict[str, Any]] = []
        self.hardcoded_paths: list[dict[str, Any]] = []
        self.unclosed_resources: list[dict[str, Any]] = []
        self.missing_ctx: list[dict[str, Any]] = []
        self.doors: list[dict[str, Any]] = []
        self.local_states: list[dict[str, Any]] = []
        self.raw_calls: list[dict[str, Any]] = []
        self.shader_refs: list[dict[str, Any]] = []
        self.direct_loaders: list[dict[str, Any]] = []
        self.dynamic_shaders: list[dict[str, Any]] = []
        self.defined_shaders: list[dict[str, Any]] = []
        self.state_refs: list[dict[str, Any]] = []
        self.extern_states: set[str] = set()
        self.declared_symbols: set[str] = set()
        self.defined_symbols: set[str] = set()
        self.fn_qual_names: dict[str, str] = {}
        self.fn_usrs: dict[str, str] = {}
        self.fn_sigs: dict[str, dict[str, Any]] = {}
        self.fn_member_refs: dict[str, list[str]] = {}
        self.fn_type_refs: dict[str, list[str]] = {}
        self.serializer_scopes: list[str] = []
        self.const_strings: dict[str, str] = {}
        self.seen_shader_names: set[str] = set()
        self.seen_paths: set[tuple[int, str]] = set()
        self.seen_state_ids: set[str] = set()

        for hs in raw_meta.get("hostNameShaders", ()):
            self._register_shader(hs["name"], hs["stage"], hs["line"])

    def _register_shader(self, name: str, stage: str, line: int) -> None:
        if name in self.seen_shader_names:
            return
        self.seen_shader_names.add(name)
        self.defined_shaders.append({"name": name, "stage": stage, "line": line})
        self.public_decls.append({"kind": "function", "name": name, "sig": f"{stage} {name}", "access": "public", "enclosingNonPublic": False, "line": line})

    def _add_include(self, raw: str, angled: bool, is_objc: bool, line: int, resolved_abs: str = "") -> None:
        key = (raw, line)
        if key in self.seen_includes:
            return
        self.seen_includes.add(key)
        entry: dict[str, Any] = {"raw": raw, "angled": angled, "isObjcImport": is_objc, "line": line}
        if resolved_abs:
            entry["resolvedAbs"] = resolved_abs
        self.includes.append(entry)
        self.imports.append({
            "module": raw, "topModule": raw.split("/")[0] if "/" in raw else raw,
            "asname": "", "names": [], "aliases": [], "level": 0, "typeOnly": False, "local": False, "line": line,
        })

    def _check_hardcoded_path(self, val: str, line: int) -> None:
        if self.is_test:
            return
        m = PERSONAL_PATH_RE.search(val)
        if m:
            sample = m.group(0)[:80]
            if (line, sample) not in self.seen_paths:
                self.seen_paths.add((line, sample))
                self.hardcoded_paths.append({"line": line, "sample": sample})

    def _add_constant(self, name: str, raw_val: str, line: int, is_str: bool, is_pub: bool, already_decoded: bool = False) -> None:
        val = raw_val if (is_str and already_decoded) else (decode_c_string_literal(raw_val) if is_str else raw_val.strip())
        if is_str:
            self.const_strings[name] = val
            self._check_hardcoded_path(val, line)
        if not CONST_NAME_RE.match(name):
            return
        norm = normalize_const_val(val, is_str)
        vh = hashlib.sha1(norm.encode("utf-8")).hexdigest()[:12]  # noqa: S324
        if is_pub:
            self.public_consts.append({"name": name, "value": val[:120], "valueHash": vh, "line": line})
        if is_str and len(val) >= 16 and re.search(r"[A-Za-z]", val) and re.search(r"\d", val):
            self.high_entropy_consts.append({"name": name, "value": val[:120], "valueKey": vh, "line": line})

    def run(self) -> dict[str, Any]:
        root = self.api.lib.clang_getTranslationUnitCursor(self.tu)
        parse_err = _collect_parse_error(self.api, self.tu, self.main_abs)
        top_children = self.api.main_file_children(root, self.main_abs)

        for ch in top_children:
            if ch.kind == CK_INCLUSION_DIRECTIVE:
                self._handle_inclusion(ch)
            elif ch.kind == CK_MACRO_DEFINITION:
                self._handle_macro_def(ch)
            elif ch.kind == CK_MODULE_IMPORT:
                sp = self.api.cursor_spelling(ch)
                if sp:
                    sl, _ = self.api.cursor_range_lines(ch)
                    self.imports.append({"module": sp, "topModule": sp.split(".")[0], "asname": "", "names": [], "aliases": [], "level": 0, "typeOnly": False, "line": sl})

        for inc in self.raw_includes:
            self._add_include(inc["raw"], inc["angled"], inc["isObjcImport"], inc["line"])
        for mi in self.module_imports:
            mname = mi["name"]
            self.imports.append({"module": mname, "topModule": mname.lstrip(":").split(".")[0].split(":")[0], "asname": "", "names": [], "aliases": [], "level": 0, "typeOnly": False, "line": mi["line"]})

        self._prescan_const_strings(top_children)
        for ch in top_children:
            self.visit_decl(ch, in_anon_ns=False, in_extern_c=False, in_record=False)

        loc = max(1, len(self.src.splitlines())) if self.src else 0
        return {
            "parseError": parse_err, "loc": loc,
            "explicitModule": self.module_exports[0] if self.module_exports else None,
            "capabilities": self.caps, "coupled": self.coupled, "imports": self.imports,
            "includes": self.includes, "moduleExports": self.module_exports, "moduleImports": self.module_imports,
            "types": self.types, "typeStoredProps": self.stored_props, "publicDecls": self.public_decls,
            "functions": self.functions, "publicConstants": self.public_consts,
            "highEntropyConstants": self.high_entropy_consts, "silentExcepts": self.silent_excepts,
            "inlineImports": self.inline_imports, "hardcodedUserPaths": self.hardcoded_paths,
            "unclosedResources": self.unclosed_resources, "missingCtxManagers": self.missing_ctx,
            "doors": self.doors, "localStates": self.local_states, "rawCalls": self.raw_calls,
            "shaderRefs": self.shader_refs, "directShaderLoaders": self.direct_loaders,
            "dynamicShaderCalls": self.dynamic_shaders, "fileStringLiterals": self.file_string_lits,
            "definedShaders": self.defined_shaders, "stateRefs": self.state_refs,
            "externStates": sorted(self.extern_states), "declaredSymbols": sorted(self.declared_symbols),
            "definedSymbols": sorted(self.defined_symbols), "fnQualNames": self.fn_qual_names, "fnUsrs": self.fn_usrs,
            "fnSigs": self.fn_sigs, "fnMemberRefs": self.fn_member_refs, "fnTypeRefs": self.fn_type_refs,
            "serializerScopes": sorted(set(self.serializer_scopes)),
        }

    def _handle_inclusion(self, cur: CXCursor) -> None:
        raw = self.api.cursor_spelling(cur)
        sl, _ = self.api.cursor_range_lines(cur)
        if not raw:
            return
        inc_file = self.api.lib.clang_getIncludedFile(cur)
        resolved = self.api.cx_str(self.api.lib.clang_getFileName(inc_file)) if inc_file else ""
        toks = [tx for k, tx, *_ in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(cur)) if k != TOK_COMMENT]
        self._add_include(raw, "<" in toks, "import" in toks[:2], sl, resolved)

    def _handle_macro_def(self, cur: CXCursor) -> None:
        name = self.api.cursor_spelling(cur)
        if not name:
            return
        toks = [t for t in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(cur)) if t[0] != TOK_COMMENT]
        if len(toks) < 2 or (toks[1][1] == "(" and toks[1][4] == toks[0][5]):
            return
        sl, _ = self.api.cursor_range_lines(cur)
        rhs_toks = toks[1:]
        is_pub = (not self.is_metal) or is_header_rel(self.rel_path)
        if rhs_toks and all(t[0] == TOK_LITERAL and is_string_literal_token(t[1]) for t in rhs_toks):
            self._add_constant(name, "".join(decode_c_string_literal(t[1]) for t in rhs_toks), sl, True, is_pub, already_decoded=True)
        else:
            rhs = " ".join(t[1] for t in rhs_toks).strip()
            if NUM_VAL_RE.match(rhs):
                self._add_constant(name, rhs, sl, False, is_pub)

    def _prescan_const_strings(self, nodes: list[CXCursor]) -> None:
        for ch in nodes:
            if not self.api.is_in_main_file(ch, self.main_abs):
                continue
            if ch.kind in (CK_NAMESPACE, CK_LINKAGE_SPEC):
                self._prescan_const_strings(self.api.children(ch))
            elif ch.kind == CK_VAR_DECL:
                nm = self.api.cursor_spelling(ch)
                if not nm:
                    continue
                for sub in self.api.children(ch):
                    for k, tx, *_ in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(sub)):
                        if k == TOK_LITERAL and is_string_literal_token(tx):
                            self.const_strings[nm] = decode_c_string_literal(tx)
                            break

    def visit_decl(self, cur: CXCursor, in_anon_ns: bool, in_extern_c: bool, in_record: bool) -> None:
        k = cur.kind
        if k == CK_NAMESPACE:
            child_anon = in_anon_ns or (not self.api.cursor_spelling(cur))
            for ch in self.api.children(cur):
                if self.api.is_in_main_file(ch, self.main_abs):
                    self.visit_decl(ch, child_anon, in_extern_c, False)
            return
        if k == CK_LINKAGE_SPEC:
            toks = [tx for tk, tx, *_ in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(cur)) if tk != TOK_COMMENT]
            is_c = len(toks) >= 2 and toks[0] == "extern" and '"C"' in toks[1]
            for ch in self.api.children(cur):
                if self.api.is_in_main_file(ch, self.main_abs):
                    self.visit_decl(ch, in_anon_ns, in_extern_c or is_c, in_record)
            return
        if k in (CK_STRUCT_DECL, CK_CLASS_DECL, CK_UNION_DECL, CK_CLASS_TEMPLATE, CK_CLASS_TEMPLATE_PARTIAL):
            extract_record(self, cur, in_anon_ns, in_record)
        elif k == CK_ENUM_DECL:
            extract_enum_or_concept(self, cur, "enum", in_anon_ns, in_record)
        elif k == CK_CONCEPT_DECL:
            extract_enum_or_concept(self, cur, "concept", in_anon_ns, False)
        elif k in (CK_TYPE_ALIAS_DECL, CK_TYPE_ALIAS_TEMPLATE, CK_TYPEDEF_DECL):
            simple = self.api.cursor_spelling(cur)
            if simple and not simple.startswith("_") and not in_anon_ns and not in_record:
                owner_q, qn = qualified_parent_chain(self.api, cur)
                full = f"{owner_q}::{simple}" if owner_q else qn
                sl, _ = self.api.cursor_range_lines(cur)
                self.public_decls.append({"kind": "typealias", "name": full, "sig": f"using {full}", "access": "public", "enclosingNonPublic": False, "line": sl})
        elif k in (CK_OBJC_INTERFACE_DECL, CK_OBJC_PROTOCOL_DECL, CK_OBJC_CATEGORY_DECL):
            extract_objc_interface(self, cur)
        elif k in (CK_OBJC_IMPL_DECL, CK_OBJC_CATEGORY_IMPL_DECL):
            extract_objc_impl(self, cur)
        elif k in (CK_FUNCTION_DECL, CK_CXX_METHOD, CK_CXX_CONSTRUCTOR, CK_CXX_DESTRUCTOR, CK_CXX_CONVERSION, CK_FUNCTION_TEMPLATE):
            self.handle_function(cur, in_anon_ns, in_extern_c, None)
        elif k == CK_VAR_DECL:
            self.handle_var_decl(cur, in_anon_ns, owner_type=None)

    def _merge_scope_refs(self, store: dict[str, list[str]], scope: str, items: list[str] | set[str]) -> None:
        if not items:
            return
        prev = store.get(scope)
        store[scope] = sorted(set(prev) | set(items)) if prev else sorted(set(items))

    def _collect_var_init_refs(self, cur: CXCursor) -> None:
        """Record function/method pointers and field reads inside namespace/file/static variable initializers."""
        mrefs: set[str] = set()

        def walk(node: CXCursor) -> None:
            k = node.kind
            if k in (CK_STRUCT_DECL, CK_CLASS_DECL, CK_UNION_DECL):
                return
            if k in (CK_DECL_REF_EXPR, CK_OVERLOADED_DECL_REF):
                ref = self.api.lib.clang_getCursorReferenced(node)
                if ref.kind in (CK_FUNCTION_DECL, CK_CXX_METHOD, CK_FUNCTION_TEMPLATE) and not self.api.is_in_system_header(ref):
                    sl, _ = self.api.cursor_range_lines(node)
                    t_owner, t_name = qualified_parent_chain(self.api, ref)
                    leaf = self.api.cursor_spelling(ref)
                    self.raw_calls.append({
                        "fromFn": "<module>", "fromOwner": None, "callKind": "member" if t_owner else "free",
                        "callee": t_name or leaf, "leaf": leaf, "receiver": "", "receiverType": "",
                        "targetUsr": self.api.scoped_usr(ref), "targetFile": "", "targetOwner": t_owner, "targetName": t_name,
                        "inSystemHeader": False, "argCount": 0, "line": sl, "inLoop": False, "isAsync": False, "effects": [], "isRef": True,
                    })
                    if t_owner and leaf:
                        mrefs.add(leaf)
            elif k == CK_MEMBER_REF_EXPR:
                mn = member_ref_name(self.api, self.tu, node)
                if mn:
                    mrefs.add(mn)
            for ch in self.api.children(node):
                walk(ch)

        for ch in self.api.children(cur):
            walk(ch)
        self._merge_scope_refs(self.fn_member_refs, "<module>", mrefs)

    def handle_var_decl(self, cur: CXCursor, in_anon_ns: bool, owner_type: str | None) -> None:
        name = self.api.cursor_spelling(cur)
        if not name:
            return
        sl, _ = self.api.cursor_range_lines(cur)
        sc = int(self.api.lib.clang_Cursor_getStorageClass(cur))
        ty = self.api.lib.clang_getCursorType(cur)
        ty_str = format_clang_type(self.api, self.tu, cur)
        toks = [tx for k, tx, *_ in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(cur)) if k != TOK_COMMENT]
        is_const = bool(self.api.lib.clang_isConstQualifiedType(ty)) or "constexpr" in toks[:6] or "consteval" in toks[:6]

        if sc == SC_EXTERN and not self.api.lib.clang_isCursorDefinition(cur):
            if not is_const:
                self.extern_states.add(name)
            return
        self._collect_var_init_refs(cur)
        # Scan all file-scope variable initializers (const char*, std::string, concatenated literals) for personal paths.
        if not self.is_test:
            str_run: list[str] = []
            run_line = sl
            for tk, tx, tln, *_ in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(cur)):
                if tk == TOK_LITERAL and is_string_literal_token(tx):
                    if not str_run:
                        run_line = tln
                    str_run.append(decode_c_string_literal(tx))
                elif tk != TOK_COMMENT and str_run:
                    self._check_hardcoded_path("".join(str_run), run_line)
                    str_run.clear()
            if str_run:
                self._check_hardcoded_path("".join(str_run), run_line)
        if is_const:
            rhs_toks: list[str] = []
            if "=" in toks:
                rhs_toks = toks[toks.index("=") + 1:]
                if rhs_toks and rhs_toks[-1] == ";":
                    rhs_toks = rhs_toks[:-1]
            elif name in toks:
                after = toks[toks.index(name) + 1:]
                if after and after[-1] == ";":
                    after = after[:-1]
                if len(after) >= 3 and after[0] == "{" and after[-1] == "}":
                    rhs_toks = after[1:-1]
                elif len(after) >= 2 and after[0] == "(":
                    # libclang omits the outer `)` for paren-init VarDecls (`T k(func(1));`); strip trailing `)` only if balanced.
                    rhs_toks = after[1:-1] if (after[-1] == ")" and after.count("(") == after.count(")")) else after[1:]
            if rhs_toks:
                is_pub = not in_anon_ns and ((not self.is_metal) or is_header_rel(self.rel_path))
                if all(is_string_literal_token(t) for t in rhs_toks):
                    self._add_constant(name, "".join(decode_c_string_literal(t) for t in rhs_toks), sl, True, is_pub, already_decoded=True)
                else:
                    self._add_constant(name, " ".join(rhs_toks), sl, False, is_pub)
            return
        if self.is_metal:
            return
        sem_owner, qual_var = qualified_parent_chain(self.api, cur)
        eff_owner = owner_type or sem_owner
        is_def = bool(self.api.lib.clang_isCursorDefinition(cur))
        if not (is_def or eff_owner is None):
            return
        short_name = f"{eff_owner.split('::')[-1]}::{name}" if eff_owner else name
        state_id = f"{self.rel_path}:{short_name}"
        if state_id in self.seen_state_ids:
            # Disambiguate same-file states sharing a leaf across namespaces (`ns1::S::c` vs `ns2::S::c` or `::g` vs `inner::g`).
            full_label = f"{eff_owner}::{name}" if eff_owner else (qual_var or short_name)
            short_name = full_label if f"{self.rel_path}:{full_label}" not in self.seen_state_ids else f"{full_label}@L{sl}"
            state_id = f"{self.rel_path}:{short_name}"
        self.seen_state_ids.add(state_id)
        # Header-defined `static`/anon-ns vars are included into consumer TUs and must stay cross-file readable; only source-TU internal vars are file-private.
        is_internal = (not is_header_rel(self.rel_path)) and (
            in_anon_ns or (eff_owner is None and sc == SC_STATIC) or self.api.is_internal_linkage(cur)
        )
        self.stored_props.append({
            "name": name, "mut": "var", "type": ty_str, "optional": "optional<" in ty_str,
            "ownerType": eff_owner, "ownerLine": sl if eff_owner else None,
            "static": sc == SC_STATIC or eff_owner is not None or "thread_local" in toks[:6],
            "fileScope": eff_owner is None, "inLocalType": False, "untypedDictField": False, "line": sl,
        })
        st_rec: dict[str, Any] = {
            "id": state_id, "name": short_name, "usr": self.api.scoped_usr(cur),
            "file": self.rel_path, "line": sl, "kind": classify_state_kind(name, ty_str),
            "type": ty_str, "readers": [], "writers": [],
        }
        if is_internal:
            st_rec["internal"] = True
        self.local_states.append(st_rec)

    def handle_function(
        self,
        cur: CXCursor,
        in_anon_ns: bool,
        in_extern_c: bool,
        enclosing_owner: str | None,
        explicit_acc: str | None = None,
    ) -> tuple[list[str], list[str]]:
        name = self.api.cursor_spelling(cur)
        if not name:
            return [], []
        sl, el = self.api.cursor_range_lines(cur)
        sem_owner, qual_full = qualified_parent_chain(self.api, cur)
        owner = enclosing_owner or sem_owner
        is_method = owner is not None or cur.kind in (CK_CXX_METHOD, CK_CXX_CONSTRUCTOR, CK_CXX_DESTRUCTOR, CK_CXX_CONVERSION, CK_OBJC_INSTANCE_METHOD_DECL, CK_OBJC_CLASS_METHOD_DECL)
        fn_key_name = f"{owner}.{name}" if owner else qual_full
        usr = self.api.scoped_usr(cur)

        params: list[tuple[str, str]] = []
        bool_false_params: list[dict[str, Any]] = []
        body_cur: CXCursor | None = None
        ctor_inits: list[tuple[str, CXCursor]] = []
        pending_init_mode = "base"
        is_ctor = cur.kind == CK_CXX_CONSTRUCTOR
        for ch in self.api.children(cur):
            if ch.kind == CK_PARM_DECL:
                pname = self.api.cursor_spelling(ch)
                ptype = format_clang_type(self.api, self.tu, ch)
                pidx = len(params)
                params.append((pname, ptype))
                if pname and ptype == "bool":
                    ptoks = [tx for tk, tx, *_ in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(ch)) if tk != TOK_COMMENT]
                    if "=" in ptoks and ptoks[ptoks.index("=") + 1:] == ["false"]:
                        bool_false_params.append({"name": pname, "posIndex": pidx})
            elif ch.kind == CK_COMPOUND_STMT:
                body_cur = ch
            elif is_ctor and body_cur is None:
                if ch.kind == CK_MEMBER_REF:
                    fref = self.api.lib.clang_getCursorReferenced(ch)
                    fty = self.api.cursor_type_str(fref)
                    fcanon = self.api.cursor_canonical_type_str(fref)
                    pending_init_mode = "smart_mem" if any(sp in fty or sp in fcanon for sp in SMART_PTR_TYPES) else "mem"
                elif ch.kind == CK_TYPE_REF:
                    pending_init_mode = "base"
                elif 100 <= ch.kind < 200:
                    ctor_inits.append((pending_init_mode, ch))
                    pending_init_mode = "base"

        ret_ty = "" if cur.kind in (CK_CXX_CONSTRUCTOR, CK_CXX_DESTRUCTOR) else re.sub(r"\s+([*&]+)", r"\1", self.api.cursor_result_type_str(cur).strip())
        if not ret_ty and cur.kind not in (CK_CXX_CONSTRUCTOR, CK_CXX_DESTRUCTOR):
            ret_ty = "void"
        sig_params = ", ".join(f"{pt} {pn}".strip() if pn else pt for pn, pt in params)
        sig = f"({sig_params}) -> {ret_ty}" if ret_ty else f"({sig_params})"

        sc = int(self.api.lib.clang_Cursor_getStorageClass(cur))
        if explicit_acc is not None:
            acc = explicit_acc
        elif is_method and cur.kind in (CK_CXX_METHOD, CK_CXX_CONSTRUCTOR, CK_CXX_DESTRUCTOR, CK_CXX_CONVERSION, CK_FUNCTION_TEMPLATE):
            acc = access_from_cx(
                int(self.api.lib.clang_getCXXAccessSpecifier(cur)),
                "private" if in_anon_ns else "public",
            )
        else:
            acc = "private" if (in_anon_ns or (not is_method and sc == SC_STATIC)) else "public"
        owner_public = not in_anon_ns
        if is_method and owner_public:
            sem_parent = self.api.lib.clang_getCursorSemanticParent(cur)
            if record_is_non_public(self.api, sem_parent, False):
                owner_public = False
        stage = _metal_stage_from_cursor(self.api, cur) if self.is_metal else None
        if stage:
            self._register_shader(name, stage, sl)
        if acc == "public" and owner_public:
            self.public_decls.append({"kind": "method" if is_method else "function", "name": fn_key_name, "sig": sig, "access": "public", "enclosingNonPublic": False, "line": sl})
        if not is_method and acc == "public" and bool_false_params and fn_key_name not in self.fn_sigs:
            self.fn_sigs[fn_key_name] = {"line": sl, "kwNames": [], "hasVarKw": False, "fixedReturnTupleLen": None, "boolDefaultFalseParams": bool_false_params}
            if fn_key_name != name and name not in self.fn_sigs:
                self.fn_sigs[name] = self.fn_sigs[fn_key_name]
        if body_cur is None:
            self.declared_symbols.add(fn_key_name)
            if is_method or fn_key_name == name:
                self.declared_symbols.add(name)
            return [], []

        self.defined_symbols.add(fn_key_name)
        if is_method or fn_key_name == name:
            self.defined_symbols.add(name)
        if not owner and qual_full != name:
            self.fn_qual_names[f"{name}@{sl}"] = qual_full
        if usr:
            self.fn_usrs[usr] = fn_key_name
        if not self.is_test and not is_method and (name == "main" or in_extern_c):
            dkind = "cli" if name == "main" else "api"
            self.doors.append({"id": f"{dkind}:{self.rel_path}:{name}", "kind": dkind, "file": self.rel_path, "symbol": name, "line": sl, "endLine": el, "routeOrCommand": name})

        body = analyze_function_body(
            self.api, self.tu, body_cur, fn_key_name, owner, params,
            self.is_test, self.is_metal, self.swallow_spans, self.const_strings, self.dead_lines, self.raw_includes,
            ctor_inits=ctor_inits or None,
        )
        self.raw_calls.extend(body["rawCalls"])
        self.shader_refs.extend(body["shaderRefs"])
        self.direct_loaders.extend(body["directShaderLoaders"])
        self.dynamic_shaders.extend(body["dynamicShaderCalls"])
        self.state_refs.extend(body["stateRefs"])
        self.silent_excepts.extend(body["silentExcepts"])
        self.inline_imports.extend(body["inlineImports"])
        self.hardcoded_paths.extend(body["hardcodedUserPaths"])
        self.unclosed_resources.extend(body["unclosedResources"])
        self._merge_scope_refs(self.fn_member_refs, fn_key_name, body["memberRefs"])
        self._merge_scope_refs(self.fn_type_refs, fn_key_name, body["typeRefs"])
        if body["isSerializer"]:
            self.serializer_scopes.append(fn_key_name)

        for ls in body["localStatics"]:
            scoped = f"{fn_key_name}::{ls['name']}"
            self.stored_props.append({"name": ls["name"], "mut": "var", "type": ls["type"], "optional": "optional<" in ls["type"], "ownerType": None, "ownerLine": None, "static": True, "fileScope": True, "inLocalType": False, "untypedDictField": False, "line": ls["line"]})
            self.local_states.append({"id": f"{self.rel_path}:{scoped}", "name": scoped, "usr": ls["usr"], "internal": True, "file": self.rel_path, "line": ls["line"], "kind": classify_state_kind(ls["name"], ls["type"]), "type": ls["type"], "readers": [], "writers": []})
            self.state_refs.append({"fn": fn_key_name, "name": scoped, "usr": ls["usr"], "line": ls["line"], "mode": "write"})

        fn_kind = "constructor" if cur.kind == CK_CXX_CONSTRUCTOR else ("destructor" if cur.kind == CK_CXX_DESTRUCTOR else ("method" if is_method else "function"))
        is_virtual = cur.kind == CK_CXX_METHOD and bool(self.api.lib.clang_CXXMethod_isVirtual(cur))
        fn_rec: dict[str, Any] = {
            "name": name, "owner": owner, "ownerPublic": owner_public, "topLevel": not is_method, "access": acc, "kind": fn_kind,
            "sig": sig, "paramTypes": [pt for _, pt in params], "returnType": ret_ty,
            "doc": clean_doc(self.api.cx_str(self.api.lib.clang_Cursor_getRawCommentText(cur))),
            "line": sl, "endLine": el, "loc": max(1, el - sl + 1), "effectiveLoc": body["bodyLoc"],
            "bodyLoc": body["bodyLoc"], "bodyStmts": body["bodyStmts"], "paramCount": len(params),
            "maxNesting": body["maxNesting"], "gpuJit": bool(stage) or self.is_metal, "untypedDictSlots": [],
            "tokenShingles": body["tokenShingles"], "calls": body["calls"], "effects": body["effects"],
        }
        if body["exactBodyHash"]:
            fn_rec["exactBodyHash"] = body["exactBodyHash"]
        if in_extern_c or is_virtual:
            fn_rec["hasCustomDecorator"] = True
        self.functions.append(fn_rec)
        return body["acquiredResources"], body["closerNames"]
