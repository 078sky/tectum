# Contributing to Tectum

Thanks for your interest in contributing to **Tectum**! Tectum is designed to stay lean, deterministic, and easy to audit (`1` runtime dependency, `0` LLM calls).

---

## Prerequisites

- **Node.js:**
  - **Runtime (`dist/src/cli.js`):** Node `>= 20.0.0` (verified in CI via the `smoke-node20` job).
  - **Development & Tests (`npm test` / `npm run check`):** Node **`>= 22.18`** (Node `24` recommended; see [`.nvmrc`](.nvmrc)) because the test suite runs TypeScript directly via `node --test`.
- **Python:** `python3 >= 3.8` (`python` on Windows, or set `TECTUM_PYTHON=/path/to/python3`) for Python extractor syntax checks and Python/libclang bridge tests.
- **Clang (`libclang`):** Official LLVM/Apple `libclang` shared library (macOS: Xcode Command Line Tools; Ubuntu/Debian: `sudo apt-get install libclang-dev`; Windows: LLVM; or set `TECTUM_LIBCLANG=/path/to/libclang`) for the C++20/ObjC++/Metal AST extractor.
- **Lean 4 (optional):** Only needed if you want to build and run the standalone formal-verification differential oracle under [`experiments/lean4-ratchet/`](experiments/lean4-ratchet/README.md). `tests/ratchet-drt.test.ts` automatically skips when Lean is not installed.

---

## Local Setup & Full Check

```bash
nvm use          # optional: selects Node 24 from .nvmrc
npm ci
npm run check
```

`npm run check` runs the full verification pipeline:

1. `npm run typecheck` (`tsc --noEmit`, strict TypeScript)
2. `npm run lint` (`biome lint --error-on-warnings`)
3. `npm run lint:dead` (`knip` dead-code & unused-export audit)
4. `npm run lint:py` (`scripts/build.mjs --py-compile` across the Python extractor modules)
5. `npm run build` (`scripts/build.mjs` compiles `dist/src/` and copies the Python AST bridge)
6. `node dist/src/cli.js check --no-cache` (Tectum dogfooding its own contract)
7. `npm test` (`node --test`; also auto-builds via `pretest` if `dist/` is missing)

> **Fresh clone note:** `dist/` is gitignored. `npm test` auto-builds if `dist/` is missing, while invoking `node dist/src/cli.js compact` / `area` / `flow` / `check` directly requires `npm run build` first.

---

## Self-Dogfooding & Architecture Rules

Tectum dogfoods **both TypeScript and Python** through its own [`.tectum/contract.json`](.tectum/contract.json). See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the full module map and [`docs/CONTRACT.md`](docs/CONTRACT.md) for the contract schema.

Key boundaries enforced on every PR:

- **Strict 6-layer DAG:** `L0_Core -> L1_Extractors -> L2_Engine -> L3_Guards / L3_Templates -> L4_CLI`.
- **Zero external dependencies in `L0_Core`:** `typescript` and `child_process` imports are forbidden in `src/core/`.
- **Isolated language adapters (`isolated_siblings`):** Extractors under `src/extractors/languages/*` cannot import each other.
- **Official compiler / standard AST only:** Every language extractor MUST parse through the language's official compiler or standard AST library (`typescript` Compiler API for TS/JS, `python3` stdlib `ast` for Python, `libclang`/`clang` + `xcrun metal` for C++/ObjC++/Metal, `go/parser` for Go, `syn`/`rustc` for Rust, `SwiftSyntax`/`swiftc` for Swift) and fail closed if that toolchain is unavailable. Homemade lexers, custom token/regex parsers, and project-specific heuristics are not accepted.
- **Size, dataflow & hygiene budgets:** `max_function_loc: 150`, `max_file_loc: 700`, `max_dir_files: 15`, `forbid_multi_writer_state`, `forbid_silent_except`, `forbid_missing_context_manager`, `forbid_broken_calls`, `forbid_private_imports`, `forbid_hardcoded_user_paths`, and structural dedup.
- **Anti-weakening ratchet:** Never weaken `.tectum/contract.json` or add entries to `exceptions` to make a check pass.

---

## Testing Expectations (RED-Proof Discipline)

Every new contract rule, extractor fix, or guard defense must include a **RED-proof test**:

1. **Negative control (RED):** Construct a minimal fixture that violates the invariant and assert both the exact violation `rule` (or guard error) **and** the specific `detail` message.
2. **Positive control (GREEN):** Verify that valid code or safe commands pass with zero false positives.
3. **Cross-platform hygiene:** Avoid Unix-only assumptions in path handling or subprocess spawning (use POSIX `/` normalization for `GraphIR` keys and `process.execPath` when invoking Node scripts in tests).

---

## Pull Request Workflow

1. Create a feature branch off `main` (do not commit directly to `main`).
2. *(Optional)* Activate the repo's local git hooks to run the same pre-commit and pre-push checks locally:
   ```bash
   git config core.hooksPath .githooks
   ```
   *(Note: `.githooks/pre-commit` blocks direct commits on `main`/`master` and rejects partial-index drift on scanned files — stage or stash changes before committing.)*
3. Keep changes focused, readable, and free of brittle one-off regex bloat or project-specific heuristics. If adding or revising a language extractor, use the language's official compiler / standard AST API and follow the complete checklist in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md#adding-a-new-language).
4. Run `npm run check` and confirm `0` violations and all tests pass before opening your PR.
