"""libclang AST function/method body analyzer: calls, shader dispatch, resources, and state R/W."""

from __future__ import annotations

import ctypes
from typing import Any

from _clang_ffi import (
    CK_ARRAY_SUBSCRIPT_EXPR,
    CK_BINARY_OPERATOR,
    CK_BREAK_STMT,
    CK_CALL_EXPR,
    CK_CLASS_DECL,
    CK_COMPOUND_ASSIGN_OP,
    CK_COMPOUND_STMT,
    CK_CONTINUE_STMT,
    CK_CXX_BASE_SPECIFIER,
    CK_CXX_CATCH_STMT,
    CK_CXX_DEFAULT_ARG_EXPR,
    CK_CXX_FOR_RANGE_STMT,
    CK_CXX_METHOD,
    CK_CXX_THIS_EXPR,
    CK_CXX_TRY_STMT,
    CK_DECL_REF_EXPR,
    CK_DECL_STMT,
    CK_DO_STMT,
    CK_FIELD_DECL,
    CK_FOR_STMT,
    CK_FUNCTION_DECL,
    CK_FUNCTION_TEMPLATE,
    CK_IF_STMT,
    CK_MEMBER_REF_EXPR,
    CK_NAMESPACE,
    CK_NAMESPACE_REF,
    CK_OBJC_AT_CATCH_STMT,
    CK_OBJC_AT_SYNCHRONIZED,
    CK_OBJC_AT_TRY_STMT,
    CK_OBJC_AUTORELEASEPOOL,
    CK_OBJC_FOR_COLLECTION,
    CK_OBJC_MESSAGE_EXPR,
    CK_OBJC_SELF_EXPR,
    CK_OBJC_STRING_LITERAL,
    CK_OVERLOADED_DECL_REF,
    CK_PAREN_EXPR,
    CK_RETURN_STMT,
    CK_STRING_LITERAL,
    CK_STRUCT_DECL,
    CK_SWITCH_STMT,
    CK_TRANSLATION_UNIT,
    CK_UNARY_OPERATOR,
    CK_UNEXPOSED_DECL,
    CK_UNEXPOSED_EXPR,
    CK_UNION_DECL,
    CK_VAR_DECL,
    CK_WHILE_STMT,
    CXTYPE_LVALUEREF,
    CXTYPE_POINTER,
    CXTYPE_RVALUEREF,
    TOK_COMMENT,
    TOK_KEYWORD,
    TOK_LITERAL,
    CXCursor,
    LibClangAPI,
)
from _clang_hygiene import (
    ASYNC_NAMES,
    FSTREAM_RE,
    IFSTREAM_RE,
    MUT_METHODS_FALLBACK,
    MUT_OPERATORS,
    OFSTREAM_RE,
    RESOURCE_SPECS,
    binary_op_token,
    detect_call_effect,
    detect_silent_catch,
    extract_strings_ast,
    find_first_kind,
    find_forwarded_param,
    is_lhs_member_assign,
    member_ref_name,
    objc_selector_from_tokens,
    prescan_body_flows,
    qualified_parent_chain,
    strip_template_arg_tokens,
    unary_op_is_mut,
)
from _clang_strip import (
    PERSONAL_PATH_RE,
    SHADER_IDENT_RE,
    compute_clang_shingles,
    compute_exact_body_hash,
    decode_c_string_literal,
    is_string_literal_token,
)

RMW_ATOMIC_METHODS = frozenset({
    "fetch_add", "fetch_sub", "fetch_or", "fetch_and", "fetch_xor",
    "exchange", "compare_exchange_weak", "compare_exchange_strong",
})
CONTAINER_INDEX_OPERATORS = frozenset({"operator[]"})
PTR_DEREF_OPERATORS = frozenset({"operator*", "operator->"})
SERIALIZER_CALLS = frozenset({
    "memcpy", "memmove", "memcmp", "setBytes", "write", "pwrite", "fwrite",
    "send", "sendto", "to_json", "serialize", "bit_cast",
})

NESTING_KINDS = frozenset({
    CK_IF_STMT, CK_FOR_STMT, CK_CXX_FOR_RANGE_STMT, CK_WHILE_STMT, CK_DO_STMT,
    CK_SWITCH_STMT, CK_CXX_TRY_STMT, CK_CXX_CATCH_STMT, CK_OBJC_AT_TRY_STMT,
    CK_OBJC_AT_CATCH_STMT, CK_OBJC_AT_SYNCHRONIZED, CK_OBJC_AUTORELEASEPOOL,
    CK_OBJC_FOR_COLLECTION,
})
LOOP_KINDS = frozenset({CK_FOR_STMT, CK_CXX_FOR_RANGE_STMT, CK_WHILE_STMT, CK_DO_STMT, CK_OBJC_FOR_COLLECTION})
STMT_COUNT_KINDS = frozenset({
    CK_DECL_STMT, CK_RETURN_STMT, CK_BREAK_STMT, CK_CONTINUE_STMT,
    CK_IF_STMT, CK_FOR_STMT, CK_CXX_FOR_RANGE_STMT, CK_WHILE_STMT, CK_DO_STMT,
    CK_SWITCH_STMT, CK_CXX_TRY_STMT, CK_OBJC_AT_TRY_STMT, CK_OBJC_AT_SYNCHRONIZED,
    CK_OBJC_AUTORELEASEPOOL, CK_OBJC_FOR_COLLECTION,
})


def _extract_call_details(
    api: LibClangAPI,
    tu: ctypes.c_void_p,
    node: CXCursor,
    is_objc: bool,
    fn_name: str,
    owner_type: str | None,
    in_loop: bool,
    const_strings: dict[str, str],
    local_var_strings: dict[str, list[str]],
    param_idx_by_name: dict[str, int],
) -> tuple[dict[str, Any], str, str | None, list[str], list[list[int]]]:
    sl, _ = api.cursor_range_lines(node)
    raw_sel = api.cursor_spelling(node)
    tok_recv = ""
    if is_objc and not raw_sel:
        raw_sel, tok_recv = objc_selector_from_tokens(api, tu, node)
    leaf = raw_sel.split(":")[0] if is_objc else raw_sel
    ref = api.lib.clang_getCursorReferenced(node)
    in_sys = False
    target_usr = target_file = target_name = ""
    target_owner: str | None = None
    if ref.kind != 0:
        in_sys = api.is_in_system_header(ref)
        target_usr = api.scoped_usr(ref)
        target_file, _, _, _ = api.expansion_loc(api.lib.clang_getCursorLocation(ref))
        target_owner, target_name = qualified_parent_chain(api, ref)

    toks = [tx for k, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(node)) if k != TOK_COMMENT]
    is_global = bool(toks and toks[0] == "::")
    call_kind = "objc" if is_objc else "free"
    receiver = tok_recv
    receiver_type = ""
    kids = api.children(node)

    if is_objc and kids:
        recv_cur = kids[0]
        receiver = api.cursor_spelling(recv_cur) or tok_recv or "<expr>"
        receiver_type = api.cursor_type_str(recv_cur)
        callee = f"{receiver}.{raw_sel}" if raw_sel else ""
    else:
        callee = target_name or raw_sel
        if kids:
            fn_expr = kids[0]
            mref = find_first_kind(api, fn_expr, CK_MEMBER_REF_EXPR)
            if mref is not None:
                call_kind = "member"
                leaf = leaf or member_ref_name(api, tu, mref)
                mkids = api.children(mref)
                if mkids:
                    receiver = api.cursor_spelling(mkids[0])
                    receiver_type = api.cursor_type_str(mkids[0])
                if not callee:
                    callee = f"{receiver}.{leaf}" if receiver else leaf
            else:
                dref = find_first_kind(api, fn_expr, CK_DECL_REF_EXPR) or find_first_kind(api, fn_expr, CK_OVERLOADED_DECL_REF)
                if dref is not None:
                    dleaf = api.cursor_spelling(dref)
                    if not leaf:
                        leaf = dleaf
                    ns_refs = [api.cursor_spelling(c) for c in api.children(dref) if c.kind == CK_NAMESPACE_REF]
                    if ns_refs:
                        call_kind = "scoped"
                        if not callee:
                            callee = f"{'::'.join(ns_refs)}::{dleaf}"
                    elif not callee:
                        callee = dleaf
                elif "::" in toks[:4]:
                    call_kind = "scoped"
        if is_global and leaf:
            callee = f"::{leaf}"
        if not leaf and "(" in toks:
            head = strip_template_arg_tokens([t for t in toks[:toks.index("(")] if t not in ("(", ")", "void")])
            if head:
                joined = "".join(head)
                callee = callee or joined
                leaf = head[-1]
                if "::" in joined:
                    call_kind = "scoped"

    nargs = api.lib.clang_Cursor_getNumArguments(node)
    args = [api.lib.clang_Cursor_getArgument(node, i) for i in range(nargs)] if nargs > 0 else (kids[1:] if len(kids) > 1 else [])
    string_args: list[str] = []
    seen_sa: set[str] = set()
    arg_param_map: list[list[int]] = []
    false_pos: list[int] = []
    for ai, acur in enumerate(args):
        for sv in extract_strings_ast(api, tu, acur, const_strings, local_var_strings):
            if sv not in seen_sa:
                seen_sa.add(sv)
                string_args.append(sv)
        pidx = find_forwarded_param(api, acur, param_idx_by_name)
        if pidx != -1:
            arg_param_map.append([ai, pidx])
        atoks = [tx for tk, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(acur)) if tk != TOK_COMMENT]
        if acur.kind == CK_CXX_DEFAULT_ARG_EXPR or find_first_kind(api, acur, CK_CXX_DEFAULT_ARG_EXPR) is not None or atoks == ["false"] or not atoks:
            false_pos.append(ai)

    eff = detect_call_effect(api, tu, leaf, callee, args, is_global)
    raw_call: dict[str, Any] = {
        "fromFn": fn_name, "fromOwner": owner_type, "callKind": call_kind,
        "callee": callee, "leaf": leaf, "receiver": receiver, "receiverType": receiver_type,
        "targetUsr": target_usr, "targetFile": target_file, "targetOwner": target_owner, "targetName": target_name,
        "inSystemHeader": in_sys, "argCount": len(args), "line": sl, "inLoop": in_loop,
        "isAsync": leaf in ASYNC_NAMES, "effects": [eff] if eff else [],
    }
    if string_args:
        raw_call["stringArgs"] = string_args
    if arg_param_map:
        raw_call["argParamMap"] = arg_param_map
    if false_pos:
        raw_call["falsePosIndices"] = false_pos
    return raw_call, leaf, eff, string_args, arg_param_map


class _BodyWalker:
    """AST walker collecting calls, effects, resources, silent catches, and state R/W for one function body."""

    def __init__(
        self,
        api: LibClangAPI,
        tu: ctypes.c_void_p,
        fn_name: str,
        owner_type: str | None,
        is_test: bool,
        swallow_spans: list[tuple[int, int]],
        const_strings: dict[str, str],
        param_idx_by_name: dict[str, int],
        flows: dict[str, Any],
    ) -> None:
        self.api = api
        self.tu = tu
        self.fn_name = fn_name
        self.owner_type = owner_type
        self.is_test = is_test
        self.swallow_spans = swallow_spans
        self.const_strings = const_strings
        self.param_idx_by_name = param_idx_by_name
        self.flows = flows
        self.calls_set: set[str] = set()
        self.raw_calls: list[dict[str, Any]] = []
        self.effects_set: set[str] = set()
        self.shader_refs: list[dict[str, Any]] = []
        self.direct_loaders: list[dict[str, Any]] = []
        self.dynamic_shaders: list[dict[str, Any]] = []
        self.state_refs: list[dict[str, Any]] = []
        self.seen_state: set[str] = set()
        self.silent_excepts: list[dict[str, Any]] = []
        self.hardcoded_paths: list[dict[str, Any]] = []
        self.seen_paths: set[str] = set()
        self.closer_names: set[str] = set()
        self.resource_opens: list[tuple[str, int, str | None, bool, bool]] = []
        self.member_refs: set[str] = set()
        self.type_refs: set[str] = set()
        self.is_serializer = False
        self.max_nesting = 0
        self.body_stmts = 0
        self.is_async = False

    def push_state(self, name: str, usr: str, line: int, mode: str) -> None:
        k = f"{name}:{line}:{mode}"
        if k not in self.seen_state:
            self.seen_state.add(k)
            self.state_refs.append({"fn": self.fn_name, "name": name, "usr": usr, "line": line, "mode": mode})

    def _handle_call(self, node: CXCursor, nest: int, loop: int, in_ret: bool, lhs_mem: bool, assign_var: str | None, write_ctx: str = "read") -> None:
        is_objc = node.kind == CK_OBJC_MESSAGE_EXPR
        in_loop = loop > 0
        rc, leaf, eff, sargs, apmap = _extract_call_details(
            self.api, self.tu, node, is_objc, self.fn_name, self.owner_type, in_loop,
            self.const_strings, self.flows["local_var_strings"], self.param_idx_by_name,
        )
        if leaf in ASYNC_NAMES:
            self.is_async = True
        if rc["callee"]:
            self.calls_set.add(rc["callee"])
        if leaf and (rc["callKind"] == "free" or (self.owner_type and rc.get("targetOwner") == self.owner_type)):
            self.calls_set.add(leaf)
        if leaf:
            self.closer_names.add(leaf)
            if leaf in SERIALIZER_CALLS:
                self.is_serializer = True
                nargs = self.api.lib.clang_Cursor_getNumArguments(node)
                s_args = [self.api.lib.clang_Cursor_getArgument(node, i) for i in range(nargs)] if nargs > 0 else self.api.children(node)[1:]
                for acur in s_args:
                    self._record_serialized_arg_types(acur)
            if rc["callKind"] in ("member", "objc") or (rc["callKind"] == "scoped" and not rc["targetUsr"] and not rc["targetName"]):
                self.member_refs.add(leaf)
                if is_objc and "." in rc["callee"]:
                    self.member_refs.add(rc["callee"].split(".", 1)[1])
        if eff:
            self.effects_set.add(eff)
        self.raw_calls.append(rc)

        if leaf in RESOURCE_SPECS:
            sl, _ = self.api.cursor_range_lines(node)
            if sl not in self.flows["transferred_open_lines"] and not any(s <= sl <= e for s, e in self.flows["smart_wrapped_spans"]):
                self.resource_opens.append((leaf, sl, assign_var, in_ret, lhs_mem))

        if leaf in ("newFunctionWithName", "newFunction"):
            sl, _ = self.api.cursor_range_lines(node)
            if sargs:
                for sh in sargs:
                    self.shader_refs.append({"fromFn": self.fn_name, "shaderFn": sh, "line": sl, "inLoop": in_loop})
            else:
                p0 = next((pi for ai, pi in apmap if ai == 0), -1)
                if p0 != -1:
                    self.direct_loaders.append({"fn": self.fn_name, "paramIdx": p0})
                else:
                    self.dynamic_shaders.append({"fromFn": self.fn_name, "line": sl, "inLoop": in_loop})
        elif leaf in self.flows["local_lambda_loaders"] and sargs:
            sl, _ = self.api.cursor_range_lines(node)
            for sh in sargs:
                self.shader_refs.append({"fromFn": self.fn_name, "shaderFn": sh, "line": sl, "inLoop": in_loop})

        ref_m = self.api.lib.clang_getCursorReferenced(node)
        is_mut_op = leaf in MUT_OPERATORS
        is_rmw = leaf in RMW_ATOMIC_METHODS or is_mut_op
        is_container_idx = leaf in CONTAINER_INDEX_OPERATORS
        is_ptr_deref = leaf in PTR_DEREF_OPERATORS
        if is_container_idx or is_ptr_deref:
            method_mutates = False
        elif ref_m.kind == CK_CXX_METHOD:
            method_mutates = not bool(self.api.lib.clang_CXXMethod_isConst(ref_m))
        else:
            method_mutates = leaf in MUT_METHODS_FALLBACK
        kids = self.api.children(node)
        for idx_k, ch in enumerate(kids):
            if is_ptr_deref:
                # Dereferencing a smart pointer/iterator (`*(h.uptr) = v`, `h.uptr->x = v`) reads the pointer field itself.
                ctx = "read"
            elif idx_k == 0 and is_container_idx:
                ctx = write_ctx
            elif idx_k == 0 and (is_rmw or method_mutates):
                ctx = "rmw" if is_rmw else "assign"
            else:
                ctx = "read"
            self.walk(ch, node, nest, loop, False, False, None, ctx, in_callee=(idx_k == 0 and not is_objc))

    def _record_serialized_arg_types(self, node: CXCursor) -> None:
        raw_t = self.api.cursor_type_str(node).strip()
        if raw_t:
            clean = raw_t.replace("const ", "").replace("volatile ", "").replace("struct ", "").replace("class ", "").rstrip("*& ").split("[")[0].strip()
            if clean and clean not in ("void", "char", "unsigned char", "int", "unsigned int", "size_t", "uint8_t", "int8_t"):
                self.type_refs.add(clean)
                if "::" in clean:
                    self.type_refs.add(clean.split("::")[-1])
        for ch in self.api.children(node):
            self._record_serialized_arg_types(ch)

    def _record_structured_binding_fields(self, cur: CXCursor) -> None:
        """Record all fields (including inherited base-class fields) of a record unpacked by C++17/20 structured bindings."""
        ty = self.api.lib.clang_getCanonicalType(self.api.lib.clang_getCursorType(cur))
        if ty.kind in (CXTYPE_LVALUEREF, CXTYPE_RVALUEREF):
            ty = self.api.lib.clang_getCanonicalType(self.api.lib.clang_getPointeeType(ty))
        visited: set[int] = set()

        def walk_record(decl: CXCursor) -> None:
            if decl.kind not in (CK_STRUCT_DECL, CK_CLASS_DECL) or decl.data[0] in visited:
                return
            visited.add(decl.data[0])
            for fch in self.api.children(decl):
                if fch.kind == CK_FIELD_DECL:
                    fnm = self.api.cursor_spelling(fch)
                    if fnm:
                        self.member_refs.add(fnm)
                elif fch.kind == CK_CXX_BASE_SPECIFIER:
                    bdecl = self.api.lib.clang_getTypeDeclaration(self.api.lib.clang_getCanonicalType(self.api.lib.clang_getCursorType(fch)))
                    walk_record(bdecl)

        walk_record(self.api.lib.clang_getTypeDeclaration(ty))

    def _handle_decl_stmt(self, node: CXCursor, next_nest: int, next_loop: int) -> None:
        dkids = self.api.children(node)
        vdecl = next((c for c in dkids if c.kind == CK_VAR_DECL), None)
        if vdecl is not None:
            has_call = any(
                find_first_kind(self.api, c, CK_CALL_EXPR) is not None or find_first_kind(self.api, c, CK_OBJC_MESSAGE_EXPR) is not None
                for c in self.api.children(vdecl)
            )
            if not has_call:
                vname = self.api.cursor_spelling(vdecl)
                dtoks = [t for t in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(node)) if t[0] != TOK_COMMENT]
                dtexts = [t[1] for t in dtoks]
                dsl, _ = self.api.cursor_range_lines(node)
                if "newFunction" in dtexts or "newFunctionWithName" in dtexts:
                    for tk, tx, *_ in dtoks:
                        if tk == TOK_LITERAL and is_string_literal_token(tx):
                            sv = decode_c_string_literal(tx).strip()
                            if SHADER_IDENT_RE.match(sv):
                                self.shader_refs.append({"fromFn": self.fn_name, "shaderFn": sv, "line": dsl, "inLoop": next_loop > 0})
                for tx in dtexts:
                    if tx in RESOURCE_SPECS and dsl not in self.flows["transferred_open_lines"] and not any(s <= dsl <= e for s, e in self.flows["smart_wrapped_spans"]):
                        self.resource_opens.append((tx, dsl, vname, False, False))
        for ch in dkids:
            self.walk(ch, node, next_nest, next_loop, False, False, None, "read")

    def _handle_decl_ref(self, node: CXCursor, next_loop: int, write_ctx: str, in_callee: bool) -> None:
        ref = self.api.lib.clang_getCursorReferenced(node)
        if ref.kind == CK_VAR_DECL:
            r_usr = self.api.scoped_usr(ref)
            sl, _ = self.api.cursor_range_lines(node)
            modes = ("read", "write") if write_ctx == "rmw" else (("write",) if write_ctx == "assign" else ("read",))
            if r_usr and r_usr in self.flows["local_static_usrs"]:
                for md in modes:
                    self.push_state(f"{self.fn_name}::{self.api.cursor_spelling(ref)}", r_usr, sl, md)
            else:
                sem_p = self.api.lib.clang_getCursorSemanticParent(ref)
                if sem_p.kind in (CK_TRANSLATION_UNIT, CK_NAMESPACE, CK_STRUCT_DECL, CK_CLASS_DECL, CK_UNION_DECL) and not self.api.is_in_system_header(ref):
                    owner_q, _ = qualified_parent_chain(self.api, ref)
                    st_name = f"{owner_q}::{self.api.cursor_spelling(ref)}" if owner_q else self.api.cursor_spelling(ref)
                    for md in modes:
                        self.push_state(st_name, r_usr, sl, md)
        elif not in_callee and ref.kind in (CK_FUNCTION_DECL, CK_CXX_METHOD, CK_FUNCTION_TEMPLATE) and not self.api.is_in_system_header(ref):
            sl, _ = self.api.cursor_range_lines(node)
            t_owner, t_name = qualified_parent_chain(self.api, ref)
            leaf = self.api.cursor_spelling(ref)
            self.raw_calls.append({
                "fromFn": self.fn_name, "fromOwner": self.owner_type, "callKind": "member" if t_owner else "free",
                "callee": t_name or leaf, "leaf": leaf, "receiver": "", "receiverType": "",
                "targetUsr": self.api.scoped_usr(ref), "targetFile": "", "targetOwner": t_owner, "targetName": t_name,
                "inSystemHeader": False, "argCount": 0, "line": sl, "inLoop": next_loop > 0, "isAsync": False, "effects": [], "isRef": True,
            })
            if t_owner and leaf:
                self.member_refs.add(leaf)

    def walk(
        self,
        node: CXCursor,
        parent: CXCursor | None,
        nest: int,
        loop: int,
        in_ret: bool,
        lhs_mem: bool,
        assign_var: str | None,
        write_ctx: str,
        in_callee: bool = False,
    ) -> None:
        k = node.kind
        if k in (CK_STRUCT_DECL, CK_CLASS_DECL, CK_UNION_DECL):
            return
        if k in STMT_COUNT_KINDS or (parent is not None and parent.kind == CK_COMPOUND_STMT and 100 <= k < 200):
            self.body_stmts += 1
        next_nest = nest
        if k in NESTING_KINDS:
            is_elif = k == CK_IF_STMT and parent is not None and parent.kind == CK_IF_STMT and self.api.children(parent)[-1].data[0] == node.data[0]
            if not is_elif:
                next_nest = nest + 1
                if next_nest > self.max_nesting:
                    self.max_nesting = next_nest
        next_loop = loop + (1 if k in LOOP_KINDS else 0)

        if k in (CK_CXX_CATCH_STMT, CK_OBJC_AT_CATCH_STMT):
            sc = detect_silent_catch(self.api, self.tu, node, self.swallow_spans)
            if sc is not None:
                self.silent_excepts.append(sc)
        elif k == CK_UNEXPOSED_DECL:
            csp = self.api.cursor_spelling(node)
            if csp.startswith("[") and csp.endswith("]"):
                self._record_structured_binding_fields(node)
        elif k in (CK_STRING_LITERAL, CK_OBJC_STRING_LITERAL) and not self.is_test:
            sl, _ = self.api.cursor_range_lines(node)
            parts = [
                decode_c_string_literal(tx)
                for tk, tx, *_ in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(node))
                if tk == TOK_LITERAL and is_string_literal_token(tx)
            ]
            if parts:
                m = PERSONAL_PATH_RE.search("".join(parts))
                if m and f"{sl}:{m.group(0)}" not in self.seen_paths:
                    self.seen_paths.add(f"{sl}:{m.group(0)}")
                    self.hardcoded_paths.append({"line": sl, "sample": m.group(0)[:80]})
        elif k == CK_DECL_STMT:
            self._handle_decl_stmt(node, next_nest, next_loop)
            return
        elif k == CK_VAR_DECL:
            vtype = self.api.cursor_type_str(node)
            if IFSTREAM_RE.search(vtype) or FSTREAM_RE.search(vtype):
                self.effects_set.add("fs_read")
            if OFSTREAM_RE.search(vtype) or FSTREAM_RE.search(vtype):
                self.effects_set.add("fs_write")
            vname = self.api.cursor_spelling(node)
            for ch in self.api.children(node):
                self.walk(ch, node, next_nest, next_loop, False, False, vname, "read")
            return
        elif k == CK_RETURN_STMT:
            for ch in self.api.children(node):
                self.walk(ch, node, next_nest, next_loop, True, False, None, "read")
            return
        elif k in (CK_BINARY_OPERATOR, CK_COMPOUND_ASSIGN_OP):
            kids = self.api.children(node)
            if len(kids) >= 2:
                is_comp = k == CK_COMPOUND_ASSIGN_OP
                is_assign = is_comp or bool(binary_op_token(self.api, self.tu, node))
                is_mem = is_assign and is_lhs_member_assign(self.api, kids[0])
                lvar = self.api.cursor_spelling(kids[0]) if (is_assign and kids[0].kind == CK_DECL_REF_EXPR) else None
                lhs_ctx = "rmw" if is_comp else ("assign" if is_assign else "read")
                self.walk(kids[0], node, next_nest, next_loop, False, False, None, lhs_ctx)
                self.walk(kids[1], node, next_nest, next_loop, False, is_mem, lvar, "read")
                return
        elif k == CK_UNARY_OPERATOR:
            mut = unary_op_is_mut(self.api, self.tu, node)
            for ch in self.api.children(node):
                self.walk(ch, node, next_nest, next_loop, False, False, None, "rmw" if mut else "read")
            return
        elif k == CK_ARRAY_SUBSCRIPT_EXPR:
            kids = self.api.children(node)
            if kids:
                base_inner = kids[0]
                while base_inner.kind in (CK_UNEXPOSED_EXPR, CK_PAREN_EXPR):
                    bkids = self.api.children(base_inner)
                    if not bkids:
                        break
                    base_inner = bkids[0]
                base_ty = self.api.lib.clang_getCanonicalType(self.api.lib.clang_getCursorType(base_inner))
                base_ctx = "read" if base_ty.kind == CXTYPE_POINTER else write_ctx
                self.walk(kids[0], node, next_nest, next_loop, False, False, None, base_ctx)
                for ch in kids[1:]:
                    self.walk(ch, node, next_nest, next_loop, False, False, None, "read")
                return
        elif k in (CK_CALL_EXPR, CK_OBJC_MESSAGE_EXPR):
            self._handle_call(node, next_nest, next_loop, in_ret, lhs_mem, assign_var, write_ctx)
            return
        elif k in (CK_UNEXPOSED_EXPR, CK_PAREN_EXPR):
            ukids = self.api.children(node)
            if k == CK_UNEXPOSED_EXPR and (parent is None or parent.kind != CK_UNEXPOSED_EXPR):
                toks = [tx for tk, tx, *_ in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(node)) if tk != TOK_COMMENT]
                if "newFunction" in toks or "newFunctionWithName" in toks:
                    sl, _ = self.api.cursor_range_lines(node)
                    for sh in extract_strings_ast(self.api, self.tu, node, self.const_strings, self.flows["local_var_strings"]):
                        self.shader_refs.append({"fromFn": self.fn_name, "shaderFn": sh, "line": sl, "inLoop": next_loop > 0})
                elif ukids and ukids[0].kind == CK_DECL_REF_EXPR and "(" in toks:
                    leaf = self.api.cursor_spelling(ukids[0])
                    is_g = bool(toks and toks[0] == "::")
                    eff = detect_call_effect(self.api, self.tu, leaf, f"::{leaf}" if is_g else leaf, ukids[1:], is_g)
                    if eff is None and leaf == "open" and "O_RDONLY" in toks:
                        eff = "fs_read"
                    if eff:
                        self.effects_set.add(eff)
            for ch in ukids:
                self.walk(ch, node, next_nest, next_loop, in_ret, lhs_mem, assign_var, write_ctx, in_callee=in_callee)
            return
        elif k == CK_DECL_REF_EXPR:
            self._handle_decl_ref(node, next_loop, write_ctx, in_callee)
        elif k == CK_MEMBER_REF_EXPR:
            mname = member_ref_name(self.api, self.tu, node)
            if mname and write_ctx != "assign":
                self.member_refs.add(mname)
            for ch in self.api.children(node):
                inner = ch
                while inner.kind in (CK_UNEXPOSED_EXPR, CK_PAREN_EXPR):
                    ikids = self.api.children(inner)
                    if not ikids:
                        break
                    inner = ikids[0]
                if inner.kind == CK_MEMBER_REF_EXPR:
                    sub_nm = member_ref_name(self.api, self.tu, inner)
                    if sub_nm:
                        self.member_refs.add(sub_nm)
                if ch.kind not in (CK_CXX_THIS_EXPR, CK_OBJC_SELF_EXPR):
                    ch_ty = self.api.lib.clang_getCanonicalType(self.api.lib.clang_getCursorType(ch))
                    ch_ctx = "read" if (ch_ty.kind == CXTYPE_POINTER or inner.kind == CK_MEMBER_REF_EXPR) else write_ctx
                    self.walk(ch, node, next_nest, next_loop, False, False, None, ch_ctx, in_callee=in_callee)
            return

        for ch in self.api.children(node):
            self.walk(ch, node, next_nest, next_loop, in_ret, lhs_mem, assign_var, "read")


def analyze_function_body(
    api: LibClangAPI,
    tu: ctypes.c_void_p,
    body_cur: CXCursor,
    fn_name: str,
    owner_type: str | None,
    params: list[tuple[str, str]],
    is_test_file: bool,
    is_metal: bool,
    swallow_spans: list[tuple[int, int]],
    const_strings: dict[str, str],
    dead_lines: set[int],
    raw_includes: list[dict[str, Any]],
    ctor_inits: list[tuple[str, CXCursor]] | None = None,
) -> dict[str, Any]:
    """Analyze a function/method CompoundStmt (plus constructor member initializers) via libclang AST + clang_tokenize."""
    bsl, bel = api.cursor_range_lines(body_cur)
    body_toks = api.tokenize_range(tu, api.lib.clang_getCursorExtent(body_cur))
    body_line_first: dict[int, list[str]] = {}
    for k, tx, tln, *_ in body_toks:
        if k != TOK_COMMENT:
            body_line_first.setdefault(tln, []).append(tx)
    split_endif = sum(
        1 for ln, ltoks in body_line_first.items()
        if bsl < ln < bel and ln not in dead_lines and len(ltoks) >= 2 and ltoks[0] == "#" and ltoks[1] == "endif"
        and not any(bsl < kln < ln and body_line_first[kln][0] == "#" and len(body_line_first[kln]) >= 2 and body_line_first[kln][1] in ("if", "ifdef", "ifndef") for kln in body_line_first)
    )
    body_loc = max(1, bel - bsl + 1 - sum(1 for ln in dead_lines if bsl <= ln <= bel) - split_endif)

    param_idx: dict[str, int] = {}
    for i, (pn, _) in enumerate(params):
        if pn and pn not in param_idx:
            param_idx[pn] = i

    init_exprs = [e for _, e in (ctor_inits or ())]
    flows = prescan_body_flows(api, tu, body_cur, param_idx, const_strings, is_metal, extra_roots=init_exprs)
    for mode, init_expr in ctor_inits or ():
        if mode == "smart_mem":
            flows["smart_wrapped_spans"].append(api.cursor_range_lines(init_expr))
    walker = _BodyWalker(api, tu, fn_name, owner_type, is_test_file, swallow_spans, const_strings, param_idx, flows)
    for mode, init_expr in ctor_inits or ():
        walker.walk(init_expr, None, 0, 0, mode == "base", mode == "mem", None, "read")
    walker.walk(body_cur, None, 0, 0, False, False, None, "read")

    unclosed: list[dict[str, Any]] = []
    acquired: list[str] = []
    seen_open: set[str] = set()
    for opener, line, bvar, is_ret, is_mem in walker.resource_opens:
        label, closers = RESOURCE_SPECS[opener]
        if is_mem:
            if label not in acquired:
                acquired.append(label)
            continue
        if is_ret or (bvar and (bvar in flows["returned_vars"] or bvar in flows["passed_out_vars"])):
            continue
        if any(c in walker.closer_names for c in closers):
            continue
        if f"{label}:{line}" not in seen_open:
            seen_open.add(f"{label}:{line}")
            unclosed.append({"line": line, "function": fn_name, "resource": label})

    inline_imports = [{"line": inc["line"], "function": fn_name, "module": inc["raw"]} for inc in raw_includes if bsl < inc["line"] < bel]
    is_async = walker.is_async or any(k == TOK_KEYWORD and tx in ("co_await", "co_yield", "co_return") for k, tx, *_ in body_toks)
    is_ser = walker.is_serializer or any(k == TOK_KEYWORD and tx == "reinterpret_cast" for k, tx, *_ in body_toks)
    shingles = compute_clang_shingles(body_toks, dead_lines, k=8) if (not is_test_file and walker.body_stmts >= 3) else []
    exact_hash = compute_exact_body_hash(body_toks, dead_lines) if (not is_test_file and body_loc >= 6 and walker.body_stmts >= 3) else None

    return {
        "bodyLoc": body_loc, "bodyStmts": walker.body_stmts, "maxNesting": walker.max_nesting,
        "isAsync": is_async, "tokenShingles": shingles, "exactBodyHash": exact_hash,
        "calls": sorted(walker.calls_set)[:40], "rawCalls": walker.raw_calls, "effects": sorted(walker.effects_set),
        "shaderRefs": walker.shader_refs, "directShaderLoaders": walker.direct_loaders,
        "dynamicShaderCalls": walker.dynamic_shaders, "stateRefs": walker.state_refs,
        "silentExcepts": walker.silent_excepts, "inlineImports": inline_imports,
        "hardcodedUserPaths": walker.hardcoded_paths, "unclosedResources": unclosed,
        "closerNames": sorted(walker.closer_names), "acquiredResources": acquired,
        "localStatics": flows["local_statics"], "memberRefs": sorted(walker.member_refs),
        "typeRefs": sorted(walker.type_refs), "isSerializer": is_ser,
    }
