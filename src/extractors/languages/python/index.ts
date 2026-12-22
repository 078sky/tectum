// @capability: extractors.python
/** Python LanguageExtractor powered by a single-spawn stdlib `ast` bridge (`python3`, 0 third-party deps). */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { classifyLayer, realpathClosest, safeRepoBase } from "../../../core/contract.ts";
import { isTestFilePath } from "../../../core/glob.ts";
import { cmpStr } from "../../../core/graph.ts";
import { emptyFileInfo, type DependencyEdge, type DoorNode, type FileInfo, type JsonObject, type StateNode } from "../../../core/ir.ts";
import { emptyBatchResult, type BatchExtractionResult, type LanguageExtractor } from "../../protocol.ts";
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

function runPythonBridge(payload: unknown): unknown {
  if (!fs.existsSync(BRIDGE_SCRIPT)) {
    throw new Error(`Python AST bridge script missing at ${BRIDGE_SCRIPT}`);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" };
  const input = JSON.stringify(payload);
  const runWith = (bin: string) =>
    spawnSync(bin, ["-B", BRIDGE_SCRIPT], { input, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024, env });
  let pyBin = process.env.TECTUM_PYTHON || "python3";
  let cp = runWith(pyBin);
  if (!process.env.TECTUM_PYTHON && process.platform === "win32" && ((cp.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" || cp.status === 9009)) {
    pyBin = "python";
    cp = runWith(pyBin);
  }
  if (cp.error) {
    throw new Error(`Python AST bridge spawn error (${pyBin}): ${cp.error.message}`);
  }
  if (cp.status !== 0) {
    throw new Error(`Python AST bridge failed (rc=${cp.status}): ${cp.stderr || cp.stdout}`);
  }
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

function resolvePyMod(
  repoRoot: string,
  scanRoots: readonly string[],
  modToFiles: ReadonlyMap<string, readonly string[]>,
  realToRel: ReadonlyMap<string, string>,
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
    for (const imp of info.imports) {
      const baseMod = resolveImportBase(src, curMod, imp, hasRootInit);
      if (baseMod === null) continue;
      const targets: { readonly dst: string; readonly sym: string }[] = [];
      if (imp.names.length > 0) {
        for (const nm of imp.names) {
          const subDst = baseMod ? resolveMod(src, `${baseMod}.${nm}`) : resolveMod(src, nm);
          if (subDst && subDst !== src) {
            targets.push({ dst: subDst, sym: nm });
          } else {
            const modDst = baseMod ? resolveMod(src, baseMod) : null;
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
        if (modDst && modDst !== src) targets.push({ dst: modDst, sym: baseMod.split(".").at(-1) ?? baseMod });
      }
      const isVal = !imp.typeOnly;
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

export function createPythonExtractor(): LanguageExtractor {
  return {
    name: "python",
    extensions: [".py"] as const,
    parserLabel: `python3 stdlib ast ${BRIDGE_HASH}`,

    stripCommentsAndStrings(src: string): string {
      const res = runPythonBridge({ mode: "strip", src }) as { stripped: string };
      return res.stripped;
    },

    stripBatch(repoRoot: string, relFiles: readonly string[]): Record<string, string> {
      const safeRelFiles = relFiles.filter((rel) => safeRepoBase(repoRoot, rel) !== null);
      if (safeRelFiles.length === 0) return {};
      const out: Record<string, string> = {};
      const resolvedRoot = path.resolve(repoRoot);
      for (let i = 0; i < safeRelFiles.length; i += 60) {
        const res = runPythonBridge({ mode: "strip_batch", repo_root: resolvedRoot, files: safeRelFiles.slice(i, i + 60) }) as {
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
      opts: { readonly keepStripped?: boolean } = {},
    ): BatchExtractionResult {
      const safeRelFiles = relFiles.filter((rel) => safeRepoBase(repoRoot, rel) !== null);
      if (safeRelFiles.length === 0) return emptyBatchResult();
      const resolvedRoot = path.resolve(repoRoot);
      const rawFiles: Record<string, PyBridgeFileInfo> = {};
      for (let i = 0; i < safeRelFiles.length; i += 60) {
        const res = runPythonBridge({
          mode: "batch",
          repo_root: resolvedRoot,
          files: safeRelFiles.slice(i, i + 60),
          keep_stripped: Boolean(opts.keepStripped),
        }) as { files: Record<string, PyBridgeFileInfo> };
        Object.assign(rawFiles, res.files ?? {});
      }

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
        if (Array.isArray(rawInfo.pyCalls)) rawCallsByFile.set(rel, rawInfo.pyCalls);
        if (Array.isArray(rawInfo.pyStateRefs)) rawStateRefsByFile.set(rel, rawInfo.pyStateRefs);
        if (Array.isArray(rawInfo.pyStateCandidates)) rawStateCandidatesByFile.set(rel, rawInfo.pyStateCandidates);
        delete rawInfo.pyCalls;
        delete rawInfo.pyStateRefs;
        delete rawInfo.pyStateCandidates;
        const info: FileInfo = rawInfo;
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
        if (!isTestFilePath(rel)) doors.push(...info.doors);
      }
      for (const [abs, rel] of symPyRels) {
        try {
          const realAbs = realpathClosest(abs);
          if (!realToRel.has(realAbs)) realToRel.set(realAbs, rel);
        } catch { /* allow-swallow unreadable symlink */ }
      }

      const resolveMod = (srcF: string, modKey: string): string | null =>
        resolvePyMod(repoRoot, scanRoots, modToFiles, realToRel, srcF, modKey);
      const { edges, uses, usedBy, symbolUsedBy } = buildPythonEdges(files, fileToMod, resolveMod);
      const { callEdges, states } = buildPythonDataflow(files, rawCallsByFile, rawStateRefsByFile, rawStateCandidatesByFile, fileToMod, resolveMod);
      return { files, edges, uses, usedBy, symbolUsedBy, doors, callEdges, states };
    },
  };
}
