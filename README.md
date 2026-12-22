# Tectum

**Live architecture map & deterministic contract gate for AI coding agents** (`Claude Code`, `Codex`, `Cursor`, `Antigravity`).

Not another agent — a zero-infra Node CLI for TypeScript/JS & Python (`Node >= 20`, `1` runtime dependency, `0` LLM calls) that stops agents from burning tokens on blind `grep`/`find` sweeps, prevents architectural drift across PRs, and blocks them from weakening rules or bypassing hooks.

![Tectum Benchmark Impact across RefactorBench and SWE-EVO](https://raw.githubusercontent.com/078sky/tectum/main/docs/assets/benchmark-impact.svg)

<details>
<summary><strong>Full benchmark tables (1,176 runs · 6.8B+ tokens), statistical methodology &amp; honest limits</strong></summary>

Evaluated across **1,176 isolated runs** (`888` replicated `k = 3` + `100` `v0.1.0` RefactorBench + `48` `v0.1.0` SWE-EVO + `100` SpannerCG head-to-head + `40` 10-PR Drift Marathon; zero small slices, zero leaks, zero runner errors).

- **Agent runtime & models:** Antigravity agent runtime (`read_file`, `edit_file`, `write_file`, shell, with its standard ~4 KB shell tool-output cap). `RefactorBench`, `SWE-EVO`, and the `SpannerCG` head-to-head all ran on **`Gemini Flash-tier`** (identical model, prompt budget, and official grader across arms). The 10-PR Drift Marathon below ran independently on **both** **`Gemini Pro-tier`** (primary reasoning model) and **`Gemini Flash-tier`** (fast model).

| Benchmark (100% Official Splits) | Scale | Runs (`N × k × 2`) | Pass / Resolve | Blind `grep/find` | LLM Turns | Total Tokens | Verified Signal |
|---|---|---:|---:|---:|---:|---:|---|
| **`microsoft/RefactorBench`** (`v0.1.0`, `k=1` vs `k=3` Base) | 9 Py repos (`8,535` files) | `100` vs `300` | **`76.0%`** vs `74.3%` (`0` reg) | **`-47.9%`** (`p=0.0001`, **`0/100` reg**) | **`-28.4%`** (`p=0.0001`) | **`-29.8%`** (`p=0.0001`, large **`-31.4%`**) | `9/9` repos save `>= 15%` tokens; `0` regressions `>25%` |
| **`microsoft/RefactorBench`** (pre-`v0.1.0` CLI, replicated `k=3`) | 9 Py repos (`8,535` files) | `600` (`100 × 3 × 2`) | **`75.7%`** vs `74.3%` (`0` reg) | **`-39.0%`** (`p_Holm=0.001`) | **`-19.9%`** (`p_Holm=0.001`) | **`-17.8%`** (`p_Holm=0.001`, large **`-19.4%`**) | All 7 efficiency metrics `p_Holm <= 0.002`; `3/3` reps ahead |
| **`Fsoft-AIC/SWE-EVO`** (`v0.1.0`, `k=1` vs `k=3` Base) | 7 Py repos (`48/48` Docker) | `48` vs `144` | **`29.2%`** vs `23.6%` (`0` reg, Fix **`38.8%`** vs `32.9%`) | **`-9.8%`** (`p=0.0083`, large **`-14.7%`**) | **`-17.2%`** (`p=0.0001`, `43/48` wins) | **`-14.3%`** (`p=0.0001`, large **`-15.4%`**) | Wall time **`-18.9%`** (`p=0.0013`); `6/7` repos save `>= 10%` tokens |
| **`Fsoft-AIC/SWE-EVO`** (pre-`v0.1.0` CLI, replicated `k=3`) | 7 Py repos (`48/48` Docker) | `288` (`48 × 3 × 2`) | `22.9%` vs `23.6%` (`p=1.00`) | **`-7.9%`** (`p_Holm=0.036`) | `-5.0%` (`ns`) | `-2.3%` (`ns`) | Pre-budgeting baseline; large (`N=17`) **`-13.4%`** tok (`p_Holm=0.002`) |

- **Per-replication consistency (`k = 3` pre-`v0.1.0` baseline):**
  - `RefactorBench`: Rep 1 `-16.4%` (`76%`) · Rep 2 `-15.8%` (`75%`) · Rep 3 `-21.0%` (`76%`) — `3/3` replications ahead with `0` accuracy regressions across 300 pairs.
  - `SWE-EVO`: Rep 1 `20.8%` (`+2.3%` tok) · Rep 2 `22.9%` (`-7.8%` tok) · Rep 3 `25.0%` (`-1.4%` tok). After adding `~3 KB` budgeted views + field/export search in `v0.1.0`, both Large (`>= 400` files: `-15.4%` tokens, `-16.5%` turns, `11.8%` vs `11.8%` resolved) and Small/Med (`< 400` files: `-13.7%` tokens, `-17.6%` turns, `38.7%` vs `30.1%` resolved) improved together across all `48/48` tasks.
- **Statistical methodology (zero pseudoreplication):** Replications (`k = 3`) are averaged *within each task* before hypothesis testing (`N = 100` for RefactorBench, `N = 48` for SWE-EVO) using tie-corrected two-sided paired Wilcoxon signed-rank tests, 10,000-resample paired sign-flip permutation tests, 10,000-resample paired bootstrap 95% CIs, and Holm-Bonferroni correction (`p_Holm`). Note that the `v0.1.0` `SWE-EVO` `+5.6 pp` resolve-rate gain (`14/48` vs `11.33/48`, `p = 0.25`) is a `k = 1` run vs `k = 3` baseline and is reported as directional (0 accuracy regressions), whereas token (`p = 0.0001`), turn (`p = 0.0001`), wall-time (`p = 0.0013`), and grep (`p = 0.0083`) reductions are strongly statistically significant.
- **Honest limits:** Tectum's primary proven win is **navigation efficiency and zero architectural drift**, not guaranteed higher 1-shot bug-fix accuracy on every task. On very small repos or literal config-string / log-message searches, direct `grep` is faster. Use `compact`/`area`/`flow` for unfamiliar or multi-file work in substantial codebases, and let `tectum check` enforce invariants in hooks and CI.

</details>

---

## Why Tectum

AI coding agents feel effortless while a repository is small — everything fits in context, so the model sees every helper, schema, and convention at once.

Once a codebase grows past a few dozen files, every new session starts **blind**. The agent explores through narrow `grep`/`find` keyholes, never holds the full architecture in view from one turn to the next, and ships locally plausible diffs that pass unit tests while quietly rotting the system:

- **Competing sources of truth** — a fresh session re-declares a domain model, constant, or config schema it didn't know already existed 7 PRs ago, or mutates shared state from multiple layers.
- **Duplicate functions & divergent logic** — copy-pasted helpers doing the same job slightly differently across modules, multiplying bugs every time business rules change.
- **Architectural collapse & wasted context** — imports creep upward across layers, circular dependencies sneak in, and a third of the token budget is burned just hunting for where things live.

**Tectum solves this directly** — without replacing your agent or adding LLM calls:

1. **Full architectural visibility in ~3 KB (instead of blind `grep`)** → `tectum compact`, `area`, and `flow` serve live, budgeted architectural cards (layers, entry doors, callers, `file:line` importers, dataflow, state R/W) from AST + cache, cutting blind `grep/find` by **47.9%** and total tokens by **29.8%**.
2. **Deterministic SSOT & boundary enforcement** → `tectum check` catches duplicate models, function clones, magic constants, multi-writer state, layer violations, and cycles with exact `FIX:` hints before code merges.
3. **Anti-weakening guardrails** → `ratchet` + `git-guard` + `agent-guard` block agents from loosening `.tectum/contract.json`, pushing to protected branches, or bypassing hooks with `--no-verify` (with an optional standalone [Lean 4 prototype](https://github.com/078sky/tectum/tree/main/experiments/lean4-ratchet) modeling 5 core ratchet monotonicity properties and a local 1,000-diff differential oracle; not run in default CI).

Across two sequential 10-PR TypeScript feature chains (`300 → 324` files, tested independently on **`Gemini Pro-tier`** and **`Gemini Flash-tier`**), agents without Tectum accumulated **6 and 3 verified architectural violations**, while Tectum held **`0` violations** on both models:

![Zero Architecture Drift Over 10 Sequential PRs](https://raw.githubusercontent.com/078sky/tectum/main/docs/assets/benchmark-drift-marathon.svg)

<details>
<summary><strong>10-PR drift experiment setup, per-model breakdown &amp; verified violations</strong></summary>

- **Setup:** Starting from a clean `300`-file, `828`-edge TypeScript codebase (`0` violations), **10 cold sequential agent sessions** (`PR01 → PR10`, zero shared chat history) implemented cross-cutting features (promo codes, credit exposure, regional tax rules, 40% discount cap, GDPR suspension, executive reporting). Every arm passed `20/20` unit and hidden functional tests.
- **Per-model results (Antigravity runtime, `40` runs total · pooled blind `grep/ls` `-87.4%` (`0.8` vs `6.3`/PR), total tokens `-0.3%`):**
  - **`Gemini Pro-tier`** (primary reasoning model): No Tectum → **`6` violations**, `4,201` final LOC; Tectum → **`0` violations**, **`4,102` LOC (`-99`)**, blind `grep/ls` **`-89.5%`**, `read_file` **`-13.6%`**.
  - **`Gemini Flash-tier`** (fast model): No Tectum → **`3` violations**, `4,037` final LOC; Tectum → **`0` violations**, **`3,954` LOC (`-83`)**, blind `grep/ls` **`-85.7%`**.
- **Verified real drift (0 false positives):** Without Tectum, cold agents duplicated domain models created 7 PRs earlier (`CreditExposure` in PR03 copied into `ExecutiveCreditExposure` in PR10 on *both* models), copy-pasted 25–29L functions (`suspendCustomer` → `anonymizeCustomer` in PR08), and leaked models across layers. With Tectum, `tectum check` caught two real function clones mid-PR (PR07 & PR08), prompting the agent to extract shared helpers before finishing.

</details>

---

## Quick Start

**With an AI coding agent (`Claude Code`, `Codex`, `Cursor`, `Antigravity`):**

```text
Install and configure tectum in this repo by reading https://raw.githubusercontent.com/078sky/tectum/main/llms.txt
```

### Step 1 — Safe Local Setup (No Git Hook Mutations)

Start by scaffolding `.tectum/contract.json`, inspecting your live map, and running the deterministic check — without changing your git configuration:

```bash
# 1. Install (Node >= 20; pure-Python repos can use `npm install -g @078sky/tectum` to avoid adding package.json)
npm install -D @078sky/tectum

# 2. Auto-detect TS/JS, Python, or mixed roots and scaffold .tectum/contract.json, AGENTS.md, and hook templates
#    Optional overrides: --lang <typescript|python|both> --src-root <path> --strict
npx tectum init

# 3. Orient before editing unfamiliar or multi-file areas
npx tectum compact                       # layers, entry doors, fan-in hubs
npx tectum area auth                     # ranked files, symbols, file:line importers
npx tectum flow auth::verify_token       # incoming callers, call chains, state R/W, loop-I/O
npx tectum catalog                       # capability & public symbol summary

# 4. Run the deterministic contract gate (exit 0 iff 0 violations; supports --json)
npx tectum check --no-cache
```

Review and tailor `.tectum/contract.json` (layers, caps, dedup rules, and opt-in `hooks.append_only_files` ledgers) using the full [Contract Schema Reference](https://github.com/078sky/tectum/blob/main/docs/CONTRACT.md) before locking in git hooks.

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

## Head-to-Head vs. Google SpannerCG

As an external sanity check, we benchmarked `Tectum v0.1.0` directly against Google Cloud's open-source code graph **SpannerCG (`v0.1.19`)** across all 100 official `RefactorBench` tasks (same model, same grader, `100/100` adoption):

![Tectum vs Google SpannerCG on Official RefactorBench 100/100](https://raw.githubusercontent.com/078sky/tectum/main/docs/assets/benchmark-vs-spannercg.svg)

<details>
<summary><strong>Full head-to-head table, per-task regression counts &amp; fair disclosures</strong></summary>

#### Head-to-Head Summary (`microsoft/RefactorBench`, `N = 100`)

| Metric | Baseline (`k=3`) | Google SpannerCG `0.1.19` (`k=1`) | Tectum `v0.1.0` (`k=1`) | Tectum vs. SpannerCG |
|---|---:|---:|---:|---:|
| **Pass Rate (Accuracy)** | `74.3%` | `74.0%` (`74/100`) | **`76.0%`** (`76/100`) | **`+2.0 pp`** (`2/98/0`, `0` regressions) |
| **Total Tokens (All 100)** | `776.3K` | `651.8K` (`-16.0%`, `p=0.0001`) | **`545.0K` (`-29.8%`, `p=0.0001`)** | **`-16.4%`** (`77/0/23`, `p=0.0001`) |
| &nbsp;&nbsp;↳ Large Repos (`N=75`, `340–2,784` files) | `780.6K` | `645.6K` (`-17.3%`, `p=0.0002`) | **`535.3K` (`-31.4%`, `p=0.0001`)** | **`-17.1%`** (`60/0/15`, `p=0.0001`) |
| &nbsp;&nbsp;↳ Small Repos (`N=25`, `33–74` files) | `763.6K` | `670.6K` (`-12.2%`, `p=0.0384`) | **`573.9K` (`-24.8%`, `p=0.0001`)** | **`-14.4%`** (`17/0/8`, `p=0.0045`) |
| **Uncached Input Tokens** | `76.1K` | `66.9K` (`-12.1%`, `p=0.0001`) | **`61.8K` (`-18.8%`, `p=0.0001`)** | **`-7.6%`** (`71/0/29`, `p=0.0002`) |
| **Output Tokens** | `10.3K` | `9.7K` (`-5.9%`, `ns`) | **`8.9K` (`-13.5%`, `p=0.0001`)** | **`-8.2%`** (`64/0/36`, `p=0.0008`) |
| **Blind `grep/find` Calls** | `10.0` | `6.9` (`-30.9%`, `p=0.0001`) | **`5.2` (`-47.9%`, `p=0.0001`)** | **`-24.5%`** (`59/17/24`, `p=0.0001`) |
| **LLM Turns** | `19.1` | `14.7` (`-23.0%`, `p=0.0001`) | **`13.7` (`-28.4%`, `p=0.0001`)** | **`-6.9%`** (`51/17/32`, `p=0.0021`) |
| **File Reads** | `12.3` | **`10.2` (`-16.5%`, `p=0.0001`)** | `10.9` (`-11.5%`, `p=0.0005`) | `+6.0%` (`p=0.27`, `ns`) |
| **Total Tool Calls** | `31.4` | `29.0` (`-7.9%`, `p=0.0001`) | **`26.2` (`-16.6%`, `p=0.0001`)** | **`-9.5%`** (`69/9/22`, `p=0.0001`) |
| **100-Task Sweep / Per-Repo Index & Cache (9 Repos)** | — | `38m 46s` · `424 MB` index (`214` npm pkgs) | **`32m 05s`** · **`15 MB`** cache (`1` runtime dep) | **`-17.2%` faster · `~28×` smaller cache** |

#### Per-Task Regression Profile (`N = 100` vs. Baseline `k = 3` avg)

- **Accuracy regressions:** Tectum **`0 / 100`** (`+2` new passes vs. majority Baseline) vs. SpannerCG `1 / 100` (failed a task Baseline passed `3/3`).
- **Blind `grep/find` regressions:** Tectum **`0 / 100`** (`97` wins, `3` ties, `0` worse; median `-46.7%`) vs. SpannerCG `7 / 100` (median `-29.8%`).
- **LLM Turn regressions:** Tectum **`4 / 100`** (`95` wins, `1` tie; only `1` task `>+10%`, `0` `>+25%`; median `-27.6%`) vs. SpannerCG `11 / 100`.
- **Total Token regressions:** Tectum **`13 / 100`** (`87` wins; only `3` tasks `>+10%`, **`0` tasks `>+25%`**; median `-31.5%`) vs. SpannerCG `29 / 100` (`14` `>+10%`, `5` `>+25%`; median `-14.8%`).
- **Wall Time:** Tectum faster on **`59 / 100`** tasks vs. Baseline (median **`-7.2%`**) and faster than SpannerCG on **`68 / 100`** tasks (median **`-9.9%`**); SpannerCG was slower than Baseline on `65 / 100` tasks (median `+8.1%`).

**Fair disclosures & methodology:**
- **Same harness & tool-output cap:** All runs (Baseline, SpannerCG, and Tectum) executed in the same Antigravity agent harness (`Gemini Flash-tier`) with its standard **~4 KB shell tool-output cap**, via official local CLIs (`spannercg explore --no-daemon` / `callers` / `impact` / `query` on its built-in `node:sqlite` + tree-sitter backend; `tectum area` / `flow` on Python stdlib `ast`), both without external CI compiler artifacts (`scip-python` / `pyright`), with `100/100` adoption and `0/100` leaks. Because `spannercg explore` emits ~20 KB of verbatim source per call, it hit the harness's ~4 KB output cap in `129/133` calls (while its compact `callers`/`impact`/`query` commands ran cleanly and cut `read_file` calls by `-16.5%`). Tectum's views are explicitly budgeted to ~3 KB so they fit within standard agent tool-output caps without truncation — which is a major reason compact views save tokens in real agent loops.
- **Storage metric definition:** `15 MB` vs. `424 MB` measures **per-repo on-disk index/cache storage summed across the 9 RefactorBench repositories** (`GraphIR` `.tectum/.cache` files vs. SpannerCG local graph indexes, excluding `node_modules` / CLI runtime install). Separately, Tectum ships with `1` runtime dependency (`typescript`) vs. `214` npm packages for SpannerCG.
- **Scope & statistics:** SpannerCG excels at **shared enterprise multi-repo search** across uncloned repos on Cloud Spanner; Tectum targets **zero-infra local navigation + deterministic architectural enforcement**. All head-to-head `p`-values are two-sided 10,000-resample paired sign-flip permutation tests over `N = 100` tasks (`k = 1` per tool vs. `k = 3` Baseline).

</details>

---

## Architecture & Language Support

Tectum's starter contract (`tectum init`) organizes codebases into strict one-way **Architectural Layers** (`L2_App → L1_Services → L0_Core → L0_Models`, imports only downward, zero cycles) and enforces invariants across five planes (**Data & Models**, **Logic & Dedup**, **Effects & State**, **Flow & Entrypoints**, and **Boundaries & Anti-Bypass**) over a unified `GraphIR`:

![Tectum Layered Architecture and Language Support](https://raw.githubusercontent.com/078sky/tectum/main/docs/assets/architecture-layers.svg)

<details>
<summary><strong>Detailed language support matrix (TypeScript/JS vs Python)</strong></summary>

| Capability | TypeScript / JavaScript | Python (`python3` stdlib `ast`) |
|---|---|---|
| Dependency graph, layers, `isolated_siblings`, `parse_error` | **Full** (`tsconfig`/`jsconfig`, monorepo workspaces) | **Full** (relative imports, packages, `__init__.py`) |
| Cycles (Tarjan SCC + Johnson: runtime vs type-only) | **Full** | **Full** (`if TYPE_CHECKING:`) |
| Structural dedup (`type_duplicate`, `function_clone`, `duplicate_constant`) | **Full** (`interface`, `Readonly<{...}>`, Zod, classes) | **Full** (`dataclass`, Pydantic, `TypedDict`, classes) |
| Hygiene (`silent_except`, resource leaks, size caps, `public_api_boundary`) | **Full** | **Full** + cross-file `broken_call` (kwargs / tuple unpack) |
| Entry doors (`compact`, `flow`) | **Full** (HTTP/Express/Hono, tRPC, Next.js, Remix, Electron IPC, CLI) | **Full** (FastAPI/Flask, Click/Typer, `@mcp.tool`, `__main__`) |
| **Dataflow map (`flow`: cross-file `callEdges`, `loop-I/O`, types)** | **Full** (TypeScript Compiler API + type inference) | **Full for calls & annotations** (`callEdges`, `loop-I/O`; unannotated values stay `unknown` without `mypy`/`pyright`) |
| **Single-Writer state (`forbid_multi_writer_state` across files)** | **Full** (`Map`/`Set`, Zustand, nanostores, module globals) | **Full** (module collections, `global` singletons, cross-file mutations) |
| Anti-weakening `ratchet` on `.tectum/contract.json` + `git-guard` | **Full** (optional local Lean 4 5-property DRT oracle) | **Full** |

</details>

### Adding New Languages

Tectum's engine, map views, dedup detectors, contract gate, and ratchet all operate on a **language-agnostic `GraphIR`** — language parsing is isolated behind a single `LanguageExtractor` interface ([`src/extractors/protocol.ts`](https://github.com/078sky/tectum/blob/main/src/extractors/protocol.ts)). That makes adding Go, Rust, Java, C#, or any other language straightforward without touching the core engine:

- **Programmatic plugin (no fork needed):** Implement `LanguageExtractor` (`extractBatch`, `parseSource`, `stripCommentsAndStrings` — assigning `classifyLayer(rel, contract)` on emitted `FileInfo` and edges) and pass it straight into `buildRepoGraph()` or `evaluateContract()`:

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

- **Built-in language adapter (PRs welcome):** Add an isolated adapter under `src/extractors/languages/<lang>/index.ts`, register it in `src/extractors/registry.ts`, add aliases/extensions/test patterns, and include RED-proof tests — see the full 8-step guide in [`docs/ARCHITECTURE.md#adding-a-new-language`](https://github.com/078sky/tectum/blob/main/docs/ARCHITECTURE.md#adding-a-new-language).

### How `tectum` Fits Your Stack

`tectum` **does not replace** your compiler, linter, or dead-code detector — it enforces the architectural layer on top of them:

| Responsibility | TypeScript / JavaScript | Python |
|---|---|---|
| Types & local unused variables | `tsc --noEmit` (`noUnusedLocals`) | `pyright` / `mypy` |
| Lint, style & security patterns | `biome` / `eslint` | `ruff check --select F,B,S` |
| Dead files, exports & dependencies | `knip` | `vulture` |
| **Architecture, AI map, SSOT/dedup, dataflow & `ratchet`** | **`tectum`** | **`tectum`** |

---

## Developing `tectum`

```bash
npm ci
npm run check   # typecheck (strict + unused) + biome lint + knip + py_compile + build + self-dogfood (0 violations) + tests
```

Third-party dev linters (`@biomejs/biome`, `knip`) live **strictly in `devDependencies`** and CI — the published npm package (`dist/src/`, `README.md`, `LICENSE`, `~176 kB`) ships with a single runtime dependency (`typescript`) and zero linter bloat. The published CLI runs on `Node >= 20` (smoke-tested in CI); running the TypeScript test suite (`npm test` / `npm run check`) requires `Node >= 22.18` (Node 24 recommended; see `.nvmrc`).

**Documentation:** [Contract Reference (`docs/CONTRACT.md`)](https://github.com/078sky/tectum/blob/main/docs/CONTRACT.md) · [Architecture (`docs/ARCHITECTURE.md`)](https://github.com/078sky/tectum/blob/main/docs/ARCHITECTURE.md) · [Contributing (`CONTRIBUTING.md`)](https://github.com/078sky/tectum/blob/main/CONTRIBUTING.md) · [Agent Skill (`SKILL.md`)](https://github.com/078sky/tectum/blob/main/SKILL.md) · [Protocol (`docs/PROTOCOL.md`)](https://github.com/078sky/tectum/blob/main/docs/PROTOCOL.md)
