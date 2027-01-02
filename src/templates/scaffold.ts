// @capability: templates.scaffold
/** Project scaffolder (`tectum init`) generating clean TS/Python contracts, executable `.githooks/*`, agent hooks, and AGENTS.md rules. */

import fs from "node:fs";
import path from "node:path";

import type { JsonObject } from "../core/ir.ts";
import {
  CPP_ALL_EXTS,
  detectCppScanExtensions,
  detectRepoLanguages,
  detectScanRootsForLang,
  detectTestRoots,
  detectTsScanExtensions,
  dirHasTestFile,
  PY_EXTS,
  type TectumLang,
  TS_JS_ALL_EXTS,
} from "./detect.ts";
import { detectEntryDoorCandidates } from "./scaffold-detect.ts";

export type { TectumLang };

function buildStarterLayers(roots: readonly string[]): JsonObject[] {
  if (roots.length === 1) {
    const r = roots[0]!;
    const pfx = r === "." ? "" : `${r}/`;
    const layerGlobs = (sub: string): string[] => (r === "." ? [`${sub}/**`, `*/${sub}/**`] : [`${pfx}${sub}/**`]);
    return [
      { id: "L0_Models", rank: 0, globs: layerGlobs("models"), allow: [], description: "Immutable domain models & schemas (SSOT)." },
      { id: "L0_Core", rank: 1, globs: layerGlobs("core"), allow: ["L0_Models"], description: "Pure domain logic (0 I/O)." },
      { id: "L1_Services", rank: 2, globs: layerGlobs("services"), allow: ["L0_Models", "L0_Core"], description: "Application services & adapters." },
      { id: "L2_App", rank: 3, globs: [`${pfx}**`], allow: ["L0_Models", "L0_Core", "L1_Services"], description: "Entrypoints, pages, routes, and CLI." },
    ];
  }
  const ordered = [...roots].sort((a, b) => {
    const score = (x: string): number =>
      x === "." ? 3
      : x === "test" || x === "tests" || x === "__tests__" ? 4
      : x === "include" || x === "packages" || x === "lib" || x === "libs" || x === "shaders" || x === "metal" ? 0
      : x === "src" || x === "Sources" || x === "core" || x === "engine" || x === "backend" || x === "server" ? 1
      : 2;
    return score(a) - score(b) || (a < b ? -1 : a > b ? 1 : 0);
  });
  const layers: JsonObject[] = [];
  const prevIds: string[] = [];
  ordered.forEach((r, idx) => {
    const suffix = r === "." ? "Root" : r.replace(/[^A-Za-z0-9]+/g, "_").replace(/^./, (c) => c.toUpperCase());
    const id = `L${idx}_${suffix}`;
    layers.push({ id, rank: idx, globs: [r === "." ? "**" : `${r}/**`], allow: [...prevIds], description: `Auto-detected root '${r}/'.` });
    prevIds.push(id);
  });
  return layers;
}

function defaultScanExcludes(languages: readonly TectumLang[]): string[] {
  const hasTs = languages.includes("typescript");
  const hasPy = languages.includes("python");
  const hasCpp = languages.includes("cpp");
  return [...new Set([
    "**/node_modules/**", "**/vendor/**", "**/_vendor/**", "**/third_party/**", "**/third-party/**",
    "**/3rdparty/**", "**/extern/**", "**/external/**", "**/.yarn/**", "**/yarn/releases/**",
    ...(hasTs ? ["**/dist/**", "**/build/**", "**/.next/**", "**/*.d.ts", "**/*.min.js", "**/*.min.cjs", "**/*.min.mjs", "**/*.bundle.js"] : []),
    ...(hasPy ? ["**/.venv/**", "**/venv/**", "**/__pycache__/**", "**/.pytest_cache/**"] : []),
    ...(hasCpp ? ["**/build/**", "**/build-*/**", "**/build_*/**", "**/.build/**", "**/DerivedData/**", "**/cmake-build-*/**", "**/*.xcodeproj/**", "**/*.xcworkspace/**"] : []),
    "**/.tectum/**", "**/.claude/**",
  ])];
}

function defaultContractForLanguages(
  languages: readonly TectumLang[],
  srcRoots: string | readonly string[] = "src",
  opts: {
    readonly strict?: boolean;
    readonly scanExtensions?: readonly string[];
    readonly testRoots?: readonly string[];
    readonly includeTests?: boolean;
    readonly entryDoors?: readonly string[];
  } = {},
): JsonObject {
  const hasTs = languages.includes("typescript");
  const hasPy = languages.includes("python");
  const hasCpp = languages.includes("cpp");
  const roots = (Array.isArray(srcRoots) ? srcRoots : [srcRoots]).filter((r) => typeof r === "string" && r.trim().length > 0);
  const scanRoots = roots.length > 0 ? roots : ["src"];
  const testRoots = (opts.testRoots ?? []).filter((r) => typeof r === "string" && r.trim().length > 0 && !scanRoots.includes(r));
  const strict = opts.strict === true;
  const layers = buildStarterLayers(scanRoots);
  // Always emit co-located L_Tests unless `--no-tests` is set (covers monorepos with `testRoots.length === 0`, #68).
  if (opts.includeTests !== false) {
    const prodIds = layers.map((l) => String(l.id));
    const maxRank = layers.reduce((acc, l) => Math.max(acc, Number(l.rank ?? 0)), -1);
    const colocatedGlobs = [
      ...(hasPy ? ["**/tests/**", "**/test/**", "**/test_*.py", "**/*_test.py"] : []),
      ...(hasTs ? ["**/tests/**", "**/test/**", "**/__tests__/**", "**/*.test.*", "**/*.spec.*", "**/*-test.*"] : []),
      ...(hasCpp
        ? [
            "**/tests/**", "**/test/**",
            "**/test_*.c", "**/test_*.cpp", "**/test_*.cc", "**/test_*.cxx", "**/test_*.mm", "**/test_*.m",
            "**/*_test.c", "**/*_test.cpp", "**/*_test.cc", "**/*_test.cxx", "**/*_test.mm", "**/*_test.m",
            "**/*_tests.c", "**/*_tests.cpp", "**/*_tests.cc", "**/*_tests.mm",
            "**/*.test.c", "**/*.test.cpp", "**/*.test.mm", "**/*Test.c", "**/*Test.cpp", "**/*Tests.cpp", "**/*Test.mm", "**/*Tests.mm",
          ]
        : []),
    ];
    const testLayer: JsonObject = {
      id: "L_Tests",
      rank: maxRank + 1,
      globs: [...new Set([...testRoots.map((r) => `${r}/**`), ...colocatedGlobs])],
      allow: prodIds,
      description: "Auto-detected test suites (navigation + prod->test boundary).",
    };
    // Insert L_Tests before catch-all production layers so co-located tests classify as L_Tests (#53).
    layers.unshift(testLayer);
  }
  const singleRoot = scanRoots.length === 1;
  const scanExtensions = opts.scanExtensions && opts.scanExtensions.length > 0
    ? [...opts.scanExtensions]
    : [...(hasTs ? [".ts", ".tsx", ".mts", ".cts"] : []), ...(hasPy ? [".py"] : []), ...(hasCpp ? [".cpp", ".hpp", ".h", ".mm", ".metal", ".metalh"] : [])];
  const excludes = defaultScanExcludes(languages);
  return {
    schema_version: 2,
    description: `Tectum architecture, dataflow, and SSOT contract (${languages.join("+")}${strict ? ", strict" : ""}).`,
    languages: [...languages],
    scan_roots: scanRoots,
    ...(testRoots.length > 0 ? { test_roots: testRoots } : {}),
    scan_extensions: scanExtensions,
    scan_excludes: excludes,
    layers,
    ...(strict && opts.entryDoors && opts.entryDoors.length > 0 ? { entry_doors: [...opts.entryDoors] } : {}),
    ...(singleRoot ? { strict_type_cycle_layers: ["L0_Models", "L0_Core"] } : {}),
    allowed_cycles: [],
    data_boundaries: {
      ...(strict && singleRoot ? { model_layers: ["L0_Models"], require_frozen_models: true, forbid_untyped_dict_layers: ["L0_Models", "L0_Core"] } : {}),
      forbid_multi_writer_state: true,
      ...(strict ? { forbid_write_only_state: true } : {}),
    },
    dedup: {
      forbid_type_duplicates: true,
      min_type_fields: 3,
      min_type_similarity: 0.7,
      forbid_function_clones: true,
      min_clone_loc: 15,
      min_clone_shingles: 25,
      min_clone_jaccard: strict ? 0.55 : 0.65,
      forbid_duplicate_constants: true,
      ...(strict ? { forbid_duplicate_function_names: true } : {}),
    },
    hygiene: {
      ...(strict
        ? {
            max_function_loc: 150,
            max_file_loc: 700,
            max_dir_files: 15,
            forbid_silent_except: true,
            forbid_empty_layers: true,
            forbid_unscanned_source_dirs: true,
            forbid_undefined_names: true,
            forbid_broken_imports: true,
            ...(singleRoot
              ? {
                  forbid_inline_imports_layers: ["L0_Models", "L0_Core"],
                  forbid_orphan_modules_layers: ["L0_Models", "L0_Core", "L1_Services"],
                  forbid_unused_exports_layers: ["L0_Models", "L0_Core", "L1_Services"],
                  forbid_dead_default_flags_layers: ["L0_Models", "L0_Core", "L1_Services"],
                }
              : {}),
          }
        : {}),
      forbid_hardcoded_user_paths: true,
      ...(hasPy ? { forbid_broken_calls: true } : {}),
    },
    hooks: {
      protected_branches: ["main", "master"],
      append_only_files: [],
      isolated_files: [],
      stamp_filename: "tectum_check_stamps.json",
      forbid_tainted_stamps: true,
      check_command: "tectum check",
    },
    exceptions: {
      layer_edges: [], cycles: [], effects: [], naming: [],
      type_duplicates: [], function_clones: [], duplicate_constants: [], duplicate_function_names: [],
      single_writer: [], write_only_state: [], write_only_fields: [], orphan_modules: [],
      unused_exports: [], unused_methods: [], dead_default_flags: [], undefined_names: [], broken_imports: [],
    },
  };
}

function hookScript(subcommand: string): string {
  return [
    "#!/bin/sh",
    "set -eu",
    'HOOK_REPO="$(cd "$(dirname "$0")/.." && pwd)"',
    `REPO="$(env -u GIT_WORK_TREE -u GIT_DIR -u GIT_COMMON_DIR git rev-parse --show-toplevel 2>/dev/null || printf '%s' "\${HOOK_REPO}")"`,
    'MAIN_REPO=""',
    `COMMON_DIR="$(env -u GIT_WORK_TREE -u GIT_DIR -u GIT_COMMON_DIR git -C "\${REPO}" rev-parse --git-common-dir 2>/dev/null || true)"`,
    `if [ -n "\${COMMON_DIR}" ]; then`,
    `  case "\${COMMON_DIR}" in`,
    `    /*) MAIN_REPO="$(cd "\${COMMON_DIR}/.." 2>/dev/null && pwd || true)" ;;`,
    `    *) MAIN_REPO="$(cd "\${REPO}/\${COMMON_DIR}/.." 2>/dev/null && pwd || true)" ;;`,
    "  esac",
    "fi",
    `if [ -x "\${HOOK_REPO}/node_modules/.bin/tectum" ]; then`,
    `  exec "\${HOOK_REPO}/node_modules/.bin/tectum" git-guard ${subcommand} --root "\${REPO}" "$@"`,
    `elif [ -n "\${MAIN_REPO}" ] && [ -x "\${MAIN_REPO}/node_modules/.bin/tectum" ]; then`,
    `  exec "\${MAIN_REPO}/node_modules/.bin/tectum" git-guard ${subcommand} --root "\${REPO}" "$@"`,
    `elif [ -x "\${REPO}/node_modules/.bin/tectum" ]; then`,
    `  exec "\${REPO}/node_modules/.bin/tectum" git-guard ${subcommand} --root "\${REPO}" "$@"`,
    "elif command -v tectum >/dev/null 2>&1; then",
    `  exec tectum git-guard ${subcommand} --root "\${REPO}" "$@"`,
    `elif [ -f "\${HOOK_REPO}/dist/src/cli.js" ] && grep -qE '"name": "(@078sky/)?tectum"' "\${HOOK_REPO}/package.json" 2>/dev/null; then`,
    `  exec node "\${HOOK_REPO}/dist/src/cli.js" git-guard ${subcommand} --root "\${REPO}" "$@"`,
    `elif [ -n "\${MAIN_REPO}" ] && [ -f "\${MAIN_REPO}/dist/src/cli.js" ] && grep -qE '"name": "(@078sky/)?tectum"' "\${MAIN_REPO}/package.json" 2>/dev/null; then`,
    `  exec node "\${MAIN_REPO}/dist/src/cli.js" git-guard ${subcommand} --root "\${REPO}" "$@"`,
    `elif [ -f "\${REPO}/dist/src/cli.js" ] && grep -qE '"name": "(@078sky/)?tectum"' "\${REPO}/package.json" 2>/dev/null; then`,
    `  exec node "\${REPO}/dist/src/cli.js" git-guard ${subcommand} --root "\${REPO}" "$@"`,
    "else",
    '  echo "[tectum-guard] tectum CLI not found (install tectum or run npm run build)" >&2',
    "  exit 1",
    "fi",
    "",
  ].join("\n");
}

function defaultAgentHooksJson(): string {
  return `${JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: "Bash|bash|run_command|execute_command|Shell|Write|Edit|MultiEdit|NotebookEdit|Delete|StrReplace|delete_file|write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch|ApplyPatch",
            hooks: [
              {
                type: "command",
                command: "sh -c 'if [ -x ./node_modules/.bin/tectum ]; then exec ./node_modules/.bin/tectum agent-guard; else exec tectum agent-guard; fi'",
                timeout: 10,
              },
            ],
          },
        ],
      },
    },
    null,
    2,
  )}\n`;
}

export function initProject(
  repoRoot: string,
  opts: { readonly lang?: TectumLang | "both" | readonly TectumLang[]; readonly srcRoot?: string; readonly force?: boolean; readonly strict?: boolean; readonly includeTests?: boolean } = {},
): {
  readonly created: string[];
  readonly skipped: string[];
  readonly scanRoots: string[];
  readonly testRoots: string[];
  readonly entryDoors: string[];
  readonly lang: string;
  readonly languages: TectumLang[];
} {
  const languages: TectumLang[] = Array.isArray(opts.lang)
    ? [...new Set(opts.lang)]
    : opts.lang === "both"
      ? ["typescript", "python"]
      : opts.lang
        ? [opts.lang]
        : detectRepoLanguages(repoRoot);
  const lang = languages.length === 1 ? languages[0]! : languages.join("+");
  const rawSrc = (opts.srcRoot ?? "").trim().replaceAll("\\", "/").replace(/\/+$/, "").replace(/^(?:\.\/)+/, "");
  const detectedRoots = [...new Set(languages.flatMap((l) => detectScanRootsForLang(repoRoot, l)))];
  const scanRoots = rawSrc ? [rawSrc] : (detectedRoots.includes(".") ? ["."] : detectedRoots);
  const includeTests = opts.includeTests !== false && !scanRoots.includes(".");
  const testRoots = includeTests ? detectTestRoots(repoRoot, languages).filter((r) => !scanRoots.includes(r)) : [];
  const allLangExts = new Set([
    ...(languages.includes("typescript") ? TS_JS_ALL_EXTS : []),
    ...(languages.includes("python") ? PY_EXTS : []),
    ...(languages.includes("cpp") ? CPP_ALL_EXTS : []),
  ]);
  const hasExistingTests = opts.includeTests !== false && (
    testRoots.length > 0 ||
    scanRoots.some((r) => dirHasTestFile(r === "." ? repoRoot : path.join(repoRoot, r), r === "." ? "" : r, allLangExts))
  );
  const scanExtensions = [
    ...(languages.includes("typescript") ? detectTsScanExtensions(repoRoot, [...scanRoots, ...testRoots]) : []),
    ...(languages.includes("python") ? [".py"] : []),
    ...(languages.includes("cpp") ? detectCppScanExtensions(repoRoot, [...scanRoots, ...testRoots]) : []),
  ];
  const scanExcludes = defaultScanExcludes(languages);
  const entryDoors = opts.strict === true ? detectEntryDoorCandidates(repoRoot, languages, scanRoots, scanExtensions, scanExcludes) : [];
  const force = opts.force ?? false;
  const created: string[] = [];
  const skipped: string[] = [];

  const writeIf = (rel: string, content: string, executable = false): void => {
    const abs = path.join(repoRoot, rel);
    if (!force && fs.existsSync(abs)) {
      skipped.push(rel);
      return;
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf-8");
    if (executable) fs.chmodSync(abs, 0o755);
    created.push(rel);
  };

  writeIf(".tectum/contract.json", `${JSON.stringify(defaultContractForLanguages(languages, scanRoots, { strict: opts.strict === true, scanExtensions, testRoots, includeTests: hasExistingTests, entryDoors }), null, 2)}\n`);
  writeIf(".tectum/.gitignore", ".cache/\n");
  writeIf(".githooks/pre-commit", hookScript("pre-commit"), true);
  writeIf(".githooks/pre-applypatch", hookScript("pre-commit"), true);
  writeIf(".githooks/pre-merge-commit", hookScript("pre-merge-commit"), true);
  writeIf(".githooks/pre-push", hookScript("pre-push"), true);
  writeIf(".agents/hooks.json", defaultAgentHooksJson());
  writeIf(
    "AGENTS.md",
    [
      "# Agent Operating Rules",
      "",
      "1. **Orient via Map Instead of Blind Sweeps:** When the prompt, error, or stack trace already names exact file(s) or `file:line` targets, open them directly on Turn 1 (run `tectum flow <target>` or `tectum area <topic>` in parallel only when you need callers/impact or surrounding module structure — do not spend a solo turn waiting on `tectum` before opening named files). For genuinely unfamiliar areas, multi-file features, or refactors where target files are unknown, run `tectum area <topic...>` (pass focused identifiers as separate args, e.g. `tectum area Foo Bar`, rather than one long sentence) or `tectum flow <target...>` (plus `tectum compact` once if unfamiliar; use `npx tectum` if installed locally) instead of broad `grep`/`rg`/`find`/`git ls-files` sweeps, and open the ranked targets returned by the map. Never semicolon-chain `tectum` with `cat` in the same command.",
      "2. **Single Source of Truth:** Check existing models, helpers, and state owners from the map before adding new types, constants, or stores.",
      "3. **Zero Regressions:** Run `tectum check` (and existing test suites if present) after completing edits — avoid redundant pre-edit checks. Never bypass hooks or weaken `.tectum/contract.json` or `.tectum/baseline.json`.",
      "4. **Act on Advisories:** Never silently ignore `Advisory [...]` output from `tectum check` or `tectum init`. On `competing_entrypoints`, inspect both scripts with `tectum flow <a> <b>` and confirm with the user whether both are active entrypoints (add both to `contract.entry_doors` + enable `hygiene.strict_entry_doors: true`) or one is legacy/superseded (merge needed logic and archive/delete the duplicate). On `scattered_external_import`, avoid adding more direct imports in other layers — consolidate behind one adapter module and lock it with a `contract.gateways` rule.",
      "",
    ].join("\n"),
  );
  return { created, skipped, scanRoots, testRoots, entryDoors, lang, languages };
}
