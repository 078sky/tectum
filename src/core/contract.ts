// @capability: core.contract
/** Contract loader, repo root discovery, fail-closed schema validation, layer classification, and safe file collection. */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_SCAN_EXCLUDES,
  DEFAULT_SCAN_EXTENSIONS,
  DEFAULT_SCAN_ROOTS,
  isRelativeEscape,
  normalizeContractRootPath,
  safeRepoBase,
  walkRepoFilesSafe,
} from "./contract-fs.ts";
import { globHasTraversal, matchGlob } from "./glob.ts";
import type { JsonObject } from "./ir.ts";

export {
  collectDirSymlinks,
  collectExternalSymlinks,
  collectSourceFiles,
  DEFAULT_SCAN_EXCLUDES,
  DEFAULT_SCAN_EXTENSIONS,
  DEFAULT_SCAN_ROOTS,
  type ExternalSymlinkHit,
  findUnscannedSourceDirs,
  normalizeContractRootPath,
  realpathClosest,
  safeRepoBase,
  symlinkTargetRel,
  walkRepoFilesSafe,
} from "./contract-fs.ts";

export const DEFAULT_CONTRACT_REL = ".tectum/contract.json";
export const DEFAULT_CAP_ID_REGEX = "^[a-z][a-z0-9-]*\\.[a-z][a-z0-9-]*$";
export const CANON_LANG_ALIASES: Readonly<Record<string, string>> = {
  ts: "typescript",
  tsx: "typescript",
  js: "typescript",
  jsx: "typescript",
  javascript: "typescript",
  typescript: "typescript",
  py: "python",
  python: "python",
};
export const KNOWN_EXCEPTION_KINDS = new Set([
  "layer_edges",
  "cycles",
  "effects",
  "gateways",
  "naming",
  "type_duplicates",
  "function_clones",
  "duplicate_constants",
  "duplicate_function_names",
  "single_writer",
  "write_only_state",
  "write_only_fields",
  "orphan_modules",
  "unused_exports",
  "unused_methods",
  "dead_default_flags",
  "undefined_names",
  "broken_imports",
]);

export interface HooksConfig {
  readonly protectedBranches: readonly string[];
  readonly appendOnlyFiles: readonly string[];
  readonly isolatedFiles: readonly string[];
  readonly stampFilename: string;
  readonly requireStampOnProtectedMerge: boolean;
  readonly requireStampOnProtectedPush: boolean;
  readonly forbidTaintedStamps: boolean;
  readonly checkCommand: string;
}

export interface TopContractValidation {
  readonly layerAllow: ReadonlyMap<string, ReadonlySet<string>>;
  readonly layerRank: Readonly<Record<string, number>>;
  readonly isolatedGlobs: readonly string[];
  readonly exceptionLists: Readonly<Record<string, JsonObject[]>>;
  readonly allowedCycles: readonly JsonObject[];
}

export function isPlainObject(val: unknown): val is JsonObject {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

export function isStrictInt(val: unknown): val is number {
  return typeof val === "number" && Number.isInteger(val);
}

/** Reject Object.prototype / prototype-chain property names as layer IDs or contract section identifiers. */
export function isForbiddenIdentifier(id: string): boolean {
  const trimmed = id.trim();
  return (
    id === "__proto__" ||
    id === "prototype" ||
    id in Object.prototype ||
    trimmed === "__proto__" ||
    trimmed === "prototype" ||
    trimmed in Object.prototype
  );
}

export function findRepoRoot(startDir?: string): string {
  let cur = path.resolve(startDir ?? process.cwd());
  while (true) {
    if (fs.existsSync(path.join(cur, DEFAULT_CONTRACT_REL)) || fs.existsSync(path.join(cur, ".git"))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(startDir ?? process.cwd());
    cur = parent;
  }
}

export function loadContract(repoRoot: string, contractPath?: string): JsonObject {
  const target = contractPath ?? path.join(repoRoot, DEFAULT_CONTRACT_REL);
  const raw = fs.readFileSync(target, "utf-8").replace(/^\uFEFF/, "");
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`${target}: contract root must be a JSON object`);
  }
  return parsed;
}

export function knownLayerIds(contract: JsonObject): Set<string> {
  const raw = contract.layers;
  const out = new Set<string>();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (isPlainObject(item) && typeof item.id === "string" && item.id.trim().length > 0 && !isForbiddenIdentifier(item.id)) {
      out.add(item.id);
    }
  }
  return out;
}

export function classifyLayer(relPath: string, contract: JsonObject): string | null {
  const layers = contract.layers;
  if (!Array.isArray(layers)) return null;
  for (const layer of layers) {
    if (
      isPlainObject(layer) &&
      typeof layer.id === "string" &&
      !isForbiddenIdentifier(layer.id) &&
      Array.isArray(layer.globs) &&
      layer.globs.some((g) => typeof g === "string" && matchGlob(relPath, g))
    ) {
      return layer.id;
    }
  }
  return null;
}

/** Filter repo-relative paths by a contract's scan_roots/test_roots, scan_extensions, and scan_excludes. */
export function filterPathsByContractScan(
  relPaths: readonly string[],
  contract: JsonObject,
  opts?: { readonly useDefaults?: boolean },
): string[] {
  const useDefaults = opts?.useDefaults ?? false;
  const rawRoots = contract.scan_roots;
  const hasExplicitRoots = Array.isArray(rawRoots) && rawRoots.some((r) => typeof r === "string" && r.trim().length > 0);
  let roots: string[] | null = null;
  if (hasExplicitRoots || useDefaults) {
    const baseRoots = hasExplicitRoots ? (rawRoots as unknown[]) : DEFAULT_SCAN_ROOTS;
    roots = baseRoots
      .filter((r): r is string => typeof r === "string" && r.trim().length > 0)
      .map(normalizeContractRootPath);
    if (Array.isArray(contract.test_roots)) {
      for (const tr of contract.test_roots) {
        if (typeof tr === "string" && tr.trim().length > 0) {
          const nr = normalizeContractRootPath(tr);
          if (!roots.includes(nr)) roots.push(nr);
        }
      }
    }
  }
  const rawExts = contract.scan_extensions;
  const hasExplicitExts = Array.isArray(rawExts) && rawExts.some((e) => typeof e === "string" && e.trim().length > 0);
  const extSet = new Set(
    hasExplicitExts
      ? (rawExts as unknown[]).filter((e): e is string => typeof e === "string" && e.trim().length > 0)
      : DEFAULT_SCAN_EXTENSIONS,
  );
  const rawExcl = "scan_excludes" in contract ? contract.scan_excludes : DEFAULT_SCAN_EXCLUDES;
  const excludes = Array.isArray(rawExcl)
    ? rawExcl.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : [];
  const matchAnyRoot = roots === null || roots.includes(".");
  const out: string[] = [];
  for (const raw of relPaths) {
    if (typeof raw !== "string") continue;
    const norm = raw.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
    if (!norm || norm.startsWith("/") || path.isAbsolute(norm) || globHasTraversal(norm)) continue;
    if (!matchAnyRoot && roots !== null && !roots.some((r) => norm === r || norm.startsWith(`${r}/`))) continue;
    if (!extSet.has(path.posix.extname(norm))) continue;
    if (excludes.some((ex) => matchGlob(norm, ex))) continue;
    out.push(norm);
  }
  return out;
}

export function getHooksConfig(contract: unknown): HooksConfig {
  if (isPlainObject(contract) && "hooks" in contract && contract.hooks !== null && contract.hooks !== undefined && !isPlainObject(contract.hooks)) {
    throw new Error("contract.hooks must be a JSON object");
  }
  const raw: JsonObject = isPlainObject(contract) && isPlainObject(contract.hooks) ? contract.hooks : {};
  const strList = (key: string, def: readonly string[]): string[] => {
    const val = key in raw ? raw[key] : def;
    if (!Array.isArray(val) || val.some((x) => typeof x !== "string")) {
      throw new Error(`hooks.${key} must be a list of strings`);
    }
    return [...val];
  };
  const boolOpt = (key: string, def: boolean): boolean => {
    if (!(key in raw) || raw[key] === undefined) return def;
    if (typeof raw[key] !== "boolean") throw new Error(`hooks.${key} must be a boolean`);
    return raw[key] as boolean;
  };
  const strOpt = (key: string, def: string): string => {
    if (!(key in raw) || raw[key] === undefined) return def;
    if (typeof raw[key] !== "string" || !raw[key].trim()) throw new Error(`hooks.${key} must be a non-empty string`);
    return raw[key] as string;
  };
  return {
    protectedBranches: strList("protected_branches", ["main", "master"]),
    appendOnlyFiles: strList("append_only_files", []),
    isolatedFiles: strList("isolated_files", []),
    stampFilename: strOpt("stamp_filename", "tectum_check_stamps.json"),
    requireStampOnProtectedMerge: boolOpt("require_stamp_on_protected_merge", false),
    requireStampOnProtectedPush: boolOpt("require_stamp_on_protected_push", false),
    forbidTaintedStamps: boolOpt("forbid_tainted_stamps", true),
    checkCommand: strOpt("check_command", "tectum check"),
  };
}

function validateLayersSchema(
  rawLayers: unknown,
  layerAllow: Map<string, Set<string>>,
  layerRank: Record<string, number>,
  addV: (rule: string, detail: string) => void,
): void {
  if (!Array.isArray(rawLayers) || rawLayers.length === 0) {
    addV("contract_schema", "contract.layers must be a non-empty JSON array (fail-closed)");
    return;
  }
  rawLayers.forEach((layer, i) => {
    if (!isPlainObject(layer) || typeof layer.id !== "string" || !layer.id.trim()) {
      addV("contract_schema", `contract.layers[${i}] must be an object with non-empty string 'id' (fail-closed)`);
      return;
    }
    const lid = layer.id;
    if (isForbiddenIdentifier(lid)) {
      addV("contract_schema", `contract.layers[${i}].id '${lid}' is a reserved prototype property name (fail-closed)`);
      return;
    }
    if (layerAllow.has(lid)) {
      addV("contract_schema", `contract.layers has duplicate layer id '${lid}' (fail-closed)`);
      return;
    }
    if (!Array.isArray(layer.globs) || layer.globs.length === 0 || layer.globs.some((g) => typeof g !== "string" || !g.trim())) {
      addV("contract_schema", `contract.layers['${lid}'].globs must be a non-empty list of strings (fail-closed)`);
    }
    const rawAl = "allow" in layer ? layer.allow : [];
    if (!Array.isArray(rawAl) || rawAl.some((x) => typeof x !== "string")) {
      addV("contract_schema", `contract.layers['${lid}'].allow must be a list of layer ID strings (fail-closed)`);
      layerAllow.set(lid, new Set());
    } else {
      layerAllow.set(lid, new Set(rawAl));
    }
    const rawRk = "rank" in layer ? layer.rank : i;
    if (!isStrictInt(rawRk)) {
      addV("contract_schema", `contract.layers['${lid}'].rank must be an integer (fail-closed)`);
      layerRank[lid] = i;
    } else {
      layerRank[lid] = rawRk;
    }
  });
}

export function validateContractTop(
  contract: JsonObject,
  addV: (rule: string, detail: string) => void,
): TopContractValidation {
  for (const topKey of Object.keys(contract).sort()) {
    if (isForbiddenIdentifier(topKey)) {
      addV("contract_schema", `contract section identifier '${topKey}' is a reserved prototype property name (fail-closed)`);
    }
  }
  const layerAllow = new Map<string, Set<string>>();
  const layerRank: Record<string, number> = {};
  validateLayersSchema(contract.layers, layerAllow, layerRank, addV);

  if (isPlainObject(contract.capabilities)) {
    for (const cid of Object.keys(contract.capabilities).sort()) {
      if (isForbiddenIdentifier(cid)) {
        addV("contract_schema", `contract.capabilities identifier '${cid}' is a reserved prototype property name (fail-closed)`);
      }
    }
  }
  if ("python_import_boundaries" in contract) {
    addV("contract_schema", "contract.python_import_boundaries was removed (fail-closed) | FIX: Migrate rules to 'effects' (now tracks dynamic imports too) and 'hygiene.forbid_sys_path_mutation'.");
  }
  if ("languages" in contract) {
    const langs = contract.languages;
    if (!Array.isArray(langs) || langs.length === 0 || langs.some((x) => typeof x !== "string" || !x.trim())) {
      addV("contract_schema", "contract.languages must be a non-empty list of strings (fail-closed)");
    }
  }
  if ("scan_roots" in contract) {
    const sr = contract.scan_roots;
    if (!Array.isArray(sr) || sr.length === 0 || sr.some((x) => typeof x !== "string" || !x.trim())) {
      addV("contract_schema", "contract.scan_roots must be a non-empty list of non-empty strings (fail-closed)");
    } else {
      for (const item of sr) {
        if (globHasTraversal(item) || item.startsWith("/") || item.startsWith("\\") || path.isAbsolute(item)) {
          addV("contract_schema", `contract.scan_roots entry '${item}' must be a repo-relative path without '..' (fail-closed)`);
        }
      }
    }
  }
  if ("test_roots" in contract) {
    const tr = contract.test_roots;
    if (!Array.isArray(tr) || tr.some((x) => typeof x !== "string" || !x.trim())) {
      addV("contract_schema", "contract.test_roots must be a list of non-empty strings (fail-closed)");
    } else {
      for (const item of tr) {
        if (globHasTraversal(item) || item.startsWith("/") || item.startsWith("\\") || path.isAbsolute(item)) {
          addV("contract_schema", `contract.test_roots entry '${item}' must be a repo-relative path without '..' (fail-closed)`);
        }
      }
    }
  }
  for (const k of ["scan_extensions", "scan_excludes", "frozen", "coupled_extra_globs"] as const) {
    if (k in contract) {
      const val = contract[k];
      if (!Array.isArray(val) || val.some((x) => typeof x !== "string")) {
        addV("contract_schema", `contract.${k} must be a list of strings (fail-closed)`);
      } else if (k === "coupled_extra_globs") {
        for (const cg of val) {
          if (globHasTraversal(cg) || cg.startsWith("/") || cg.startsWith("\\") || path.isAbsolute(cg)) {
            addV("contract_schema", `contract.coupled_extra_globs entry '${cg}' must be a relative path without '..' (fail-closed)`);
          }
        }
      }
    }
  }
  const rawIso = "isolated_siblings" in contract ? contract.isolated_siblings : [];
  let isolatedGlobs: string[] = [];
  if (!Array.isArray(rawIso) || rawIso.some((g) => typeof g !== "string" || !g.endsWith("/*"))) {
    addV("contract_schema", "contract.isolated_siblings must be a list of strings ending with '/*' (fail-closed)");
  } else {
    isolatedGlobs = [...rawIso];
  }
  const rawAc = "allowed_cycles" in contract ? contract.allowed_cycles : [];
  const allowedCycles: JsonObject[] = [];
  if (!Array.isArray(rawAc)) {
    addV("contract_schema", "contract.allowed_cycles must be a JSON array (fail-closed)");
  } else {
    rawAc.forEach((e, i) => {
      if (!isPlainObject(e) || !Array.isArray(e.files) || e.files.length < 2 || e.files.some((f) => typeof f !== "string")) {
        addV("contract_schema", `contract.allowed_cycles[${i}] must be an object with 'files' (>=2 strings) (fail-closed)`);
      } else {
        allowedCycles.push(e);
      }
    });
  }
  const rawExc = "exceptions" in contract ? contract.exceptions : {};
  const exceptionLists: Record<string, JsonObject[]> = {};
  for (const k of KNOWN_EXCEPTION_KINDS) exceptionLists[k] = [];
  if (!isPlainObject(rawExc)) {
    addV("contract_schema", "contract.exceptions must be a JSON object (fail-closed)");
  } else {
    for (const k of Object.keys(rawExc).sort()) {
      const v = rawExc[k];
      if (isForbiddenIdentifier(k)) {
        addV("contract_schema", `contract.exceptions identifier '${k}' is a reserved prototype property name (fail-closed)`);
        continue;
      }
      if (!KNOWN_EXCEPTION_KINDS.has(k)) {
        if (Array.isArray(v) ? v.length > 0 : Boolean(v)) {
          addV("contract_schema", `contract.exceptions contains unknown category '${k}' (fail-closed)`);
        }
        continue;
      }
      if (!Array.isArray(v)) {
        addV("contract_schema", `contract.exceptions.${k} must be a JSON array (fail-closed)`);
        continue;
      }
      v.forEach((item, i) => {
        if (!isPlainObject(item)) {
          addV("contract_schema", `contract.exceptions.${k}[${i}] must be a JSON object (fail-closed)`);
        } else {
          exceptionLists[k]!.push(item);
        }
      });
    }
  }
  return { layerAllow, layerRank, isolatedGlobs, exceptionLists, allowedCycles };
}

/** Return the set of layers requiring stripped text for regex `effects.pattern` / `gateways.pattern` rules, or `null` if all files are needed. */
export function strippedLayersForContract(contract: JsonObject): ReadonlySet<string> | null {
  const layers = new Set<string>();
  let hasPatternRule = false;
  const collectFrom = (raw: unknown, layerKey: string): boolean => {
    if (!Array.isArray(raw)) return true;
    for (const item of raw) {
      if (!isPlainObject(item) || typeof item.pattern !== "string" || item.pattern.length === 0) continue;
      hasPatternRule = true;
      const rawLayers = item[layerKey];
      if (!Array.isArray(rawLayers) || rawLayers.length === 0) return false;
      for (const lid of rawLayers) {
        if (typeof lid === "string") layers.add(lid);
      }
    }
    return true;
  };
  if (!collectFrom(contract.effects, "forbidden_layers")) return null;
  if (!collectFrom(contract.gateways, "scopes")) return null;
  if (!hasPatternRule) return null;
  return layers.size > 0 ? layers : null;
}

const GENERIC_COUPLED_RE = /(?:^|\s)(?:#|\/\/)\s*COUPLED:\s*(.*)$/;

/** Read the installed `@078sky/tectum` package version from package.json with a deterministic fallback. */
export function readTectumVersion(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ["../../../package.json", "../../package.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(here, rel), "utf-8")) as { name?: string; version?: string };
      if ((parsed.name === "@078sky/tectum" || parsed.name === "tectum") && typeof parsed.version === "string") return parsed.version;
    } catch {
      // allow-swallow probe next candidate path
    }
  }
  return "0.1.2";
}

function stripNonCommentStrings(src: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const nx = src[i + 1] ?? "";
    if (ch === "#" || (ch === "/" && nx === "/")) {
      const nl = src.indexOf("\n", i);
      const end = nl === -1 ? src.length : nl;
      out.push(src.slice(i, end));
      i = end;
      continue;
    }
    if ((ch === '"' || ch === "'") && nx === ch && (src[i + 2] ?? "") === ch) {
      const q3 = ch.repeat(3);
      out.push("   ");
      i += 3;
      while (i < src.length && src.slice(i, i + 3) !== q3) {
        if (src[i] === "\\" && i + 1 < src.length) { out.push(src[i + 1] === "\n" ? " \n" : "  "); i += 2; continue; }
        out.push(src[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (src.slice(i, i + 3) === q3) { out.push("   "); i += 3; }
      continue;
    }
    if (ch === '"' || ch === "`" || (ch === "'" && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]!)))) {
      out.push(" ");
      i += 1;
      while (i < src.length) {
        const c = src[i]!;
        if (c === "\\" && i + 1 < src.length) { out.push(src[i + 1] === "\n" ? " \n" : "  "); i += 2; continue; }
        if (c === "\n" && ch !== "`") { out.push("\n"); i += 1; break; }
        out.push(c === "\n" ? "\n" : " ");
        i += 1;
        if (c === ch) break;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

export function collectExtraCoupledPaths(repoRoot: string, contract: JsonObject): string[] {
  const rawExtra = contract.coupled_extra_globs ?? [];
  if (!Array.isArray(rawExtra)) return [];
  const rootAbs = path.resolve(repoRoot);
  const rootReal = fs.existsSync(rootAbs) ? fs.realpathSync(rootAbs) : rootAbs;
  const seen = new Set<string>();
  const rels: string[] = [];

  for (const g of rawExtra) {
    if (typeof g !== "string" || !g.trim() || g.startsWith("/") || g.startsWith("\\") || path.isAbsolute(g) || globHasTraversal(g)) {
      continue;
    }
    const normG = g.replaceAll("\\", "/");
    const wildIdx = normG.search(/[*?[\]]/);
    let prefix = "";
    if (wildIdx === -1) {
      prefix = normG.replace(/\/+$/, "");
    } else {
      const before = normG.slice(0, wildIdx);
      const lastSlash = before.lastIndexOf("/");
      prefix = lastSlash === -1 ? "" : before.slice(0, lastSlash);
    }
    const base = prefix ? safeRepoBase(rootAbs, prefix) : rootAbs;
    if (!base || !fs.existsSync(base)) continue;
    const st = fs.statSync(base);
    const cands: string[] = [];
    if (st.isFile()) cands.push(base);
    else if (st.isDirectory()) walkRepoFilesSafe(rootReal, base, cands);
    for (const p of cands) {
      if (seen.has(p)) continue;
      const rel = path.relative(rootAbs, p).replaceAll("\\", "/");
      if (!rel || isRelativeEscape(rel) || !matchGlob(rel, g)) continue;
      seen.add(p);
      rels.push(rel);
    }
  }
  return rels.sort();
}

export function scanExtraCoupledFiles(repoRoot: string, contract: JsonObject): { readonly file: string; readonly line: number; readonly id: string }[] {
  const rootAbs = path.resolve(repoRoot);
  const hits: { readonly file: string; readonly line: number; readonly id: string }[] = [];
  for (const rel of collectExtraCoupledPaths(repoRoot, contract)) {
    const abs = safeRepoBase(rootAbs, rel);
    if (!abs || !fs.existsSync(abs)) continue;
    const lines = stripNonCommentStrings(fs.readFileSync(abs, "utf-8")).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = GENERIC_COUPLED_RE.exec(lines[i] ?? "");
      if (m) {
        const cid = (m[1] ?? "").trim().split(/\s+/)[0] ?? "";
        hits.push({ file: rel, line: i + 1, id: cid });
      }
    }
  }
  return hits;
}
