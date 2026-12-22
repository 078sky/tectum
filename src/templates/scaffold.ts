// @capability: templates.scaffold
/** Project scaffolder (`tectum init`) generating clean TS/Python contracts, executable `.githooks/*`, agent hooks, and AGENTS.md rules. */

import fs from "node:fs";
import path from "node:path";

import type { JsonObject } from "../core/ir.ts";

export type TectumLang = "typescript" | "python";

const CANDIDATE_TS_ROOTS = ["src", "app", "apps", "packages", "lib", "server", "client", "web", "api", "backend", "frontend"] as const;
const CANDIDATE_PY_ROOTS = ["src", "app", "backend", "pkg", "packages", "lib", "services"] as const;
const SKIP_SCAN_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".nuxt", ".svelte-kit",
  ".venv", "venv", "env", "__pycache__", ".tectum", ".pytest_cache", "coverage",
]);
const SKIP_PY_PKG_DIRS = new Set([
  ...SKIP_SCAN_DIRS, "docs", "doc", "examples", "example", "benchmarks", "benchmark",
  "tests", "test", "t", "htmlcov", "site-packages", "scripts",
]);
const DEFAULT_DETECT_DEPTH = 16;

function dirHasExt(dir: string, exts: ReadonlySet<string>, maxDepth = DEFAULT_DETECT_DEPTH): boolean {
  if (maxDepth < 0 || !fs.existsSync(dir)) return false;
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // allow-swallow unreadable directory skipped during root auto-detection
    return false;
  }
  for (const e of ents) {
    if (SKIP_SCAN_DIRS.has(e.name)) continue;
    if (e.isFile() && !e.name.endsWith(".d.ts") && exts.has(path.extname(e.name))) return true;
    if (e.isDirectory() && !e.name.startsWith(".") && maxDepth > 0 && dirHasExt(path.join(dir, e.name), exts, maxDepth - 1)) return true;
  }
  return false;
}

const TS_ONLY_EXTS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const JS_ONLY_EXTS = new Set([".js", ".jsx", ".mjs", ".cjs"]);
const TS_JS_ALL_EXTS = new Set([...TS_ONLY_EXTS, ...JS_ONLY_EXTS]);
const PY_EXTS = new Set([".py"]);

function detectRootPythonPackages(repoRoot: string, includeNamespace = false): string[] {
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(repoRoot, { withFileTypes: true });
  } catch {
    // allow-swallow unreadable repo root skipped during package auto-detection
    return [];
  }
  const pkgs: string[] = [];
  for (const e of ents) {
    if (!e.isDirectory() || e.name.startsWith(".") || SKIP_PY_PKG_DIRS.has(e.name)) continue;
    const sub = path.join(repoRoot, e.name);
    if (fs.existsSync(path.join(sub, "__init__.py")) || (includeNamespace && dirHasExt(sub, PY_EXTS, DEFAULT_DETECT_DEPTH))) {
      pkgs.push(e.name);
    }
  }
  return pkgs.sort();
}

function detectScanRootsForLang(repoRoot: string, lang: TectumLang): string[] {
  const exts = lang === "typescript" ? TS_JS_ALL_EXTS : PY_EXTS;
  const cands = lang === "typescript" ? CANDIDATE_TS_ROOTS : CANDIDATE_PY_ROOTS;
  const found = cands.filter((d) => dirHasExt(path.join(repoRoot, d), exts));
  if (lang === "python") {
    const initPkgs = detectRootPythonPackages(repoRoot, false);
    const merged = [...new Set([...found, ...initPkgs])];
    if (merged.length > 0) return merged;
    const nsPkgs = detectRootPythonPackages(repoRoot, true);
    if (nsPkgs.length > 0) return nsPkgs;
    if (dirHasExt(repoRoot, PY_EXTS, 0)) return ["."];
    if (dirHasExt(path.join(repoRoot, "scripts"), PY_EXTS)) return ["scripts"];
    return ["src"];
  }
  if (found.length > 0) return [...found];
  if (dirHasExt(repoRoot, TS_JS_ALL_EXTS, 0)) return ["."];
  return ["src"];
}

function detectRepoLanguages(repoRoot: string): TectumLang[] {
  const hasTsConfig = fs.existsSync(path.join(repoRoot, "tsconfig.json")) || fs.existsSync(path.join(repoRoot, "jsconfig.json"));
  const hasPyMarker = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"].some((f) => fs.existsSync(path.join(repoRoot, f)));
  const hasTsSrc =
    CANDIDATE_TS_ROOTS.some((d) => dirHasExt(path.join(repoRoot, d), TS_JS_ALL_EXTS)) ||
    dirHasExt(repoRoot, TS_JS_ALL_EXTS, 0);
  const hasPySrc =
    CANDIDATE_PY_ROOTS.some((d) => dirHasExt(path.join(repoRoot, d), PY_EXTS)) ||
    detectRootPythonPackages(repoRoot, true).length > 0 ||
    dirHasExt(repoRoot, PY_EXTS, 0) ||
    dirHasExt(path.join(repoRoot, "scripts"), PY_EXTS);
  const langs: TectumLang[] = [];
  if (hasTsSrc || (hasTsConfig && !hasPySrc && !hasPyMarker)) langs.push("typescript");
  if (hasPySrc || (hasPyMarker && !hasTsSrc && !hasTsConfig)) langs.push("python");
  if (langs.length > 0) return langs;
  if (hasTsConfig) return ["typescript"];
  if (hasPyMarker) return ["python"];
  return fs.existsSync(path.join(repoRoot, "package.json")) ? ["typescript"] : ["python"];
}

function detectTsScanExtensions(repoRoot: string, scanRoots: readonly string[]): string[] {
  const roots = scanRoots.map((r) => (r === "." ? repoRoot : path.join(repoRoot, r)));
  const hasTs = roots.some((d) => dirHasExt(d, TS_ONLY_EXTS));
  const hasJs = roots.some((d) => dirHasExt(d, JS_ONLY_EXTS));
  if (!hasTs && hasJs) return [".js", ".jsx", ".mjs", ".cjs"];
  if (hasTs && hasJs) return [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
  return [".ts", ".tsx", ".mts", ".cts"];
}

function buildStarterLayers(roots: readonly string[]): JsonObject[] {
  if (roots.length === 1) {
    const r = roots[0]!;
    const pfx = r === "." ? "" : `${r}/`;
    return [
      { id: "L0_Models", rank: 0, globs: [`${pfx}models/**`], allow: [], description: "Immutable domain models & schemas (SSOT)." },
      { id: "L0_Core", rank: 1, globs: [`${pfx}core/**`], allow: ["L0_Models"], description: "Pure domain logic (0 I/O)." },
      { id: "L1_Services", rank: 2, globs: [`${pfx}services/**`], allow: ["L0_Models", "L0_Core"], description: "Application services & adapters." },
      { id: "L2_App", rank: 3, globs: [`${pfx}**`], allow: ["L0_Models", "L0_Core", "L1_Services"], description: "Entrypoints, pages, routes, and CLI." },
    ];
  }
  const ordered = [...roots].sort((a, b) => {
    const score = (x: string): number => (x === "." ? 3 : x === "packages" || x === "lib" ? 0 : x === "src" || x === "backend" || x === "server" ? 1 : 2);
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

function defaultContractForLanguages(
  languages: readonly TectumLang[],
  srcRoots: string | readonly string[] = "src",
  opts: { readonly strict?: boolean; readonly scanExtensions?: readonly string[] } = {},
): JsonObject {
  const hasTs = languages.includes("typescript");
  const hasPy = languages.includes("python");
  const roots = (Array.isArray(srcRoots) ? srcRoots : [srcRoots]).filter((r) => typeof r === "string" && r.trim().length > 0);
  const scanRoots = roots.length > 0 ? roots : ["src"];
  const strict = opts.strict === true;
  const layers = buildStarterLayers(scanRoots);
  const singleRoot = scanRoots.length === 1;
  const scanExtensions = opts.scanExtensions && opts.scanExtensions.length > 0
    ? [...opts.scanExtensions]
    : [...(hasTs ? [".ts", ".tsx", ".mts", ".cts"] : []), ...(hasPy ? [".py"] : [])];
  const excludes = [
    "**/node_modules/**",
    ...(hasTs ? ["**/dist/**", "**/build/**", "**/.next/**", "**/*.d.ts"] : []),
    ...(hasPy ? ["**/.venv/**", "**/venv/**", "**/__pycache__/**", "**/.pytest_cache/**"] : []),
    "**/.tectum/**",
    "**/.claude/**",
  ];
  return {
    schema_version: 2,
    description: `Tectum architecture, dataflow, and SSOT contract (${languages.join("+")}${strict ? ", strict" : ""}).`,
    languages: [...languages],
    scan_roots: scanRoots,
    scan_extensions: scanExtensions,
    scan_excludes: [...new Set(excludes)],
    layers,
    ...(singleRoot ? { strict_type_cycle_layers: ["L0_Models", "L0_Core"] } : {}),
    allowed_cycles: [],
    data_boundaries: {
      ...(strict && singleRoot ? { model_layers: ["L0_Models"], require_frozen_models: true, forbid_untyped_dict_layers: ["L0_Models", "L0_Core"] } : {}),
      forbid_multi_writer_state: true,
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
    },
    hygiene: {
      ...(strict
        ? {
            max_function_loc: 150,
            max_file_loc: 700,
            max_dir_files: 15,
            forbid_silent_except: true,
            ...(singleRoot ? { forbid_inline_imports_layers: ["L0_Models", "L0_Core"] } : {}),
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
      check_command: "tectum check --no-cache",
    },
    exceptions: {
      layer_edges: [],
      cycles: [],
      effects: [],
      naming: [],
      type_duplicates: [],
      function_clones: [],
      duplicate_constants: [],
      single_writer: [],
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
  opts: { readonly lang?: TectumLang | "both"; readonly srcRoot?: string; readonly force?: boolean; readonly strict?: boolean } = {},
): {
  readonly created: string[];
  readonly skipped: string[];
  readonly scanRoots: string[];
  readonly lang: TectumLang | "typescript+python";
  readonly languages: TectumLang[];
} {
  const languages: TectumLang[] =
    opts.lang === "both" ? ["typescript", "python"] : opts.lang ? [opts.lang] : detectRepoLanguages(repoRoot);
  const lang: TectumLang | "typescript+python" = languages.length === 1 ? languages[0]! : "typescript+python";
  const rawSrc = (opts.srcRoot ?? "").trim().replaceAll("\\", "/").replace(/\/+$/, "").replace(/^(?:\.\/)+/, "");
  const detectedRoots = [...new Set(languages.flatMap((l) => detectScanRootsForLang(repoRoot, l)))];
  const scanRoots = rawSrc ? [rawSrc] : (detectedRoots.includes(".") ? ["."] : detectedRoots);
  const scanExtensions = [
    ...(languages.includes("typescript") ? detectTsScanExtensions(repoRoot, scanRoots) : []),
    ...(languages.includes("python") ? [".py"] : []),
  ];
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

  writeIf(".tectum/contract.json", `${JSON.stringify(defaultContractForLanguages(languages, scanRoots, { strict: opts.strict === true, scanExtensions }), null, 2)}\n`);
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
      "1. **Orient via Map Instead of Blind Grep:** For unfamiliar areas, multi-file features, or refactors, run `npx tectum area <topic>` or `npx tectum flow <target>` (plus `npx tectum compact` once if unfamiliar) **instead of** broad `grep`/`find`/`ls` sweeps, and open only the target files returned by the map. If an error/stack trace already names an exact `file:line`, open it directly.",
      "2. **Single Source of Truth:** Check existing models, helpers, and state owners from the map before adding new types, constants, or stores.",
      "3. **Zero Regressions:** Run `npx tectum check --no-cache` and tests before committing. Never bypass hooks or weaken `.tectum/contract.json`.",
      "",
    ].join("\n"),
  );
  return { created, skipped, scanRoots, lang, languages };
}
