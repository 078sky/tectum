"""libclang AST type, struct/class/union, enum, concept, and Objective-C interface/implementation extractors."""

from __future__ import annotations

import ctypes
import re
from typing import Any

from _clang_ffi import (
    ACCESS_PRIVATE,
    ACCESS_PROTECTED,
    ACCESS_PUBLIC,
    CK_CLASS_DECL,
    CK_CLASS_TEMPLATE,
    CK_CLASS_TEMPLATE_PARTIAL,
    CK_CXX_ACCESS_SPEC,
    CK_CXX_BASE_SPECIFIER,
    CK_CXX_CONSTRUCTOR,
    CK_CXX_CONVERSION,
    CK_CXX_DESTRUCTOR,
    CK_CXX_METHOD,
    CK_ENUM_DECL,
    CK_FIELD_DECL,
    CK_FUNCTION_TEMPLATE,
    CK_OBJC_CLASS_METHOD_DECL,
    CK_OBJC_INSTANCE_METHOD_DECL,
    CK_OBJC_PROPERTY_DECL,
    CK_OBJC_PROTOCOL_DECL,
    CK_OBJC_PROTOCOL_REF,
    CK_OBJC_SUPERCLASS_REF,
    CK_STRUCT_DECL,
    CK_TYPE_ALIAS_DECL,
    CK_TYPEDEF_DECL,
    CK_UNION_DECL,
    CK_VAR_DECL,
    TOK_COMMENT,
    TOK_LITERAL,
    CXCursor,
    LibClangAPI,
)
from _clang_hygiene import RESOURCE_SPECS, qualified_parent_chain
from _clang_strip import decode_c_string_literal, is_string_literal_token

CLEANUP_METHOD_NAMES = frozenset({"dealloc", "close", "dispose", "destroy", "shutdown", "release", "cleanup", "endEncoding", "invalidate"})
CLOSERS_BY_LABEL: dict[str, set[str]] = {}
for _op, (_lbl, _cls) in RESOURCE_SPECS.items():
    CLOSERS_BY_LABEL.setdefault(_lbl, set()).update(_cls)
INT_KW_SET = frozenset({"int", "signed", "unsigned", "short", "long", "char", "int32_t", "uint32_t", "int64_t", "uint64_t", "size_t", "NSInteger", "NSUInteger"})


def clean_doc(raw: str) -> str:
    if not raw:
        return ""
    for line in raw.splitlines():
        s = line.strip().lstrip("/*").rstrip("*/").strip()
        if s:
            return s[:160]
    return ""


def access_from_cx(code: int, default: str = "public") -> str:
    if code == ACCESS_PUBLIC:
        return "public"
    if code == ACCESS_PROTECTED:
        return "internal"
    if code == ACCESS_PRIVATE:
        return "private"
    return default


def format_clang_type(api: LibClangAPI, tu: ctypes.c_void_p, cur: CXCursor) -> str:
    """Format a cursor's Clang type cleanly, normalizing pointer/ref spacing and recovering undeclared types from tokens."""
    ty_str = api.cursor_type_str(cur).strip()
    if ty_str in ("id", "int") or ty_str.startswith("id "):
        protos = [api.cursor_spelling(c) for c in api.children(cur) if c.kind == CK_OBJC_PROTOCOL_REF]
        if protos:
            return f"id<{', '.join(protos)}>"
    # If Clang error-recovered an undeclared type (e.g. missing header in standalone snippet) to `int` or `int *`, recover spelling from Clang's own tokens.
    if ty_str in ("int", "int *", "const int", "const int *"):
        nm = api.cursor_spelling(cur)
        toks = [tx for k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(cur)) if k != TOK_COMMENT]
        prefix = toks[:toks.index(nm)] if nm and nm in toks else toks
        if prefix and not any(t in INT_KW_SET for t in prefix):
            ty_str = " ".join(prefix).replace(" :: ", "::").replace(" < ", "<").replace(" >", ">")
    ty_str = re.sub(r"\s+([*&]+)", r"\1", ty_str)
    ty_str = re.sub(r"\s*::\s*", "::", ty_str)
    return ty_str


def _is_method_deleted(api: LibClangAPI, tu: ctypes.c_void_p, cur: CXCursor) -> bool:
    if api.has_is_deleted and api.lib.clang_CXXMethod_isDeleted(cur):
        return True
    toks = [tx for k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(cur)) if k != TOK_COMMENT]
    return len(toks) >= 2 and toks[-2] == "=" and toks[-1] == "delete"


def record_is_non_public(api: LibClangAPI, cur: CXCursor, in_anon_ns: bool) -> bool:
    """Return True if a C++ record cursor (or any enclosing semantic parent record) is non-public."""
    if in_anon_ns:
        return True
    node = cur
    for _ in range(16):
        if node.kind not in (CK_STRUCT_DECL, CK_CLASS_DECL, CK_UNION_DECL, CK_CLASS_TEMPLATE, CK_CLASS_TEMPLATE_PARTIAL):
            break
        if int(api.lib.clang_getCXXAccessSpecifier(node)) in (ACCESS_PRIVATE, ACCESS_PROTECTED):
            return True
        node = api.lib.clang_getCursorSemanticParent(node)
    return False


def _is_anon_spelling(sp: str) -> bool:
    return not sp or sp.startswith(("(unnamed ", "(anonymous "))


def _flatten_anon_fields(
    api: LibClangAPI,
    tu: ctypes.c_void_p,
    rec: CXCursor,
    prefix: str,
    owner_name: str,
    owner_line: int,
    in_record: bool,
    out_props: list[dict[str, Any]],
) -> int:
    """Flatten inline anonymous struct/union leaf fields (with Clang-evaluated array bounds) directly onto owner_name."""
    added = 0
    anon_map: dict[int, CXCursor] = {}
    consumed: set[int] = set()
    for ch in api.children(rec):
        if ch.kind in (CK_STRUCT_DECL, CK_UNION_DECL) and _is_anon_spelling(api.cursor_spelling(ch)):
            anon_map[ch.data[0]] = ch
        elif ch.kind == CK_FIELD_DECL:
            fname = api.cursor_spelling(ch)
            if not fname:
                continue
            fsl, _ = api.cursor_range_lines(ch)
            ftype = format_clang_type(api, tu, ch)
            full_fname = f"{prefix}.{fname}" if prefix else fname
            if "(unnamed " in ftype or "(anonymous " in ftype:
                sub = next((c for c in api.children(ch) if c.kind in (CK_STRUCT_DECL, CK_UNION_DECL)), None)
                if sub is None and anon_map:
                    sub = list(anon_map.values())[-1]
                if sub is not None:
                    consumed.add(sub.data[0])
                    added += _flatten_anon_fields(api, tu, sub, full_fname, owner_name, owner_line, in_record, out_props)
                    continue
            is_const = bool(api.lib.clang_isConstQualifiedType(api.lib.clang_getCursorType(ch)))
            out_props.append({
                "name": full_fname, "mut": "const" if is_const else "var", "type": ftype,
                "optional": "optional<" in ftype, "ownerType": owner_name, "ownerLine": owner_line,
                "static": False, "fileScope": False, "inLocalType": in_record, "untypedDictField": False, "line": fsl,
            })
            added += 1
    for key, anon_sub in anon_map.items():
        if key not in consumed:
            added += _flatten_anon_fields(api, tu, anon_sub, prefix, owner_name, owner_line, in_record, out_props)
    return added


def extract_record(collector: Any, cur: CXCursor, in_anon_ns: bool, in_record: bool) -> None:
    api = collector.api
    if not api.lib.clang_isCursorDefinition(cur):
        return
    simple = api.cursor_spelling(cur)
    if _is_anon_spelling(simple):
        return
    owner_q, qname_dot = qualified_parent_chain(api, cur)
    full_name = f"{owner_q}::{simple}" if owner_q else qname_dot
    sl, el = api.cursor_range_lines(cur)
    tkey = f"{full_name}@{sl}"
    if tkey in collector.seen_type_keys:
        return
    collector.seen_type_keys.add(tkey)

    rec_kind = "class" if cur.kind in (CK_CLASS_DECL, CK_CLASS_TEMPLATE, CK_CLASS_TEMPLATE_PARTIAL) else ("union" if cur.kind == CK_UNION_DECL else "struct")
    cur_acc = "private" if rec_kind == "class" else "public"
    bases: list[str] = []
    method_names: list[str] = []
    non_static_fields = 0
    all_const_fields = True
    has_cleanup = False
    acquired_res: list[str] = []
    class_closers: set[str] = set()
    anon_records: dict[int, CXCursor] = {}
    consumed_anons: set[int] = set()

    for ch in api.children(cur):
        ck = ch.kind
        if ck == CK_CXX_ACCESS_SPEC:
            cur_acc = access_from_cx(int(api.lib.clang_getCXXAccessSpecifier(ch)), cur_acc)
        elif ck == CK_CXX_BASE_SPECIFIER:
            bclean = re.sub(r"^(?:class|struct|union|public|private|protected|virtual)\s+", "", api.cursor_spelling(ch)).strip()
            if bclean:
                bases.append(bclean)
        elif ck in (CK_STRUCT_DECL, CK_UNION_DECL) and _is_anon_spelling(api.cursor_spelling(ch)):
            anon_records[ch.data[0]] = ch
        elif ck in (CK_STRUCT_DECL, CK_CLASS_DECL, CK_UNION_DECL, CK_CLASS_TEMPLATE, CK_ENUM_DECL, CK_TYPE_ALIAS_DECL, CK_TYPEDEF_DECL):
            collector.visit_decl(ch, in_anon_ns, False, True)
        elif ck == CK_FIELD_DECL:
            fname = api.cursor_spelling(ch)
            if not fname:
                continue
            fsl, _ = api.cursor_range_lines(ch)
            if not collector.is_test:
                str_run: list[str] = []
                run_line = fsl
                for tk, tx, tln, *_ in api.tokenize_range(collector.tu, api.lib.clang_getCursorExtent(ch)):
                    if tk == TOK_LITERAL and is_string_literal_token(tx):
                        if not str_run:
                            run_line = tln
                        str_run.append(decode_c_string_literal(tx))
                    elif tk != TOK_COMMENT and str_run:
                        collector._check_hardcoded_path("".join(str_run), run_line)
                        str_run.clear()
                if str_run:
                    collector._check_hardcoded_path("".join(str_run), run_line)
            ftype = format_clang_type(api, collector.tu, ch)
            if "(unnamed " in ftype or "(anonymous " in ftype:
                sub = next((c for c in api.children(ch) if c.kind in (CK_STRUCT_DECL, CK_UNION_DECL)), None)
                if sub is None and anon_records:
                    sub = list(anon_records.values())[-1]
                if sub is not None:
                    consumed_anons.add(sub.data[0])
                    added = _flatten_anon_fields(api, collector.tu, sub, fname, full_name, sl, in_record, collector.stored_props)
                    non_static_fields += added
                    all_const_fields = False
                    continue
            is_const = bool(api.lib.clang_isConstQualifiedType(api.lib.clang_getCursorType(ch)))
            non_static_fields += 1
            if not is_const:
                all_const_fields = False
            collector.stored_props.append({
                "name": fname, "mut": "const" if is_const else "var", "type": ftype,
                "optional": "optional<" in ftype or "nullable" in ftype,
                "ownerType": full_name, "ownerLine": sl, "static": False, "fileScope": False,
                "inLocalType": in_record, "untypedDictField": False, "line": fsl,
            })
        elif ck == CK_VAR_DECL:
            collector.handle_var_decl(ch, in_anon_ns, owner_type=full_name)
        elif ck in (CK_CXX_METHOD, CK_CXX_CONSTRUCTOR, CK_CXX_DESTRUCTOR, CK_CXX_CONVERSION, CK_FUNCTION_TEMPLATE):
            mname = api.cursor_spelling(ch)
            if ck == CK_CXX_DESTRUCTOR or mname in CLEANUP_METHOD_NAMES:
                has_cleanup = True
            elif ck in (CK_CXX_METHOD, CK_FUNCTION_TEMPLATE) and not _is_method_deleted(api, collector.tu, ch):
                if mname and mname not in method_names:
                    method_names.append(mname)
            acq, closers = collector.handle_function(ch, in_anon_ns, False, full_name, access_from_cx(int(api.lib.clang_getCXXAccessSpecifier(ch)), cur_acc))
            class_closers.update(closers)
            for r in acq:
                if r not in acquired_res:
                    acquired_res.append(r)

    # Flatten unnamed inline anonymous struct/union members (C11/C++ `union { int a; float b; };`).
    for key, anon_sub in anon_records.items():
        if key not in consumed_anons:
            added = _flatten_anon_fields(api, collector.tu, anon_sub, "", full_name, sl, in_record, collector.stored_props)
            non_static_fields += added
            if added > 0:
                all_const_fields = False

    unmanaged = [r for r in acquired_res if not (CLOSERS_BY_LABEL.get(r, set()) & class_closers)]
    if unmanaged and not has_cleanup:
        collector.missing_ctx.append({"line": sl, "className": full_name, "resources": unmanaged})

    is_data = non_static_fields > 0 and (rec_kind == "struct" or not method_names)
    acc = "private" if record_is_non_public(api, cur, in_anon_ns) else "public"
    template_usr = ""
    if cur.kind == CK_CLASS_TEMPLATE:
        template_usr = api.cursor_usr(cur)
    elif hasattr(api.lib, "clang_getSpecializedCursorTemplate") and hasattr(api.lib, "clang_Cursor_isNull"):
        spec_tmpl = api.lib.clang_getSpecializedCursorTemplate(cur)
        if not api.lib.clang_Cursor_isNull(spec_tmpl):
            template_usr = api.cursor_usr(spec_tmpl)
    type_fact: dict[str, Any] = {
        "name": full_name, "simpleName": simple, "kind": rec_kind, "access": acc,
        "bases": bases, "isDataModel": is_data, "isFrozenModel": is_data and all_const_fields,
        "local": False, "topLevel": not in_record and owner_q is None,
        "doc": clean_doc(api.cx_str(api.lib.clang_Cursor_getRawCommentText(cur))),
        "line": sl, "endLine": el, "methodNames": method_names,
    }
    if template_usr:
        type_fact["templateUsr"] = template_usr
    collector.types.append(type_fact)
    if acc == "public":
        collector.public_decls.append({"kind": rec_kind, "name": full_name, "sig": f"{rec_kind} {full_name}", "access": "public", "enclosingNonPublic": False, "line": sl})
    collector.declared_symbols.add(full_name)
    collector.declared_symbols.add(simple)


def extract_enum_or_concept(collector: Any, cur: CXCursor, kind_label: str, in_anon_ns: bool, in_record: bool) -> None:
    api = collector.api
    if kind_label == "enum" and not api.lib.clang_isCursorDefinition(cur):
        return
    simple = api.cursor_spelling(cur)
    if _is_anon_spelling(simple):
        return
    owner_q, qname_dot = qualified_parent_chain(api, cur)
    full_name = f"{owner_q}::{simple}" if owner_q else qname_dot
    sl, el = api.cursor_range_lines(cur)
    acc = "private" if in_anon_ns else "public"
    collector.types.append({
        "name": full_name, "simpleName": simple, "kind": kind_label, "access": acc,
        "bases": [], "isDataModel": False, "isFrozenModel": False, "local": False,
        "topLevel": not in_record and owner_q is None,
        "doc": clean_doc(api.cx_str(api.lib.clang_Cursor_getRawCommentText(cur))),
        "line": sl, "endLine": el, "methodNames": [],
    })
    if acc == "public" and kind_label == "enum":
        collector.public_decls.append({"kind": "enum", "name": full_name, "sig": f"enum {full_name}", "access": "public", "enclosingNonPublic": False, "line": sl})


def extract_objc_interface(collector: Any, cur: CXCursor) -> None:
    api = collector.api
    name = api.cursor_spelling(cur)
    if not name:
        return
    sl, el = api.cursor_range_lines(cur)
    kind = "protocol" if cur.kind == CK_OBJC_PROTOCOL_DECL else "interface"
    bases: list[str] = []
    method_names: list[str] = []
    for ch in api.children(cur):
        if ch.kind in (CK_OBJC_SUPERCLASS_REF, CK_OBJC_PROTOCOL_REF):
            b = api.cursor_spelling(ch)
            if b and b not in bases:
                bases.append(b)
        elif ch.kind == CK_OBJC_PROPERTY_DECL:
            pname = api.cursor_spelling(ch)
            psl, _ = api.cursor_range_lines(ch)
            ptype = format_clang_type(api, collector.tu, ch)
            toks = [tx for k, tx, *_ in api.tokenize_range(collector.tu, api.lib.clang_getCursorExtent(ch)) if k != TOK_COMMENT]
            collector.stored_props.append({
                "name": pname, "mut": "let" if "readonly" in toks else "var", "type": ptype,
                "optional": "nullable" in toks, "ownerType": name, "ownerLine": sl,
                "static": False, "fileScope": False, "inLocalType": False, "untypedDictField": False, "line": psl,
            })
        elif ch.kind in (CK_OBJC_INSTANCE_METHOD_DECL, CK_OBJC_CLASS_METHOD_DECL):
            msel = api.cursor_spelling(ch)
            if msel and msel not in method_names:
                method_names.append(msel)
            msl, _ = api.cursor_range_lines(ch)
            collector.public_decls.append({"kind": "method", "name": f"{name}.{msel}", "sig": msel, "access": "public", "enclosingNonPublic": False, "line": msl})
            collector.declared_symbols.add(f"{name}.{msel}")
    collector.types.append({
        "name": name, "simpleName": name, "kind": kind, "access": "public",
        "bases": bases, "isDataModel": False, "isFrozenModel": False, "local": False,
        "topLevel": True, "doc": clean_doc(api.cx_str(api.lib.clang_Cursor_getRawCommentText(cur))),
        "line": sl, "endLine": el, "methodNames": method_names,
    })
    collector.public_decls.append({"kind": kind, "name": name, "sig": f"@{kind} {name}", "access": "public", "enclosingNonPublic": False, "line": sl})
    collector.declared_symbols.add(name)


def extract_objc_impl(collector: Any, cur: CXCursor) -> None:
    api = collector.api
    cls_name = api.cursor_spelling(cur)
    if not cls_name:
        return
    sl, _ = api.cursor_range_lines(cur)
    has_cleanup = False
    acquired: list[str] = []
    class_closers: set[str] = set()
    for ch in api.children(cur):
        if ch.kind in (CK_OBJC_INSTANCE_METHOD_DECL, CK_OBJC_CLASS_METHOD_DECL):
            if api.cursor_spelling(ch) in CLEANUP_METHOD_NAMES:
                has_cleanup = True
            acq, closers = collector.handle_function(ch, False, False, cls_name, "public")
            class_closers.update(closers)
            for r in acq:
                if r not in acquired:
                    acquired.append(r)
    unmanaged = [r for r in acquired if not (CLOSERS_BY_LABEL.get(r, set()) & class_closers)]
    if unmanaged and not has_cleanup:
        collector.missing_ctx.append({"line": sl, "className": cls_name, "resources": unmanaged})
    collector.defined_symbols.add(cls_name)
