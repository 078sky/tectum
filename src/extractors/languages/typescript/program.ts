/** TypeScript Compiler API program setup, workspace/tsconfig resolution, and syntax diagnostics. */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import { realpathClosest } from "../../../core/contract.ts";
import { astDepthExceeds, stripQuotes, unwrapExprAll } from "./ast-utils.ts";

export const TS_JS_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;

export function moduleAndPackage(relPath: string): { readonly module: string | null; readonly packageName: string | null } {
  const norm = relPath.replaceAll("\\", "/");
  for (const ext of TS_JS_EXTENSIONS) {
    if (norm.endsWith(ext)) {
      let stem = norm.slice(0, -ext.length);
      if (stem.endsWith("/index")) stem = stem.slice(0, -6);
      const parts = stem.split("/").filter(Boolean);
      if (parts.length === 0) return { module: null, packageName: null };
      return { module: parts.join("."), packageName: parts[0] ?? null };
    }
  }
  return { module: null, packageName: null };
}

const JS_TO_TS_EXTS: Readonly<Record<string, readonly string[]>> = {
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".mjs": [".mts", ".ts", ".mjs"],
  ".cjs": [".cts", ".ts", ".cjs"],
  ".jsx": [".tsx", ".ts", ".jsx"],
};

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", ".turbo", ".venv"]);
const EXPORT_PRIORITY_KEYS = ["source", "development", "import", "default", "bun", "node", "browser", "require", "types"] as const;
const CONFIG_DIR_TOKEN = ["$", "{configDir}"].join("");

interface PathTargetRule {
  readonly pat: string;
  readonly baseDir: string;
  readonly usesConfigDir: boolean;
}

export interface WorkspaceIndex {
  readonly wsPkgs: ReadonlyMap<string, string>;
  readonly subpathExports: ReadonlyMap<string, readonly string[]>;
  readonly wildcardExports: readonly { readonly pattern: string; readonly pfxLen: number; readonly sfxLen: number; readonly tgts: readonly string[] }[];
  readonly tsPaths: readonly {
    readonly scopeDir: string;
    readonly baseDir: string | null;
    readonly rules: readonly { readonly pattern: string; readonly hasWild: boolean; readonly pfxLen: number; readonly sfxLen: number; readonly tgts: readonly PathTargetRule[] }[];
  }[];
}

export interface TsProgramEnv {
  readonly rootAbs: string;
  readonly relToAbs: ReadonlyMap<string, string>;
  readonly absToRel: ReadonlyMap<string, string>;
  readonly compilerOptions: ts.CompilerOptions;
  readonly workspace: WorkspaceIndex;
  readonly knownFiles: ReadonlySet<string>;
}

export interface ProgramContext {
  readonly program: ts.Program;
  readonly checker: ts.TypeChecker;
  readonly compilerOptions: ts.CompilerOptions;
  readonly relToAbs: ReadonlyMap<string, string>;
  readonly absToRel: ReadonlyMap<string, string>;
  readonly workspace: WorkspaceIndex;
  readonly fileErrors: ReadonlyMap<string, string>;
}

function readJsoncObject(filePath: string): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
    const parsed = ts.parseConfigFileTextToJson(filePath, raw);
    return parsed.config && typeof parsed.config === "object" && !Array.isArray(parsed.config)
      ? (parsed.config as Record<string, unknown>)
      : {};
  } catch {
    // allow-swallow malformed/unreadable tsconfig or package.json falls back to empty config
    return {};
  }
}

function extractExportTargets(val: unknown): string[] {
  if (typeof val === "string") return [val];
  if (Array.isArray(val)) {
    const out: string[] = [];
    for (const item of val) {
      for (const t of extractExportTargets(item)) if (!out.includes(t)) out.push(t);
    }
    return out;
  }
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const out: string[] = [];
    const seenKeys = new Set<string>();
    for (const key of EXPORT_PRIORITY_KEYS) {
      if (key in obj) {
        seenKeys.add(key);
        for (const t of extractExportTargets(obj[key])) if (!out.includes(t)) out.push(t);
      }
    }
    for (const [key, sub] of Object.entries(obj)) {
      if (seenKeys.has(key)) continue;
      for (const t of extractExportTargets(sub)) if (!out.includes(t)) out.push(t);
    }
    return out;
  }
  return [];
}

function listWorkspaceDirs(repoRoot: string, relFiles: readonly string[] = []): string[] {
  const rootPj = readJsoncObject(path.join(repoRoot, "package.json"));
  const ws = rootPj.workspaces;
  let patterns: string[] = [];
  if (Array.isArray(ws)) patterns = ws.map(String);
  else if (ws && typeof ws === "object" && Array.isArray((ws as Record<string, unknown>).packages)) {
    patterns = ((ws as Record<string, unknown>).packages as unknown[]).map(String);
  }
  const dirs: string[] = [], seen = new Set<string>(), rootAbs = path.resolve(repoRoot);
  const addDir = (d: string): void => {
    if (!seen.has(d) && d !== rootAbs && fs.existsSync(d) && fs.statSync(d).isDirectory()) { seen.add(d); dirs.push(d); }
  };
  for (const rel of relFiles) {
    let cur = path.dirname(path.resolve(rootAbs, rel));
    while (cur && cur !== rootAbs && cur.startsWith(`${rootAbs}${path.sep}`)) {
      if (fs.existsSync(path.join(cur, "tsconfig.json")) || fs.existsSync(path.join(cur, "jsconfig.json")) || fs.existsSync(path.join(cur, "package.json"))) addDir(cur);
      const p = path.dirname(cur);
      if (p === cur) break;
      cur = p;
    }
  }
  for (const rawPat of patterns) {
    const pat = rawPat.trim().replaceAll("\\", "/").replace(/\/+$/, "");
    if (!pat || pat.startsWith("!")) continue;
    if (pat.endsWith("/*")) {
      const parent = path.join(repoRoot, pat.slice(0, -2));
      if (fs.existsSync(parent) && fs.statSync(parent).isDirectory()) {
        for (const ent of fs.readdirSync(parent, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) if (ent.isDirectory() && !SKIP_DIRS.has(ent.name)) addDir(path.join(parent, ent.name));
      }
    } else if (!pat.includes("*")) addDir(path.join(repoRoot, pat));
  }
  for (const fallback of ["packages", "apps", "libs", "modules", "services"]) {
    const base = path.join(repoRoot, fallback);
    if (fs.existsSync(base) && fs.statSync(base).isDirectory()) {
      for (const ent of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) if (ent.isDirectory() && !SKIP_DIRS.has(ent.name)) addDir(path.join(base, ent.name));
    }
  }
  return dirs;
}

function isPathWithinReal(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal);
  return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !path.isAbsolute(rel));
}

function expandConfigDirPath(raw: string, leafScopeDir: string): string {
  const clean = raw.replaceAll("\\", "/").replaceAll(CONFIG_DIR_TOKEN, () => leafScopeDir || ".");
  const norm = path.posix.normalize(clean);
  return norm === "." ? "" : norm;
}

function matchWildcardPattern(pattern: string, spec: string): string[] | null {
  if (!pattern.includes("*")) return spec === pattern ? [] : null;
  const parts = pattern.split("*");
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  if (!spec.startsWith(first) || !spec.endsWith(last) || spec.length < first.length + last.length) return null;
  const captures: string[] = [];
  let pos = first.length;
  const endLimit = spec.length - last.length;
  for (let i = 1; i < parts.length - 1; i++) {
    const lit = parts[i]!;
    const idx = lit ? spec.indexOf(lit, pos) : pos;
    if (idx === -1 || idx + lit.length > endLimit) return null;
    captures.push(spec.slice(pos, idx));
    pos = idx + lit.length;
  }
  captures.push(spec.slice(pos, endLimit));
  return captures;
}

function applyWildcardTarget(target: string, captures: readonly string[]): string {
  if (captures.length === 0 || !target.includes("*")) return target;
  const parts = target.split("*");
  let out = parts[0]!;
  for (let i = 1; i < parts.length; i++) {
    const cap = captures[Math.min(i - 1, captures.length - 1)] ?? "";
    out += cap + parts[i]!;
  }
  return out;
}

function loadMergedTsconfigPaths(
  cfgPath: string,
  repoRoot: string,
  rootReal: string,
  leafScopeDir: string,
  visited = new Set<string>(),
): { readonly explicitBaseDir: string | null; readonly paths: Record<string, readonly PathTargetRule[]> } {
  let real: string;
  try { real = fs.realpathSync(cfgPath); } catch { /* allow-swallow unreadable tsconfig symlink skipped safely */ return { explicitBaseDir: null, paths: {} }; }
  if (!isPathWithinReal(rootReal, real) || visited.has(real)) return { explicitBaseDir: null, paths: {} };
  visited.add(real);
  const data = readJsoncObject(cfgPath);
  const co = (data.compilerOptions && typeof data.compilerOptions === "object" ? data.compilerOptions : {}) as Record<string, unknown>;
  let mergedPaths: Record<string, readonly PathTargetRule[]> = {};
  let explicitBaseDir: string | null = null;
  const rawExt = data.extends;
  const extList = typeof rawExt === "string" ? [rawExt] : Array.isArray(rawExt) ? rawExt.filter((x): x is string => typeof x === "string") : [];
  for (const ext of extList) {
    if (!ext.startsWith(".")) continue;
    let cand = path.resolve(path.dirname(cfgPath), ext);
    if (!fs.existsSync(cand) && !cand.endsWith(".json")) cand += ".json";
    if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
      const parent = loadMergedTsconfigPaths(cand, repoRoot, rootReal, leafScopeDir, visited);
      mergedPaths = { ...mergedPaths, ...parent.paths };
      if (parent.explicitBaseDir !== null) explicitBaseDir = parent.explicitBaseDir;
    }
  }
  const relCfgDir = path.relative(repoRoot, path.dirname(cfgPath)).replaceAll("\\", "/");
  let cleanDir = "";
  let childDeclaredBaseUrl = false;
  if (relCfgDir !== ".." && !relCfgDir.startsWith("../") && !path.isAbsolute(relCfgDir)) {
    cleanDir = relCfgDir === "." ? "" : relCfgDir;
    const baseUrl = typeof co.baseUrl === "string" ? co.baseUrl.replaceAll("\\", "/") : "";
    if (baseUrl) {
      childDeclaredBaseUrl = true;
      explicitBaseDir = baseUrl.includes(CONFIG_DIR_TOKEN)
        ? expandConfigDirPath(baseUrl, leafScopeDir)
        : (() => {
            const joined = path.posix.normalize(cleanDir ? `${cleanDir}/${baseUrl}` : baseUrl);
            return joined === "." ? "" : joined;
          })();
    }
  }
  if (childDeclaredBaseUrl && explicitBaseDir !== null) {
    const rebound: Record<string, readonly PathTargetRule[]> = {};
    for (const [k, list] of Object.entries(mergedPaths)) {
      rebound[k] = list.map((t) => (t.usesConfigDir ? t : { ...t, baseDir: explicitBaseDir! }));
    }
    mergedPaths = rebound;
  }
  // Per TS 4.1+/5.x semantics: without an explicit baseUrl, `paths` resolves relative to the defining tsconfig's dir;
  // `${configDir}` always expands relative to the leaf extending tsconfig's dir.
  const effectiveBase = explicitBaseDir !== null ? explicitBaseDir : cleanDir;
  const rawPaths = co.paths;
  if (rawPaths && typeof rawPaths === "object" && !Array.isArray(rawPaths)) {
    mergedPaths = {};
    for (const [k, v] of Object.entries(rawPaths as Record<string, unknown>)) {
      if (!Array.isArray(v)) continue;
      const targets: PathTargetRule[] = [];
      for (const item of v) {
        if (typeof item !== "string") continue;
        if (item.includes(CONFIG_DIR_TOKEN)) {
          targets.push({ pat: expandConfigDirPath(item, leafScopeDir), baseDir: "", usesConfigDir: true });
        } else {
          targets.push({ pat: item.replaceAll("\\", "/"), baseDir: effectiveBase, usesConfigDir: false });
        }
      }
      if (targets.length > 0) mergedPaths[k] = targets;
    }
  }
  return { explicitBaseDir, paths: mergedPaths };
}

function registerPackageExports(
  dir: string,
  repoRoot: string,
  wsPkgs: Map<string, string>,
  subpathExports: Map<string, string[]>,
  wildcardExports: { readonly pattern: string; readonly pfxLen: number; readonly sfxLen: number; readonly tgts: string[] }[],
): void {
  const pj = readJsoncObject(path.join(dir, "package.json"));
  const name = typeof pj.name === "string" ? pj.name.trim() : "";
  if (!name) return;
  const rawRel = path.relative(repoRoot, dir).replaceAll("\\", "/");
  if (rawRel.startsWith("..")) return;
  const relPkg = rawRel === "." ? "" : rawRel;
  const srcSub = ["src", "lib"].find((d) => fs.existsSync(path.join(dir, d)));
  const srcRel = srcSub ? (relPkg ? `${relPkg}/${srcSub}` : srcSub) : (relPkg || ".");
  wsPkgs.set(name, srcRel);
  const exp = pj.exports;
  const normTargets = (rawTargets: string[]): string[] => {
    const out: string[] = [];
    for (const t of rawTargets) {
      const clean = t.replace(/^\.\//, "");
      const norm = path.posix.normalize(relPkg ? `${relPkg}/${clean}` : clean);
      if (!norm.startsWith("../") && !out.includes(norm)) out.push(norm);
      if (/^(?:dist|build)\//.test(clean)) {
        const tail = clean.replace(/^(?:dist|build)\//, "");
        for (const candSub of ["src", "lib"]) {
          const alt = path.posix.normalize(relPkg ? `${relPkg}/${candSub}/${tail}` : `${candSub}/${tail}`);
          if (!alt.startsWith("../") && !out.includes(alt)) out.push(alt);
        }
      }
    }
    return out;
  };
  if (typeof exp === "string" || Array.isArray(exp)) {
    const tgts = normTargets(extractExportTargets(exp));
    if (tgts.length > 0) subpathExports.set(name, tgts);
  } else if (exp && typeof exp === "object") {
    const expObj = exp as Record<string, unknown>;
    const keys = Object.keys(expObj);
    if (keys.length > 0 && !keys.some((k) => k.startsWith("."))) {
      const tgts = normTargets(extractExportTargets(expObj));
      if (tgts.length > 0) subpathExports.set(name, tgts);
    } else {
      for (const [subKey, val] of Object.entries(expObj)) {
        const tgts = normTargets(extractExportTargets(val));
        if (tgts.length === 0) continue;
        const fullSpec = subKey === "." ? name : `${name}/${subKey.replace(/^\.\//, "")}`;
        if (fullSpec.includes("*")) {
          const firstStar = fullSpec.indexOf("*");
          const lastStar = fullSpec.lastIndexOf("*");
          wildcardExports.push({ pattern: fullSpec, pfxLen: firstStar, sfxLen: fullSpec.length - lastStar - 1, tgts });
        } else {
          subpathExports.set(fullSpec, tgts);
        }
      }
    }
  } else {
    const entryRaw = [pj.source, pj.module, pj.main].filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    const tgts = normTargets(entryRaw);
    if (tgts.length > 0) subpathExports.set(name, tgts);
  }
}

function discoverWorkspaceIndex(repoRoot: string, relFiles: readonly string[] = []): WorkspaceIndex {
  const wsPkgs = new Map<string, string>();
  const subpathExports = new Map<string, string[]>();
  const wildcardExports: { readonly pattern: string; readonly pfxLen: number; readonly sfxLen: number; readonly tgts: string[] }[] = [];
  const wsDirs = listWorkspaceDirs(repoRoot, relFiles);

  registerPackageExports(repoRoot, repoRoot, wsPkgs, subpathExports, wildcardExports);
  for (const dir of wsDirs) registerPackageExports(dir, repoRoot, wsPkgs, subpathExports, wildcardExports);
  wildcardExports.sort((a, b) => b.pfxLen - a.pfxLen || b.sfxLen - a.sfxLen);

  const cfgFiles: string[] = [];
  const seenCf = new Set<string>();
  const rootReal = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const addCfg = (p: string): void => {
    let real: string;
    try { real = fs.realpathSync(p); } catch { /* allow-swallow missing */ return; }
    if (!isPathWithinReal(rootReal, real) || seenCf.has(real) || !fs.statSync(real).isFile()) return;
    seenCf.add(real);
    cfgFiles.push(p);
    const data = readJsoncObject(p);
    if (Array.isArray(data.references)) {
      for (const r of data.references) {
        const rp = r && typeof r === "object" && typeof (r as Record<string, unknown>).path === "string" ? ((r as Record<string, unknown>).path as string) : "";
        if (!rp) continue;
        let cand = path.resolve(path.dirname(p), rp);
        if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) cand = path.join(cand, "tsconfig.json");
        else if (!fs.existsSync(cand) && !cand.endsWith(".json")) cand += ".json";
        addCfg(cand);
      }
    }
  };
  for (const name of ["tsconfig.json", "tsconfig.base.json", "jsconfig.json"]) addCfg(path.join(repoRoot, name));
  for (const dir of wsDirs) { addCfg(path.join(dir, "tsconfig.json")); addCfg(path.join(dir, "jsconfig.json")); }

  const tsPaths: {
    readonly scopeDir: string;
    readonly baseDir: string | null;
    readonly rules: { readonly pattern: string; readonly hasWild: boolean; readonly pfxLen: number; readonly sfxLen: number; readonly tgts: readonly PathTargetRule[] }[];
  }[] = [];
  for (const cf of cfgFiles) {
    const relDir = path.relative(repoRoot, path.dirname(cf)).replaceAll("\\", "/");
    if (relDir === ".." || relDir.startsWith("../") || path.isAbsolute(relDir)) continue;
    const scopeDir = relDir === "." ? "" : relDir;
    const { explicitBaseDir, paths } = loadMergedTsconfigPaths(cf, repoRoot, rootReal, scopeDir);
    const rules: { readonly pattern: string; readonly hasWild: boolean; readonly pfxLen: number; readonly sfxLen: number; readonly tgts: readonly PathTargetRule[] }[] = [];
    for (const [pat, tgts] of Object.entries(paths)) {
      const hasWild = pat.includes("*");
      const pfxLen = hasWild ? pat.indexOf("*") : pat.length;
      const sfxLen = hasWild ? pat.length - pat.lastIndexOf("*") - 1 : 0;
      rules.push({ pattern: pat, hasWild, pfxLen, sfxLen, tgts });
    }
    if (rules.length > 0 || explicitBaseDir !== null) {
      rules.sort((a, b) => Number(a.hasWild) - Number(b.hasWild) || b.pfxLen - a.pfxLen || b.sfxLen - a.sfxLen);
      tsPaths.push({ scopeDir, baseDir: explicitBaseDir, rules });
    }
  }
  tsPaths.sort((a, b) => b.scopeDir.length - a.scopeDir.length);
  return { wsPkgs, subpathExports, wildcardExports, tsPaths };
}

export function prepareTsProgramEnv(repoRoot: string, relFiles: readonly string[]): TsProgramEnv {
  const rootAbs = path.resolve(repoRoot);
  const relToAbs = new Map<string, string>();
  const absToRel = new Map<string, string>();
  const symRelEntries: [string, string][] = [];
  for (const rel of relFiles) {
    const abs = path.resolve(rootAbs, rel);
    relToAbs.set(rel, abs);
    absToRel.set(abs, rel);
    let isSym = false;
    try { isSym = fs.lstatSync(abs).isSymbolicLink(); } catch { /* allow-swallow missing */ }
    if (isSym) {
      symRelEntries.push([abs, rel]);
    } else {
      try {
        const realAbs = realpathClosest(abs);
        absToRel.set(realAbs, rel);
      } catch {
        // allow-swallow unreadable path skipped
      }
    }
  }
  for (const [abs, rel] of symRelEntries) {
    try {
      const realAbs = realpathClosest(abs);
      if (!absToRel.has(realAbs)) absToRel.set(realAbs, rel);
    } catch {
      // allow-swallow unreadable symlink skipped
    }
  }

  let compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.ReactJSX, allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, skipDefaultLibCheck: true, types: [],
  };
  for (const cfgName of ["tsconfig.json", "jsconfig.json"]) {
    const rootCfg = path.join(rootAbs, cfgName);
    try {
      if (!fs.existsSync(rootCfg) || !fs.statSync(rootCfg).isFile()) continue;
      const read = ts.readConfigFile(rootCfg, (f) => fs.readFileSync(f, "utf-8"));
      if (!read.error && read.config) {
        const noCrawlHost: ts.ParseConfigHost = { ...ts.sys, readDirectory: () => [] };
        const parsed = ts.parseJsonConfigFileContent(read.config, noCrawlHost, rootAbs);
        compilerOptions = {
          ...compilerOptions,
          ...parsed.options,
          allowJs: true,
          noEmit: true,
          skipLibCheck: true,
          skipDefaultLibCheck: true,
          maxNodeModuleJsDepth: 0,
          types: [],
        };
      }
      break;
    } catch {
      // allow-swallow unreadable tsconfig/jsconfig falls back to default options
    }
  }

  const workspace = discoverWorkspaceIndex(rootAbs, relFiles);
  const knownFiles = new Set(relFiles);
  return { rootAbs, relToAbs, absToRel, compilerOptions, workspace, knownFiles };
}

export function createTsProgramContext(
  repoRoot: string,
  relFiles: readonly string[],
  opts: { readonly rootRelFiles?: readonly string[]; readonly env?: TsProgramEnv } = {},
): ProgramContext {
  const env = opts.env ?? prepareTsProgramEnv(repoRoot, relFiles);
  const { relToAbs, absToRel, compilerOptions, workspace, knownFiles } = env;
  const rootNames = (opts.rootRelFiles ?? relFiles).map((r) => relToAbs.get(r)!).filter(Boolean);
  const fileErrors = new Map<string, string>();
  const tsExtFor = (rel: string): ts.Extension => {
    const low = rel.toLowerCase();
    if (low.endsWith(".d.mts")) return ts.Extension.Dmts;
    if (low.endsWith(".d.cts")) return ts.Extension.Dcts;
    if (low.endsWith(".d.ts")) return ts.Extension.Dts;
    const ext = path.posix.extname(low);
    if (ext === ".tsx") return ts.Extension.Tsx;
    if (ext === ".mts") return ts.Extension.Mts;
    if (ext === ".cts") return ts.Extension.Cts;
    if (ext === ".jsx") return ts.Extension.Jsx;
    if (ext === ".js") return ts.Extension.Js;
    if (ext === ".mjs") return ts.Extension.Mjs;
    if (ext === ".cjs") return ts.Extension.Cjs;
    return ts.Extension.Ts;
  };

  // Fast host: load our repo files + TS built-in ES libs, guarding deep ASTs/read errors per file (fail-closed).
  const defaultHost = ts.createCompilerHost(compilerOptions, true);
  const tsLibMarker = `${path.sep}typescript${path.sep}lib${path.sep}lib.`;
  const host: ts.CompilerHost = {
    ...defaultHost,
    getSourceFile: (fileName, languageVersion, onError, shouldCreate) => {
      const normAbs = path.resolve(fileName);
      const rel = absToRel.get(normAbs);
      if (
        !rel &&
        normAbs.includes(`${path.sep}node_modules${path.sep}`) &&
        !normAbs.includes(tsLibMarker)
      ) {
        return undefined;
      }
      try {
        const sf = defaultHost.getSourceFile(fileName, languageVersion, onError, shouldCreate);
        if (sf && rel && astDepthExceeds(sf)) {
          fileErrors.set(rel, "ParseError: Maximum AST nesting depth exceeded (fail-closed)");
          return undefined;
        }
        return sf;
      } catch (err) {
        if (rel) {
          const msg = err instanceof Error ? err.message : String(err);
          fileErrors.set(rel, `ParseError: ${msg} (fail-closed)`);
        }
        return undefined;
      }
    },
    resolveModuleNameLiterals: (moduleLiterals, containingFile, _redirected, opts) => {
      const srcRel = absToRel.get(path.resolve(containingFile));
      return moduleLiterals.map((lit) => {
        if (srcRel) {
          const targetRel = resolveTsSpecifier(srcRel, lit.text, knownFiles, workspace);
          if (targetRel) {
            const targetAbs = relToAbs.get(targetRel);
            if (targetAbs) {
              return { resolvedModule: { resolvedFileName: targetAbs, extension: tsExtFor(targetRel), isExternalLibraryImport: false } };
            }
          }
          if (!lit.text.startsWith(".") && !lit.text.startsWith("/")) {
            return { resolvedModule: undefined };
          }
        }
        return ts.resolveModuleName(lit.text, containingFile, opts, defaultHost);
      });
    },
  };

  const program = ts.createProgram(rootNames, compilerOptions, host);
  const checker = program.getTypeChecker();
  return { program, checker, compilerOptions, relToAbs, absToRel, workspace, fileErrors };
}

export function resolveTsSpecifier(
  srcRel: string,
  spec: string,
  knownFiles: ReadonlySet<string>,
  ws: WorkspaceIndex,
  ctx?: { readonly repoRoot: string; readonly compilerOptions: ts.CompilerOptions; readonly absToRel: ReadonlyMap<string, string> },
): string | null {
  if (!spec) return null;
  const candidates: string[] = [];
  if (spec.startsWith(".")) {
    const baseDir = path.posix.dirname(srcRel);
    const rawJoined = path.posix.normalize(baseDir === "." ? spec : `${baseDir}/${spec}`);
    const joined = rawJoined === "/" ? "/" : (rawJoined.replace(/\/+$/, "") || ".");
    if (joined.startsWith("../")) return null;
    candidates.push(joined);
  } else {
    const exactExp = ws.subpathExports.get(spec);
    if (exactExp) candidates.push(...exactExp);
    for (const we of ws.wildcardExports) {
      const caps = matchWildcardPattern(we.pattern, spec);
      if (caps !== null) {
        for (const tp of we.tgts) candidates.push(applyWildcardTarget(tp, caps));
      }
    }
    const pkgKeys = [...ws.wsPkgs.keys()].sort((a, b) => b.length - a.length);
    const matchedPkg = pkgKeys.find((p) => spec === p || spec.startsWith(`${p}/`));
    if (matchedPkg) {
      const pkgRoot = ws.wsPkgs.get(matchedPkg)!;
      const sub = spec.slice(matchedPkg.length).replace(/^\/+/, "");
      if (sub) {
        candidates.push(pkgRoot === "." ? sub : `${pkgRoot}/${sub}`);
        if (pkgRoot === "src" || pkgRoot === "lib") candidates.push(sub);
        else if (pkgRoot.endsWith("/src") || pkgRoot.endsWith("/lib")) candidates.push(`${pkgRoot.slice(0, -4)}/${sub}`);
      } else {
        candidates.push(pkgRoot === "." ? "index" : `${pkgRoot}/index`, pkgRoot);
      }
    }
    const baseCandidates: string[] = [];
    for (const entry of ws.tsPaths) {
      if (entry.scopeDir && !srcRel.startsWith(`${entry.scopeDir}/`)) continue;
      let ruleMatched = false;
      for (const r of entry.rules) {
        const caps = matchWildcardPattern(r.pattern, spec);
        if (caps === null) continue;
        for (const tgt of r.tgts) {
          const rep = r.hasWild ? applyWildcardTarget(tgt.pat, caps) : tgt.pat;
          const joined = path.posix.normalize(tgt.baseDir ? `${tgt.baseDir}/${rep}` : rep);
          if (!joined.startsWith("../")) {
            candidates.push(joined);
            ruleMatched = true;
          }
        }
      }
      if (entry.baseDir !== null) {
        const baseCand = path.posix.normalize(entry.baseDir ? `${entry.baseDir}/${spec}` : spec);
        if (!baseCand.startsWith("../")) baseCandidates.push(baseCand);
      }
      if (ruleMatched) break;
    }
    candidates.push(...baseCandidates);
    // AMD / RequireJS baseUrl fallback under ancestor `src` / `modules` root (`#103`, e.g. `admin/manage/privileges` from `public/src/...`).
    if (!spec.startsWith("@") && spec.includes("/")) {
      const segs = path.posix.dirname(srcRel).split("/").filter(Boolean);
      for (let i = segs.length; i >= 1; i--) {
        const last = segs[i - 1]!;
        if (last === "src" || last === "modules") {
          candidates.push(`${segs.slice(0, i).join("/")}/${spec}`);
        }
      }
    }
  }

  for (const cand of candidates) {
    for (const [jsExt, tsExts] of Object.entries(JS_TO_TS_EXTS)) {
      if (cand.endsWith(jsExt)) {
        const stem = cand.slice(0, -jsExt.length);
        for (const te of tsExts) {
          if (knownFiles.has(stem + te)) return stem + te;
        }
      }
    }
    if (knownFiles.has(cand)) return cand;
    for (const te of TS_JS_EXTENSIONS) {
      if (knownFiles.has(cand + te)) return cand + te;
    }
    for (const te of TS_JS_EXTENSIONS) {
      const idxPath = cand === "." ? `index${te}` : `${cand}/index${te}`;
      if (knownFiles.has(idxPath)) return idxPath;
    }
  }

  if (ctx && (spec.startsWith(".") || spec.startsWith("/"))) {
    const res = ts.resolveModuleName(spec, path.resolve(ctx.repoRoot, srcRel), ctx.compilerOptions, ts.sys);
    const resolvedFile = res.resolvedModule?.resolvedFileName;
    if (resolvedFile) {
      const absRes = path.resolve(resolvedFile);
      const hit = ctx.absToRel.get(absRes);
      if (hit) return hit;
      try {
        const realHit = ctx.absToRel.get(realpathClosest(absRes));
        if (realHit) return realHit;
      } catch {
        // allow-swallow cyclic/unreadable symlink skipped safely
      }
    }
  }
  return null;
}

export function getTsParseError(sf: ts.SourceFile): string | null {
  const diags = (sf as ts.SourceFile & { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics;
  if (!diags || diags.length === 0) return null;
  const first = diags[0]!;
  const line = first.start !== undefined ? sf.getLineAndCharacterOfPosition(first.start).line + 1 : 1;
  const msg = ts.flattenDiagnosticMessageText(first.messageText, " ");
  return `SyntaxError at line ${line}: ${msg}`;
}

export function getLiteralAccessKey(arg: ts.Expression, checker?: ts.TypeChecker): string | null {
  if (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg) || ts.isNumericLiteral(arg)) return arg.text;
  if (checker) {
    const ty = checker.getTypeAtLocation(arg);
    if (ty.isStringLiteral()) return ty.value;
    if (ty.isNumberLiteral()) return String(ty.value);
  }
  return null;
}

export function propNameLiteralKey(name: ts.PropertyName, sf: ts.SourceFile, checker?: ts.TypeChecker): string | null {
  if (ts.isComputedPropertyName(name)) return getLiteralAccessKey(unwrapExprAll(name.expression), checker);
  return stripQuotes(name.getText(sf));
}
