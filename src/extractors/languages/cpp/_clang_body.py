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
    CK_CXX_CATCH_STMT,
    CK_CXX_FOR_RANGE_STMT,
    CK_CXX_METHOD,
    CK_CXX_THIS_EXPR,
    CK_CXX_TRY_STMT,
    CK_DECL_REF_EXPR,
    CK_DECL_STMT,
    CK_DO_STMT,
    CK_FOR_STMT,
    CK_IF_STMT,
    CK_LAMBDA_EXPR,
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
    CK_PAREN_EXPR,
    CK_RETURN_STMT,
    CK_STRING_LITERAL,
    CK_STRUCT_DECL,
    CK_SWITCH_STMT,
    CK_TRANSLATION_UNIT,
    CK_UNARY_OPERATOR,
    CK_UNEXPOSED_EXPR,
    CK_UNION_DECL,
    CK_VAR_DECL,
    CK_WHILE_STMT,
    SC_STATIC,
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
    SMART_PTR_TYPES,
    binary_op_token,
    collect_var_refs,
    detect_call_effect,
    detect_lambda_loader_param,
    detect_silent_catch,
    extract_strings_ast,
    find_first_kind,
    find_forwarded_param,
    is_lhs_member_assign,
    objc_selector_from_tokens,
    qualified_parent_chain,
    unary_op_is_mut,
)
from _clang_strip import (
    PERSONAL_PATH_RE,
    SHADER_IDENT_RE,
    compute_clang_shingles,
    decode_c_string_literal,
    is_string_literal_token,
)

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


def _prescan_body_flows(
    api: LibClangAPI,
    tu: ctypes.c_void_p,
    body_cur: CXCursor,
    param_idx_by_name: dict[str, int],
    const_strings: dict[str, str],
    is_metal: bool,
) -> dict[str, Any]:
    local_statics: list[dict[str, Any]] = []
    local_static_usrs: set[str] = set()
    local_var_strings: dict[str, list[str]] = {}
    local_lambda_loaders: dict[str, int] = {}
    returned_vars: set[str] = set()
    passed_out_vars: set[str] = set()
    smart_wrapped_lines: set[int] = set()

    def walk(node: CXCursor) -> None:
        k = node.kind
        if k == CK_CXX_FOR_RANGE_STMT:
            kids = api.children(node)
            if len(kids) >= 2:
                loop_var = next((c for c in kids if c.kind == CK_VAR_DECL), None)
                rng_expr = kids[1] if kids[0].kind == CK_VAR_DECL else kids[0]
                if loop_var is not None:
                    lv_name = api.cursor_spelling(loop_var)
                    pidx = find_forwarded_param(api, rng_expr, param_idx_by_name)
                    if lv_name and pidx != -1 and lv_name not in param_idx_by_name:
                        param_idx_by_name[lv_name] = pidx
        elif k == CK_VAR_DECL:
            vname = api.cursor_spelling(node)
            vtype = api.cursor_type_str(node)
            vsl, _ = api.cursor_range_lines(node)
            if any(sp in vtype for sp in SMART_PTR_TYPES):
                smart_wrapped_lines.add(vsl)
            toks = [tx for tk, tx, *_ in api.tokenize_range(tu, api.lib.clang_getCursorExtent(node)) if tk != TOK_COMMENT]
            prefix = toks[:toks.index(vname)] if vname in toks else toks[:6]
            is_static = api.lib.clang_Cursor_getStorageClass(node) == SC_STATIC or "static" in prefix or "thread_local" in prefix
            is_const = bool(api.lib.clang_isConstQualifiedType(api.lib.clang_getCursorType(node))) or "constexpr" in prefix or "consteval" in prefix
            if is_static and not is_const and not is_metal and vname and not vname.startswith("__"):
                usr = api.cursor_usr(node)
                if usr:
                    local_static_usrs.add(usr)
                local_statics.append({"name": vname, "type": vtype, "line": vsl, "usr": usr})
            kids = api.children(node)
            if kids and vname:
                init_cur = kids[-1]
                lmb = find_first_kind(api, init_cur, CK_LAMBDA_EXPR)
                if lmb is not None:
                    lp = detect_lambda_loader_param(api, lmb)
                    if lp != -1:
                        local_lambda_loaders[vname] = lp
                else:
                    strs = extract_strings_ast(api, tu, init_cur, const_strings, local_var_strings)
                    if strs:
                        local_var_strings[vname] = strs
                    if vname not in param_idx_by_name:
                        pidx = find_forwarded_param(api, init_cur, param_idx_by_name)
                        if pidx != -1:
                            param_idx_by_name[vname] = pidx
        elif k == CK_RETURN_STMT:
            collect_var_refs(api, node, returned_vars)
        elif k == CK_CALL_EXPR and api.cursor_spelling(node) not in RESOURCE_SPECS:
            nargs = api.lib.clang_Cursor_getNumArguments(node)
            for ai in range(max(0, nargs)):
                collect_var_refs(api, api.lib.clang_Cursor_getArgument(node, ai), passed_out_vars)
        for ch in api.children(node):
            if ch.kind not in (CK_STRUCT_DECL, CK_CLASS_DECL, CK_UNION_DECL):
                walk(ch)

    walk(body_cur)
    return {
        "local_statics": local_statics,
        "local_static_usrs": local_static_usrs,
        "local_var_strings": local_var_strings,
        "local_lambda_loaders": local_lambda_loaders,
        "returned_vars": returned_vars,
        "passed_out_vars": passed_out_vars,
        "smart_wrapped_lines": smart_wrapped_lines,
    }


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
        target_usr = api.cursor_usr(ref)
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
                leaf = leaf or api.cursor_spelling(mref)
                mkids = api.children(mref)
                if mkids:
                    receiver = api.cursor_spelling(mkids[0])
                    receiver_type = api.cursor_type_str(mkids[0])
                if not callee:
                    callee = f"{receiver}.{leaf}" if receiver else leaf
            else:
                dref = find_first_kind(api, fn_expr, CK_DECL_REF_EXPR)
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
            head = [t for t in toks[:toks.index("(")] if t not in ("(", ")", "void")]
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
    for ai, acur in enumerate(args):
        for sv in extract_strings_ast(api, tu, acur, const_strings, local_var_strings):
            if sv not in seen_sa:
                seen_sa.add(sv)
                string_args.append(sv)
        pidx = find_forwarded_param(api, acur, param_idx_by_name)
        if pidx != -1:
            arg_param_map.append([ai, pidx])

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
        self.max_nesting = 0
        self.body_stmts = 0
        self.is_async = False

    def push_state(self, name: str, usr: str, line: int, mode: str) -> None:
        k = f"{name}:{line}:{mode}"
        if k not in self.seen_state:
            self.seen_state.add(k)
            self.state_refs.append({"fn": self.fn_name, "name": name, "usr": usr, "line": line, "mode": mode})

    def _handle_call(self, node: CXCursor, nest: int, loop: int, in_ret: bool, lhs_mem: bool, assign_var: str | None) -> None:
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
        if eff:
            self.effects_set.add(eff)
        self.raw_calls.append(rc)

        if leaf in RESOURCE_SPECS:
            sl, _ = self.api.cursor_range_lines(node)
            if sl not in self.flows["smart_wrapped_lines"]:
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
        if ref_m.kind == CK_CXX_METHOD:
            method_mutates = not bool(self.api.lib.clang_CXXMethod_isConst(ref_m))
        else:
            method_mutates = leaf in MUT_METHODS_FALLBACK
        kids = self.api.children(node)
        for idx_k, ch in enumerate(kids):
            self.walk(ch, node, nest, loop, False, False, None, (is_mut_op or method_mutates) and idx_k == 0)

    def walk(
        self,
        node: CXCursor,
        parent: CXCursor | None,
        nest: int,
        loop: int,
        in_ret: bool,
        lhs_mem: bool,
        assign_var: str | None,
        write_ctx: bool,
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
        elif k in (CK_STRING_LITERAL, CK_OBJC_STRING_LITERAL) and not self.is_test:
            sl, _ = self.api.cursor_range_lines(node)
            for tk, tx, *_ in self.api.tokenize_range(self.tu, self.api.lib.clang_getCursorExtent(node)):
                if tk == TOK_LITERAL and is_string_literal_token(tx):
                    m = PERSONAL_PATH_RE.search(decode_c_string_literal(tx))
                    if m and f"{sl}:{m.group(0)}" not in self.seen_paths:
                        self.seen_paths.add(f"{sl}:{m.group(0)}")
                        self.hardcoded_paths.append({"line": sl, "sample": m.group(0)[:80]})
        elif k == CK_DECL_STMT:
            dkids = self.api.children(node)
            vdecl = next((c for c in dkids if c.kind == CK_VAR_DECL), None)
            if vdecl is not None:
                has_call = any(find_first_kind(self.api, c, CK_CALL_EXPR) is not None or find_first_kind(self.api, c, CK_OBJC_MESSAGE_EXPR) is not None for c in self.api.children(vdecl))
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
                        if tx in RESOURCE_SPECS and dsl not in self.flows["smart_wrapped_lines"]:
                            self.resource_opens.append((tx, dsl, vname, False, False))
            for ch in dkids:
                self.walk(ch, node, next_nest, next_loop, False, False, None, False)
            return
        elif k == CK_VAR_DECL:
            vtype = self.api.cursor_type_str(node)
            if IFSTREAM_RE.search(vtype) or FSTREAM_RE.search(vtype):
                self.effects_set.add("fs_read")
            if OFSTREAM_RE.search(vtype) or FSTREAM_RE.search(vtype):
                self.effects_set.add("fs_write")
            vname = self.api.cursor_spelling(node)
            for ch in self.api.children(node):
                self.walk(ch, node, next_nest, next_loop, False, False, vname, False)
            return
        elif k == CK_RETURN_STMT:
            for ch in self.api.children(node):
                self.walk(ch, node, next_nest, next_loop, True, False, None, False)
            return
        elif k in (CK_BINARY_OPERATOR, CK_COMPOUND_ASSIGN_OP):
            kids = self.api.children(node)
            if len(kids) >= 2:
                is_assign = k == CK_COMPOUND_ASSIGN_OP or bool(binary_op_token(self.api, self.tu, node))
                is_mem = is_assign and is_lhs_member_assign(self.api, kids[0])
                lvar = self.api.cursor_spelling(kids[0]) if (is_assign and kids[0].kind == CK_DECL_REF_EXPR) else None
                self.walk(kids[0], node, next_nest, next_loop, False, False, None, is_assign)
                self.walk(kids[1], node, next_nest, next_loop, False, is_mem, lvar, False)
                return
        elif k == CK_UNARY_OPERATOR:
            mut = unary_op_is_mut(self.api, self.tu, node)
            for ch in self.api.children(node):
                self.walk(ch, node, next_nest, next_loop, False, False, None, mut)
            return
        elif k == CK_ARRAY_SUBSCRIPT_EXPR:
            kids = self.api.children(node)
            if kids:
                self.walk(kids[0], node, next_nest, next_loop, False, False, None, write_ctx)
                for ch in kids[1:]:
                    self.walk(ch, node, next_nest, next_loop, False, False, None, False)
                return
        elif k in (CK_CALL_EXPR, CK_OBJC_MESSAGE_EXPR):
            self._handle_call(node, next_nest, next_loop, in_ret, lhs_mem, assign_var)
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
                self.walk(ch, node, next_nest, next_loop, in_ret, lhs_mem, assign_var, write_ctx)
            return
        elif k == CK_DECL_REF_EXPR:
            ref = self.api.lib.clang_getCursorReferenced(node)
            if ref.kind == CK_VAR_DECL:
                r_usr = self.api.cursor_usr(ref)
                sl, _ = self.api.cursor_range_lines(node)
                if r_usr and r_usr in self.flows["local_static_usrs"]:
                    self.push_state(f"{self.fn_name}::{self.api.cursor_spelling(ref)}", r_usr, sl, "write" if write_ctx else "read")
                else:
                    sem_p = self.api.lib.clang_getCursorSemanticParent(ref)
                    if sem_p.kind in (CK_TRANSLATION_UNIT, CK_NAMESPACE, CK_STRUCT_DECL, CK_CLASS_DECL, CK_UNION_DECL) and not self.api.is_in_system_header(ref):
                        owner_q, _ = qualified_parent_chain(self.api, ref)
                        st_name = f"{owner_q}::{self.api.cursor_spelling(ref)}" if owner_q else self.api.cursor_spelling(ref)
                        self.push_state(st_name, r_usr, sl, "write" if write_ctx else "read")
        elif k == CK_MEMBER_REF_EXPR:
            for ch in self.api.children(node):
                if ch.kind not in (CK_CXX_THIS_EXPR, CK_OBJC_SELF_EXPR):
                    self.walk(ch, node, next_nest, next_loop, False, False, None, write_ctx)
            return

        for ch in self.api.children(node):
            self.walk(ch, node, next_nest, next_loop, in_ret, lhs_mem, assign_var, False)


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
) -> dict[str, Any]:
    """Analyze a function/method CompoundStmt strictly via libclang AST + clang_tokenize."""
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

    flows = _prescan_body_flows(api, tu, body_cur, param_idx, const_strings, is_metal)
    walker = _BodyWalker(api, tu, fn_name, owner_type, is_test_file, swallow_spans, const_strings, param_idx, flows)
    walker.walk(body_cur, None, 0, 0, False, False, None, False)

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
    shingles = compute_clang_shingles(body_toks, dead_lines, k=8) if (not is_test_file and walker.body_stmts >= 3) else []

    return {
        "bodyLoc": body_loc, "bodyStmts": walker.body_stmts, "maxNesting": walker.max_nesting,
        "isAsync": is_async, "tokenShingles": shingles, "calls": sorted(walker.calls_set)[:40],
        "rawCalls": walker.raw_calls, "effects": sorted(walker.effects_set),
        "shaderRefs": walker.shader_refs, "directShaderLoaders": walker.direct_loaders,
        "dynamicShaderCalls": walker.dynamic_shaders, "stateRefs": walker.state_refs,
        "silentExcepts": walker.silent_excepts, "inlineImports": inline_imports,
        "hardcodedUserPaths": walker.hardcoded_paths, "unclosedResources": unclosed,
        "closerNames": sorted(walker.closer_names), "acquiredResources": acquired,
        "localStatics": flows["local_statics"],
    }
