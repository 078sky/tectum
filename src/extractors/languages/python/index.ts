// @capability: extractors.python
/** Python LanguageExtractor powered by a single-spawn stdlib `ast` bridge (`python3`, 0 third-party deps). */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { classifyLayer, isPlainObject, realpathClosest, safeRepoBase, strippedLayersForContract } from "../../../core/contract.ts";
import { isTestFilePath } from "../../../core/glob.ts";
import { cmpStr } from "../../../core/graph.ts";
import { emptyFileInfo, type DependencyEdge, type DoorNode, type FileInfo, type JsonObject, type StateNode } from "../../../core/ir.ts";
import { emptyBatchResult, hashFileBytesSha256, loadShardedFileCache, saveShardedFileCache, shardForRel, type BatchExtractionResult, type LanguageExtractor } from "../../protocol.ts";
import { buildPythonDataflow, resolveImportBase, type PyRawCall, type PyRawStateRef } from "./dataflow.ts";

type PyBridgeFileInfo = FileInfo & {
  pyCalls?: readonly PyRawCall[];
  pyStateRefs?: readonly PyRawStateRef[];
  pyStateCandidates?: readonly StateNode[];
};

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_CANDIDATES = [
  path.join(THIS_DIR, "ast-bridge.py"),
  path.resolve(THIS_DIR, "../../../../../src/extractors/languages/python/ast-bridge.py"),
];
const BRIDGE_SCRIPT =
  BRIDGE_CANDIDATES.find((p) => fs.existsSync(p) && fs.existsSync(path.join(path.dirname(p), "_py_strip.py"))) ??
  BRIDGE_CANDIDATES.find((p) => fs.existsSync(p)) ??
  BRIDGE_CANDIDATES[0]!;

function computeBridgeHash(scriptPath: string): string {
  if (!fs.existsSync(scriptPath)) return "missing";
  const dir = path.dirname(scriptPath);
  const hash = crypto.createHash("sha256");
  const pyFiles = fs.readdirSync(dir).filter((f) => f.endsWith(".py")).sort(cmpStr);
  for (const f of pyFiles) {
    hash.update(f);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(dir, f)));
  }
  return hash.digest("hex").slice(0, 12);
}

const BRIDGE_HASH = computeBridgeHash(BRIDGE_SCRIPT);
const PY_RUNTIME_CACHE = new Map<string, { readonly bin: string; readonly version: string }>();

function probePythonVersion(bin: string): readonly [number, number] | null {
  const cp = spawnSync(bin, ["-c", "import sys;print(f'{sys.version_info[0]}.{sys.version_info[1]}')"], {
    encoding: "utf-8", timeout: 3000, env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
  });
  const m = !cp.error && cp.status === 0 ? /^(\d+)\.(\d+)/.exec((cp.stdout ?? "").trim()) : null;
  return m ? [Number(m[1]), Number(m[2])] : null;
}

function resolvePythonRuntime(): { readonly bin: string; readonly version: string } {
  const explicit = process.env.TECTUM_PYTHON ?? "";
  const cacheKey = `${explicit}\0${process.env.PATH ?? ""}`;
  const cached = PY_RUNTIME_CACHE.get(cacheKey);
  if (cached) return cached;
  let chosenBin = explicit || "python3";
  let chosenVer = probePythonVersion(chosenBin);
  if (!explicit && !chosenVer && process.platform === "win32") {
    chosenBin = "python";
    chosenVer = probePythonVersion(chosenBin);
  }
  if (!explicit && chosenVer && (chosenVer[0] < 3 || (chosenVer[0] === 3 && chosenVer[1] < 10))) {
    for (const alt of ["python3.13", "python3.12", "python3.11", "python3.10"]) {
      const ver = probePythonVersion(alt);
      if (ver && (ver[0] > 3 || (ver[0] === 3 && ver[1] >= 10))) { chosenBin = alt; chosenVer = ver; break; }
    }
  }
  const info = { bin: chosenBin, version: chosenVer ? `${chosenVer[0]}.${chosenVer[1]}` : "unknown" };
  PY_RUNTIME_CACHE.set(cacheKey, info);
  return info;
}

function runPythonBridge(payload: unknown): unknown {
  if (!fs.existsSync(BRIDGE_SCRIPT)) throw new Error(`Python AST bridge script missing at ${BRIDGE_SCRIPT}`);
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" };
  const input = JSON.stringify(payload);
  const runWith = (bin: string) =>
    spawnSync(bin, ["-B", BRIDGE_SCRIPT], { input, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024, env });
  let pyBin = resolvePythonRuntime().bin;
  let cp = runWith(pyBin);
  if (!process.env.TECTUM_PYTHON && process.platform === "win32" && ((cp.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" || cp.status === 9009)) {
    pyBin = "python";
    cp = runWith(pyBin);
  }
  if (cp.error) throw new Error(`Python AST bridge spawn error (${pyBin}): ${cp.error.message}`);
  if (cp.status !== 0) throw new Error(`Python AST bridge failed (rc=${cp.status}): ${cp.stderr || cp.stdout}`);
  return JSON.parse(cp.stdout) as unknown;
}

function moduleCandidatesForPath(relPath: string, scanRoots: readonly string[]): string[] {
  const p = relPath.replaceAll("\\", "/");
  if (!p.endsWith(".py")) return [];
  const prefixes: string[] = [""];
  if (p.startsWith("src/")) prefixes.push("src/");
  for (const r of scanRoots) {
    const nr = r.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (!nr || nr === ".") continue;
    if (nr.includes("/")) prefixes.push(`${nr.slice(0, nr.lastIndexOf("/"))}/`);
    prefixes.push(`${nr}/`);
  }
  const cands: string[] = [];
  for (const pref of new Set(prefixes)) {
    if (pref && !p.startsWith(pref)) continue;
    const sub = p.slice(pref.length);
    if (sub === "__init__.py") continue;
    const mod = (sub.endsWith("/__init__.py") ? sub.slice(0, -12) : sub.slice(0, -3)).replaceAll("/", ".");
    if (mod && !cands.includes(mod)) cands.push(mod);
  }
  return cands;
}

const PY_AST_CACHE_DIR = ".tectum/.cache/py_ast_v2";
const PY_BATCH_CHUNK = 2000;

interface CachedPyEntry {
  readonly hash: string;
  readonly data: PyBridgeFileInfo;
}

function pyCacheBridgeKey(): string {
  return `${BRIDGE_HASH}:py${resolvePythonRuntime().version}`;
}

function loadPyAstCache(repoRoot: string): Map<string, CachedPyEntry> {
  const bKey = pyCacheBridgeKey();
  return loadShardedFileCache<CachedPyEntry>(
    repoRoot,
    PY_AST_CACHE_DIR,
    (p) => p.bridgeHash === bKey,
    (v) => typeof v.hash === "string" && isPlainObject(v.data),
  );
}

function savePyAstCacheShards(
  repoRoot: string,
  entries: ReadonlyMap<string, CachedPyEntry>,
  dirtyShards: ReadonlySet<number>,
): void {
  saveShardedFileCache(repoRoot, PY_AST_CACHE_DIR, { bridgeHash: pyCacheBridgeKey() }, entries, dirtyShards);
}

function resolvePyMod(
  repoRoot: string,
  scanRoots: readonly string[],
  modToFiles: ReadonlyMap<string, readonly string[]>,
  relSet: ReadonlySet<string>,
  realToRel: ReadonlyMap<string, string>,
  hasSymlinks: boolean,
  srcF: string,
  modKey: string,
): string | null {
  const hits = modToFiles.get(modKey);
  if (hits && hits.length > 0) {
    if (hits.length === 1) return hits[0]!;
    const srcParts = path.posix.dirname(srcF).split("/");
    let best = hits[0]!;
    let bestScore = -1;
    for (const cand of hits) {
      const cp = path.posix.dirname(cand).split("/");
      let k = 0;
      while (k < srcParts.length && k < cp.length && srcParts[k] === cp[k]) k++;
      if (k > bestScore) { bestScore = k; best = cand; }
    }
    return best;
  }
  const relMod = modKey.replaceAll(".", "/");
  const rootBases: string[] = ["", "src"];
  for (const r of scanRoots) {
    const nr = r.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (!nr || nr === ".") continue;
    if (nr.includes("/")) rootBases.push(nr.slice(0, nr.lastIndexOf("/")));
    rootBases.push(nr);
  }
  rootBases.push(path.posix.dirname(srcF));
  for (const base of new Set(rootBases)) {
    const pfx = base && base !== "." ? `${base}/` : "";
    for (const relCand of [`${pfx}${relMod}.py`, `${pfx}${relMod}/__init__.py`]) {
      if (relSet.has(relCand)) return relCand;
    }
    if (!hasSymlinks) continue;
    const pref = base && base !== "." ? path.join(repoRoot, base) : repoRoot;
    for (const cand of [path.join(pref, `${relMod}.py`), path.join(pref, relMod, "__init__.py")]) {
      if (!fs.existsSync(cand)) continue;
      try {
        const target = realToRel.get(realpathClosest(cand));
        if (target) return target;
      } catch {
        // allow-swallow missing or cyclic symlink skipped
      }
    }
  }
  return null;
}

function buildPythonEdges(
  files: Record<string, FileInfo>,
  fileToMod: ReadonlyMap<string, string>,
  resolveMod: (srcF: string, modKey: string) => string | null,
): { readonly edges: DependencyEdge[]; readonly uses: Record<string, string[]>; readonly usedBy: Record<string, string[]>; readonly symbolUsedBy: Record<string, string[]> } {
  const hasRootInit = Object.hasOwn(files, "__init__.py");
  const eagerInits = new Set<string>(
    Object.entries(files)
      .filter(([rel, fi]) => (rel === "__init__.py" || rel.endsWith("/__init__.py")) && fi.imports.some((x) => !x.typeOnly && !x.local))
      .map(([rel]) => rel),
  );
  const edges: DependencyEdge[] = [];
  const uses: Record<string, string[]> = {};
  const usedBy: Record<string, string[]> = {};
  const symbolUsedBy: Record<string, string[]> = {};

  for (const src of Object.keys(files).sort(cmpStr)) {
    const info = files[src]!;
    const tmap = new Map<string, { readonly syms: Set<string>; value: boolean }>();
    const curMod = fileToMod.get(src) ?? "";
    const internalSpecs = new Set<string>();
    for (const imp of info.imports) {
      const baseMod = resolveImportBase(src, curMod, imp, hasRootInit);
      if (baseMod === null) continue;
      const targets: { readonly dst: string; readonly sym: string }[] = [];
      let resolvedInternal = false;
      if (imp.names.length > 0) {
        for (const nm of imp.names) {
          const subDst = baseMod ? resolveMod(src, `${baseMod}.${nm}`) : resolveMod(src, nm);
          if (subDst) resolvedInternal = true;
          if (subDst && subDst !== src) {
            targets.push({ dst: subDst, sym: nm });
          } else {
            const modDst = baseMod ? resolveMod(src, baseMod) : null;
            if (modDst) resolvedInternal = true;
            if (modDst && modDst !== src) {
              targets.push({ dst: modDst, sym: nm });
              if (nm !== "*") {
                const k = `${modDst}::${nm}`;
                const bucket = symbolUsedBy[k] ?? [];
                symbolUsedBy[k] = bucket;
                bucket.push(src);
              }
            }
          }
        }
      } else if (baseMod) {
        const modDst = resolveMod(src, baseMod);
        if (modDst) resolvedInternal = true;
        if (modDst && modDst !== src) targets.push({ dst: modDst, sym: baseMod.split(".").at(-1) ?? baseMod });
      }
      if (resolvedInternal && imp.module) internalSpecs.add(imp.module);
      const isVal = !imp.typeOnly && !imp.local;
      for (const { dst, sym } of targets) {
        const cur = tmap.get(dst) ?? { syms: new Set<string>(), value: false };
        cur.syms.add(sym);
        cur.value = cur.value || isVal;
        tmap.set(dst, cur);
        if (isVal) {
          let dir = path.posix.dirname(dst);
          while (dir && dir !== ".") {
            const initF = `${dir}/__init__.py`;
            if (eagerInits.has(initF) && initF !== dst && initF !== src && !src.startsWith(`${dir}/`)) {
              const ic = tmap.get(initF) ?? { syms: new Set<string>(), value: false };
              ic.syms.add("<package __init__>");
              ic.value = true;
              tmap.set(initF, ic);
            }
            const parent = path.posix.dirname(dir);
            if (parent === dir) break;
            dir = parent;
          }
        }
      }
    }
    if (internalSpecs.size > 0) {
      files[src] = { ...info, internalImportSpecs: [...internalSpecs].sort(cmpStr) };
    }
    for (const dst of [...tmap.keys()].sort(cmpStr)) {
      const ent = tmap.get(dst)!;
      edges.push({ from: src, to: dst, fromLayer: info.layer, toLayer: files[dst]?.layer ?? null, symbols: [...ent.syms].sort(cmpStr), value: ent.value });
      const useBucket = uses[src] ?? [];
      uses[src] = useBucket;
      useBucket.push(dst);
      const usedByBucket = usedBy[dst] ?? [];
      usedBy[dst] = usedByBucket;
      usedByBucket.push(src);
    }
  }
  return { edges, uses, usedBy, symbolUsedBy };
}

function loadOrParsePyFiles(
  resolvedRoot: string,
  safeRelFiles: readonly string[],
  contract: JsonObject,
  keepStripped: boolean,
  useCache: boolean,
): Record<string, PyBridgeFileInfo> {
  const rawFiles: Record<string, PyBridgeFileInfo> = {};
  const useFileCache = Boolean(useCache);
  const prevCache = useFileCache ? loadPyAstCache(resolvedRoot) : new Map<string, CachedPyEntry>();
  const nextCache = new Map<string, CachedPyEntry>();
  const fileHashes = new Map<string, string>();
  const toParse: string[] = [];
  for (const rel of safeRelFiles) {
    if (useFileCache) {
      const h = hashFileBytesSha256(path.join(resolvedRoot, rel));
      if (h) {
        fileHashes.set(rel, h);
        const hit = prevCache.get(rel);
        if (hit && hit.hash === h) {
          rawFiles[rel] = hit.data;
          nextCache.set(rel, hit);
          continue;
        }
      }
    }
    toParse.push(rel);
  }
  const dirtyShards = new Set<number>();
  const targetLayers = keepStripped ? strippedLayersForContract(contract) : null;
  const parseWithStripped = keepStripped && !useFileCache && targetLayers === null;
  for (let i = 0; i < toParse.length; i += PY_BATCH_CHUNK) {
    const res = runPythonBridge({
      mode: "batch",
      repo_root: resolvedRoot,
      files: toParse.slice(i, i + PY_BATCH_CHUNK),
      keep_stripped: parseWithStripped,
    }) as { files: Record<string, PyBridgeFileInfo> };
    for (const [rel, data] of Object.entries(res.files ?? {})) {
      rawFiles[rel] = data;
      const h = fileHashes.get(rel);
      if (useFileCache && h) {
        nextCache.set(rel, { hash: h, data });
        dirtyShards.add(shardForRel(rel));
      }
    }
  }
  if (useFileCache) {
    for (const rel of prevCache.keys()) {
      if (!nextCache.has(rel)) dirtyShards.add(shardForRel(rel));
    }
    if (dirtyShards.size > 0) savePyAstCacheShards(resolvedRoot, nextCache, dirtyShards);
  }
  if (keepStripped && !parseWithStripped) {
    const needStrip = safeRelFiles.filter((rel) => {
      const fi = rawFiles[rel];
      if (!fi || fi.parseError) return false;
      if (!targetLayers) return true;
      const lid = classifyLayer(rel, contract);
      return lid !== null && targetLayers.has(lid);
    });
    for (let i = 0; i < needStrip.length; i += PY_BATCH_CHUNK) {
      const sres = runPythonBridge({ mode: "strip_batch", repo_root: resolvedRoot, files: needStrip.slice(i, i + PY_BATCH_CHUNK) }) as { stripped?: Record<string, string> };
      for (const [rel, txt] of Object.entries(sres.stripped ?? {})) {
        if (rawFiles[rel]) rawFiles[rel] = { ...rawFiles[rel]!, stripped: txt };
      }
    }
  }
  return rawFiles;
}

export function createPythonExtractor(): LanguageExtractor {
  return {
    name: "python",
    extensions: [".py"] as const,
    get parserLabel(): string {
      return `python3 stdlib ast ${BRIDGE_HASH} py${resolvePythonRuntime().version}`;
    },

    stripCommentsAndStrings(src: string): string {
      const res = runPythonBridge({ mode: "strip", src }) as { stripped: string };
      return res.stripped;
    },

    stripBatch(repoRoot: string, relFiles: readonly string[]): Record<string, string> {
      const safeRelFiles = relFiles.filter((rel) => safeRepoBase(repoRoot, rel) !== null);
      if (safeRelFiles.length === 0) return {};
      const out: Record<string, string> = {};
      const resolvedRoot = path.resolve(repoRoot);
      for (let i = 0; i < safeRelFiles.length; i += PY_BATCH_CHUNK) {
        const res = runPythonBridge({ mode: "strip_batch", repo_root: resolvedRoot, files: safeRelFiles.slice(i, i + PY_BATCH_CHUNK) }) as {
          stripped: Record<string, string>;
        };
        Object.assign(out, res.stripped ?? {});
      }
      return out;
    },

    parseSource(src: string, relPath: string): FileInfo {
      const raw = runPythonBridge({ mode: "single", src, rel_path: relPath }) as PyBridgeFileInfo;
      delete raw.pyCalls;
      delete raw.pyStateRefs;
      delete raw.pyStateCandidates;
      const cands = moduleCandidatesForPath(relPath, []);
      raw.module = cands.find((c) => !c.startsWith("src.")) ?? cands[0] ?? null;
      raw.packageName = raw.module ? (raw.module.split(".")[0] ?? null) : null;
      return raw;
    },

    extractBatch(
      repoRoot: string,
      relFiles: readonly string[],
      contract: JsonObject,
      opts: { readonly keepStripped?: boolean; readonly useCache?: boolean } = {},
    ): BatchExtractionResult {
      const safeRelFiles = relFiles.filter((rel) => safeRepoBase(repoRoot, rel) !== null);
      if (safeRelFiles.length === 0) return emptyBatchResult();
      const resolvedRoot = path.resolve(repoRoot);
      const rawFiles = loadOrParsePyFiles(resolvedRoot, safeRelFiles, contract, Boolean(opts.keepStripped), Boolean(opts.useCache));

      const rawSr = contract.scan_roots;
      const scanRoots = Array.isArray(rawSr) ? rawSr.filter((r): r is string => typeof r === "string") : [];
      const files: Record<string, FileInfo> = {};
      const rawCallsByFile = new Map<string, readonly PyRawCall[]>();
      const rawStateRefsByFile = new Map<string, readonly PyRawStateRef[]>();
      const rawStateCandidatesByFile = new Map<string, readonly StateNode[]>();
      const modToFiles = new Map<string, string[]>();
      const fileToMod = new Map<string, string>();
      const doors: DoorNode[] = [];
      const realToRel = new Map<string, string>();
      const symPyRels: [string, string][] = [];

      for (const rel of safeRelFiles) {
        const abs = path.resolve(repoRoot, rel);
        let isSym = false;
        try { isSym = fs.lstatSync(abs).isSymbolicLink(); } catch { /* allow-swallow missing */ }
        if (isSym) {
          symPyRels.push([abs, rel]);
        } else {
          try { realToRel.set(realpathClosest(abs), rel); } catch { /* allow-swallow unreadable */ }
        }
        const rawInfo = rawFiles[rel] ?? (emptyFileInfo(rel, 0, "", "python") as PyBridgeFileInfo);
        const { pyCalls, pyStateRefs, pyStateCandidates, ...restInfo } = rawInfo;
        if (Array.isArray(pyCalls)) rawCallsByFile.set(rel, pyCalls);
        if (Array.isArray(pyStateRefs)) rawStateRefsByFile.set(rel, pyStateRefs);
        if (Array.isArray(pyStateCandidates)) rawStateCandidatesByFile.set(rel, pyStateCandidates);
        const info: FileInfo = { ...restInfo, localStates: [...restInfo.localStates] };
        info.layer = classifyLayer(rel, contract);
        const cands = moduleCandidatesForPath(rel, scanRoots);
        if (cands.length > 0) {
          const best = cands.find((c) => !c.startsWith("src.")) ?? cands[0]!;
          info.module = best;
          info.packageName = best.split(".")[0] ?? null;
          fileToMod.set(rel, best);
          for (const c of cands) {
            const arr = modToFiles.get(c) ?? [];
            if (!arr.includes(rel)) arr.push(rel);
            modToFiles.set(c, arr);
          }
        }
        files[rel] = info;
        if (!isTestFilePath(rel)) {
          for (const d of info.doors) doors.push(d);
        }
      }
      for (const [abs, rel] of symPyRels) {
        try {
          const realAbs = realpathClosest(abs);
          if (!realToRel.has(realAbs)) realToRel.set(realAbs, rel);
        } catch { /* allow-swallow unreadable symlink */ }
      }

      const relSet = new Set(safeRelFiles);
      const hasSymlinks = symPyRels.length > 0;
      const resolveMemo = new Map<string, string | null>();
      const resolveMod = (srcF: string, modKey: string): string | null => {
        const mk = `${path.posix.dirname(srcF)}\0${modKey}`;
        if (resolveMemo.has(mk)) return resolveMemo.get(mk) ?? null;
        const hit = resolvePyMod(repoRoot, scanRoots, modToFiles, relSet, realToRel, hasSymlinks, srcF, modKey);
        resolveMemo.set(mk, hit);
        return hit;
      };
      const { edges, uses, usedBy, symbolUsedBy } = buildPythonEdges(files, fileToMod, resolveMod);
      const { callEdges, states } = buildPythonDataflow(files, rawCallsByFile, rawStateRefsByFile, rawStateCandidatesByFile, fileToMod, resolveMod);
      return { files, edges, uses, usedBy, symbolUsedBy, doors, callEdges, states };
    },
  };
}
