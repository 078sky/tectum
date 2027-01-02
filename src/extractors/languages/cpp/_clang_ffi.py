"""Cross-platform ctypes bindings for the official LLVM/Apple libclang C API."""

from __future__ import annotations

import ctypes
import ctypes.util
import glob
import os
import sys
from typing import Any

# Official LLVM CXCursorKind values (ABI-stable across libclang versions).
CK_UNEXPOSED_DECL = 1
CK_STRUCT_DECL = 2
CK_UNION_DECL = 3
CK_CLASS_DECL = 4
CK_ENUM_DECL = 5
CK_FIELD_DECL = 6
CK_ENUM_CONSTANT_DECL = 7
CK_FUNCTION_DECL = 8
CK_VAR_DECL = 9
CK_PARM_DECL = 10
CK_OBJC_INTERFACE_DECL = 11
CK_OBJC_CATEGORY_DECL = 12
CK_OBJC_PROTOCOL_DECL = 13
CK_OBJC_PROPERTY_DECL = 14
CK_OBJC_IVAR_DECL = 15
CK_OBJC_INSTANCE_METHOD_DECL = 16
CK_OBJC_CLASS_METHOD_DECL = 17
CK_OBJC_IMPL_DECL = 18
CK_OBJC_CATEGORY_IMPL_DECL = 19
CK_TYPEDEF_DECL = 20
CK_CXX_METHOD = 21
CK_NAMESPACE = 22
CK_LINKAGE_SPEC = 23
CK_CXX_CONSTRUCTOR = 24
CK_CXX_DESTRUCTOR = 25
CK_CXX_CONVERSION = 26
CK_FUNCTION_TEMPLATE = 30
CK_CLASS_TEMPLATE = 31
CK_CLASS_TEMPLATE_PARTIAL = 32
CK_USING_DIRECTIVE = 34
CK_TYPE_ALIAS_DECL = 36
CK_CXX_ACCESS_SPEC = 39
CK_OBJC_SUPERCLASS_REF = 40
CK_OBJC_PROTOCOL_REF = 41
CK_OBJC_CLASS_REF = 42
CK_TYPE_REF = 43
CK_CXX_BASE_SPECIFIER = 44
CK_TEMPLATE_REF = 45
CK_NAMESPACE_REF = 46
CK_MEMBER_REF = 47
CK_OVERLOADED_DECL_REF = 49

CK_UNEXPOSED_EXPR = 100
CK_DECL_REF_EXPR = 101
CK_MEMBER_REF_EXPR = 102
CK_CALL_EXPR = 103
CK_OBJC_MESSAGE_EXPR = 104
CK_INTEGER_LITERAL = 106
CK_FLOATING_LITERAL = 107
CK_STRING_LITERAL = 109
CK_CHAR_LITERAL = 110
CK_PAREN_EXPR = 111
CK_UNARY_OPERATOR = 112
CK_ARRAY_SUBSCRIPT_EXPR = 113
CK_BINARY_OPERATOR = 114
CK_COMPOUND_ASSIGN_OP = 115
CK_CONDITIONAL_OPERATOR = 116
CK_CSTYLE_CAST_EXPR = 117
CK_INIT_LIST_EXPR = 119
CK_CXX_STATIC_CAST_EXPR = 124
CK_CXX_DYNAMIC_CAST_EXPR = 125
CK_CXX_REINTERPRET_CAST_EXPR = 126
CK_CXX_CONST_CAST_EXPR = 127
CK_CXX_FUNCTIONAL_CAST_EXPR = 128
CK_CXX_BOOL_LITERAL = 130
CK_CXX_THIS_EXPR = 132
CK_CXX_NEW_EXPR = 134
CK_CXX_DEFAULT_ARG_EXPR = 136
CK_OBJC_STRING_LITERAL = 137
CK_LAMBDA_EXPR = 144
CK_OBJC_SELF_EXPR = 146

CK_COMPOUND_STMT = 202
CK_IF_STMT = 205
CK_SWITCH_STMT = 206
CK_WHILE_STMT = 207
CK_DO_STMT = 208
CK_FOR_STMT = 209
CK_CONTINUE_STMT = 212
CK_BREAK_STMT = 213
CK_RETURN_STMT = 214
CK_OBJC_AT_TRY_STMT = 216
CK_OBJC_AT_CATCH_STMT = 217
CK_OBJC_AT_SYNCHRONIZED = 220
CK_OBJC_AUTORELEASEPOOL = 221
CK_OBJC_FOR_COLLECTION = 222
CK_CXX_CATCH_STMT = 223
CK_CXX_TRY_STMT = 224
CK_CXX_FOR_RANGE_STMT = 225
CK_DECL_STMT = 231

CK_ANNOTATE_ATTR = 406
CK_MACRO_DEFINITION = 501
CK_MACRO_EXPANSION = 502
CK_INCLUSION_DIRECTIVE = 503
CK_MODULE_IMPORT = 600
CK_TYPE_ALIAS_TEMPLATE = 601
CK_CONCEPT_DECL = 604
CK_TRANSLATION_UNIT = 350

# Official LLVM CXTypeKind values needed for pointer/array/reference access semantics.
CXTYPE_POINTER = 101
CXTYPE_LVALUEREF = 103
CXTYPE_RVALUEREF = 104

# Official LLVM CXLinkageKind values for distinguishing TU-private internal linkage from external linkage.
LINKAGE_NO_LINKAGE = 1
LINKAGE_INTERNAL = 2
LINKAGE_UNIQUE_EXTERNAL = 3
LINKAGE_EXTERNAL = 4

# CXTokenKind
TOK_PUNCT = 0
TOK_KEYWORD = 1
TOK_IDENT = 2
TOK_LITERAL = 3
TOK_COMMENT = 4

# CXTranslationUnit_Flags
TU_DETAILED_PP = 0x01
TU_INCOMPLETE = 0x02
TU_SKIP_FUNCTION_BODIES = 0x40
TU_KEEP_GOING = 0x200
TU_SINGLE_FILE_PARSE = 0x400
TU_LEX_ONLY = TU_INCOMPLETE | TU_SKIP_FUNCTION_BODIES | TU_KEEP_GOING | TU_SINGLE_FILE_PARSE

# CX_StorageClass & CX_CXXAccessSpecifier
SC_EXTERN = 2
SC_STATIC = 3
ACCESS_PUBLIC = 1
ACCESS_PROTECTED = 2
ACCESS_PRIVATE = 3


class CXString(ctypes.Structure):
    _fields_ = [("data", ctypes.c_void_p), ("private_flags", ctypes.c_uint)]


class CXUnsavedFile(ctypes.Structure):
    _fields_ = [
        ("Filename", ctypes.c_char_p),
        ("Contents", ctypes.c_char_p),
        ("Length", ctypes.c_ulong),
    ]


class CXCursor(ctypes.Structure):
    _fields_ = [
        ("kind", ctypes.c_int),
        ("xdata", ctypes.c_int),
        ("data", ctypes.c_void_p * 3),
    ]


class CXType(ctypes.Structure):
    _fields_ = [("kind", ctypes.c_int), ("data", ctypes.c_void_p * 2)]


class CXSourceLocation(ctypes.Structure):
    _fields_ = [("ptr_data", ctypes.c_void_p * 2), ("int_data", ctypes.c_uint)]


class CXSourceRange(ctypes.Structure):
    _fields_ = [
        ("ptr_data", ctypes.c_void_p * 2),
        ("begin_int_data", ctypes.c_uint),
        ("end_int_data", ctypes.c_uint),
    ]


class CXToken(ctypes.Structure):
    _fields_ = [("int_data", ctypes.c_uint * 4), ("ptr_data", ctypes.c_void_p)]


VISITOR_CB = ctypes.CFUNCTYPE(ctypes.c_int, CXCursor, CXCursor, ctypes.py_object)
INCLUSION_CB = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.POINTER(CXSourceLocation), ctypes.c_uint, ctypes.py_object)


def find_libclang_path() -> str | None:
    """Locate official libclang shared library across macOS, Linux, and Windows."""
    explicit = os.environ.get("TECTUM_LIBCLANG", "").strip()
    if explicit:
        return explicit if os.path.exists(explicit) else None

    candidates: list[str] = []
    if sys.platform == "darwin":
        candidates.extend([
            "/Library/Developer/CommandLineTools/usr/lib/libclang.dylib",
            "/Applications/Xcode.app/Contents/Developer/Toolchains/XcodeDefault.xctoolchain/usr/lib/libclang.dylib",
            "/opt/homebrew/opt/llvm/lib/libclang.dylib",
            "/usr/local/opt/llvm/lib/libclang.dylib",
        ])
    elif sys.platform == "win32":
        prog = os.environ.get("ProgramFiles", "C:\\Program Files")
        candidates.extend([
            os.path.join(prog, "LLVM", "bin", "libclang.dll"),
            os.path.join(prog, "LLVM", "lib", "libclang.dll"),
        ])
    else:
        for pat in (
            "/usr/lib/llvm-*/lib/libclang.so*",
            "/usr/lib/x86_64-linux-gnu/libclang-*.so*",
            "/usr/lib/aarch64-linux-gnu/libclang-*.so*",
            "/usr/lib64/libclang.so*",
            "/usr/lib/libclang.so*",
        ):
            candidates.extend(sorted(glob.glob(pat), reverse=True))

    for cand in candidates:
        if os.path.exists(cand):
            return cand

    for name in ("clang", "clang-21", "clang-20", "clang-19", "clang-18", "clang-17", "clang-16", "clang-15", "clang-14"):
        found = ctypes.util.find_library(name)
        if found:
            return found
    return None


def _bind_symbols(lib: ctypes.CDLL) -> None:
    """Configure ctypes argtypes/restypes for all required libclang functions."""
    c_vp = ctypes.c_void_p
    c_cp = ctypes.c_char_p
    c_u = ctypes.c_uint
    c_i = ctypes.c_int

    specs: list[tuple[str, list[Any], Any]] = [
        ("clang_getCString", [CXString], c_cp),
        ("clang_disposeString", [CXString], None),
        ("clang_getClangVersion", [], CXString),
        ("clang_createIndex", [c_i, c_i], c_vp),
        ("clang_disposeIndex", [c_vp], None),
        ("clang_parseTranslationUnit2", [c_vp, c_cp, ctypes.POINTER(c_cp), c_i, ctypes.POINTER(CXUnsavedFile), c_u, c_u, ctypes.POINTER(c_vp)], c_i),
        ("clang_disposeTranslationUnit", [c_vp], None),
        ("clang_getTranslationUnitCursor", [c_vp], CXCursor),
        ("clang_visitChildren", [CXCursor, VISITOR_CB, ctypes.py_object], c_u),
        ("clang_getCursorKindSpelling", [c_i], CXString),
        ("clang_getCursorSpelling", [CXCursor], CXString),
        ("clang_getCursorDisplayName", [CXCursor], CXString),
        ("clang_getCursorUSR", [CXCursor], CXString),
        ("clang_getCursorType", [CXCursor], CXType),
        ("clang_getTypeSpelling", [CXType], CXString),
        ("clang_getCanonicalType", [CXType], CXType),
        ("clang_getPointeeType", [CXType], CXType),
        ("clang_getTypeDeclaration", [CXType], CXCursor),
        ("clang_isConstQualifiedType", [CXType], c_u),
        ("clang_getCursorResultType", [CXCursor], CXType),
        ("clang_getCursorReferenced", [CXCursor], CXCursor),
        ("clang_getCanonicalCursor", [CXCursor], CXCursor),
        ("clang_getSpecializedCursorTemplate", [CXCursor], CXCursor),
        ("clang_Cursor_isNull", [CXCursor], c_i),
        ("clang_isCursorDefinition", [CXCursor], c_u),
        ("clang_getCursorSemanticParent", [CXCursor], CXCursor),
        ("clang_getCursorLexicalParent", [CXCursor], CXCursor),
        ("clang_getCursorExtent", [CXCursor], CXSourceRange),
        ("clang_getCursorLocation", [CXCursor], CXSourceLocation),
        ("clang_getRangeStart", [CXSourceRange], CXSourceLocation),
        ("clang_getRangeEnd", [CXSourceRange], CXSourceLocation),
        ("clang_getSpellingLocation", [CXSourceLocation, ctypes.POINTER(c_vp), ctypes.POINTER(c_u), ctypes.POINTER(c_u), ctypes.POINTER(c_u)], None),
        ("clang_getExpansionLocation", [CXSourceLocation, ctypes.POINTER(c_vp), ctypes.POINTER(c_u), ctypes.POINTER(c_u), ctypes.POINTER(c_u)], None),
        ("clang_getFileName", [c_vp], CXString),
        ("clang_getFile", [c_vp, c_cp], c_vp),
        ("clang_Location_isFromMainFile", [CXSourceLocation], c_i),
        ("clang_Location_isInSystemHeader", [CXSourceLocation], c_i),
        ("clang_getIncludedFile", [CXCursor], c_vp),
        ("clang_getInclusions", [c_vp, INCLUSION_CB, ctypes.py_object], None),
        ("clang_getNumDiagnostics", [c_vp], c_u),
        ("clang_getDiagnostic", [c_vp, c_u], c_vp),
        ("clang_disposeDiagnostic", [c_vp], None),
        ("clang_getDiagnosticSeverity", [c_vp], c_i),
        ("clang_getDiagnosticSpelling", [c_vp], CXString),
        ("clang_getDiagnosticLocation", [c_vp], CXSourceLocation),
        ("clang_getDiagnosticCategory", [c_vp], c_u),
        ("clang_getDiagnosticCategoryName", [c_u], CXString),
        ("clang_tokenize", [c_vp, CXSourceRange, ctypes.POINTER(ctypes.POINTER(CXToken)), ctypes.POINTER(c_u)], None),
        ("clang_disposeTokens", [c_vp, ctypes.POINTER(CXToken), c_u], None),
        ("clang_getTokenKind", [CXToken], c_i),
        ("clang_getTokenSpelling", [c_vp, CXToken], CXString),
        ("clang_getTokenExtent", [c_vp, CXToken], CXSourceRange),
        ("clang_Cursor_getRawCommentText", [CXCursor], CXString),
        ("clang_Cursor_getStorageClass", [CXCursor], c_i),
        ("clang_getCXXAccessSpecifier", [CXCursor], c_i),
        ("clang_CXXMethod_isStatic", [CXCursor], c_u),
        ("clang_CXXMethod_isConst", [CXCursor], c_u),
        ("clang_CXXMethod_isDefaulted", [CXCursor], c_u),
        ("clang_CXXMethod_isPureVirtual", [CXCursor], c_u),
        ("clang_CXXMethod_isVirtual", [CXCursor], c_u),
        ("clang_Cursor_isAnonymous", [CXCursor], c_u),
        ("clang_Cursor_getNumArguments", [CXCursor], c_i),
        ("clang_Cursor_getArgument", [CXCursor, c_u], CXCursor),
        ("clang_getCursorLinkage", [CXCursor], c_i),
        ("clang_getArraySize", [CXType], ctypes.c_longlong),
        ("clang_getArrayElementType", [CXType], CXType),
        ("clang_getLocationForOffset", [c_vp, c_vp, c_u], CXSourceLocation),
        ("clang_getRange", [CXSourceLocation, CXSourceLocation], CXSourceRange),
    ]
    for fn_name, argtypes, restype in specs:
        fn = getattr(lib, fn_name, None)
        if fn is not None:
            fn.argtypes = argtypes
            fn.restype = restype

    # Optional symbols available on LLVM >= 16/17
    for opt_name, argtypes, restype in [
        ("clang_CXXMethod_isDeleted", [CXCursor], c_u),
        ("clang_Cursor_isAnonymousRecordDecl", [CXCursor], c_u),
        ("clang_Cursor_getBinaryOpcode", [CXCursor], c_i),
        ("clang_getCursorUnaryOperatorKind", [CXCursor], c_i),
        ("clang_getUnaryOperatorKindSpelling", [c_i], CXString),
    ]:
        fn = getattr(lib, opt_name, None)
        if fn is not None:
            fn.argtypes = argtypes
            fn.restype = restype


class LibClangAPI:
    """Thread-safe wrapper over a loaded libclang CDLL instance."""

    def __init__(self, lib: ctypes.CDLL, path: str) -> None:
        self.lib = lib
        self.path = path
        self.version = self.cx_str(lib.clang_getClangVersion())
        self.has_is_deleted = hasattr(lib, "clang_CXXMethod_isDeleted")
        self.has_anon_record = hasattr(lib, "clang_Cursor_isAnonymousRecordDecl")
        self.has_unary_op_kind = hasattr(lib, "clang_getCursorUnaryOperatorKind") and hasattr(lib, "clang_getUnaryOperatorKindSpelling")
        self._realpath_cache: dict[str, str] = {}

    def realpath_cached(self, p: str) -> str:
        hit = self._realpath_cache.get(p)
        if hit is not None:
            return hit
        rp = os.path.realpath(p) if p else ""
        self._realpath_cache[p] = rp
        return rp

    def cx_str(self, val: CXString) -> str:
        raw = self.lib.clang_getCString(val)
        out = raw.decode("utf-8", errors="replace") if raw else ""
        self.lib.clang_disposeString(val)
        return out

    def create_index(self) -> ctypes.c_void_p:
        return self.lib.clang_createIndex(0, 0)

    def dispose_index(self, idx: ctypes.c_void_p) -> None:
        self.lib.clang_disposeIndex(idx)

    def parse_tu(
        self,
        idx: ctypes.c_void_p,
        filename: str,
        args: list[str],
        unsaved: tuple[str, bytes] | None = None,
        options: int = TU_DETAILED_PP | TU_INCOMPLETE | TU_KEEP_GOING,
    ) -> ctypes.c_void_p | None:
        b_name = filename.encode("utf-8")
        c_args = (ctypes.c_char_p * len(args))(*[a.encode("utf-8") for a in args]) if args else None
        uf_ptr = None
        uf_count = 0
        if unsaved is not None:
            uf_name, uf_bytes = unsaved
            uf = CXUnsavedFile(uf_name.encode("utf-8"), uf_bytes, len(uf_bytes))
            uf_ptr = ctypes.byref(uf)
            uf_count = 1
        tu = ctypes.c_void_p()
        rc = self.lib.clang_parseTranslationUnit2(
            idx, b_name, c_args, len(args), uf_ptr, uf_count, options, ctypes.byref(tu)
        )
        return tu if (rc == 0 and tu.value) else None

    def dispose_tu(self, tu: ctypes.c_void_p) -> None:
        self.lib.clang_disposeTranslationUnit(tu)

    def spelling_loc(self, loc: CXSourceLocation) -> tuple[str, int, int, int]:
        f = ctypes.c_void_p()
        line = ctypes.c_uint()
        col = ctypes.c_uint()
        off = ctypes.c_uint()
        self.lib.clang_getSpellingLocation(loc, ctypes.byref(f), ctypes.byref(line), ctypes.byref(col), ctypes.byref(off))
        fname = self.cx_str(self.lib.clang_getFileName(f)) if f.value else ""
        return fname, int(line.value), int(col.value), int(off.value)

    def expansion_loc(self, loc: CXSourceLocation) -> tuple[str, int, int, int]:
        f = ctypes.c_void_p()
        line = ctypes.c_uint()
        col = ctypes.c_uint()
        off = ctypes.c_uint()
        self.lib.clang_getExpansionLocation(loc, ctypes.byref(f), ctypes.byref(line), ctypes.byref(col), ctypes.byref(off))
        fname = self.cx_str(self.lib.clang_getFileName(f)) if f.value else ""
        return fname, int(line.value), int(col.value), int(off.value)

    def cursor_spelling(self, cur: CXCursor) -> str:
        return self.cx_str(self.lib.clang_getCursorSpelling(cur))

    def cursor_usr(self, cur: CXCursor) -> str:
        return self.cx_str(self.lib.clang_getCursorUSR(cur))

    def is_internal_linkage(self, cur: CXCursor) -> bool:
        """Return True iff cursor has TU-local linkage (no linkage, internal static, or anon-namespace)."""
        return int(self.lib.clang_getCursorLinkage(cur)) in (LINKAGE_NO_LINKAGE, LINKAGE_INTERNAL, LINKAGE_UNIQUE_EXTERNAL)

    def scoped_usr(self, cur: CXCursor, fallback_file: str = "") -> str:
        """Return USR disambiguated by canonical file path for TU-local symbols (avoids basename collisions)."""
        usr = self.cursor_usr(cur)
        if not usr:
            return ""
        if self.is_internal_linkage(cur):
            fname, _, _, _ = self.expansion_loc(self.lib.clang_getCursorLocation(cur))
            scope = (self.realpath_cached(fname) if fname else "") or fallback_file
            return f"tu:{scope}:{usr}"
        return usr

    def included_repo_headers(self, tu: ctypes.c_void_p, main_abs: str, repo_root_real: str) -> list[str]:
        """Collect all non-system transitive headers inside repo_root_real for accurate incremental cache invalidation."""
        if not repo_root_real or not hasattr(self.lib, "clang_getInclusions"):
            return []
        prefix = repo_root_real.rstrip(os.sep) + os.sep
        found: set[str] = set()
        lib = self.lib

        def _inc_cb(included_file: ctypes.c_void_p, _stack: Any, include_len: int, _data: Any) -> None:
            if include_len == 0 or not included_file:
                return
            fname = self.cx_str(lib.clang_getFileName(included_file))
            if not fname:
                return
            rp = self.realpath_cached(fname)
            if rp and rp != main_abs and rp.startswith(prefix):
                found.add(rp)

        lib.clang_getInclusions(tu, INCLUSION_CB(_inc_cb), None)
        return sorted(found)

    def cursor_type_str(self, cur: CXCursor) -> str:
        return self.cx_str(self.lib.clang_getTypeSpelling(self.lib.clang_getCursorType(cur)))

    def cursor_canonical_type_str(self, cur: CXCursor) -> str:
        return self.cx_str(self.lib.clang_getTypeSpelling(self.lib.clang_getCanonicalType(self.lib.clang_getCursorType(cur))))

    def cursor_result_type_str(self, cur: CXCursor) -> str:
        return self.cx_str(self.lib.clang_getTypeSpelling(self.lib.clang_getCursorResultType(cur)))

    def cursor_range_lines(self, cur: CXCursor) -> tuple[int, int]:
        rng = self.lib.clang_getCursorExtent(cur)
        _, sl, _, _ = self.expansion_loc(self.lib.clang_getRangeStart(rng))
        _, el, _, _ = self.expansion_loc(self.lib.clang_getRangeEnd(rng))
        return sl, max(sl, el)

    def is_in_main_file(self, cur: CXCursor, main_abs: str) -> bool:
        loc = self.lib.clang_getCursorLocation(cur)
        if self.lib.clang_Location_isFromMainFile(loc):
            return True
        if self.lib.clang_Location_isInSystemHeader(loc):
            return False
        fname, _, _, _ = self.expansion_loc(loc)
        if not fname:
            return False
        return fname == main_abs or self.realpath_cached(fname) == main_abs

    def is_in_system_header(self, cur: CXCursor) -> bool:
        return bool(self.lib.clang_Location_isInSystemHeader(self.lib.clang_getCursorLocation(cur)))

    def children(self, cur: CXCursor) -> list[CXCursor]:
        out: list[CXCursor] = []

        def _cb(child: CXCursor, _parent: CXCursor, _data: Any) -> int:
            out.append(child)
            return 1

        self.lib.clang_visitChildren(cur, VISITOR_CB(_cb), None)
        return out

    def main_file_children(self, cur: CXCursor, main_abs: str) -> list[CXCursor]:
        """Collect direct children located in main_abs without allocating Python cursors for system-header decls."""
        out: list[CXCursor] = []
        lib = self.lib

        def _cb(child: CXCursor, _parent: CXCursor, _data: Any) -> int:
            loc = lib.clang_getCursorLocation(child)
            if lib.clang_Location_isFromMainFile(loc):
                out.append(child)
                return 1
            if lib.clang_Location_isInSystemHeader(loc):
                return 1
            fname, _, _, _ = self.expansion_loc(loc)
            if fname and (fname == main_abs or self.realpath_cached(fname) == main_abs):
                out.append(child)
            return 1

        lib.clang_visitChildren(cur, VISITOR_CB(_cb), None)
        return out

    def tokenize_range(self, tu: ctypes.c_void_p, rng: CXSourceRange) -> list[tuple[int, str, int, int, int, int]]:
        """Tokenize a CXSourceRange using Clang's official lexer -> list of (kind, text, line, endLine, startOff, endOff)."""
        toks_ptr = ctypes.POINTER(CXToken)()
        count = ctypes.c_uint(0)
        self.lib.clang_tokenize(tu, rng, ctypes.byref(toks_ptr), ctypes.byref(count))
        out: list[tuple[int, str, int, int, int, int]] = []
        n = int(count.value)
        for i in range(n):
            tk = toks_ptr[i]
            kind = int(self.lib.clang_getTokenKind(tk))
            text = self.cx_str(self.lib.clang_getTokenSpelling(tu, tk))
            ext = self.lib.clang_getTokenExtent(tu, tk)
            _, sl, _, so = self.spelling_loc(self.lib.clang_getRangeStart(ext))
            _, el, _, eo = self.spelling_loc(self.lib.clang_getRangeEnd(ext))
            out.append((kind, text, sl, max(sl, el), so, eo))
        if n > 0:
            self.lib.clang_disposeTokens(tu, toks_ptr, count)
        return out

    def tokenize_file(self, tu: ctypes.c_void_p, filename: str, byte_len: int) -> list[tuple[int, str, int, int, int, int]]:
        """Tokenize an entire main file using Clang's official lexer."""
        if byte_len <= 0:
            return []
        cfile = self.lib.clang_getFile(tu, filename.encode("utf-8"))
        if not cfile:
            return []
        start_loc = self.lib.clang_getLocationForOffset(tu, cfile, 0)
        end_loc = self.lib.clang_getLocationForOffset(tu, cfile, byte_len)
        return self.tokenize_range(tu, self.lib.clang_getRange(start_loc, end_loc))


_CACHED_API: LibClangAPI | None = None


def load_libclang() -> LibClangAPI:
    """Load libclang once per process, failing closed with an actionable error if unavailable."""
    global _CACHED_API
    if _CACHED_API is not None:
        return _CACHED_API
    path = find_libclang_path()
    if not path:
        raise RuntimeError(
            "libclang shared library not found (required for C++/ObjC++/Metal AST extraction). "
            "Install Clang/LLVM (macOS: `xcode-select --install`; Ubuntu/Debian: `sudo apt-get install libclang-dev`; "
            "Windows: install LLVM) or set TECTUM_LIBCLANG=/path/to/libclang."
        )
    try:
        lib = ctypes.CDLL(path)
    except OSError as exc:
        raise RuntimeError(f"Failed to load libclang at '{path}': {exc}") from exc
    _bind_symbols(lib)
    _CACHED_API = LibClangAPI(lib, path)
    return _CACHED_API
