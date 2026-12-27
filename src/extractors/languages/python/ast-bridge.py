"""Clean stdlib Python AST batch extractor entrypoint emitting unified Tectum GraphIR JSON."""

from __future__ import annotations

import json
import multiprocessing
import os
import sys
from pathlib import Path
from typing import Any

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from _py_parser import make_empty_file_info, parse_py_file  # noqa: E402
from _py_strip import strip_py  # noqa: E402

sys.setrecursionlimit(max(sys.getrecursionlimit(), 10000))


def _is_relative_to(p: Path, root: Path) -> bool:
    try:
        p.relative_to(root)
        return True
    except ValueError:
        return False


def _handle_strip_batch(root_real: Path, files: list[str]) -> dict[str, str]:
    s_out: dict[str, str] = {}
    for rel in files:
        try:
            p = (root_real / rel).resolve()
            if _is_relative_to(p, root_real) and p.is_file():
                s_out[rel] = strip_py(p.read_text(encoding="utf-8-sig", errors="replace"))[0]
        except OSError:
            s_out[rel] = ""  # allow-swallow unreadable file reported as parseError in batch extraction
    return s_out


def _parse_chunk(args: tuple[str, list[str], bool]) -> dict[str, Any]:
    root_str, files, keep_stripped = args
    root_real = Path(root_str)
    out: dict[str, Any] = {}
    for rel in files:
        try:
            p = (root_real / rel).resolve()
            if not (_is_relative_to(p, root_real) and p.is_file()):
                continue
            src = p.read_text(encoding="utf-8-sig", errors="replace")
        except OSError as exc:
            out[rel] = make_empty_file_info(rel, 0, f"{type(exc).__name__}: {exc}", keep_stripped)
            continue
        out[rel] = parse_py_file(src, rel, keep_stripped)
    return out


def _handle_batch(root_real: Path, files: list[str], keep_stripped: bool) -> dict[str, Any]:
    workers = min(os.cpu_count() or 1, 8)
    if len(files) >= 80 and workers > 1 and "fork" in multiprocessing.get_all_start_methods():
        root_str = str(root_real)
        chunks = [(root_str, files[i::workers], keep_stripped) for i in range(workers)]
        out: dict[str, Any] = {}
        with multiprocessing.get_context("fork").Pool(workers) as pool:
            for part in pool.map(_parse_chunk, chunks):
                out.update(part)
        return out
    return _parse_chunk((str(root_real), files, keep_stripped))


def main() -> None:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    req = json.loads(sys.stdin.read())
    mode = req.get("mode", "batch")
    if mode == "strip":
        print(json.dumps({"stripped": strip_py(req["src"])[0]}, separators=(",", ":")))
        return
    if mode == "strip_batch":
        root_real = Path(req["repo_root"]).resolve()
        print(json.dumps({"stripped": _handle_strip_batch(root_real, req.get("files", []))}, separators=(",", ":")))
        return
    if mode == "single":
        print(json.dumps(parse_py_file(req["src"], req["rel_path"], True), separators=(",", ":")))
        return
    root_real = Path(req["repo_root"]).resolve()
    keep = bool(req.get("keep_stripped", False))
    print(json.dumps({"files": _handle_batch(root_real, req.get("files", []), keep)}, separators=(",", ":")))


if __name__ == "__main__":
    main()
