"""Official libclang AST batch bridge entrypoint emitting unified Tectum GraphIR JSON for C++20/ObjC++/Metal."""

from __future__ import annotations

import json
import multiprocessing
import os
import re
import sys
from pathlib import Path
from typing import Any

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from _clang_decls import DeclCollector  # noqa: E402
from _clang_ffi import TU_LEX_ONLY, LibClangAPI, load_libclang  # noqa: E402
from _clang_metal import ensure_metal_include_dir, find_macos_sdk_path  # noqa: E402
from _clang_strip import (  # noqa: E402
    adapt_source_for_libclang,
    clang_lang_args_for_path,
    extract_comment_metadata,
    mask_from_clang_tokens,
    scan_raw_tokens_metadata,
    strip_with_clang,
)

OBJC_HEADER_HINT_RE = re.compile(r"(?:^|\n)\s*(?:@interface|@protocol|@import|#import)\b|\bid\s*<\s*MTL[A-Za-z0-9_]+\s*>")
METAL_HEADER_HINT_RE = re.compile(r"(?:#include\s*<metal_stdlib>|using\s+namespace\s+metal\b|\[\[\s*(?:buffer|texture|sampler|thread_position_in_grid|stage_in)\b)")
MODULE_LINE_HINT_RE = re.compile(r"(?:^|\n)\s*(?:export\s+)?(?:module|import)\s+")


def detect_dialect(rel_path: str, src: str) -> str:
    low = rel_path.lower()
    if low.endswith((".metal", ".metalh")):
        return "metal"
    if low.endswith((".mm", ".m")):
        return "objcpp"
    if low.endswith(".h"):
        if OBJC_HEADER_HINT_RE.search(src):
            return "objcpp"
        if METAL_HEADER_HINT_RE.search(src):
            return "metal"
    return "cpp"


def build_compile_args(
    dialect: str,
    rel_path: str,
    abs_path: str,
    src: str,
    cc_args_by_file: dict[str, list[str]],
    repo_include_dirs: list[str],
    common_defines: list[str],
    sdk_path: str | None,
    metal_inc_dir: str | None,
) -> list[str]:
    if dialect == "metal":
        args = ["-x", "c++", "-std=c++20", "-ferror-limit=0", "-Wno-unknown-attributes"]
        if metal_inc_dir:
            prelude = "metal_header_prelude" if rel_path.lower().endswith(".metalh") else "metal_stdlib"
            args.extend(["-include", os.path.join(metal_inc_dir, prelude), "-I", metal_inc_dir])
        for d in repo_include_dirs:
            args.extend(["-I", d])
        return args

    real_abs = os.path.realpath(abs_path) if os.path.exists(abs_path) else abs_path
    if real_abs in cc_args_by_file:
        args = list(cc_args_by_file[real_abs])
        if "-ferror-limit=0" not in args:
            args.append("-ferror-limit=0")
        if sdk_path and sys.platform == "darwin" and "-isysroot" not in args:
            args.extend(["-isysroot", sdk_path])
        return args

    is_objc = dialect == "objcpp"
    low = rel_path.lower()
    if low.endswith(".c"):
        args = ["-x", "c", "-std=c17", "-ferror-limit=0"]
    elif low.endswith(".m"):
        args = ["-x", "objective-c", "-std=c17", "-ferror-limit=0", "-fobjc-exceptions"]
    else:
        args = ["-x", "objective-c++" if is_objc else "c++", "-std=c++20", "-ferror-limit=0"]
        if is_objc:
            args.append("-fobjc-exceptions")
    if is_objc and metal_inc_dir and "Foundation/" not in src and "Metal/Metal.h" not in src:
        args.extend(["-include", os.path.join(metal_inc_dir, "objc_fwd.h")])
    if sdk_path and sys.platform == "darwin":
        args.extend(["-isysroot", sdk_path])
    args.extend(common_defines)
    for d in repo_include_dirs:
        args.extend(["-I", d])
    return args


def _empty_error_payload(dialect: str, err: str, loc: int = 0, stripped: str | None = None) -> dict[str, Any]:
    out: dict[str, Any] = {
        "dialect": dialect, "parseError": err, "loc": loc,
        "capabilities": [], "coupled": [], "imports": [], "includes": [],
        "moduleExports": [], "moduleImports": [], "types": [], "typeStoredProps": [],
        "publicDecls": [], "functions": [], "publicConstants": [], "highEntropyConstants": [],
        "silentExcepts": [], "inlineImports": [], "hardcodedUserPaths": [],
        "unclosedResources": [], "missingCtxManagers": [], "doors": [], "localStates": [],
        "rawCalls": [], "shaderRefs": [], "directShaderLoaders": [], "dynamicShaderCalls": [],
        "fileStringLiterals": [], "definedShaders": [], "stateRefs": [], "externStates": [],
        "declaredSymbols": [], "definedSymbols": [], "fnQualNames": {}, "fnUsrs": {},
    }
    if stripped is not None:
        out["stripped"] = stripped
    return out


def _read_normalized_source(abs_p: Path) -> tuple[str, bool]:
    """Read UTF-8 text normalizing BOM/CRLF -> LF; return `(src, disk_differs)` so libclang receives exact byte-aligned buffers."""
    disk_bytes = abs_p.read_bytes()
    body = disk_bytes[3:] if disk_bytes.startswith(b"\xef\xbb\xbf") else disk_bytes
    src = body.decode("utf-8", errors="replace").replace("\r\n", "\n").replace("\r", "\n")
    return src, (src.encode("utf-8") != disk_bytes)


def parse_single_cpp(
    api: LibClangAPI,
    idx: Any,
    src: str,
    rel_path: str,
    abs_path: str,
    keep_stripped: bool,
    cc_args_by_file: dict[str, list[str]],
    repo_include_dirs: list[str],
    common_defines: list[str],
    sdk_path: str | None,
    metal_inc_dir: str | None,
    force_unsaved: bool = False,
    repo_root_real: str = "",
) -> dict[str, Any]:
    dialect = detect_dialect(rel_path, src)
    is_metal = dialect == "metal"
    raw_bytes = src.encode("utf-8")
    main_abs = os.path.realpath(abs_path) if os.path.exists(abs_path) else abs_path

    # Only run a lightweight -nostdinc pre-lex when Metal 3, C++20 module/import, or ObjC @import adaptation may be required.
    needs_prelex = (
        (is_metal and any(k in src for k in ("[[", "mesh", "object", "visible", "stitchable")))
        or (not is_metal and "@import" in src)
        or rel_path.lower().endswith((".cppm", ".ixx", ".ccm"))
        or bool(MODULE_LINE_HINT_RE.search(src))
    )
    tokens: list[tuple[int, str, int, int, int, int]] | None = None
    adapted: bytes | None = None
    raw_meta: dict[str, Any] | None = None
    if needs_prelex:
        base_lang = ["-x", "objective-c++", "-std=c++20"] if (dialect == "objcpp" and not rel_path.lower().endswith(".m")) else clang_lang_args_for_path(rel_path)
        lex_args = [*base_lang, "-nostdinc", "-nostdinc++", "-ferror-limit=0", "-Wno-everything"]
        lex_tu = api.parse_tu(idx, main_abs, lex_args, unsaved=(main_abs, raw_bytes), options=TU_LEX_ONLY)
        tokens = api.tokenize_file(lex_tu, main_abs, len(raw_bytes)) if lex_tu is not None else []
        if lex_tu is not None:
            api.dispose_tu(lex_tu)
        raw_meta = scan_raw_tokens_metadata(src, tokens, is_metal)
        has_mods = bool(raw_meta["moduleExports"] or raw_meta["moduleImports"])
        adapted = adapt_source_for_libclang(src, tokens, is_metal, has_mods)

    # Pass an unsaved buffer whenever disk bytes differ (BOM/CRLF) so Clang token byte offsets always align with `src`.
    unsaved = (main_abs, adapted) if adapted is not None else ((main_abs, raw_bytes) if (force_unsaved or not os.path.exists(abs_path)) else None)
    args = build_compile_args(dialect, rel_path, abs_path, src, cc_args_by_file, repo_include_dirs, common_defines, sdk_path, metal_inc_dir)

    tu = api.parse_tu(idx, main_abs, args, unsaved=unsaved)
    if tu is None:
        return _empty_error_payload(dialect, "libclang failed to parse translation unit", max(1, len(src.splitlines())) if src else 0)
    try:
        if tokens is None:
            tokens = api.tokenize_file(tu, main_abs, len(raw_bytes))
        if raw_meta is None:
            raw_meta = scan_raw_tokens_metadata(src, tokens, is_metal)
        caps, coupled, swallow_spans = extract_comment_metadata(tokens)
        stripped = mask_from_clang_tokens(src, tokens) if keep_stripped else None
        collector = DeclCollector(api, tu, rel_path, main_abs, dialect, src, caps, coupled, swallow_spans, raw_meta)
        res = collector.run()
        res["dialect"] = dialect
        if repo_root_real:
            res["includedHeaders"] = api.included_repo_headers(tu, main_abs, repo_root_real)
        if keep_stripped:
            res["stripped"] = stripped
        return res
    finally:
        api.dispose_tu(tu)


def _run_batch_chunk(job: tuple[str, list[str], list[str], bool, list[str], list[str], dict[str, list[str]], str | None, str | None]) -> dict[str, Any]:
    root_str, chunk, strip_list, keep_all, repo_inc_dirs, common_defines, cc_args, sdk_path, metal_inc = job
    root_real = Path(root_str)
    strip_set = set(strip_list)
    api = load_libclang()
    idx = api.create_index()
    part: dict[str, Any] = {}
    try:
        for rel in chunk:
            abs_p = (root_real / rel).resolve()
            if not ((abs_p == root_real or root_real in abs_p.parents) and abs_p.is_file()):
                continue
            try:
                src, disk_differs = _read_normalized_source(abs_p)
            except OSError as exc:
                part[rel] = _empty_error_payload(detect_dialect(rel, ""), f"ReadError: {exc}")
                continue
            want_strip = keep_all or (rel in strip_set)
            part[rel] = parse_single_cpp(
                api, idx, src, rel, str(abs_p), want_strip, cc_args, repo_inc_dirs, common_defines, sdk_path, metal_inc,
                force_unsaved=disk_differs, repo_root_real=root_str,
            )
    finally:
        api.dispose_index(idx)
    return part


def _handle_batch(req: dict[str, Any]) -> dict[str, Any]:
    root_real = Path(req["repo_root"]).resolve()
    files: list[str] = list(req.get("files", []))
    strip_list: list[str] = list(req.get("strip_files", []))
    keep_all = bool(req.get("keep_stripped", False))
    repo_inc_dirs: list[str] = list(req.get("include_dirs", []))
    common_defines: list[str] = list(req.get("common_defines", []))
    cc_args_raw: dict[str, list[str]] = req.get("compile_args", {})
    cc_args = {os.path.realpath(k) if os.path.exists(k) else k: v for k, v in cc_args_raw.items()}
    sdk_path = find_macos_sdk_path() if sys.platform == "darwin" else None
    has_metal_or_objc = any(f.lower().endswith((".metal", ".metalh", ".mm", ".m", ".h")) for f in files)
    metal_inc = ensure_metal_include_dir() if has_metal_or_objc else None

    workers = min(os.cpu_count() or 1, 8)
    if len(files) >= 32 and workers > 1 and "fork" in multiprocessing.get_all_start_methods():
        jobs = [
            (str(root_real), files[i::workers], strip_list, keep_all, repo_inc_dirs, common_defines, cc_args, sdk_path, metal_inc)
            for i in range(workers)
        ]
        out: dict[str, Any] = {}
        with multiprocessing.get_context("fork").Pool(workers) as pool:
            for part in pool.map(_run_batch_chunk, jobs):
                out.update(part)
        return out
    return _run_batch_chunk((str(root_real), files, strip_list, keep_all, repo_inc_dirs, common_defines, cc_args, sdk_path, metal_inc))


def _run_strip_chunk(job: tuple[str, list[str]]) -> dict[str, str]:
    root_str, chunk = job
    root_real = Path(root_str)
    api = load_libclang()
    idx = api.create_index()
    out: dict[str, str] = {}
    try:
        for rel in chunk:
            abs_p = (root_real / rel).resolve()
            if not ((abs_p == root_real or root_real in abs_p.parents) and abs_p.is_file()):
                continue
            try:
                src, _ = _read_normalized_source(abs_p)
                out[rel] = strip_with_clang(api, idx, src, str(abs_p))
            except OSError:
                out[rel] = ""  # allow-swallow unreadable file reported during batch extraction
    finally:
        api.dispose_index(idx)
    return out


def _handle_strip_batch(req: dict[str, Any]) -> dict[str, str]:
    root_real = Path(req["repo_root"]).resolve()
    files: list[str] = list(req.get("files", []))
    workers = min(os.cpu_count() or 1, 8)
    if len(files) >= 64 and workers > 1 and "fork" in multiprocessing.get_all_start_methods():
        jobs = [(str(root_real), files[i::workers]) for i in range(workers)]
        out: dict[str, str] = {}
        with multiprocessing.get_context("fork").Pool(workers) as pool:
            for part in pool.map(_run_strip_chunk, jobs):
                out.update(part)
        return out
    return _run_strip_chunk((str(root_real), files))


def main() -> None:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if len(sys.argv) >= 3 and sys.argv[1] == "--req-file":
        req = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8", errors="replace"))
    else:
        req = json.loads(sys.stdin.read())
    mode = req.get("mode", "batch")
    if mode == "batch":
        # Defer load_libclang() until after fork() inside workers for safe multi-core scaling.
        print(json.dumps({"files": _handle_batch(req)}, separators=(",", ":")))
        return
    if mode == "strip_batch":
        print(json.dumps({"stripped": _handle_strip_batch(req)}, separators=(",", ":")))
        return
    api = load_libclang()
    if mode == "probe":
        print(json.dumps({"version": api.version, "path": api.path}, separators=(",", ":")))
        return
    if mode == "strip":
        idx = api.create_index()
        try:
            res = strip_with_clang(api, idx, req["src"], req.get("rel_path", "snippet.cpp"))
        finally:
            api.dispose_index(idx)
        print(json.dumps({"stripped": res}, separators=(",", ":")))
        return
    idx = api.create_index()
    try:
        rel = req["rel_path"]
        sdk_path = find_macos_sdk_path() if sys.platform == "darwin" else None
        metal_inc = ensure_metal_include_dir() if rel.lower().endswith((".metal", ".metalh", ".mm", ".m", ".h")) else None
        res = parse_single_cpp(api, idx, req["src"], rel, rel, True, {}, [], [], sdk_path, metal_inc)
    finally:
        api.dispose_index(idx)
    print(json.dumps(res, separators=(",", ":")))


if __name__ == "__main__":
    main()
