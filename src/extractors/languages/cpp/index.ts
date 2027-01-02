// @capability: extractors.cpp
/** C++20, Objective-C++, and Metal Shading Language extractor powered by the official libclang AST bridge and sharded incremental cache. */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { classifyLayer, isPlainObject, safeRepoBase, strippedLayersForContract } from "../../../core/contract.ts";
import { cmpStr } from "../../../core/graph.ts";
import { emptyFileInfo, type FileInfo, type JsonObject } from "../../../core/ir.ts";
import {
  computeBridgeDirHash,
  emptyBatchResult,
  hashFileBytesSha256,
  loadShardedFileCache,
  saveShardedFileCache,
  shardForRel,
  type BatchExtractionResult,
  type LanguageExtractor,
} from "../../protocol.ts";
import { collectCompileDbContext } from "./compile-db.ts";
import { CPP_ALL_EXTENSIONS, type CppDialect, isHeaderExt, moduleAndPackageCpp } from "./dialect.ts";
import { assembleCppBatch } from "./resolve.ts";
import type { ClangParsedFile, ClangStateNode } from "./types.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_CANDIDATES = [
  path.join(THIS_DIR, "clang-bridge.py"),
  path.resolve(THIS_DIR, "../../../../../src/extractors/languages/cpp/clang-bridge.py"),
];
const BRIDGE_SCRIPT =
  BRIDGE_CANDIDATES.find((p) => fs.existsSync(p) && fs.existsSync(path.join(path.dirname(p), "_clang_ffi.py"))) ??
  BRIDGE_CANDIDATES.find((p) => fs.existsSync(p)) ??
  BRIDGE_CANDIDATES[0]!;

const BRIDGE_HASH = computeBridgeDirHash(BRIDGE_SCRIPT);
const CPP_CACHE_DIR = ".tectum/.cache/cpp_ast_v4";
const CPP_BATCH_CHUNK = 500;

let cachedPyBin: string | null = null;
let cachedClangVersion: string | null = null;
let bridgeReqSeq = 0;

function resolvePythonBin(): string {
  const explicit = process.env.TECTUM_PYTHON ?? "";
  if (explicit) return explicit;
  if (cachedPyBin) return cachedPyBin;
  const cands = process.platform === "win32" ? ["python3", "python"] : ["python3", "python3.13", "python3.12", "python3.11", "python3.10"];
  for (const bin of cands) {
    const cp = spawnSync(bin, ["-c", "import sys;print(sys.version_info[0])"], {
      encoding: "utf-8", timeout: 3000, env: { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" },
    });
    if (!cp.error && cp.status === 0 && (cp.stdout ?? "").trim() === "3") {
      cachedPyBin = bin;
      return bin;
    }
  }
  return "python3";
}

function runClangBridge(payload: unknown): unknown {
  if (!fs.existsSync(BRIDGE_SCRIPT)) throw new Error(`libclang AST bridge script missing at ${BRIDGE_SCRIPT}`);
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: "1", PYTHONDONTWRITEBYTECODE: "1" };
  const pyBin = resolvePythonBin();
  const payloadJson = JSON.stringify(payload);
  let reqFile: string | null = null;
  try {
    const args = ["-B", BRIDGE_SCRIPT];
    let spawnOpts: Parameters<typeof spawnSync>[2];
    if (payloadJson.length > 32_768) {
      reqFile = path.join(os.tmpdir(), `tectum-clang-req-${process.pid}-${++bridgeReqSeq}.json`);
      fs.writeFileSync(reqFile, payloadJson, "utf-8");
      args.push("--req-file", reqFile);
      spawnOpts = { stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8", maxBuffer: 256 * 1024 * 1024, env };
    } else {
      spawnOpts = { input: payloadJson, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024, env };
    }
    const cp = spawnSync(pyBin, args, spawnOpts);
    if (cp.error) throw new Error(`libclang AST bridge spawn error (${pyBin}): ${cp.error.message}`);
    if (cp.status !== 0) {
      const detail = (String(cp.stderr ?? "") || String(cp.stdout ?? "")).trim();
      throw new Error(`libclang AST bridge failed (rc=${cp.status}): ${detail}`);
    }
    return JSON.parse(String(cp.stdout ?? "")) as unknown;
  } finally {
    if (reqFile) fs.rmSync(reqFile, { force: true });
  }
}

function getClangVersion(): string {
  if (cachedClangVersion !== null) return cachedClangVersion;
  const res = runClangBridge({ mode: "probe" }) as { readonly version?: string };
  cachedClangVersion = (res.version ?? "unknown").slice(0, 48);
  return cachedClangVersion;
}

function toParsedFile(relPath: string, raw: Record<string, unknown>): ClangParsedFile {
  const dialect = ((raw.dialect as CppDialect | undefined) ?? "cpp");
  const modPkg = moduleAndPackageCpp(relPath);
  const explicitMod = typeof raw.explicitModule === "string" ? raw.explicitModule : null;
  const rawStates = Array.isArray(raw.localStates) ? (raw.localStates as ClangStateNode[]) : [];
  const stateMeta: { readonly usr: string; readonly internal: boolean }[] = [];
  const cleanStates = rawStates.map((st) => {
    stateMeta.push({ usr: st.usr ?? "", internal: Boolean(st.internal) });
    const copy = { ...st };
    delete (copy as { usr?: string }).usr;
    delete (copy as { internal?: boolean }).internal;
    return copy;
  });

  const base = emptyFileInfo(relPath, typeof raw.loc === "number" ? raw.loc : 0, "", dialect);
  const info: FileInfo = {
    ...base,
    module: explicitMod ?? modPkg.module,
    packageName: explicitMod ? (explicitMod.split(/[.:]/)[0] ?? null) : modPkg.packageName,
    parseError: typeof raw.parseError === "string" ? raw.parseError : null,
    ...(typeof raw.stripped === "string" ? { stripped: raw.stripped } : {}),
    capabilities: (raw.capabilities as FileInfo["capabilities"]) ?? [],
    coupled: (raw.coupled as FileInfo["coupled"]) ?? [],
    imports: (raw.imports as FileInfo["imports"]) ?? [],
    types: (raw.types as FileInfo["types"]) ?? [],
    typeStoredProps: (raw.typeStoredProps as FileInfo["typeStoredProps"]) ?? [],
    publicDecls: (raw.publicDecls as FileInfo["publicDecls"]) ?? [],
    functions: (raw.functions as FileInfo["functions"]) ?? [],
    silentExcepts: (raw.silentExcepts as FileInfo["silentExcepts"]) ?? [],
    inlineImports: (raw.inlineImports as FileInfo["inlineImports"]) ?? [],
    publicConstants: (raw.publicConstants as FileInfo["publicConstants"]) ?? [],
    highEntropyConstants: (raw.highEntropyConstants as FileInfo["highEntropyConstants"]) ?? [],
    hardcodedUserPaths: (raw.hardcodedUserPaths as FileInfo["hardcodedUserPaths"]) ?? [],
    unclosedResources: (raw.unclosedResources as FileInfo["unclosedResources"]) ?? [],
    missingCtxManagers: (raw.missingCtxManagers as FileInfo["missingCtxManagers"]) ?? [],
    doors: (raw.doors as FileInfo["doors"]) ?? [],
    localStates: cleanStates,
    fnSigs: (raw.fnSigs as FileInfo["fnSigs"]) ?? {},
    ...(isPlainObject(raw.fnMemberRefs) && Object.keys(raw.fnMemberRefs).length > 0 ? { fnMemberRefs: raw.fnMemberRefs as FileInfo["fnMemberRefs"] } : {}),
    ...(isPlainObject(raw.fnTypeRefs) && Object.keys(raw.fnTypeRefs).length > 0 ? { fnTypeRefs: raw.fnTypeRefs as FileInfo["fnTypeRefs"] } : {}),
    ...(Array.isArray(raw.serializerScopes) && raw.serializerScopes.length > 0 ? { serializerScopes: raw.serializerScopes as FileInfo["serializerScopes"] } : {}),
  };
  if (typeof raw.stripped !== "string") delete (info as { stripped?: string }).stripped;

  return {
    info,
    dialect,
    includes: (raw.includes as ClangParsedFile["includes"]) ?? [],
    moduleExports: (raw.moduleExports as ClangParsedFile["moduleExports"]) ?? [],
    moduleImports: (raw.moduleImports as ClangParsedFile["moduleImports"]) ?? [],
    rawCalls: (raw.rawCalls as ClangParsedFile["rawCalls"]) ?? [],
    shaderRefs: (raw.shaderRefs as ClangParsedFile["shaderRefs"]) ?? [],
    directShaderLoaders: (raw.directShaderLoaders as ClangParsedFile["directShaderLoaders"]) ?? [],
    dynamicShaderCalls: (raw.dynamicShaderCalls as ClangParsedFile["dynamicShaderCalls"]) ?? [],
    fileStringLiterals: (raw.fileStringLiterals as ClangParsedFile["fileStringLiterals"]) ?? [],
    definedShaders: (raw.definedShaders as ClangParsedFile["definedShaders"]) ?? [],
    stateRefs: (raw.stateRefs as ClangParsedFile["stateRefs"]) ?? [],
    stateMeta,
    includedHeaders: Array.isArray(raw.includedHeaders) ? (raw.includedHeaders as string[]) : [],
    externStates: (raw.externStates as ClangParsedFile["externStates"]) ?? [],
    declaredSymbols: (raw.declaredSymbols as ClangParsedFile["declaredSymbols"]) ?? [],
    definedSymbols: (raw.definedSymbols as ClangParsedFile["definedSymbols"]) ?? [],
    fnQualNames: (raw.fnQualNames as ClangParsedFile["fnQualNames"]) ?? {},
    fnUsrs: (raw.fnUsrs as ClangParsedFile["fnUsrs"]) ?? {},
  };
}

interface CachedCppEntry {
  readonly hash: string;
  readonly parsed: ClangParsedFile;
  readonly depHeaders?: Readonly<Record<string, string>>;
}

function computeEnvHash(
  repoRoot: string,
  relFiles: readonly string[],
  configFiles: readonly string[],
  includeDirsAbs: readonly string[],
  commonDefines: readonly string[],
): string {
  const h = crypto.createHash("sha256");
  h.update(BRIDGE_HASH);
  h.update("\0");
  h.update(getClangVersion());
  h.update("\0sdk:");
  h.update(process.env.SDKROOT ?? "");
  h.update("\0lib:");
  h.update(process.env.TECTUM_LIBCLANG ?? "");
  for (const dir of includeDirsAbs) {
    h.update("\0inc:");
    h.update(dir);
  }
  for (const def of commonDefines) {
    h.update("\0def:");
    h.update(def);
  }
  for (const cf of configFiles) {
    h.update("\0cfg:");
    h.update(cf);
    h.update(":");
    h.update(hashFileBytesSha256(cf) ?? "");
  }
  for (const rel of relFiles) {
    if (!isHeaderExt(rel)) continue;
    h.update("\0hdr:");
    h.update(rel);
    h.update(":");
    h.update(hashFileBytesSha256(path.join(repoRoot, rel)) ?? "");
  }
  return h.digest("hex").slice(0, 16);
}

/** Verify transitive repo headers outside `scan_roots` have not changed since this TU was cached. */
function depHeadersMatch(depHeaders: Readonly<Record<string, string>> | undefined, memo: Map<string, string | null>): boolean {
  if (!depHeaders) return true;
  for (const [hdrAbs, prevHash] of Object.entries(depHeaders)) {
    let cur = memo.get(hdrAbs);
    if (cur === undefined) {
      cur = hashFileBytesSha256(hdrAbs);
      memo.set(hdrAbs, cur);
    }
    if (cur !== prevHash) return false;
  }
  return true;
}

function snapshotExternalDepHeaders(
  parsed: ClangParsedFile,
  scannedAbsHeaders: ReadonlySet<string>,
  memo: Map<string, string | null>,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let count = 0;
  for (const hdrAbs of parsed.includedHeaders) {
    if (scannedAbsHeaders.has(hdrAbs)) continue;
    let cur = memo.get(hdrAbs);
    if (cur === undefined) {
      cur = hashFileBytesSha256(hdrAbs);
      memo.set(hdrAbs, cur);
    }
    if (cur) {
      out[hdrAbs] = cur;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function extractCppBatch(
  repoRoot: string,
  relFiles: readonly string[],
  contract: JsonObject,
  opts?: { readonly keepStripped?: boolean; readonly useCache?: boolean },
): BatchExtractionResult {
  const safeRelFiles = relFiles.filter((rel) => safeRepoBase(repoRoot, rel) !== null).sort(cmpStr);
  if (safeRelFiles.length === 0) return emptyBatchResult();
  const resolvedRoot = path.resolve(repoRoot);
  const scanRoots = Array.isArray(contract.scan_roots)
    ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : ["src"];
  const compileCtx = collectCompileDbContext(resolvedRoot, scanRoots);
  const keepStripped = Boolean(opts?.keepStripped);
  const useCache = Boolean(opts?.useCache);
  const targetStripLayers = keepStripped ? strippedLayersForContract(contract) : null;

  const envHash = useCache
    ? computeEnvHash(resolvedRoot, safeRelFiles, compileCtx.configFiles, compileCtx.includeDirsAbs, compileCtx.commonDefines)
    : "";
  const prevCache = useCache
    ? loadShardedFileCache<CachedCppEntry>(
        resolvedRoot,
        CPP_CACHE_DIR,
        (p) => p.envHash === envHash,
        (v) => typeof v.hash === "string" && isPlainObject(v.parsed) && isPlainObject((v.parsed as { info?: unknown }).info),
      )
    : new Map<string, CachedCppEntry>();

  const nextCache = new Map<string, CachedCppEntry>();
  const fileHashes = new Map<string, string>();
  const depHashMemo = new Map<string, string | null>();
  const scannedAbsHeaders = new Set<string>(
    safeRelFiles.filter(isHeaderExt).map((r) => {
      const p = path.join(resolvedRoot, r);
      try { return fs.realpathSync(p); } catch { /* allow-swallow fallback to lexical path */ return p; }
    }),
  );
  const parsedByRel = new Map<string, ClangParsedFile>();
  const toParse: string[] = [];

  for (const rel of safeRelFiles) {
    if (useCache) {
      const fh = hashFileBytesSha256(path.join(resolvedRoot, rel));
      if (fh) {
        fileHashes.set(rel, fh);
        const hit = prevCache.get(rel);
        if (hit && hit.hash === fh && depHeadersMatch(hit.depHeaders, depHashMemo)) {
          parsedByRel.set(rel, hit.parsed);
          nextCache.set(rel, hit);
          continue;
        }
      }
    }
    toParse.push(rel);
  }

  const dirtyShards = new Set<number>();
  const needsStripRel = (rel: string): boolean => {
    if (!keepStripped) return false;
    if (!targetStripLayers) return true;
    const lid = classifyLayer(rel, contract);
    return lid !== null && targetStripLayers.has(lid);
  };

  for (let i = 0; i < toParse.length; i += CPP_BATCH_CHUNK) {
    const chunk = toParse.slice(i, i + CPP_BATCH_CHUNK);
    const stripChunk = chunk.filter(needsStripRel);
    const res = runClangBridge({
      mode: "batch",
      repo_root: resolvedRoot,
      files: chunk,
      strip_files: stripChunk,
      keep_stripped: false,
      include_dirs: compileCtx.includeDirsAbs,
      common_defines: compileCtx.commonDefines,
      compile_args: compileCtx.compileArgsByFile,
    }) as { readonly files?: Record<string, Record<string, unknown>> };

    for (const [rel, raw] of Object.entries(res.files ?? {})) {
      const parsed = toParsedFile(rel, raw);
      parsedByRel.set(rel, parsed);
      const fh = fileHashes.get(rel);
      if (useCache && fh) {
        const cleanInfo: FileInfo = { ...parsed.info };
        delete (cleanInfo as { stripped?: string }).stripped;
        const depHeaders = snapshotExternalDepHeaders(parsed, scannedAbsHeaders, depHashMemo);
        nextCache.set(rel, { hash: fh, parsed: { ...parsed, info: cleanInfo }, ...(depHeaders ? { depHeaders } : {}) });
        dirtyShards.add(shardForRel(rel));
      }
    }
  }

  if (useCache) {
    for (const oldRel of prevCache.keys()) {
      if (!nextCache.has(oldRel)) dirtyShards.add(shardForRel(oldRel));
    }
    if (dirtyShards.size > 0) saveShardedFileCache(resolvedRoot, CPP_CACHE_DIR, { envHash }, nextCache, dirtyShards);
  }

  if (keepStripped) {
    const needStripHits = safeRelFiles.filter((rel) => {
      const p = parsedByRel.get(rel);
      return Boolean(p && !p.info.parseError && p.info.stripped === undefined && needsStripRel(rel));
    });
    for (let i = 0; i < needStripHits.length; i += CPP_BATCH_CHUNK) {
      const sres = runClangBridge({
        mode: "strip_batch",
        repo_root: resolvedRoot,
        files: needStripHits.slice(i, i + CPP_BATCH_CHUNK),
      }) as { readonly stripped?: Record<string, string> };
      for (const [rel, txt] of Object.entries(sres.stripped ?? {})) {
        const prev = parsedByRel.get(rel);
        if (prev) parsedByRel.set(rel, { ...prev, info: { ...prev.info, stripped: txt } });
      }
    }
  }

  return assembleCppBatch(resolvedRoot, parsedByRel, contract, compileCtx, keepStripped);
}

export function createCppExtractor(): LanguageExtractor {
  return {
    name: "cpp",
    extensions: CPP_ALL_EXTENSIONS,
    get parserLabel(): string {
      return `libclang ${BRIDGE_HASH}`;
    },
    extractBatch: extractCppBatch,
    parseSource(src: string, relPath: string): FileInfo {
      const raw = runClangBridge({ mode: "single", src, rel_path: relPath }) as Record<string, unknown>;
      return toParsedFile(relPath, raw).info;
    },
    stripCommentsAndStrings(src: string, relPath = "snippet.cpp"): string {
      const res = runClangBridge({ mode: "strip", src, rel_path: relPath }) as { readonly stripped: string };
      return res.stripped;
    },
    stripBatch(repoRoot: string, relFiles: readonly string[]): Record<string, string> {
      const safe = relFiles.filter((rel) => safeRepoBase(repoRoot, rel) !== null);
      if (safe.length === 0) return {};
      const out: Record<string, string> = {};
      const resolvedRoot = path.resolve(repoRoot);
      for (let i = 0; i < safe.length; i += CPP_BATCH_CHUNK) {
        const res = runClangBridge({ mode: "strip_batch", repo_root: resolvedRoot, files: safe.slice(i, i + CPP_BATCH_CHUNK) }) as {
          readonly stripped?: Record<string, string>;
        };
        Object.assign(out, res.stripped ?? {});
      }
      return out;
    },
  };
}
