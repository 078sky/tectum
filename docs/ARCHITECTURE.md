# Tectum Architecture

Tectum enforces a strict 5-tier (6-layer) DAG on itself via [`.tectum/contract.json`](../.tectum/contract.json) (`node dist/src/cli.js check --no-cache` = `0` violations):

```text
L4_CLI          src/cli.ts, src/index.ts
                  │
                  ├──► L3_Guards     src/guards/{agent-guard,agent-guard-git,git-guard,git-guard-diff,stamp-store}.ts
                  ├──► L3_Templates  src/templates/{scaffold,detect}.ts
                  ▼
L2_Engine       src/engine/{build-map,cache-schema,baseline-reconcile,gate,gate-checks,naming-checks,quality-checks,orphan-checks,broken-calls,py-reexports,views,views-area,views-query}.ts
                  │
                  ▼
L1_Extractors   src/extractors/{protocol,registry}.ts
                src/extractors/languages/*   (isolated_siblings!)
                  ├── typescript/{index,program,symbols,dataflow,hygiene,comments,ast-utils,cjs-exports,effects,ts-cache,ts-lightweight}.ts
                  ├── python/{index,dataflow}.ts + stdlib AST bridge:
                  │   {ast-bridge,_py_parser,_py_types,_py_calls,_py_dataflow,_py_hygiene,_py_strip}.py
                  └── cpp/{index,dialect,types,resolve}.ts + official libclang AST bridge:
                      {clang-bridge,_clang_ffi,_clang_metal,_clang_strip,_clang_body,_clang_decls}.py
                  │
                  ▼
L0_Core         src/core/{ir,glob,graph,dedup,contract,contract-fs,ratchet,ratchet-layers,ratchet-rules}.ts
                (0 external dependencies — typescript & child_process forbidden)
```

---

## Key Invariants

- **Zero external dependencies in `L0_Core`:** Unified `GraphIR` types, POSIX glob matching, iterative Tarjan SCC + Johnson cycle enumeration, shingle/type/constant dedup, fail-closed contract loading and safe symlink-aware FS walking (`contract.ts`, `contract-fs.ts`), and the modular anti-weakening ratchet (`ratchet.ts`, `ratchet-layers.ts`, `ratchet-rules.ts`) all run in pure TypeScript with `0` third-party dependencies.
- **Isolated Language Adapters (`isolated_siblings`):** `src/extractors/languages/typescript/` (TypeScript Compiler API + sharded incremental AST cache), `src/extractors/languages/python/` (chunked-batch `python3` stdlib `ast` bridge), and `src/extractors/languages/cpp/` (official `libclang` AST + `clang_tokenize` bridge for C++20/ObjC++/Metal with `compile_commands.json`/CMake/USR resolver and sharded incremental cache) cannot import each other; all emit the unified `GraphIR` schema.
- **Official Compiler / Standard AST Only (No Homemade Language Parsers):** Every language extractor MUST use the language's official compiler or standard AST library (e.g., `typescript` Compiler API for TS/JS, `python3` stdlib `ast` via single-spawn bridge for Python, `libclang`/`clang` + `xcrun metal` for C++/ObjC++/Metal, `go/parser` for Go, `syn`/`rustc` for Rust, `SwiftSyntax`/`swiftc` for Swift) and fail closed when that toolchain is unavailable. Homemade lexers, token/regex parsers, and repo-specific symbol/macro heuristics are forbidden — Tectum must produce standard, project-agnostic results across any codebase in that language. For languages with mandatory preprocessing or type-dependent name resolution (such as C++/ObjC++/Metal), syntax-only parsers without a preprocessor are also insufficient.
- **Modular Engine & Guards:** Contract evaluation (`gate.ts`, `gate-checks.ts`, `naming-checks.ts`, `quality-checks.ts`, `broken-calls.ts`, `baseline-reconcile.ts`), budgeted map views (`views.ts`, `views-area.ts`, `views-query.ts`), and git/agent guards (`git-guard.ts`, `git-guard-diff.ts`, `stamp-store.ts`, `agent-guard.ts`, `agent-guard-git.ts`) are split along cohesive responsibilities to keep every module readable under `max_file_loc: 700`, `max_function_loc: 150`, and `max_dir_files: 15`.
- **Programmatic Extensibility:** `buildRepoGraph()` and `evaluateContract()` accept an optional `extractors?: readonly LanguageExtractor[]` parameter so external callers can plug in custom extractors without modifying the built-in registry.
- **Optional Lean 4 Formal-Verification Prototype:** [`experiments/lean4-ratchet/`](../experiments/lean4-ratchet/README.md) contains a standalone 0-`sorry` Lean 4 model of 5 core ratchet monotonicity properties plus a local differential oracle (`tests/ratchet-drt.test.ts` runs 1,000 randomized contract diffs when Lean is built locally and skips cleanly in default CI).

---

## Adding a New Language

Adding built-in support for a new language (e.g., Go, Rust, Swift, or C++) requires updating each of the following touchpoints:

0. **Use the language's official compiler or standard AST API (mandatory — zero homemade parsers):**
   - Pick the canonical compiler/stdlib AST backend for the language (e.g., `typescript` Compiler API for TS/JS, `python3` stdlib `ast` for Python, `libclang`/`clang` + `xcrun metal` for C++/ObjC++/Metal, `go/parser` + `go/types` for Go, `syn`/`rustc` for Rust, `SwiftSyntax`/`swiftc` for Swift).
   - Connect via either an official JS/TS compiler package or a single-spawn persistent/chunked bridge to the language's standard toolchain (the same pattern as `src/extractors/languages/python/ast-bridge.py`), backed by Tectum's sharded incremental cache.
   - Fail closed with a clear actionable error when the required language toolchain is missing (never silently degrade to regexes).
   - **Never** write a homemade lexer/token parser, hand-rolled preprocessor, or project-specific name/library/macro allowlist — the extractor must work identically on any standard codebase in that language.
1. **Implement `LanguageExtractor` (`src/extractors/languages/<lang>/index.ts`):**
   - Satisfy the `LanguageExtractor` interface in `src/extractors/protocol.ts` (`name`, `extensions`, `parserLabel`, `extractBatch`, `parseSource`, `stripCommentsAndStrings`, and optional `stripBatch`).
   - Construct each `FileInfo` with `emptyFileInfo()` from `src/core/ir.ts` and tag the entrypoint with `// @capability: extractors.<lang>`.
   - **Important:** `buildRepoGraph` does not call `classifyLayer()` on your behalf — `extractBatch()` must assign `info.layer = classifyLayer(rel, contract)` on every `FileInfo` and populate `fromLayer` / `toLayer` on emitted `DependencyEdge`s (otherwise `tectum check` reports `unassigned_file`).
2. **Register the extractor (`src/extractors/registry.ts`):**
   - Import `create<Lang>Extractor` and add it to `builtinExtractors()`.
3. **Update core language metadata & cache invalidation:**
   - `src/core/contract.ts`: Add canonical aliases to `CANON_LANG_ALIASES`.
   - `src/core/contract-fs.ts`: Add default extensions to `DEFAULT_SCAN_EXTENSIONS` if the language should be scanned when `scan_extensions` is omitted.
   - `src/core/ratchet.ts`: Update `effectiveLanguages()` extension-to-language inference so contracts omitting `languages` ratchet accurately.
   - `src/core/glob.ts`: Add language-specific test file patterns (e.g., `_test.go`, `*_test.rs`) to `TEST_FILE_SUFFIXES` / `isTestFilePath()` so tests are excluded from production-only hygiene rules and tagged `[test]` in views.
   - `src/engine/build-map.ts`: If module resolution depends on project manifests (e.g., `go.mod`, `Cargo.toml`), include them in `collectConfigFilesForHash()` for sound cache invalidation.
4. **Update project scaffolding & CLI (`src/templates/scaffold.ts`, `src/cli.ts`):**
   - Extend `TectumLang`, repository language/root auto-detection, starter excludes/contract generation, and `--lang` flag parsing.
5. **Expose public API (`src/index.ts`):**
   - Re-export `create<Lang>Extractor` from the curated package barrel.
6. **Build & CI packaging (`scripts/build.mjs`, `.github/workflows/tectum.yml`):**
   - If the extractor bundles an external runtime bridge (like the Python `ast-bridge.py` helper modules), copy those files into `dist/` during build and add syntax/lint checks to CI.
7. **Update dogfood contract (`.tectum/contract.json`):**
   - Declare `"extractors.<lang>": { "owner_layer": "L1_Extractors", "single_owner": true, "scope": "..." }` under `capabilities` so `tectum check` recognizes the new `@capability` tag.
8. **Add RED-proof tests (`tests/`):**
   - Cover imports/edges, cycles, dedup, dataflow, hygiene, comment/string stripping, and negative-control gate violations checking exact `rule` and `detail`.

---

## Related Docs

- [Contract Schema Reference](CONTRACT.md) — every `.tectum/contract.json` key, inline annotation, and ratchet rule.
- [Contributing Guide](../CONTRIBUTING.md) — prerequisites, `npm run check`, RED-proof testing, and PR workflow.
- [Protocol](PROTOCOL.md) — operational verification principles.
