# Self-Improving Architecture Protocol

1. **Orient before editing:** Run `tectum compact`, `tectum area <topic>`, or `tectum flow <target>` before adding files, types, or cross-layer dependencies. Derived maps are never committed so they never go stale.
2. **Mechanical gates are fail-open until RED-proven:** Every architectural rule and hook check MUST have a negative-control (RED) test verifying both the violation `rule` AND exact `detail` reason. Never relax a rule or add an `exception` to silence a failure.
3. **Debt may only shrink:** `tectum check` fails on `stale_exception`; `tectum git-guard` blocks new entries in `exceptions` and `allowed_cycles` and blocks weakening rules or widening layer `allow` lists.
4. **Author != Verifier:** High-risk changes (engine, guards, contract schema) should be verified by an independent agent/reviewer with fresh context and zero author history, trying to falsify the fix.
5. **5-Question RCA on Escaped Bugs (opt-in append-only ledger via `hooks.append_only_files`):**
   Whenever a real defect passes a green check and surfaces later, append a JSON line answering:
   - `q1_expected_catcher`: which layer/rule should have caught it?
   - `q2_why_missed`: concrete blind spot (parser gap, unchecked boundary, mock gap, runtime-only).
   - `q3_resolution_kind`: `MECHANICAL_UPGRADE` **only** for a structural graph/contract/compiler class with low FP risk. Single-API/runtime bugs are `NON_MECHANICAL_RUNTIME` (fix + unit test — **never** bloat Tectum with brittle per-bug regexes).
   - `q4_mechanical_delta`: RED -> GREEN proof + simplification budget check.
   - `q5_verified_on_next_run`: append a closing row once verified on the next real change (never edit/delete historical lines).
6. **Official compiler / standard AST only (never hand-roll language parsers):** Language extractors must delegate parsing, preprocessing, and semantic/type resolution to the language's official compiler or standard AST library (failing closed if the toolchain is missing). Never patch around missing compiler/AST semantics with homemade token parsers, regexes, or project-specific heuristics.
