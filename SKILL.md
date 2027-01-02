---
name: tectum
description: Navigate TypeScript, JavaScript, Python, and C/C++20/Objective-C++/Metal codebases with a live architectural and dataflow map (`compact`, `area`, `flow`) and enforce deterministic layer, SSOT, dedup, and anti-weakening checks (`tectum check`). Use for unfamiliar areas, multi-file features, refactors, or setting up architectural guardrails.
---

# Tectum Skill

Use `tectum` to orient in substantial codebases without blind `grep`/`find` sweeps and to enforce deterministic architectural boundaries (`0` LLM calls).

## Setup (If `.tectum/contract.json` Does Not Exist)

```bash
npm install -D @078sky/tectum  # or `npm install -g @078sky/tectum` for pure-Python repos
npx tectum init                # safe: scaffolds .tectum/contract.json + templates without changing git config
npx tectum compact             # inspect detected layers, entry doors, and fan-in hubs
npx tectum check --no-cache    # requires >= 1 source file under scan_roots
```

- Optional `init` flags: `--lang <typescript|python|cpp|both|a,b> --src-root <path> --strict`. See `docs/CONTRACT.md` for all `.tectum/contract.json` options.
- Python repositories require `python3` (`python` on Windows) in `PATH` or `TECTUM_PYTHON`. C/C++/ObjC++/Metal repositories additionally require system `libclang` (macOS: `xcode-select --install`; Ubuntu/Debian: `libclang-dev`; Windows: LLVM; or `TECTUM_LIBCLANG`).
- **Opt-in Git hooks:** After tuning `.tectum/contract.json`, run `npx tectum init --install-hooks` (or `git config core.hooksPath .githooks`). Requires `git init`, protects `main`/`master` (commit on a feature branch), and enforces clean staged scanned files in `pre-commit`. For **Husky / Lefthook** repos, do not overwrite `core.hooksPath`; invoke `npx tectum git-guard pre-commit` from your existing hook scripts instead.
- **Agent `PreToolUse` hooks:**
  - **Claude Code / Antigravity:** Copy `hooks.PreToolUse` from `.agents/hooks.json` into `.claude/settings.json`.
  - **Cursor:** Create `.cursor/hooks.json`:
    ```json
    {
      "version": 1,
      "hooks": {
        "preToolUse": [
          {
            "matcher": "Shell|Write|Edit|Delete",
            "command": "npx tectum agent-guard --format cursor"
          }
        ]
      }
    }
    ```

## Core Commands

| Command | When to Use |
|---|---|
| `npx tectum compact` | First look at an unfamiliar repo: layers, entry doors, fan-in hubs, and dataflow counts. |
| `npx tectum area <topic>` | Locate files, classes, functions, constants, and `file:line` symbol importers for a module or symbol. |
| `npx tectum flow <target>` | Trace incoming callers (prod + `[test]`), direct calls, state readers/writers, and loop-I/O. Supports `file::symbol`. |
| `npx tectum catalog` | Compact public symbol index across production files. |
| `npx tectum check --no-cache` | Run all deterministic contract gates before committing (`exit 0` iff `0` violations). |

All five core commands above accept `--root <dir>`, `--contract <file>`, `--no-cache`, and `--json`.

## Operating Rules

1. **Map first on unfamiliar or multi-file work:** Run `area <topic>` or `flow <target>` before scanning directories with `grep`/`find`, then open only the exact files and lines returned.
2. **Direct open on narrow lookups:** If a stack trace already gives an exact `file:line`, or you need a literal config string / log message / non-code file (YAML, TOML, Markdown), go directly to the file or use `grep`.
3. **Respect SSOT & layer boundaries:** Check existing types, constants, and state owners before creating new ones.
4. **Never weaken the contract:** Fix violations via the `FIX:` hints from `tectum check`. Do not bypass git hooks (`--no-verify`) or loosen `.tectum/contract.json` thresholds.
