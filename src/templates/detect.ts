/** Repository language, source-root, test-root, and scan-extension auto-detection for `tectum init`. */

import fs from "node:fs";
import path from "node:path";

import { isTestFilePath } from "../core/glob.ts";

export type TectumLang = "typescript" | "python" | "cpp";

const CANDIDATE_TS_ROOTS = ["src", "app", "apps", "packages", "lib", "server", "client", "web", "api", "backend", "frontend"] as const;
const CANDIDATE_TEST_ROOTS = ["test", "tests", "__tests__"] as const;
const CANDIDATE_PY_ROOTS = ["src", "app", "backend", "pkg", "packages", "lib", "services"] as const;
const CANDIDATE_CPP_ROOTS = ["src", "include", "Sources", "shaders", "metal", "core", "engine", "lib", "libs", "app", "apps"] as const;
const SKIP_SCAN_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next", ".nuxt", ".svelte-kit",
  ".venv", "venv", "env", "__pycache__", ".tectum", ".pytest_cache", "coverage",
  "DerivedData", ".build", "cmake-build-debug", "cmake-build-release",
  "vendor", "_vendor", "third_party", "third-party", "3rdparty", "extern", "external",
]);
const SKIP_PY_PKG_DIRS = new Set([
  ...SKIP_SCAN_DIRS, "docs", "doc", "examples", "example", "benchmarks", "benchmark",
  "tests", "test", "t", "htmlcov", "site-packages", "scripts",
]);
const ROOT_TOOL_CONFIG_RE =
  /(?:^|\.)(?:config|conf|rc)\.[cm]?[jt]s$|^(?:gulpfile|gruntfile|webpack|rollup|babel|eslint|prettier|postcss|tailwind|jest|vitest|karma|playwright|cypress|next|nuxt|svelte|astro|vite)\b.*\.[cm]?[jt]s$|^(?:setup|conftest|noxfile|fabfile)\.py$/i;
const DEFAULT_DETECT_DEPTH = 16;

const TS_ONLY_EXTS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const JS_ONLY_EXTS = new Set([".js", ".jsx", ".mjs", ".cjs"]);
export const TS_JS_ALL_EXTS = new Set([...TS_ONLY_EXTS, ...JS_ONLY_EXTS]);
export const PY_EXTS = new Set([".py"]);
export const CPP_ALL_EXTS = new Set([".c", ".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".h", ".inl", ".ipp", ".ixx", ".cppm", ".ccm", ".mm", ".m", ".metal", ".metalh"]);
const SKIP_BUILD_DIR_RE = /^(?:build|cmake-build)[-_]/i;

function dirHasExt(
  dir: string,
  exts: ReadonlySet<string>,
  maxDepth = DEFAULT_DETECT_DEPTH,
  ignoreRootToolConfigs = false,
): boolean {
  if (maxDepth < 0 || !fs.existsSync(dir)) return false;
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // allow-swallow unreadable directory skipped during root auto-detection
    return false;
  }
  for (const e of ents) {
    if (SKIP_SCAN_DIRS.has(e.name) || SKIP_BUILD_DIR_RE.test(e.name)) continue;
    if (e.isFile() && !e.name.endsWith(".d.ts") && exts.has(path.extname(e.name))) {
      if (ignoreRootToolConfigs && ROOT_TOOL_CONFIG_RE.test(e.name)) continue;
      return true;
    }
    if (e.isDirectory() && !e.name.startsWith(".") && maxDepth > 0 && dirHasExt(path.join(dir, e.name), exts, maxDepth - 1)) return true;
  }
  return false;
}

export function dirHasTestFile(
  dir: string,
  relPrefix: string,
  exts: ReadonlySet<string>,
  maxDepth = DEFAULT_DETECT_DEPTH,
): boolean {
  if (maxDepth < 0 || !fs.existsSync(dir)) return false;
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    // allow-swallow unreadable directory skipped during test-file detection
    return false;
  }
  for (const e of ents) {
    if (SKIP_SCAN_DIRS.has(e.name) || SKIP_BUILD_DIR_RE.test(e.name)) continue;
    const childRel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
    if (e.isFile() && !e.name.endsWith(".d.ts") && exts.has(path.extname(e.name)) && isTestFilePath(childRel)) return true;
    if (e.isDirectory() && !e.name.startsWith(".") && maxDepth > 0 && dirHasTestFile(path.join(dir, e.name), childRel, exts, maxDepth - 1)) return true;
  }
  return false;
}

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

function readWorkspacePatterns(repoRoot: string): string[] {
  const patterns: string[] = [];
  const pjPath = path.join(repoRoot, "package.json");
  if (fs.existsSync(pjPath)) {
    try {
      const pj = JSON.parse(fs.readFileSync(pjPath, "utf-8")) as { workspaces?: unknown };
      if (Array.isArray(pj.workspaces)) patterns.push(...pj.workspaces.map(String));
      else if (pj.workspaces && typeof pj.workspaces === "object" && Array.isArray((pj.workspaces as { packages?: unknown }).packages)) {
        patterns.push(...((pj.workspaces as { packages: unknown[] }).packages.map(String)));
      }
    } catch {
      // allow-swallow unreadable package.json skipped during workspace auto-detection
    }
  }
  const pnpmPath = path.join(repoRoot, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpmPath)) {
    try {
      let inPkgs = false;
      for (const raw of fs.readFileSync(pnpmPath, "utf-8").split(/\r?\n/)) {
        const line = raw.replace(/#.*$/, "").trim();
        if (!line) continue;
        if (/^packages\s*:/.test(line)) { inPkgs = true; continue; }
        if (inPkgs && /^-\s+/.test(line)) {
          patterns.push(line.replace(/^-\s+/, "").replace(/^["']|["']$/g, "").trim());
        } else if (inPkgs && /^[A-Za-z0-9_-]+\s*:/.test(line)) {
          inPkgs = false;
        }
      }
    } catch {
      // allow-swallow unreadable pnpm-workspace.yaml skipped during workspace auto-detection
    }
  }
  return patterns;
}

function readTsConfigReferences(repoRoot: string): string[] {
  const refs: string[] = [];
  for (const cfg of ["tsconfig.json", "jsconfig.json"]) {
    const p = path.join(repoRoot, cfg);
    if (!fs.existsSync(p)) continue;
    try {
      const stripped = fs.readFileSync(p, "utf-8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/,\s*([}\]])/g, "$1");
      const parsed = JSON.parse(stripped) as { references?: unknown };
      if (Array.isArray(parsed.references)) {
        for (const item of parsed.references) {
          if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string") {
            refs.push((item as { path: string }).path);
          }
        }
      }
    } catch {
      // allow-swallow unreadable tsconfig skipped during reference discovery
    }
  }
  return refs;
}

function detectTsWorkspaceRoots(repoRoot: string): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const skipTop = new Set<string>([
    ...SKIP_SCAN_DIRS, ...CANDIDATE_TEST_ROOTS, ...CANDIDATE_TS_ROOTS,
    "docs", "doc", "examples", "example", "website", "benchmarks", "benchmark", "scripts",
  ]);
  const addRoot = (rel: string): void => {
    if (!rel || seen.has(rel) || SKIP_SCAN_DIRS.has(rel) || rel.startsWith(".")) return;
    if (dirHasExt(path.join(repoRoot, rel), TS_JS_ALL_EXTS)) {
      seen.add(rel);
      roots.push(rel);
    }
  };
  for (const rawPat of [...readWorkspacePatterns(repoRoot), ...readTsConfigReferences(repoRoot)]) {
    const clean = rawPat.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    if (!clean || clean.startsWith("!")) continue;
    const stripped = clean.replace(/\/\*+(?:\/\*+)*$/, "").replace(/\/tsconfig[^/]*\.json$/, "");
    const top = stripped.split("/")[0] ?? "";
    if (top && !top.includes("*") && !CANDIDATE_TEST_ROOTS.includes(top as (typeof CANDIDATE_TEST_ROOTS)[number])) addRoot(top);
  }
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(repoRoot, { withFileTypes: true });
  } catch {
    // allow-swallow unreadable repo root handled by caller
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith(".") || skipTop.has(ent.name) || seen.has(ent.name)) continue;
    const nestedSrc = path.join(repoRoot, ent.name, "src");
    if (fs.existsSync(nestedSrc)) addRoot(`${ent.name}/src`);
  }
  return roots.sort();
}

export function detectTestRoots(repoRoot: string, languages: readonly TectumLang[]): string[] {
  const exts = new Set<string>([
    ...(languages.includes("typescript") ? TS_JS_ALL_EXTS : []),
    ...(languages.includes("python") ? PY_EXTS : []),
    ...(languages.includes("cpp") ? CPP_ALL_EXTS : []),
  ]);
  const roots: string[] = CANDIDATE_TEST_ROOTS.filter((d) => dirHasExt(path.join(repoRoot, d), exts));
  if (languages.includes("python") && dirHasTestFile(path.join(repoRoot, "t"), "t", PY_EXTS)) {
    roots.push("t");
  }
  return roots;
}

export function detectScanRootsForLang(repoRoot: string, lang: TectumLang): string[] {
  if (lang === "cpp") {
    const found = CANDIDATE_CPP_ROOTS.filter((d) => dirHasExt(path.join(repoRoot, d), CPP_ALL_EXTS));
    if (found.length > 0) return found;
    if (dirHasExt(repoRoot, CPP_ALL_EXTS, 0, true)) return ["."];
    return ["src"];
  }
  const exts = lang === "typescript" ? TS_JS_ALL_EXTS : PY_EXTS;
  const cands = lang === "typescript" ? CANDIDATE_TS_ROOTS : CANDIDATE_PY_ROOTS;
  const found = cands.filter((d) => dirHasExt(path.join(repoRoot, d), exts));
  if (lang === "python") {
    const initPkgs = detectRootPythonPackages(repoRoot, false);
    const merged = [...new Set([...found, ...initPkgs])];
    if (merged.length > 0) return merged;
    const nsPkgs = detectRootPythonPackages(repoRoot, true);
    if (nsPkgs.length > 0) return nsPkgs;
    if (dirHasExt(repoRoot, PY_EXTS, 0, true)) return ["."];
    if (dirHasExt(path.join(repoRoot, "scripts"), PY_EXTS)) return ["scripts"];
    return ["src"];
  }
  const wsRoots = detectTsWorkspaceRoots(repoRoot);
  const tsMerged = [...new Set([...found, ...wsRoots])];
  if (tsMerged.length > 0) return tsMerged;
  if (dirHasExt(repoRoot, TS_JS_ALL_EXTS, 0, true)) return ["."];
  return ["src"];
}

export function detectRepoLanguages(repoRoot: string): TectumLang[] {
  const hasTsConfig = fs.existsSync(path.join(repoRoot, "tsconfig.json")) || fs.existsSync(path.join(repoRoot, "jsconfig.json"));
  const hasPkgJson = fs.existsSync(path.join(repoRoot, "package.json"));
  const hasPyMarker = ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"].some((f) => fs.existsSync(path.join(repoRoot, f)));
  const hasCppMarker = ["CMakeLists.txt", "compile_commands.json", "meson.build", "CMakePresets.json"].some((f) => fs.existsSync(path.join(repoRoot, f)));
  const hasTsDirs =
    CANDIDATE_TS_ROOTS.some((d) => dirHasExt(path.join(repoRoot, d), TS_JS_ALL_EXTS)) ||
    detectTsWorkspaceRoots(repoRoot).length > 0;
  const hasRootTsApp = dirHasExt(repoRoot, TS_JS_ALL_EXTS, 0, true);
  const hasTsSrc = hasTsDirs || hasRootTsApp;
  const hasTsRepo = hasTsSrc || hasTsConfig;
  const hasPySrc =
    CANDIDATE_PY_ROOTS.some((d) => dirHasExt(path.join(repoRoot, d), PY_EXTS)) ||
    detectRootPythonPackages(repoRoot, !hasTsRepo).length > 0 ||
    dirHasExt(repoRoot, PY_EXTS, 0, true) ||
    (!hasTsRepo && !hasPkgJson && dirHasExt(path.join(repoRoot, "scripts"), PY_EXTS));
  const hasCppSrc =
    CANDIDATE_CPP_ROOTS.some((d) => dirHasExt(path.join(repoRoot, d), CPP_ALL_EXTS)) ||
    dirHasExt(repoRoot, CPP_ALL_EXTS, 0, true);
  const langs: TectumLang[] = [];
  if (hasTsSrc || (hasTsConfig && !hasPySrc && !hasPyMarker && !hasCppSrc && !hasCppMarker)) langs.push("typescript");
  if (hasPySrc || (hasPyMarker && !hasTsSrc && !hasTsConfig && !hasCppSrc && !hasCppMarker)) langs.push("python");
  if (hasCppSrc || (hasCppMarker && !hasTsSrc && !hasPySrc)) langs.push("cpp");
  if (langs.length > 0) return langs;
  if (hasCppMarker) return ["cpp"];
  if (hasTsConfig) return ["typescript"];
  if (hasPyMarker) return ["python"];
  return hasPkgJson ? ["typescript"] : ["python"];
}

export function detectTsScanExtensions(repoRoot: string, scanRoots: readonly string[]): string[] {
  const roots = scanRoots.map((r) => (r === "." ? repoRoot : path.join(repoRoot, r)));
  const hasTs = roots.some((d) => dirHasExt(d, TS_ONLY_EXTS));
  const hasJs = roots.some((d) => dirHasExt(d, JS_ONLY_EXTS));
  if (!hasTs && hasJs) return [".js", ".jsx", ".mjs", ".cjs"];
  if (hasTs && hasJs) return [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
  return [".ts", ".tsx", ".mts", ".cts"];
}

export function detectCppScanExtensions(repoRoot: string, scanRoots: readonly string[]): string[] {
  const roots = scanRoots.map((r) => (r === "." ? repoRoot : path.join(repoRoot, r)));
  const present = [...CPP_ALL_EXTS].filter((ext) => roots.some((d) => dirHasExt(d, new Set([ext]))));
  if (present.length === 0) return [".cpp", ".hpp", ".h", ".mm", ".metal"];
  const withCompanionHeaders = new Set(present);
  if (withCompanionHeaders.has(".cpp") || withCompanionHeaders.has(".cc") || withCompanionHeaders.has(".cxx")) {
    withCompanionHeaders.add(".hpp");
    withCompanionHeaders.add(".h");
  }
  if (withCompanionHeaders.has(".c") || withCompanionHeaders.has(".mm") || withCompanionHeaders.has(".m") || withCompanionHeaders.has(".metal")) {
    withCompanionHeaders.add(".h");
  }
  if (withCompanionHeaders.has(".metal")) {
    withCompanionHeaders.add(".metalh");
  }
  return [...CPP_ALL_EXTS].filter((ext) => withCompanionHeaders.has(ext));
}
