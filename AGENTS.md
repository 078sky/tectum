# Tectum Agent Operating Rules

1. **Orient via Map Instead of Blind Grep:** For unfamiliar areas, multi-file features, or refactors, run `node dist/src/cli.js area <topic>` or `node dist/src/cli.js flow <target>` (plus `node dist/src/cli.js compact` once if unfamiliar) **instead of** broad `grep`/`find` sweeps and open only the target files returned by the map. If an error or stack trace already names an exact `file:line`, open it directly.
2. **Respect Layered Boundaries:** `.tectum/contract.json` enforces `L0_Core -> L1_Extractors (isolated siblings per language) -> L2_Engine -> L3_Guards / L3_Templates -> L4_CLI`, `max_function_loc: 150`, `max_file_loc: 700`, and `0` external dependencies in `L0_Core`.
3. **Zero Regressions Before Commit:** Run `npm run check` (`typecheck`, `biome lint`, `knip`, `py_compile`, `build`, `node dist/src/cli.js check --no-cache`, and `npm test`).
4. **Gates Are Fail-Open Until Proven Otherwise:** Every new rule or bug fix MUST include a RED-proof test checking exact `rule` and `detail`.
5. **Anti-Bloat Discipline:** Follow `docs/PROTOCOL.md` (`Q1..Q5` RCA for escaped defects). Keep extractors and guards lean and readable — never add CTF shell-obfuscation regexes, homemade symbolic execution, or weaken `.tectum/contract.json`.
