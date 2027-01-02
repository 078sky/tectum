// @capability: engine.map
/** Live unified GraphIR builder orchestrating language extractors, coupled wires, and optional disk cache. */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  collectDirSymlinks,
  collectSourceFiles,
  isPlainObject,
  readTectumVersion,
  realpathClosest,
  safeRepoBase,
  scanExtraCoupledFiles,
  strippedLayersForContract,
  symlinkTargetRel,
  walkRepoFilesSafe,
} from "../core/contract.ts";
import { globHasTraversal, matchGlob } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type {
  CallEdge,
  DependencyEdge,
  DoorNode,
  FileInfo,
  GraphIR,
  JsonObject,
  StateNode,
} from "../core/ir.ts";
import { hashFileBytesSha256, type LanguageExtractor } from "../extractors/protocol.ts";
import { extractorByExtension, extractorsForContract } from "../extractors/registry.ts";
import { isValidCachedGraph } from "./cache-schema.ts";

const CACHE_VERSION = 18;

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function setOwn<T>(obj: Record<string, T>, key: string, value: T): void {
  if (key === "__proto__") {
    Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    obj[key] = value;
  }
}

const TECTUM_VERSION = readTectumVersion();

function listGitTrackedFiles(repoRoot: string): ReadonlySet<string> | undefined {
  try {
    const out = execFileSync("git", ["ls-files", "-z"], {
      cwd: repoRoot,
      encoding: "utf-8",
      timeout: 3000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const tracked = new Set<string>();
    for (const entry of out.split("\0")) {
      if (entry) tracked.add(entry.replaceAll("\\", "/"));
    }
    return tracked;
  } catch {
    // allow-swallow non-git directory falls back to .gitignore-only filtering
    return undefined;
  }
}

function hashFileContent(h: crypto.Hash, label: string, absPath: string): void {
  try {
    const buf = fs.readFileSync(absPath);
    h.update(`${label}:${buf.length}:`);
    h.update(buf);
    h.update("\0");
  } catch {
    // allow-swallow missing/unreadable file hashed deterministically as missing
    h.update(`${label}:missing\0`);
  }
}

function stripJsoncComments(raw: string): string {
  let out = "";
  let inStr = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const nxt = raw[i + 1] ?? "";
    if (inStr) {
      out += ch;
      if (ch === "\\" && i + 1 < raw.length) { out += raw[++i]!; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === "/" && nxt === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      if (i < raw.length) out += "\n";
      continue;
    }
    if (ch === "/" && nxt === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function readLooseJsonObj(filePath: string): Record<string, unknown> {
  try {
    const cleaned = stripJsoncComments(fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, ""))
      .replace(/,\s*([}\]])/g, "$1");
    const v: unknown = JSON.parse(cleaned);
    return isPlainObject(v) ? v : {};
  } catch {
    // allow-swallow malformed jsonc ignored safely during cache config discovery
    return {};
  }
}

function collectConfigFilesForHash(repoRoot: string, contract?: JsonObject): string[] {
  const rootReal = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const out: string[] = [];
  const seen = new Set<string>();
  const addCfg = (abs: string): void => {
    let real: string;
    try {
      real = realpathClosest(abs);
    } catch {
      // allow-swallow cyclic/unreadable symlink skipped safely
      return;
    }
    const rel = path.relative(rootReal, real);
    if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || path.isAbsolute(rel)) return;
    if (seen.has(real) || !fs.existsSync(real) || !fs.statSync(real).isFile()) return;
    seen.add(real);
    out.push(real);
    if (path.basename(real).endsWith(".json")) {
      const obj = readLooseJsonObj(real);
      const rawExt = obj.extends;
      const exts = typeof rawExt === "string" ? [rawExt] : Array.isArray(rawExt) ? rawExt.filter((x): x is string => typeof x === "string") : [];
      for (const ext of exts) {
        if (!ext.startsWith(".")) continue;
        let cand = path.resolve(path.dirname(real), ext);
        if (!fs.existsSync(cand) && !cand.endsWith(".json")) cand += ".json";
        addCfg(cand);
      }
      if (Array.isArray(obj.references)) {
        for (const r of obj.references) {
          const rp = isPlainObject(r) && typeof r.path === "string" ? r.path : "";
          if (!rp) continue;
          let cand = path.resolve(path.dirname(real), rp);
          if (fs.existsSync(cand) && fs.statSync(cand).isDirectory()) cand = path.join(cand, "tsconfig.json");
          else if (!fs.existsSync(cand) && !cand.endsWith(".json")) cand += ".json";
          addCfg(cand);
        }
      }
    }
  };
  for (const nm of [
    "tsconfig.json", "tsconfig.base.json", "jsconfig.json", "package.json",
    "compile_commands.json", "build/compile_commands.json", "out/compile_commands.json",
    "cmake-build-debug/compile_commands.json", "cmake-build-release/compile_commands.json",
    "CMakeLists.txt", "CMakePresets.json", "meson.build", "Package.swift", ".clangd",
  ]) {
    addCfg(path.join(repoRoot, nm));
  }
  const wsDirs = new Set<string>();
  const addDir = (d: string): void => { if (fs.existsSync(d) && fs.statSync(d).isDirectory()) wsDirs.add(d); };
  const rawScanRoots = contract && Array.isArray(contract.scan_roots) ? contract.scan_roots : [];
  const walkNestedCfg = (dir: string, depth: number): void => {
    if (depth > 8) return;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* allow-swallow unreadable dir */ return; }
    for (const ent of ents) {
      if (ent.name === "node_modules" || ent.name === ".git" || ent.name === ".tectum" || ent.name === "dist" || ent.name.startsWith(".")) continue;
      const full = path.join(dir, ent.name);
      if (ent.isFile() && (ent.name === "package.json" || ent.name === "CMakeLists.txt" || ent.name === "compile_commands.json" || /^(?:ts|js)config(?:\..+)?\.json$/i.test(ent.name))) addCfg(full);
      else if (ent.isDirectory()) walkNestedCfg(full, depth + 1);
    }
  };
  for (const sr of rawScanRoots) {
    if (typeof sr !== "string" || !sr.trim()) continue;
    const srAbs = safeRepoBase(repoRoot, sr);
    if (srAbs && fs.existsSync(srAbs) && fs.statSync(srAbs).isDirectory()) walkNestedCfg(srAbs, 0);
    let cur = srAbs;
    while (cur && cur !== rootReal && cur !== path.resolve(repoRoot)) {
      addDir(cur);
      const p = path.dirname(cur);
      if (p === cur) break;
      cur = p;
    }
  }
  const rootPkg = readLooseJsonObj(path.join(repoRoot, "package.json"));
  const rawWs = rootPkg.workspaces;
  const wsPats = Array.isArray(rawWs) ? rawWs : (isPlainObject(rawWs) && Array.isArray(rawWs.packages) ? rawWs.packages : []);
  for (const pat of wsPats) {
    if (typeof pat !== "string" || !pat.trim() || pat.startsWith("!")) continue;
    const clean = pat.replace(/\/+$/, "");
    if (clean.endsWith("/*")) {
      const base = safeRepoBase(repoRoot, clean.slice(0, -2));
      if (base && fs.existsSync(base) && fs.statSync(base).isDirectory()) {
        for (const ent of fs.readdirSync(base, { withFileTypes: true })) {
          if (ent.isDirectory() && ent.name !== "node_modules" && ent.name !== ".git") addDir(path.join(base, ent.name));
        }
      }
    } else if (!clean.includes("*")) {
      const base = safeRepoBase(repoRoot, clean);
      if (base) addDir(base);
    }
  }
  for (const parent of ["apps", "packages", "libs", "modules", "services"]) {
    const base = path.join(repoRoot, parent);
    if (!fs.existsSync(base) || !fs.statSync(base).isDirectory()) continue;
    for (const ent of fs.readdirSync(base, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name))) {
      if (ent.isDirectory()) addDir(path.join(base, ent.name));
    }
  }
  for (const dir of [...wsDirs].sort(cmpStr)) {
    for (const nm of ["tsconfig.json", "jsconfig.json", "package.json"]) addCfg(path.join(dir, nm));
  }
  return out.sort(cmpStr);
}

function collectExtraCoupledPaths(repoRoot: string, contract: JsonObject): string[] {
  const rawExtra = contract.coupled_extra_globs;
  if (!Array.isArray(rawExtra) || rawExtra.length === 0) return [];
  const rootReal = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const hits = new Set<string>();
  for (const g of rawExtra) {
    if (typeof g !== "string" || !g.trim() || g.startsWith("/") || g.startsWith("\\") || path.isAbsolute(g) || globHasTraversal(g)) continue;
    const normG = g.replaceAll("\\", "/");
    const wildIdx = normG.search(/[*?[\]]/);
    const prefix = wildIdx === -1 ? normG.replace(/\/+$/, "") : (() => {
      const before = normG.slice(0, wildIdx);
      const sl = before.lastIndexOf("/");
      return sl === -1 ? "" : before.slice(0, sl);
    })();
    const base = prefix ? safeRepoBase(repoRoot, prefix) : repoRoot;
    if (!base || !fs.existsSync(base)) continue;
    let st: fs.Stats;
    try {
      st = fs.statSync(base);
    } catch {
      // allow-swallow broken symlink skipped safely
      continue;
    }
    const cands: string[] = [];
    if (st.isFile()) cands.push(base);
    else if (st.isDirectory()) walkRepoFilesSafe(rootReal, base, cands);
    for (const cur of cands) {
      const rel = path.relative(repoRoot, cur).replaceAll("\\", "/");
      if (matchGlob(rel, g)) hits.add(cur);
    }
  }
  return [...hits].sort(cmpStr);
}

function computeCacheFingerprint(
  repoRoot: string,
  relFiles: readonly string[],
  contract: JsonObject,
  extractors: readonly LanguageExtractor[],
): string {
  const h = crypto.createHash("sha256");
  const exSig = extractors.map((e) => `${e.name}:${e.parserLabel}`).sort(cmpStr).join(",");
  h.update(`v${CACHE_VERSION}:${TECTUM_VERSION}\0${exSig}\0${JSON.stringify(contract)}\0`);
  for (const rel of relFiles) {
    hashFileContent(h, `src:${rel}`, path.join(repoRoot, rel));
    const symT = symlinkTargetRel(repoRoot, rel);
    if (symT !== null) h.update(`sym:${rel}->${symT}\0`);
  }
  for (const ds of collectDirSymlinks(repoRoot, contract)) {
    h.update(`dirsym:${ds.fromRel}->${ds.toDirRel}\0`);
  }
  for (const cfg of collectConfigFilesForHash(repoRoot, contract)) {
    hashFileContent(h, `cfg:${path.relative(repoRoot, cfg).replaceAll("\\", "/")}`, cfg);
  }
  for (const extra of collectExtraCoupledPaths(repoRoot, contract)) {
    hashFileContent(h, `cpl:${path.relative(repoRoot, extra).replaceAll("\\", "/")}`, extra);
  }
  return h.digest("hex");
}

function mergeDedupSorted(dst: Record<string, string[]>, src: Readonly<Record<string, readonly string[]>>): void {
  for (const [k, v] of Object.entries(src)) {
    const prev = ownGet(dst, k) ?? [];
    setOwn(dst, k, [...new Set([...prev, ...v])].sort(cmpStr));
  }
}

function tryLoadCachedGraph(
  cacheFile: string,
  fp: string,
  rootAbs: string,
  contract: JsonObject,
  keepStripped: boolean,
  extMap: ReadonlyMap<string, LanguageExtractor>,
): GraphIR | null {
  if (!fs.existsSync(cacheFile)) return null;
  try {
    const cached: unknown = JSON.parse(fs.readFileSync(cacheFile, "utf-8"));
    if (!isPlainObject(cached) || cached.version !== CACHE_VERSION || cached.fingerprint !== fp || !isValidCachedGraph(cached.graph)) {
      return null;
    }
    if (isPlainObject(cached.externalDepHashes)) {
      for (const [depPath, prevHash] of Object.entries(cached.externalDepHashes)) {
        if (typeof prevHash !== "string" || hashFileBytesSha256(depPath) !== prevHash) return null;
      }
    }
    const refreshed: GraphIR = { ...cached.graph, repoRoot: rootAbs };
    if (!keepStripped) return refreshed;
    const strippedMap: Record<string, string> = {};
    const targetLayers = strippedLayersForContract(contract);
    const byEx = new Map<LanguageExtractor, string[]>();
    for (const rel of Object.keys(refreshed.files)) {
      const fi = ownGet(refreshed.files, rel);
      if (!fi || fi.parseError) continue;
      if (targetLayers && (!fi.layer || !targetLayers.has(fi.layer))) continue;
      const ex = extMap.get(path.extname(rel));
      if (!ex) continue;
      const lst = byEx.get(ex) ?? [];
      lst.push(rel);
      byEx.set(ex, lst);
    }
    for (const [ex, list] of byEx.entries()) {
      if (ex.stripBatch) {
        for (const [rel, text] of Object.entries(ex.stripBatch(rootAbs, list))) setOwn(strippedMap, rel, text);
      } else {
        for (const rel of list) {
          const abs = path.join(rootAbs, rel);
          if (fs.existsSync(abs)) setOwn(strippedMap, rel, ex.stripCommentsAndStrings(fs.readFileSync(abs, "utf-8"), rel));
        }
      }
    }
    return { ...refreshed, stripped: strippedMap };
  } catch {
    // allow-swallow corrupted cache falls through to clean rebuild
    return null;
  }
}

export function buildRepoGraph(
  repoRoot: string,
  contract: JsonObject,
  opts: {
    readonly useCache?: boolean;
    readonly keepStripped?: boolean;
    readonly respectGitIgnore?: boolean;
    readonly extractors?: readonly LanguageExtractor[];
  } = {},
): GraphIR {
  const rootAbs = path.resolve(repoRoot);
  const respectGitIgnore = opts.respectGitIgnore ?? true;
  const trackedFiles = respectGitIgnore ? listGitTrackedFiles(rootAbs) : undefined;
  const relFiles = collectSourceFiles(rootAbs, contract, { respectGitIgnore, ...(trackedFiles ? { trackedFiles } : {}) });
  const useCache = opts.useCache ?? false;
  const keepStripped = opts.keepStripped ?? false;
  const activeExtractors = opts.extractors ? [...opts.extractors] : extractorsForContract(contract);
  const extMap = extractorByExtension(activeExtractors);
  const cacheFile = path.join(rootAbs, ".tectum/.cache/graph_ir.json");
  const fp = useCache ? computeCacheFingerprint(rootAbs, relFiles, contract, activeExtractors) : "";

  if (useCache) {
    const cachedGraph = tryLoadCachedGraph(cacheFile, fp, rootAbs, contract, keepStripped, extMap);
    if (cachedGraph) return cachedGraph;
  }

  const byExtractor = new Map<LanguageExtractor, string[]>();
  for (const rel of relFiles) {
    const ex = extMap.get(path.extname(rel));
    if (!ex) continue;
    const list = byExtractor.get(ex) ?? [];
    list.push(rel);
    byExtractor.set(ex, list);
  }

  const files: Record<string, FileInfo> = {};
  const edges: DependencyEdge[] = [];
  const uses: Record<string, string[]> = {};
  const usedBy: Record<string, string[]> = {};
  const symbolUsedBy: Record<string, string[]> = {};
  const doors: DoorNode[] = [];
  const callEdges: CallEdge[] = [];
  const states: StateNode[] = [];
  const strippedMap: Record<string, string> = {};
  const externalDepPaths = new Set<string>();

  const appendAll = <T>(dst: T[], src: readonly T[]): void => {
    for (const item of src) dst.push(item);
  };

  for (const [ex, exFiles] of byExtractor) {
    const batch = ex.extractBatch(rootAbs, exFiles, contract, { keepStripped, useCache });
    for (const [rel, info] of Object.entries(batch.files)) {
      if (keepStripped && info.stripped !== undefined) setOwn(strippedMap, rel, info.stripped);
      const cleanInfo: FileInfo = { ...info };
      delete (cleanInfo as { stripped?: string }).stripped;
      setOwn(files, rel, cleanInfo);
    }
    appendAll(edges, batch.edges);
    mergeDedupSorted(uses, batch.uses);
    mergeDedupSorted(usedBy, batch.usedBy);
    mergeDedupSorted(symbolUsedBy, batch.symbolUsedBy);
    appendAll(doors, batch.doors);
    appendAll(callEdges, batch.callEdges);
    appendAll(states, batch.states);
    for (const dep of batch.externalDeps ?? []) externalDepPaths.add(dep);
  }

  const coupledMap = new Map<string, { readonly file: string; readonly line: number; readonly note: string }[]>();
  const addCoupled = (id: string, hit: { readonly file: string; readonly line: number; readonly note: string }): void => {
    const bucket = coupledMap.get(id) ?? [];
    bucket.push(hit);
    coupledMap.set(id, bucket);
  };
  for (const rel of Object.keys(files).sort(cmpStr)) {
    for (const c of ownGet(files, rel)!.coupled) {
      addCoupled(c.id, { file: rel, line: c.line, note: c.note });
    }
  }
  for (const extra of scanExtraCoupledFiles(rootAbs, contract)) {
    addCoupled(extra.id, { file: extra.file, line: extra.line, note: "" });
  }
  const coupled: Record<string, { readonly file: string; readonly line: number; readonly note: string }[]> = {};
  for (const [cid, bucket] of coupledMap) setOwn(coupled, cid, bucket);

  edges.sort((a, b) => cmpStr(a.from, b.from) || cmpStr(a.to, b.to));
  doors.sort((a, b) => cmpStr(a.kind, b.kind) || cmpStr(a.file, b.file) || a.line - b.line);
  states.sort((a, b) => cmpStr(a.id, b.id));

  const baseGraph: GraphIR = {
    schemaVersion: 2,
    repoRoot: rootAbs,
    files,
    edges,
    uses,
    usedBy,
    symbolUsedBy,
    doors,
    callEdges,
    states,
    coupled,
  };

  if (useCache) {
    const externalDepHashes: Record<string, string> = {};
    for (const dep of [...externalDepPaths].sort(cmpStr)) {
      const h = hashFileBytesSha256(dep);
      if (h) setOwn(externalDepHashes, dep, h);
    }
    let tmpFile = "";
    try {
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
      tmpFile = `${cacheFile}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
      const cachePayload =
        Object.keys(externalDepHashes).length > 0
          ? { version: CACHE_VERSION, fingerprint: fp, externalDepHashes, graph: baseGraph }
          : { version: CACHE_VERSION, fingerprint: fp, graph: baseGraph };
      fs.writeFileSync(tmpFile, JSON.stringify(cachePayload), "utf-8");
      fs.renameSync(tmpFile, cacheFile);
    } catch {
      // allow-swallow read-only filesystem skips disk cache write safely
      if (tmpFile) {
        try { fs.rmSync(tmpFile, { force: true }); } catch { /* allow-swallow cleanup best-effort */ }
      }
    }
  }
  return keepStripped ? { ...baseGraph, stripped: strippedMap } : baseGraph;
}
