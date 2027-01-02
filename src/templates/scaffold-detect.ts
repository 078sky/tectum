/** Entrypoint auto-discovery for `tectum init --strict` (`pyproject.toml`, `package.json`, and top-level CLI scripts). */

import fs from "node:fs";
import path from "node:path";

import { normalizeContractRootPath } from "../core/contract.ts";
import { isTestFilePath, matchGlob } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { TectumLang } from "./detect.ts";

const PY_MAIN_GUARD_RE = /if\s+__name__\s*==\s*["']__main__["']\s*:/;
const CPP_MAIN_FN_RE = /(?:^|\n)\s*(?:int|auto)\s+main\s*\(/;
const CMAKE_ADD_EXEC_RE = /add_executable\s*\(([^)]+)\)/gi;
const ROOT_PY_SKIP = new Set(["setup.py", "conftest.py", "noxfile.py", "fabfile.py"]);
const SKIP_ENTRY_DIRS = new Set([
  "dist", "build", "out", "node_modules", ".git", ".venv", "venv", "env",
  "__pycache__", ".tectum", ".pytest_cache", "coverage", ".next", ".nuxt", ".svelte-kit",
  "vendor", "_vendor", "third_party", "third-party", "3rdparty", "extern", "external",
]);
const TS_ENTRY_NAMES = ["cli.ts", "cli.js", "main.ts", "main.js", "app.ts", "app.js", "server.ts", "server.js"] as const;
const PY_ENTRY_NAMES = ["cli.py", "main.py", "__main__.py", "app.py", "server.py"] as const;
const CPP_ENTRY_NAMES = ["main.cpp", "main.cc", "main.mm", "cli.cpp", "cli.mm", "app.cpp", "app.mm", "server.cpp", "server.mm"] as const;
const JS_EXT_RE = /\.(?:[cm]?js|jsx)$/;
const SRC_EXT_CANDS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const BUILD_OUT_RE = /^(?:dist|build|out|lib)\//;

interface DetectCtx {
  readonly repoRoot: string;
  readonly rootReal: string;
  readonly scanRoots: readonly string[];
  readonly extSet: ReadonlySet<string>;
  readonly scanExcludes: readonly string[];
}

function isExistingInScanRoots(ctx: DetectCtx, rawRel: string): string | null {
  const norm = normalizeContractRootPath(rawRel);
  if (!norm || norm === "." || norm.startsWith("..") || path.isAbsolute(norm)) return null;
  if (isTestFilePath(norm) || norm.endsWith(".d.ts")) return null;
  const ext = path.posix.extname(norm);
  if (!ext || (ctx.extSet.size > 0 && !ctx.extSet.has(ext))) return null;
  if (norm.split("/").slice(0, -1).some((seg) => SKIP_ENTRY_DIRS.has(seg))) return null;
  if (ctx.scanExcludes.some((g) => matchGlob(norm, g))) return null;
  const inside = ctx.scanRoots.some((r) => {
    const nr = normalizeContractRootPath(r);
    return nr === "." || norm === nr || norm.startsWith(`${nr}/`);
  });
  if (!inside) return null;
  const abs = path.join(ctx.repoRoot, norm);
  try {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    const real = fs.realpathSync(abs);
    if (real !== ctx.rootReal && !real.startsWith(`${ctx.rootReal}${path.sep}`)) return null;
    return norm;
  } catch {
    // allow-swallow unreadable path or broken symlink skipped during entrypoint detection
    return null;
  }
}

function resolvePyScriptTargets(ctx: DetectCtx, modPath: string): string | null {
  const modDir = modPath.trim().replaceAll(".", "/");
  if (!modDir || modDir.includes("..")) return null;
  const prefixes = ["", ...ctx.scanRoots.filter((r) => r !== ".").map((r) => `${normalizeContractRootPath(r)}/`)];
  for (const pfx of new Set(prefixes)) {
    for (const cand of [`${pfx}${modDir}.py`, `${pfx}${modDir}/__main__.py`, `${pfx}${modDir}/__init__.py`]) {
      const hit = isExistingInScanRoots(ctx, cand);
      if (hit) return hit;
    }
  }
  return null;
}

function detectPyprojectEntrypoints(ctx: DetectCtx): string[] {
  const tomlPath = path.join(ctx.repoRoot, "pyproject.toml");
  if (!fs.existsSync(tomlPath)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(tomlPath, "utf-8");
  } catch {
    // allow-swallow unreadable pyproject.toml skipped during entrypoint detection
    return [];
  }
  const out: string[] = [];
  let inScripts = false;
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      const hdr = line.replace(/^\[+|\]+$/g, "").trim();
      inScripts = hdr === "project.scripts" || hdr === "tool.poetry.scripts";
      continue;
    }
    if (!inScripts) continue;
    const m = /^["']?[A-Za-z0-9._-]+["']?\s*=\s*(?:["']([^"']+)["']|\{[^}]*callable\s*=\s*["']([^"']+)["'])/.exec(line);
    const target = (m?.[1] ?? m?.[2] ?? "").trim();
    if (!target) continue;
    const modPart = target.split(":")[0]?.trim() ?? "";
    const hit = resolvePyScriptTargets(ctx, modPart);
    if (hit) out.push(hit);
  }
  return out;
}

function resolveNodeEntryTarget(ctx: DetectCtx, rawTarget: string): string | null {
  const clean = normalizeContractRootPath(rawTarget);
  if (!clean || clean === ".") return null;
  // Try source-mapped targets (stripping dist/build/out/lib) BEFORE raw path so compiled outputs resolve to source files.
  const bases: string[] = [];
  if (BUILD_OUT_RE.test(clean)) {
    const stripped = clean.replace(BUILD_OUT_RE, "");
    bases.push(stripped);
    for (const sr of ctx.scanRoots) {
      const nr = normalizeContractRootPath(sr);
      if (nr && nr !== "." && !stripped.startsWith(`${nr}/`)) bases.push(`${nr}/${stripped}`);
    }
  }
  bases.push(clean);
  for (const b of bases) {
    if (JS_EXT_RE.test(b)) {
      const stem = b.replace(JS_EXT_RE, "");
      for (const ext of SRC_EXT_CANDS) {
        const hit = isExistingInScanRoots(ctx, `${stem}${ext}`);
        if (hit) return hit;
      }
    }
    const direct = isExistingInScanRoots(ctx, b);
    if (direct) return direct;
  }
  return null;
}

function detectPackageJsonEntrypoints(ctx: DetectCtx): string[] {
  const pkgPath = path.join(ctx.repoRoot, "package.json");
  if (!fs.existsSync(pkgPath)) return [];
  let parsed: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    if (!v || typeof v !== "object" || Array.isArray(v)) return [];
    parsed = v as Record<string, unknown>;
  } catch {
    // allow-swallow unreadable package.json skipped during entrypoint detection
    return [];
  }
  const rawTargets: string[] = [];
  if (typeof parsed.bin === "string") rawTargets.push(parsed.bin);
  else if (parsed.bin && typeof parsed.bin === "object" && !Array.isArray(parsed.bin)) {
    for (const val of Object.values(parsed.bin as Record<string, unknown>)) {
      if (typeof val === "string") rawTargets.push(val);
    }
  }
  if (typeof parsed.main === "string") rawTargets.push(parsed.main);

  const out: string[] = [];
  for (const rawT of rawTargets) {
    const hit = resolveNodeEntryTarget(ctx, rawT);
    if (hit) out.push(hit);
  }
  return out;
}

function detectCmakeEntrypoints(ctx: DetectCtx): string[] {
  const cmakePaths = new Set<string>([path.join(ctx.repoRoot, "CMakeLists.txt")]);
  for (const sr of ctx.scanRoots) {
    const nr = normalizeContractRootPath(sr);
    if (nr && nr !== ".") cmakePaths.add(path.join(ctx.repoRoot, nr, "CMakeLists.txt"));
  }
  const out: string[] = [];
  for (const cmPath of cmakePaths) {
    if (!fs.existsSync(cmPath)) continue;
    let raw: string;
    try { raw = fs.readFileSync(cmPath, "utf-8"); } catch { /* allow-swallow unreadable CMakeLists */ continue; }
    const baseRelDir = normalizeContractRootPath(path.relative(ctx.repoRoot, path.dirname(cmPath)));
    const pfx = baseRelDir === "." ? "" : `${baseRelDir}/`;
    const cleaned = raw.replace(/#[^\n]*/g, "");
    for (const m of cleaned.matchAll(CMAKE_ADD_EXEC_RE)) {
      const toks = (m[1] ?? "").split(/\s+/).map((t) => t.replace(/^["']|["']$/g, "")).filter(Boolean);
      const srcs = toks.slice(1).filter((t) => /\.(?:cpp|cc|cxx|mm|m|c)$/i.test(t) && !t.includes("$"));
      for (const s of srcs) {
        const hit = isExistingInScanRoots(ctx, `${pfx}${s}`);
        if (!hit) continue;
        try {
          if (CPP_MAIN_FN_RE.test(fs.readFileSync(path.join(ctx.repoRoot, hit), "utf-8"))) out.push(hit);
        } catch { /* allow-swallow unreadable cpp source skipped */ }
      }
    }
  }
  return out;
}

export function detectEntryDoorCandidates(
  repoRoot: string,
  languages: readonly TectumLang[],
  scanRoots: readonly string[],
  scanExtensions: readonly string[] = [],
  scanExcludes: readonly string[] = [],
): string[] {
  let rootReal = path.resolve(repoRoot);
  try {
    rootReal = fs.realpathSync(repoRoot);
  } catch {
    // allow-swallow non-existent repoRoot falls back to lexical path.resolve
  }
  const ctx: DetectCtx = {
    repoRoot,
    rootReal,
    scanRoots,
    extSet: new Set(scanExtensions),
    scanExcludes,
  };
  const found = new Set<string>();
  const add = (p: string | null): void => { if (p) found.add(p); };

  if (languages.includes("python")) {
    for (const hit of detectPyprojectEntrypoints(ctx)) add(hit);
  }
  if (languages.includes("typescript")) {
    for (const hit of detectPackageJsonEntrypoints(ctx)) add(hit);
  }
  if (languages.includes("cpp")) {
    for (const hit of detectCmakeEntrypoints(ctx)) add(hit);
  }

  for (const sr of scanRoots) {
    const nr = normalizeContractRootPath(sr);
    const pfx = nr === "." ? "" : `${nr}/`;
    if (languages.includes("typescript")) {
      for (const nm of TS_ENTRY_NAMES) add(isExistingInScanRoots(ctx, `${pfx}${nm}`));
    }
    if (languages.includes("cpp")) {
      for (const nm of CPP_ENTRY_NAMES) add(isExistingInScanRoots(ctx, `${pfx}${nm}`));
    }
    if (languages.includes("python")) {
      for (const nm of PY_ENTRY_NAMES) add(isExistingInScanRoots(ctx, `${pfx}${nm}`));
      if (nr === ".") {
        let ents: fs.Dirent[] = [];
        try {
          ents = fs.readdirSync(repoRoot, { withFileTypes: true });
        } catch {
          // allow-swallow unreadable repo root skipped during entrypoint detection
        }
        for (const e of ents) {
          if (!e.isFile() || !e.name.endsWith(".py") || ROOT_PY_SKIP.has(e.name.toLowerCase()) || isTestFilePath(e.name)) continue;
          const valid = isExistingInScanRoots(ctx, e.name);
          if (!valid) continue;
          try {
            const text = fs.readFileSync(path.join(repoRoot, e.name), "utf-8");
            if (PY_MAIN_GUARD_RE.test(text)) add(valid);
          } catch {
            // allow-swallow unreadable root python file skipped during entrypoint detection
          }
        }
      }
    }
  }

  return [...found].sort(cmpStr);
}
