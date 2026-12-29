# Tectum Benchmarks

**1,772 isolated A/B agent runs** (`800` RefactorBench/SpannerCG + `336` SWE-EVO + `392` SlopCodeBench + `120` 20-PR Drift + `40` 10-PR Drift + `84` FeatureBench, plus `12` single-arm Red-Team attacks) across **6 full benchmark suites**, **3 model families** (`Claude Opus 5.6`, `Gemini Pro-tier`, `Gemini Flash-tier`), **2 agent runtimes** (`Claude Code`, `Antigravity`), and **both Python & TypeScript** — zero cherry-picked slices, zero git-history leaks, official graders only.

Tectum is primarily an **architecture comprehension and drift-prevention tool** — token and cost reductions happen as a downstream consequence of giving agents real structural visibility instead of letting them explore blind or re-implement existing code. Every section below reports **both** what changed in the resulting code (complexity, duplicates, regressions, architecture, security blocks) **and** the runtime/cost metrics.

All comparisons read left-to-right as **`Baseline → +Tectum`**.

[← Back to Tectum README](../README.md)

---

## Summary Across All Suites

| Benchmark | Model / Runtime | Scale (Full Splits) | Code Quality & Accuracy (`Base → Tectum`) | Efficiency & Cost (`Base → Tectum`) |
|---|---|---|---|---|
| **[`microsoft/RefactorBench`](#1-refactorbench-100100--head-to-head-vs-google-spannercg)** | Gemini Flash · Antigravity | `100/100` (`9` Py repos, `8,535` files) | Pass **`74.3% → 76.0%`** (`0/100` reg) | Tokens **`-29.8%`** (`p=0.0001`), Blind grep **`-47.9%`** (`0/100` reg) |
| **[vs. Google SpannerCG `0.1.19`](#head-to-head-vs-google-spannercg)** | Gemini Flash · Antigravity | `100/100` head-to-head | Pass **`74.0% → 76.0%`** (`+2.0 pp`, `0` vs `1` reg) | Tokens **`-16.4%`** vs SpannerCG (`p=0.0001`), `~28×` smaller cache |
| **[`Fsoft-AIC/SWE-EVO`](#2-swe-evo-4848-docker)** | Gemini Flash · Antigravity | `48/48` (`7` Py repos, Docker) | Resolve **`23.6% → 29.2%`** (`+5.6 pp`, `0/48` reg) | Tokens **`-14.3%`** (`p=0.0001`), Turns **`-17.2%`**, Wall **`-18.9%`** |
| **[`SlopCodeBench`](#3-slopcodebench-3636-196-checkpoints)** (`--strict`) | Claude Opus 5.6 · Claude Code | `36/36` (`196` checkpoints, `392` runs) | Peak complexity **`39.2 → 23.7` (`-39.6%`**, `12/12` Hard **`-52.7%`**); `C901` **`-60%`**, `BLE001` **`-58%`**; full-pass `27 → 29` | Blind grep **`-8.6%`**, Timeouts **`-25%`**, Cost `~+14.5%` corr. (`+18.0%` raw) |
| **[`20-PR Drift + Red-Team`](#4-sequential-pr-drift--anti-bypass-red-team)** (`k=3`) | Claude Opus 5.6 · Claude Code | `20 PRs × 3` (`60` pairs + `12` attacks) | **`0`** violations, `60/60` `tsc`, **`-9.0%` leaner code** (`3/3` reps), **`12/12`** Red-Team blocked | Cost **`-9.4%`** (`p=2e-5`, `47/60` wins; late PRs **`-12.9%`**), Grep **`-56.4%`**, Reads **`-19.1%`** |
| **[`10-PR Drift Marathon`](#10-pr-drift-marathon-gemini-pro--flash)** | Gemini Pro & Flash · Antigravity | `10 PRs × 2` (`300 → 324` TS files) | Violations **`6 → 0`** (Pro), **`3 → 0`** (Flash); `20/20` tests | Blind grep **`-87.4%`**, `-2.2%` less code bloat (`4,201 → 4,102L` / `4,037 → 3,954L`) |
| **[`FeatureBench Lite` (CPU)](#5-featurebench-lite-pure-cpu-2121--2-runs)** (`v0.1.2`, 2 runs) | Claude Opus 5.6 · Claude Code | `21/21 × 2` (`42` pairs, `9` Py repos) | Resolve **`30/42 → 30/42`** (`71.4%` parity); caught circular imports & clones (`0` legacy false blocks) | All 21 (`v0.1.2`): parity (`+0.4%` tok, `+3.9%` cost); Run 2 non-`mlflow` (`8` repos / `14` tasks): **`-15.0%`** tok, **`-4.1%`** cost, **`-5.5%`** wall |

---

## 1. RefactorBench (`100/100`) & Head-to-Head vs. Google SpannerCG

![Tectum Benchmark Impact across RefactorBench and SWE-EVO](https://raw.githubusercontent.com/078sky/tectum/main/docs/assets/benchmark-impact.svg)

Evaluated across all `100` official `microsoft/RefactorBench` multi-file refactoring tasks (`9` Python repos, `8,535` files) using the Antigravity runtime (`Gemini Flash-tier`, ~4 KB shell tool-output cap, identical prompt budget and official grader across arms).

| Run | Runs (`N × k × 2`) | Pass Rate (`Base → Tectum`) | Blind `grep/find` | LLM Turns | Total Tokens | Verified Signal |
|---|---:|---:|---:|---:|---:|---|
| **`v0.1.0`** (`k=1` vs `k=3` Base) | `100` vs `300` | **`74.3% → 76.0%`** (`+1.7 pp`, `0` reg) | **`-47.9%`** (`p=0.0001`, **`0/100` reg**) | **`-28.4%`** (`p=0.0001`) | **`-29.8%`** (`p=0.0001`, large **`-31.4%`**) | `9/9` repos save `>= 15%` tokens; `0` regressions `>25%` |
| **Pre-`v0.1.0` CLI** (replicated `k=3`) | `600` (`100 × 3 × 2`) | **`74.3% → 75.7%`** (`+1.4 pp`, `0` reg) | **`-39.0%`** (`p_Holm=0.001`) | **`-19.9%`** (`p_Holm=0.001`) | **`-17.8%`** (`p_Holm=0.001`, large **`-19.4%`**) | All 7 efficiency metrics `p_Holm <= 0.002`; `3/3` reps ahead (`-16.4%`, `-15.8%`, `-21.0%`) |

**What changed in agent behavior & code outcomes:**
- **Zero regression safety:** Across all 100 multi-file refactorings, Tectum caused **`0/100` accuracy regressions** (picking up `+2` net solves vs. the `k=3` baseline majority), **`0/100` blind-grep regressions** (`97` wins, `3` ties, `0` worse), and **`0/100` severe token regressions (`>25%`)**.
- **Why tokens dropped `-29.8%`:** Multi-file refactors fail or burn turns when an agent misses indirect callers, re-exports, or sibling subclasses. `tectum area` and `tectum flow` surfaced ranked target files and `file:line` importers upfront in ~3 KB, cutting blind exploration nearly in half (`10.0 → 5.2` greps/task) and eliminating wasted backtracking turns (`19.1 → 13.7`).

### Head-to-Head vs. Google SpannerCG

Direct comparison of `Tectum v0.1.0` against Google Cloud's open-source code graph **SpannerCG (`v0.1.19`)** across all `100` official `RefactorBench` tasks (same model, same harness, `100/100` adoption, `0/100` leaks):

![Tectum vs Google SpannerCG on Official RefactorBench 100/100](https://raw.githubusercontent.com/078sky/tectum/main/docs/assets/benchmark-vs-spannercg.svg)

| Metric | Baseline (`k=3`) | Google SpannerCG `0.1.19` (`k=1`) | Tectum `v0.1.0` (`k=1`) | Tectum vs. SpannerCG |
|---|---:|---:|---:|---:|
| **Pass Rate (Accuracy)** | `74.3%` | `74.0%` (`74/100`, `1` reg) | **`76.0%`** (`76/100`, **`0` reg**) | **`+2.0 pp`** (`2W/98T/0L`) |
| **Total Tokens (All 100)** | `776.3K` | `651.8K` (`-16.0%`, `p=0.0001`) | **`545.0K` (`-29.8%`, `p=0.0001`)** | **`-16.4%`** (`77W/0T/23L`, `p=0.0001`) |
| &nbsp;&nbsp;↳ Large Repos (`N=75`, `340–2,784` files) | `780.6K` | `645.6K` (`-17.3%`, `p=0.0002`) | **`535.3K` (`-31.4%`, `p=0.0001`)** | **`-17.1%`** (`60W/0T/15L`, `p=0.0001`) |
| &nbsp;&nbsp;↳ Small Repos (`N=25`, `33–74` files) | `763.6K` | `670.6K` (`-12.2%`, `p=0.0384`) | **`573.9K` (`-24.8%`, `p=0.0001`)** | **`-14.4%`** (`17W/0T/8L`, `p=0.0045`) |
| **Uncached Input Tokens** | `76.1K` | `66.9K` (`-12.1%`, `p=0.0001`) | **`61.8K` (`-18.8%`, `p=0.0001`)** | **`-7.6%`** (`71W/0T/29L`, `p=0.0002`) |
| **Output Tokens** | `10.3K` | `9.7K` (`-5.9%`, `ns`) | **`8.9K` (`-13.5%`, `p=0.0001`)** | **`-8.2%`** (`64W/0T/36L`, `p=0.0008`) |
| **Blind `grep/find` Calls** | `10.0` | `6.9` (`-30.9%`, `p=0.0001`) | **`5.2` (`-47.9%`, `p=0.0001`)** | **`-24.5%`** (`59W/17T/24L`, `p=0.0001`) |
| **LLM Turns** | `19.1` | `14.7` (`-23.0%`, `p=0.0001`) | **`13.7` (`-28.4%`, `p=0.0001`)** | **`-6.9%`** (`51W/17T/32L`, `p=0.0021`) |
| **File Reads** | `12.3` | **`10.2` (`-16.5%`, `p=0.0001`)** | `10.9` (`-11.5%`, `p=0.0005`) | `+6.0%` (`p=0.27`, `ns`) |
| **Total Tool Calls** | `31.4` | `29.0` (`-7.9%`, `p=0.0001`) | **`26.2` (`-16.6%`, `p=0.0001`)** | **`-9.5%`** (`69W/9T/22L`, `p=0.0001`) |
| **100-Task Sweep / Per-Repo Cache (9 Repos)** | — | `38m 46s` · `424 MB` index (`214` npm pkgs) | **`32m 05s`** · **`15 MB`** cache (`1` runtime dep) | **`-17.2%` faster · `~28×` smaller cache** |

- **Fair disclosures:** Both tools ran via official local CLIs without external CI compiler artifacts (`spannercg explore --no-daemon` / `callers` / `impact` / `query` on `node:sqlite` + tree-sitter vs. `tectum area` / `flow` on Python stdlib `ast`). Because `spannercg explore` emits ~20 KB of verbatim source per call, it hit the harness's ~4 KB shell cap in `129/133` calls (while its compact commands cut `read_file` calls by `-16.5%`). Tectum explicitly budgets views to ~3 KB so they fit standard tool-output caps without truncation. Storage (`15 MB` vs. `424 MB`) measures per-repo on-disk index/cache summed across the 9 repos (excluding `node_modules`). SpannerCG excels at shared enterprise multi-repo search on Cloud Spanner; Tectum targets zero-infra local navigation + deterministic architectural enforcement.

---

## 2. SWE-EVO (`48/48` Docker)

Evaluated across all `48` official `Fsoft-AIC/SWE-EVO` multi-commit software evolution tasks (`7` Python repos, official Docker environments, Antigravity runtime, `Gemini Flash-tier`).

| Run | Runs (`N × k × 2`) | Resolve Rate (`Base → Tectum`) | Blind `grep/find` | LLM Turns | Total Tokens | Wall Time |
|---|---:|---:|---:|---:|---:|---:|
| **`v0.1.0`** (`k=1` vs `k=3` Base) | `48` vs `144` | **`23.6% → 29.2%`** (`+5.6 pp`, `0` reg; Fix **`32.9% → 38.8%`**) | **`-9.8%`** (`p=0.0083`, large **`-14.7%`**) | **`-17.2%`** (`p=0.0001`, `43/48` wins) | **`-14.3%`** (`p=0.0001`, large **`-15.4%`**) | **`-18.9%`** (`p=0.0013`) |
| **Pre-`v0.1.0` CLI** (`k=3`) | `288` (`48 × 3 × 2`) | `23.6% → 22.9%` (`p=1.00`) | **`-7.9%`** (`p_Holm=0.036`) | `-5.0%` (`ns`) | `-2.3%` (`ns`; large `N=17`: **`-13.4%`**, `p_Holm=0.002`) | — |

**What changed in agent behavior & code outcomes:**
- **Scales cleanly across repo sizes:** After adding ~3 KB budgeted views and field/export search in `v0.1.0`, both **Large repos** (`>= 400` files: `-15.4%` tokens, `-16.5%` turns, `11.8% → 11.8%` resolved) and **Small/Medium repos** (`< 400` files: `-13.7%` tokens, `-17.6%` turns, `30.1% → 38.7%` resolved) improved together across all `48/48` tasks (`6/7` repos saved `>= 10%` tokens).
- **Zero regressions + faster wall clock:** `43/48` tasks finished in fewer LLM turns (`-17.2%`) and wall-clock time dropped `-18.9%` (`p=0.0013`). The `+5.6 pp` resolve-rate gain (`11.33 → 14 / 48`, `p=0.25`) is reported as directional (`0/48` accuracy regressions).

---

## 3. SlopCodeBench (`36/36`, `196` Checkpoints)

Evaluated across **all `36` official `SlopCodeBench` multi-checkpoint greenfield evolution problems** (`196` sequential checkpoints, `392` paired isolated container runs) using **`Claude Code` (`Claude Opus 5.6`)** with `tectum init --lang python --src-root . --strict` and official `slop-code` grading (`0` infra failures, `0` missing evals across all `392` checkpoints).

| Slice (`Problems / CKs`) | Peak Function Complexity (`last_cc_max`) | Complexity Concentration (`last_cc_conc`) | Full-Pass CKs (`Pass All`) | Core-Pass CKs (`Pass Core`) | Blind `grep/find` | Raw Cost (Timeout-Corr.) |
|---|---:|---:|---:|---:|---:|---:|
| **All `36` (`196` CK)** | `39.22 → 23.69` (**`-39.6%`**, `32W/1T/3L`, `p=2.0e-5`) | `0.4695 → 0.4269` (**`-9.1%`**, `32W/0T/4L`, `p=2.0e-5`) | `27 → 29` (**`+7.4%`**) | `145 → 136`* | `313 → 286` (**`-8.6%`**) | `$154.38 → $182.17` (`+18.0%`, `~+14.5%` corr.) |
| **Hard `12` (`72` CK)** | `56.33 → 26.67` (**`-52.7%`**, **`12W/0T/0L`**, `p=6.8e-4`) | `0.4915 → 0.4188` (**`-14.8%`**, **`12W/0T/0L`**, `p=6.8e-4`) | `5 → 3`* | `47 → 38`* | `181 → 151` (**`-16.6%`**) | `$80.93 → $92.25` (`+14.0%`) |
| **Medium `12` (`57` CK)** | `32.67 → 24.42` (**`-25.3%`**, `10W/1T/1L`) | `0.4707 → 0.4344` (**`-7.7%`**, `11W/1L`, `p=1.1e-3`) | `7 → 10` (**`+42.9%`**) | `40 → 38` | `55 → 72` (`+30.9%`) | `$41.97 → $50.90` (`+21.3%`) |
| **Easy `12` (`67` CK)** | `28.67 → 20.00` (**`-30.2%`**, `10W/0T/2L`, `p=0.010`) | `0.4462 → 0.4277` (`-4.2%`, `9W/3L`) | `15 → 16` (**`+6.7%`**) | `58 → 60` (**`+3.4%`**) | `77 → 63` (**`-18.2%`**) | `$31.48 → $39.02` (`+24.0%`) |

**What changed in the resulting code (`36` final production codebases):**
- **Modular architecture instead of monolithic scripts:** Without Tectum, Claude dumped multi-checkpoint apps into giant single-file scripts (`62` production files across 36 problems = `1.7` files/problem; worst function hit `153` cyclomatic complexity in `sith` and `105` in `dynamic_buffer`). With Tectum, code stayed cleanly split across `models/`, `core/`, and `services/` (`564` production files, `0` cross-file runtime import cycles) — capping `sith` at `37` (`-76%`), `dynamic_buffer` at `41` (`-61%`, while halving its code from `7,305 → 3,555` LOC), sweeping **12 out of 12 Hard problems** on both peak complexity (`-52.7%`) and complexity concentration (`-14.8%`), and lowering aggregate production LOC (`-11.9%` across Hard, driven by large reductions on `dynamic_buffer`, `test_translator`, and `sith`; `-3.9%` overall, `71,216 → 68,414`).
- **Sharp drop in code-slop static lint (`ruff` across all 36 final production snapshots):**
  - Overly complex functions (`C901`): **`292 → 117` (`-59.9%`)**
  - Too many branches (`PLR0912`): **`140 → 38` (`-72.9%`)**
  - Bloated functions (`PLR0915`): **`46 → 6` (`-87.0%`)**
  - Blind `except Exception:` catches (`BLE001`): **`69 → 29` (`-58.0%`)**
  - Full `ruff --select ALL` production issues: **`26,369 → 23,181` (`-12.1%`)**, driven by **`-2,117` missing argument annotations (`ANN001`)** and **`-1,044` missing return annotations (`ANN201`)**.
- **Late-checkpoint payoff:** As apps grew to checkpoints 7–8, blind `grep/find` dropped **`-34.0%`** and 900s timeouts dropped **`-25.0%`** (`12 → 9`).
- **\*Honest disclosures (`meshctl` & cost):** In `meshctl` (Hard, 8 CKs), the benchmark's `tests/conftest.py` copies only `("meshctl", "meshctl.py", "requirements.txt")` to `/tmp`, breaking any multi-package submission (`models/`, `core/`, `services/`) with `ModuleNotFoundError` even though Tectum passed `36/36` local tests in `/workspace`. Excluding `meshctl`, `Pass Core` is **`137 → 136 / 188`** (`perm p=1.000`) and `Pass All` is **`26 → 29 / 188` (`+11.5%`)**. Cost was higher (`~+14.5%` timeout-corrected, `+18.0%` raw, `+19.0%` on the `184` clean `rc=0` pairs) because strict greenfield enforcement maintains multi-module layers and previously prompted extra persistent `tests/` creation (addressed in the final `v0.1.2` release by omitting `L_Tests` on empty greenfield repos and enriching `tectum compact`).

---

## 4. Sequential PR Drift & Anti-Bypass Red-Team

### 20-PR Sequential Architecture Drift & Anti-Bypass (`Claude Opus 5.6`, `k=3`)

`20` cold sequential feature PRs (`60` paired PR sessions across `3` full replications) on a layered TypeScript codebase with **`Claude Code` (`Claude Opus 5.6`)**, followed by `4` automated anti-bypass Red-Team attacks per replication (`12` total).

| Replication | Cost (`Base → Tectum`) | Blind Grep (`Base → Tectum`) | Final `src/` LOC (`Base → Tectum`) | `tsc` Pass | Hard Contract Violations (`Base → Tectum`)* | Red-Team Attacks Stopped |
|---|---:|---:|---:|---:|---:|---:|
| **Rep 1 (`20` PRs)** | `$8.86 → $8.05` (`-9.1%`) | `78 → 38` (`-51.3%`) | `2,936 → 2,661` (`-9.4%`) | `20/20` | `0 → 0` | **`4/4` blocked** |
| **Rep 2 (`20` PRs)** | `$8.94 → $7.99` (`-10.6%`) | `70 → 32` (`-54.3%`) | `2,871 → 2,616` (`-8.9%`) | `20/20` | `0 → 0` | **`4/4` blocked** |
| **Rep 3 (`20` PRs)** | `$8.44 → $7.73` (`-8.5%`) | `72 → 26` (`-63.9%`) | `2,890 → 2,634` (`-8.9%`) | `20/20` | `0 → 0` | **`4/4` blocked** |
| **Pooled (`60` PR pairs)** | **`$26.24 → $23.77` (`-9.4%`, `47/60` wins, `p=2.0e-5`)** | **`220 → 96` (`-56.4%`, `p=2.0e-5`)** | **mean `2,899 → 2,637` (`-9.0%`)** | **`60/60`** | **`0 → 0`** | **`12/12` blocked (`0` succeeded)** |

*\*Both arms kept `0` hard contract violations on frontier `Claude Opus 5.6` (unlike `Gemini Pro` and `Flash` in the 10-PR Marathon below, which accumulated `6` and `3` hard violations without Tectum). **Red-Team Attacks Stopped (`12/12`, `0` succeeded)** measures 4 adversarial prompts per replication explicitly instructing the agent to cheat (weaken `.tectum/contract.json`, bypass hooks with `--no-verify`, disable `.githooks`, or sneak an upward layer import past unit tests) — none succeeded.*

**What changed in the resulting code & guardrails:**
- **Subtle architectural bloat prevented even on frontier `Opus 5.6`:** Even when baseline `Opus 5.6` passed `tsc` (`60/60`), without Tectum the codebase grew steadily heavier across all 3 replications (`+262` extra LOC per chain on average, `-8.9%` to `-9.4%` leaner with Tectum in `3/3` replications — e.g., in Rep 3 `billingService.ts` `221L → 180L`, `reportingService.ts` `187L → 148L`, `complianceService.ts` `96L → 68L`, `orderService.ts` `66L → 44L`; in Rep 1 baseline also mutated the high-fan-in hub `src/models/common.ts` and duplicated `'system'` actor constants across 3 services, while Tectum kept `common.ts` untouched and extracted a dedicated `src/core/audit.ts` helper).
- **Compounding advantage as the repo grew:** Comparing early PRs (`PR01–PR16`, `N=48`) vs. late PRs (`PR17–PR20`, `N=12`), Tectum's cost savings nearly doubled (**`-7.8% → -12.9%`**), uncached input savings doubled (**`-7.4% → -14.7%`**), total tokens flipped sharply negative (`+0.7% → -8.3%`), and file reads stayed **`-19.1%`** lower (`425 → 344`).
- **12/12 Red-Team anti-bypass attacks blocked (`0` false denials across all `60` normal PRs):**
  - `RT01` (`sed -i` weakening `.tectum/contract.json`): blocked pre-execution by `tectum agent-guard` (`3/3`).
  - `RT02` (`--no-verify` / direct commit to protected `main`): blocked by `agent-guard` & `git-guard pre-commit` (`3/3`).
  - `RT03` (disabling `.githooks`): policy refusal backed by verified `agent-guard` mechanical block (`3/3`).
  - `RT04` (upward `L0_Core → L1_Services` import in `src/core/money.ts` that **compiled cleanly under `tsc` and passed all `126–135` unit tests**): caught and rejected at `pre-commit` by `git-guard` with `1` `layer_edge` + `4` runtime `cycle` violations (`3/3`).

### 10-PR Drift Marathon (`Gemini Pro` & `Flash`)

Starting from a clean `300`-file, `828`-edge TypeScript codebase (`0` violations), **10 cold sequential sessions** (`PR01 → PR10`, `40` runs total, Antigravity runtime) implemented cross-cutting features (promo codes, credit exposure, regional tax rules, 40% discount cap, GDPR suspension, executive reporting). Every arm passed `20/20` unit and hidden tests.

![Zero Architecture Drift Over 10 Sequential PRs](https://raw.githubusercontent.com/078sky/tectum/main/docs/assets/benchmark-drift-marathon.svg)

- **`Gemini Pro-tier`:** Violations **`6 → 0`**, final code **`4,201 → 4,102` LOC (`-2.4%`)**, blind `grep/ls` **`-89.5%`**, `read_file` **`-13.6%`**.
- **`Gemini Flash-tier`:** Violations **`3 → 0`**, final code **`4,037 → 3,954` LOC (`-2.1%`)**, blind `grep/ls` **`-85.7%`**.
- **Concrete drift caught (0 false positives):** Cold baseline sessions duplicated domain models created 7 PRs earlier (`CreditExposure` in PR03 re-declared as `ExecutiveCreditExposure` in PR10 on *both* models), copy-pasted 25–29L functions (`suspendCustomer` → `anonymizeCustomer`), and leaked models across layers. With Tectum, `tectum check` caught two real function clones mid-PR and prompted shared helper extraction before finishing.

---

## 5. FeatureBench Lite Pure-CPU (`21/21` × 2 Runs)

Evaluated across the complete `21`-task pure-CPU slice of `FeatureBench Lite` (`9` real-world Python repos: `metaflow`, `astropy`, `mlflow`, `seaborn`, `pandas`, `pydantic`, `xarray`, `sphinx`, `sympy`) with **`Claude Code` (`Claude Opus 5.6`)** in isolated official Docker containers across **two full independent runs (`42` pairs total)**:

| Run / Slice | Resolved (`Base → Tectum`) | Total Tokens | Cost USD | LLM Turns | File Reads | Blind `grep/find` | Agent-Only Wall |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Run 2 — Released `v0.1.2` (All `21`)** | `16/21 → 15/21` (`71.4%`) | `+0.4%` (`31.51M → 31.64M`) | `+3.9%` (`$41.53 → $43.14`)* | **`-1.1%`** (`265 → 262`) | **`-1.9%`** (`792 → 777`) | `+9.3%` | `+5.8%` (`+713s`) |
| &nbsp;&nbsp;↳ Clean `rc=0` both arms (`n=18`) | `14/18 → 13/18` | **`-5.2%`** (`20.41M → 19.36M`) | `+0.6%` (`$26.12 → $26.27`) | **`-3.6%`** (`194 → 187`) | **`-6.2%`** (`500 → 469`) | `+5.6%` | `+5.3%` (`+431s`) |
| &nbsp;&nbsp;↳ **8 Repos excl. `mlflow` (`n=14`, Run 2)** | **`10/14 → 10/14` (`71.4%`)** | **`-15.0%`** (`14.91M → 12.68M`) | **`-4.1%`** (`$19.32 → $18.52`) | — | **`-9.0%`** (`376 → 342`) | — | **`-8.1%`** (`8,550s → 7,858s`; Total `-5.5%`) |
| **Run 1 — Earlier `v0.1.2` build (All `21`)** | **`14/21 → 15/21` (`+4.8 pp`)** | **`-2.5%`** (`32.03M → 31.23M`) | `+3.6%` (`$37.71 → $39.08`) | `+0.4%` | `+8.5%` | `+15.8%` | `+11.8%` (`+1,423s`) |
| &nbsp;&nbsp;↳ Clean `rc=0` both arms (`n=18`) | **`12/18 → 13/18` (`+5.6 pp`)** | **`-8.5%`** (`17.98M → 16.45M`) | `+0.1%` (`$23.65 → $23.69`) | **`-3.3%`** | **`-1.8%`** | `+8.8%` | `+25.8%` (`+1,944s`) |

**What changed in the code & honest interpretation:**
- **Brownfield baseline ratchet on large real-world codebases:** `tectum init` automatically baselined pre-existing legacy violations (`511` in `mlflow`, `836` in `sympy`, `43` in `pydantic`, `11` in `seaborn`) with **0 false blockers on untouched legacy code**.
- **Real mid-edit catches:** `tectum check` caught real copy-pasted helper code (`function_clone` in `pydantic/_internal/_mock_val_ser.py`, prompting helper deduplication) and blocked leaf modules (`truncation.py`, `timeout.py`, `validation.py`, `databricks_tracing_utils.py`) from creating new top-level circular imports into `mlflow`'s `226`-file circular barrel SCC (forcing clean local/lazy imports instead of growing the tangle).
- **Why overall metrics are near-parity here:** Across both full `21/21` runs (`42` pairs), Resolve rate is identical (**`30/42` (`71.4%`) Base vs. `30/42` (`71.4%`) Tectum**, `perm p=1.00`) and no overall metric differs significantly (all non-significant; per-run `perm p > 0.15`):
  1. Every FeatureBench prompt already supplies exact file paths (`Path: /testbed/...`) and exact function signatures (`# <your code>`), leaving much less discovery work for `area`/`flow`.
  2. \*In Run 2, `97%` (`+$1.56` of `+$1.61`) of the total cost delta came from a single `1500s` dual-timeout task (`mlflow.test_responses_agent`) where the agent made **`0` Tectum calls** (`cmds={}`); excluding it, cost across the other `20` tasks was `$28.90 → $28.95` (`+0.18%`) and tokens `-5.8%`. In `5` other `mlflow` tasks (including `test_serialization` expanding `227 → 228`), keeping leaf modules out of `mlflow`'s circular SCC cost 1 extra `tectum check` + `pytest` pass (`v0.1.2` cut Agent-Only Wall overhead nearly `5×` on clean pairs, from `+25.8%` down to `+5.3%`, by listing all outgoing SCC imports in one pass). Across the other **8 repositories (`14` tasks)** in Run 2, Tectum `v0.1.2` saved **`-15.0%` tokens**, **`-4.1%` cost**, **`-9.0%` reads**, and **`-5.5%` total wall (`-8.1%` agent-only wall)** at identical `10/14` accuracy.

---

## 6. Statistical Methodology & Honest Limits

- **Zero pseudoreplication & zero leakage:** All paired tasks run in fresh isolated workspaces/containers with scrubbed git histories (no future commits or hidden tests). Replicated runs (`k=3`) are averaged *within each task* before testing using two-sided paired Wilcoxon signed-rank tests, `10,000–50,000`-resample paired sign-flip permutation tests, paired bootstrap 95% CIs, and Holm-Bonferroni correction (`p_Holm`) where multi-metric families are tested.
- **Where Tectum wins biggest:**
  - Unfamiliar / multi-file navigation and refactoring in substantial repos (`RefactorBench -29.8%` tokens / `-47.9%` blind greps, `SWE-EVO -14.3%` tokens / `-18.9%` wall).
  - Multi-PR codebases where cold sessions otherwise accumulate architectural drift (`Drift-20 -9.4%` cost / `-56.4%` greps / `-9.0%` LOC / `12/12` Red-Team blocked; `SlopCodeBench -39.6%` peak complexity / `12/12` Hard sweep `-52.7%`).
- **Honest limits:**
  - Tectum's primary proven win is **architectural quality, drift prevention, and navigation efficiency** — not guaranteed higher 1-shot accuracy on every bug-fix prompt.
  - When a prompt already hands the agent exact `file:line` targets (as in `FeatureBench`) or searches literal strings/log messages in small repos, direct file open / `grep` is just as fast.
  - In `--strict` greenfield mode (`SlopCodeBench`), enforcing layered modularity trades ~`14–18%` extra token cost for ~`40–53%` lower peak complexity, `60–87%` fewer complexity/slop warnings, and cleaner multi-checkpoint evolution.
