# Tectum

[![npm version](https://img.shields.io/npm/v/@078sky/tectum)](https://www.npmjs.com/package/@078sky/tectum)
[![CI](https://github.com/078sky/tectum/actions/workflows/tectum.yml/badge.svg)](https://github.com/078sky/tectum/actions/workflows/tectum.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/078sky/tectum/blob/main/LICENSE)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)

**Stop AI coding agents from exploring your codebase blind, duplicating logic, and slowly rotting your architecture.**

AI agents feel effortless on small repos, then lose the plot past a few dozen files — burning context on blind `grep`/`find` sweeps, re-declaring models created 7 PRs ago, bloating functions past 100 branches, and shipping upward layer leaks that still pass unit tests.

**Tectum** is a zero-infra CLI for TypeScript, JavaScript, Python, and C/C++20/Objective-C++/Metal (`Node >= 20`, `1` runtime dependency, `0` LLM calls) for `Claude Code`, `Codex`, `Cursor`, and `Antigravity`. It gives agents a live ~3 KB architecture map instead of blind search, enforces deterministic SSOT/layer/dataflow gates in CI and git hooks, and blocks agents from weakening rules or bypassing checks.

---

## What It Looks Like

Run `tectum compact` or `tectum area <topic>` to orient in one call instead of running a dozen blind `grep`/`find` commands:

```text
$ npx tectum compact
# Tectum Map (51 files, 195 edges, 2 doors, 0 states)

## Active Rules
  - layers: L0_Core -> L1_Extractors -> L2_Engine -> L3_Guards -> L3_Templates -> L4_CLI | limits: file<=700L, fn<=150L, dir<=15f

## Layers
  - L0_Core: 9 file(s), 4216 LOC
  - L1_Extractors: 22 file(s), 7837 LOC
  - L2_Engine: 12 file(s), 4691 LOC
  ...

## Top Hubs (fan-in)
  - src/core/ir.ts (in=38, out=0)
  - src/core/glob.ts (in=23, out=0)
  - src/core/contract.ts (in=22, out=3)
```

Before code commits or merges, `tectum check` catches architectural drift that compiles cleanly and passes unit tests — with concrete `FIX:` hints:

```text
$ npx tectum check
tectum check FAIL — 3 violation(s):
  [layer_edge] src/core/money.ts (L0_Core) -> src/services/billingService.ts (L1_Services) via [createInvoice] | FIX: Allowed targets for L0_Core: [L0_Models].
  [function_clone] src/services/compliance.ts:84 'anonymizeCustomer' (29L) is a 86% structural clone of src/services/compliance.ts:41 'suspendCustomer' (27L) | FIX: Extract a shared helper instead of duplicating logic.
  [type_duplicate] src/models/executive.ts:12 'ExecutiveCreditExposure' is 100% structurally identical to src/models/credit.ts:8 'CreditExposure' (shared fields: customer_id, limit_cents, used_cents) | FIX: Reuse or extend 'CreditExposure' in src/models/credit.ts.
```

---

## Quick Start

**With an AI coding agent (`Claude Code`, `Codex`, `Cursor`, `Antigravity`):**

```text
Install and configure tectum in this repo by reading https://raw.githubusercontent.com/078sky/tectum/main/llms.txt
```

### Step 1 — Safe Local Setup (No Git Hook Mutations)

Works on **both greenfield and existing brownfield repos**: on existing codebases, `tectum init` automatically snapshots pre-existing violations into `.tectum/baseline.json` so day-1 `tectum check` passes (`0` noise on untouched legacy code) while blocking every **new** violation or regression.

```bash
# 1. Install (Node >= 20; pure-Python repos can use `npm install -g @078sky/tectum` to avoid adding package.json)
npm install -D @078sky/tectum

# 2. Auto-detect TS/JS, Python, C/C++20/ObjC++/Metal, or mixed roots and scaffold .tectum/contract.json, AGENTS.md, and hook templates
#    Optional overrides: --lang <typescript|python|cpp|both|a,b> --src-root <path> --strict
npx tectum init

# 3. Orient before editing unfamiliar or multi-file areas
npx tectum compact                       # layers, active rules, domain models, entry doors, fan-in hubs
npx tectum area auth                     # ranked files, symbols, schemas, file:line importers
npx tectum flow auth::verify_token       # incoming callers, call chains, state R/W, loop-I/O
npx tectum catalog                       # capability & public symbol summary

# 4. Run the deterministic contract gate (exit 0 iff 0 new violations; supports --json)
npx tectum check --no-cache
```

<details>
<summary><strong>Example <code>.tectum/contract.json</code> (plain readable JSON, no custom DSL)</strong></summary>

```json
{
  "schema_version": 2,
  "languages": ["typescript"],
  "scan_roots": ["src"],
  "layers": [
    { "id": "L0_Models", "rank": 0, "globs": ["src/models/**"], "allow": [] },
    { "id": "L0_Core", "rank": 1, "globs": ["src/core/**"], "allow": ["L0_Models"] },
    { "id": "L1_Services", "rank": 2, "globs": ["src/services/**"], "allow": ["L0_Models", "L0_Core"] },
    { "id": "L2_App", "rank": 3, "globs": ["src/**"], "allow": ["L0_Models", "L0_Core", "L1_Services"] }
  ],
  "data_boundaries": { "forbid_multi_writer_state": true },
  "dedup": { "forbid_type_duplicates": true, "forbid_function_clones": true, "forbid_duplicate_constants": true },
  "hygiene": { "max_function_loc": 150, "max_file_loc": 700, "forbid_silent_except": true }
}
```

See the full [Contract Schema Reference](https://github.com/078sky/tectum/blob/main/docs/CONTRACT.md) for all options (`isolated_siblings`, `capabilities`, `effects`, `allowed_cycles`, `hooks`).

</details>

### Step 2 — Opt-In Hardening (Git Hooks & Agent `PreToolUse` Seatbelt)

**Git Hooks (`pre-commit`, `pre-merge-commit`, `pre-push`):**

Once your contract passes cleanly and you want mechanical anti-weakening enforcement on commits and pushes:

```bash
# Either during init or later:
npx tectum init --install-hooks
# equivalent to: git config core.hooksPath .githooks
```

> **Before enabling `.githooks`:**
> - Requires an initialized git repo (`git init`), protects `main`/`master` by default (commit changes on a feature branch), and checks for partial-index drift on scanned files during `pre-commit` (stage or stash dirty scanned files before committing).
> - **Already using Husky or Lefthook?** `--install-hooks` sets `git config core.hooksPath .githooks`, which overrides Husky/Lefthook's `core.hooksPath`. Instead of `--install-hooks`, call `npx tectum git-guard pre-commit` (and `pre-push` / `pre-merge-commit`) from your existing Husky or Lefthook hook scripts.

**Agent `PreToolUse` Seatbelt (`Claude Code`, `Antigravity`, `Cursor`):**

- **Claude Code / Antigravity:** Copy the `hooks.PreToolUse` block from `.agents/hooks.json` into `.claude/settings.json` (invokes `tectum agent-guard`).
- **Cursor:** Create `.cursor/hooks.json` using Cursor's native `preToolUse` schema (`--format cursor`):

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

---

## How Tectum Works

Tectum adds three deterministic layers on top of your existing compiler and linter — no hosted index, no background daemon, and no extra LLM calls:

1. **Compact architectural maps (`compact`, `area`, `flow`)** — budgeted ~3 KB cards built from AST + incremental sharded cache so agents see layers, schemas, callers, and `file:line` importers upfront (token savings are a downstream effect of not exploring blind).
2. **Deterministic SSOT, complexity & boundary gates (`check`)** — catches duplicate models, function clones, magic constants, multi-writer state, silent exceptions, layer leaks, and circular imports before code merges.
3. **Anti-weakening guardrails (`ratchet`, `git-guard`, `agent-guard`)** — blocks agents from loosening `.tectum/contract.json` or `.tectum/baseline.json`, pushing directly to protected branches, or bypassing hooks with `--no-verify` (backed by an optional standalone [Lean 4 prototype](https://github.com/078sky/tectum/tree/main/experiments/lean4-ratchet) modeling 5 core ratchet monotonicity properties and a local 1,000-diff differential oracle).

---

## Benchmarks at a Glance

Evaluated across **1,772 isolated A/B runs** on **6 full benchmark suites** (`Claude Opus 5.6`, `Gemini Pro`, `Gemini Flash` · `Claude Code` & `Antigravity` · Python & TypeScript · zero leaks, official graders only). All comparisons read left-to-right as **`Baseline → +Tectum`**:

![Tectum Benchmark Impact across RefactorBench and SWE-EVO](https://raw.githubusercontent.com/078sky/tectum/main/docs/assets/benchmark-impact.svg)

| Benchmark (Full Splits) | Model / Runtime | Code Quality & Accuracy (`Base → Tectum`) | Efficiency & Cost (`Base → Tectum`) |
|---|---|---|---|
| **`microsoft/RefactorBench`** (`100/100`, `9` Py repos) | Gemini Flash · Antigravity | Pass **`74.3% → 76.0%`** (`0/100` reg); beats Google SpannerCG (`74.0% → 76.0%`) | Tokens **`-29.8%`** (`p=0.0001`), Blind grep **`-47.9%`** (`0/100` reg); **`-16.4%`** tok vs SpannerCG |
| **`Fsoft-AIC/SWE-EVO`** (`48/48` Docker, `7` Py repos) | Gemini Flash · Antigravity | Resolve **`23.6% → 29.2%`** (`+5.6 pp`, `0/48` reg) | Tokens **`-14.3%`** (`p=0.0001`), Turns **`-17.2%`**, Wall **`-18.9%`** |
| **`SlopCodeBench`** (`36/36`, `196` checkpoints, `--strict`) | Claude Opus 5.6 · Claude Code | Peak complexity **`39.2 → 23.7` (`-39.6%`**, `12/12` Hard wins **`-52.7%`**); `C901` **`-60%`**, `BLE001` **`-58%`**; full-pass `27 → 29` | Blind grep **`-8.6%`**, Timeouts **`-25%`**, Cost `~+14.5%` corr. (`+18.0%` raw) for strict modularization |
| **`20-PR Drift + Red-Team`** (`k=3`, `60` PR pairs) | Claude Opus 5.6 · Claude Code | **`0`** violations, `60/60` `tsc`, **`-9.0%` leaner code** (`3/3` reps), **`12/12`** Red-Team attacks blocked | Cost **`-9.4%`** (`p=2e-5`, `47/60` wins; late PRs **`-12.9%`**), Blind grep **`-56.4%`**, Reads **`-19.1%`** |
| **`10-PR Drift Marathon`** (`300 → 324` TS files) | Gemini Pro & Flash · Antigravity | Violations **`6 → 0`** (Pro), **`3 → 0`** (Flash); caught mid-PR clones & model dupes (`20/20` tests) | Blind grep **`-87.4%`**, `-2.2%` less code bloat (`4,201 → 4,102L` / `4,037 → 3,954L`) |
| **`FeatureBench Lite` (CPU)** (`21/21 × 2`, `42` pairs) | Claude Opus 5.6 · Claude Code | Resolve **`30/42 → 30/42`** (`71.4%` parity); caught circular legacy imports & helper clones (`0` legacy false blocks) | All 21 (`v0.1.2`): parity (`+0.4%` tok, `+3.9%` cost); Run 2 non-`mlflow` (`8` repos / `14` tasks): **`-15.0%`** tok, **`-4.1%`** cost, **`-5.5%`** wall |

**[→ Full benchmark report: what changed in the code, charts, per-tier tables, SpannerCG head-to-head & honest limits (`benchmarks/README.md`)](https://github.com/078sky/tectum/blob/main/benchmarks/README.md)**

---

## Architecture & Language Support

Tectum's starter contract organizes codebases into strict one-way **Architectural Layers** (`L2_App → L1_Services → L0_Core → L0_Models`, imports only downward, zero cycles) and enforces invariants across five planes (**Data & Models**, **Logic & Dedup**, **Effects & State**, **Flow & Entrypoints**, and **Boundaries & Anti-Bypass**) over a unified `GraphIR`:

![Tectum Layered Architecture and Language Support](https://raw.githubusercontent.com/078sky/tectum/main/docs/assets/architecture-layers.svg)

<details>
<summary><strong>Detailed language support matrix (TypeScript/JS vs Python vs C/C++20/ObjC++/Metal)</strong></summary>

| Capability | TypeScript / JavaScript | Python (`python3` stdlib `ast`) | C / C++20 / ObjC++ / Metal (`libclang`) |
|---|---|---|---|
| Dependency graph, layers, `isolated_siblings`, `parse_error` | **Full** (`tsconfig`/`jsconfig`, monorepo workspaces, CJS/ESM/AMD) | **Full** (relative imports, packages, `__init__.py`, PEP 420) | **Full** (`#include`/`#import`/`@import`, C++20 modules, `compile_commands.json` + CMake include discovery) |
| Cycles (Tarjan SCC + Johnson: runtime vs type-only) | **Full** | **Full** (`if TYPE_CHECKING:`) | **Full** (header/module/shader dependency graph) |
| Structural dedup (`type_duplicate`, `function_clone`, `duplicate_constant`) | **Full** (`interface`, `Readonly<{...}>`, Zod, classes) | **Full** (`dataclass`, Pydantic, `TypedDict`, classes) | **Full** (`struct`/`class`/`union`, template-specialization identity, ABI padding filter, header-hoist FIX hints) |
| Hygiene (`silent_except`, resource leaks, size caps, `public_api_boundary`, `low_cohesion_module`) | **Full** | **Full** + cross-file `broken_call` (kwargs / tuple unpack) | **Full** (`fopen`/`dlopen`/Metal encoders & command buffers, private `detail`/`internal` headers, `catch (...)`) |
| Entry doors (`compact`, `flow`) | **Full** (HTTP/Express/Hono, tRPC, Next.js, Remix, Electron IPC, CLI) | **Full** (FastAPI/Flask, Click/Typer, `@mcp.tool`, `__main__`) | **Full** (`main()`, `extern "C"`, Metal `kernel`/`vertex`/`fragment`/`mesh`/`object` shaders) |
| **Dataflow map (`flow`: cross-file `callEdges`, `loop-I/O`, types)** | **Full** (TypeScript Compiler API + type inference) | **Full for calls & annotations** (`callEdges`, `loop-I/O`; unannotated values stay `unknown` without `mypy`/`pyright`) | **Full** (libclang USR call resolution, host→Metal shader dispatch links, POSIX/ObjC I/O effects) |
| **Single-Writer state (`forbid_multi_writer_state` across files)** | **Full** (`Map`/`Set`, Zustand, nanostores, module globals) | **Full** (module collections, `global` singletons, cross-file mutations) | **Full** (globals, `extern`, class statics, TU-scoped `static`, function-local `static`/`thread_local`) |
| Anti-weakening `ratchet` on `.tectum/contract.json` & `baseline.json` + `git-guard` | **Full** (optional local Lean 4 5-property DRT oracle) | **Full** | **Full** |

> **C/C++/ObjC++/Metal prerequisite:** requires system `libclang` (macOS: `xcode-select --install`; Ubuntu/Debian: `sudo apt-get install libclang-dev`; Windows: LLVM; or `TECTUM_LIBCLANG=/path/to/libclang`). Pure TS/JS/Python repos do **not** require `libclang`.

</details>

### Adding New Languages

Tectum's engine, map views, dedup detectors, contract gate, and ratchet all operate on a **language-agnostic `GraphIR`** — language parsing is isolated behind a single `LanguageExtractor` interface ([`src/extractors/protocol.ts`](https://github.com/078sky/tectum/blob/main/src/extractors/protocol.ts)). Adding Go, Rust, Java, or C# requires zero changes to the core engine:

- **Programmatic plugin (no fork needed):** Implement `LanguageExtractor` (`extractBatch`, `parseSource`, `stripCommentsAndStrings` — assigning `classifyLayer(rel, contract)` on emitted `FileInfo` and edges, with matching `scan_extensions` in `.tectum/contract.json`) and pass it to `buildRepoGraph()` or `evaluateContract()`:

```ts
import { evaluateContract, loadContract, type LanguageExtractor } from "@078sky/tectum";

const goExtractor: LanguageExtractor = {
  name: "go",
  extensions: [".go"],
  parserLabel: "go/parser",
  extractBatch(repoRoot, relFiles, contract) { /* emit FileInfo + edges */ },
  parseSource(src, relPath) { /* parse single snippet */ },
  stripCommentsAndStrings(src) { /* mask comments/strings for effect rules */ },
};

const contract = loadContract(".");
const result = evaluateContract(".", contract, { extractors: [goExtractor] });
```

- **Built-in language adapter (PRs welcome):** Add an isolated adapter under `src/extractors/languages/<lang>/index.ts` backed by the language's official compiler or standard AST API (never a homemade lexer/regex parser), register it in `src/extractors/registry.ts`, and include RED-proof tests — see the checklist in [`docs/ARCHITECTURE.md#adding-a-new-language`](https://github.com/078sky/tectum/blob/main/docs/ARCHITECTURE.md#adding-a-new-language).

### How `tectum` Fits Your Stack

`tectum` **does not replace** your compiler, linter, or dead-code detector — it enforces the architectural layer on top of them:

| Responsibility | TypeScript / JavaScript | Python | C / C++20 / ObjC++ / Metal |
|---|---|---|---|
| Types & local unused variables | `tsc --noEmit` (`noUnusedLocals`) | `pyright` / `mypy` | `clang++` / `xcrun metal` (`-Wall -Wextra`) |
| Lint, style & security patterns | `biome` / `eslint` | `ruff check --select F,B,S` | `clang-tidy` / `cppcheck` |
| Dead files, exports & dependencies | `knip` | `vulture` | linker (`-Wl,--gc-sections`) / `include-what-you-use` |
| **Architecture, AI map, SSOT/dedup, dataflow & `ratchet`** | **`tectum`** | **`tectum`** | **`tectum`** |

---

## Developing `tectum`

```bash
npm ci
npm run check   # typecheck + biome lint + knip + py_compile + build + self-dogfood (0 violations) + tests
```

Dev linters (`@biomejs/biome`, `knip`) live strictly in `devDependencies` and CI — the published npm package ships with a single runtime dependency (`typescript`). The published CLI runs on `Node >= 20` (smoke-tested in CI); running the TypeScript test suite (`npm test` / `npm run check`) requires `Node >= 22.18` (Node 24 recommended; see `.nvmrc`).

**Documentation:** [Benchmarks (`benchmarks/README.md`)](https://github.com/078sky/tectum/blob/main/benchmarks/README.md) · [Contract Reference (`docs/CONTRACT.md`)](https://github.com/078sky/tectum/blob/main/docs/CONTRACT.md) · [Architecture (`docs/ARCHITECTURE.md`)](https://github.com/078sky/tectum/blob/main/docs/ARCHITECTURE.md) · [Contributing (`CONTRIBUTING.md`)](https://github.com/078sky/tectum/blob/main/CONTRIBUTING.md) · [Agent Skill (`SKILL.md`)](https://github.com/078sky/tectum/blob/main/SKILL.md) · [Protocol (`docs/PROTOCOL.md`)](https://github.com/078sky/tectum/blob/main/docs/PROTOCOL.md)
