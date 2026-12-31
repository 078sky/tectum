// @capability: extractors.typescript
/** TypeScript / JavaScript LanguageExtractor powered by TypeScript Compiler API with sharded incremental cache and lightweight test parsing. */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import { classifyLayer, strippedLayersForContract } from "../../../core/contract.ts";
import { isTestFilePath } from "../../../core/glob.ts";
import { cmpStr } from "../../../core/graph.ts";
import { emptyFileInfo, type CallEdge, type DependencyEdge, type DoorNode, type EffectTag, type FileInfo, type JsonObject, type PrivateImportFact } from "../../../core/ir.ts";
import { hashFileBytesSha256, shardForRel, type BatchExtractionResult, type LanguageExtractor } from "../../protocol.ts";
import { astDepthExceeds, countSourceLines, unwrapExprAll } from "./ast-utils.ts";
import { stripTsCommentsAndStrings } from "./comments.ts";
import { assembleStatesFromCached, extractProgramDataflowPerFile } from "./dataflow.ts";
import { createTsProgramContext, moduleAndPackage, prepareTsProgramEnv, type ProgramContext, resolveTsSpecifier, TS_JS_EXTENSIONS } from "./program.ts";
import { extractTsFileFacts } from "./symbols.ts";
import {
  type CachedReexportOrigin,
  type CachedStateAccess,
  type CachedStateDecl,
  type CachedTsEntry,
  computeDirtyTsFiles,
  computeTsConfigHash,
  loadTsAstCache,
  saveTsAstCacheShards,
} from "./ts-cache.ts";
import { collectFileNsAndCjsRefs, extractLightweightTestFile, resolveCjsFacadeEdgesAndNsSymbols } from "./ts-lightweight.ts";

function makeParseErrorFileInfo(relPath: string, loc: number, parseError: string, layer: string | null): FileInfo {
  const info = { ...emptyFileInfo(relPath, loc, "", "typescript"), parseError };
  const mp = moduleAndPackage(relPath);
  info.layer = layer;
  info.module = mp.module;
  info.packageName = mp.packageName;
  return info;
}

function detectBarrelDeepImports(
  srcRel: string,
  dstRel: string,
  impLine: number,
  knownFiles: ReadonlySet<string>,
  outPriv: PrivateImportFact[],
): void {
  const srcDir = path.posix.dirname(srcRel);
  const dstDir = path.posix.dirname(dstRel);
  if (srcDir === dstDir) return;
  const dstParts = dstDir.split("/");
  // Walk ancestor dirs of dstRel (including dstDir itself); if an ancestor has an index barrel and srcRel is outside it, flag deep bypass.
  for (let i = 1; i <= dstParts.length; i++) {
    const ancestor = dstParts.slice(0, i).join("/");
    if (!ancestor || ancestor === "." || srcRel.startsWith(`${ancestor}/`)) continue;
    const isBarrelSelf = TS_JS_EXTENSIONS.some((ext) => dstRel === `${ancestor}/index${ext}`);
    const hasBarrel = TS_JS_EXTENSIONS.some((ext) => knownFiles.has(`${ancestor}/index${ext}`));
    if (hasBarrel && !isBarrelSelf) {
      const deepTail = dstRel.slice(ancestor.length + 1);
      if (deepTail.includes("/internal/") || deepTail.startsWith("internal/") || path.posix.basename(dstRel).startsWith("_")) {
        outPriv.push({ line: impLine, module: dstRel, name: path.posix.basename(dstRel) });
        return;
      }
    }
  }
}

/** Collect cross-file re-export origin map for `rel`, preserving aliased default names (`export { default as X }`, #79). */
function collectFileReexports(ctx: ProgramContext, rel: string): Record<string, CachedReexportOrigin> {
  const out: Record<string, CachedReexportOrigin> = {};
  const abs = ctx.relToAbs.get(rel);
  const sf = abs ? ctx.program.getSourceFile(abs) : undefined;
  const modSym = sf ? ctx.checker.getSymbolAtLocation(sf) : undefined;
  if (!modSym) return out;
  for (const expSym of ctx.checker.getExportsOfModule(modSym)) {
    let target = expSym;
    if ((target.flags & ts.SymbolFlags.Alias) !== 0) {
      try { target = ctx.checker.getAliasedSymbol(target); } catch { /* allow-swallow unresolved external alias */ }
    }
    const decl = target.valueDeclaration ?? target.declarations?.[0];
    if (!decl) continue;
    const originFile = ctx.absToRel.get(path.resolve(decl.getSourceFile().fileName));
    if (!originFile || originFile === rel) continue;
    let originName = target.name;
    if (originName === "default") {
      if ((ts.isFunctionDeclaration(decl) || ts.isClassDeclaration(decl)) && decl.name) {
        originName = decl.name.text;
      } else if (ts.isExportAssignment(decl)) {
        const u = unwrapExprAll(decl.expression);
        if (ts.isIdentifier(u)) originName = u.text;
        else if (expSym.name !== "default") originName = expSym.name;
      } else if (expSym.name !== "default") {
        originName = expSym.name;
      }
    }
    out[expSym.name] = { file: originFile, name: originName };
  }
  return out;
}

function parseSingleTsSource(src: string, relPath: string): FileInfo {
  const scriptKind = relPath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : relPath.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : relPath.endsWith(".js") || relPath.endsWith(".mjs") || relPath.endsWith(".cjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  try {
    const sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.ESNext, true, scriptKind);
    if (astDepthExceeds(sf)) {
      return makeParseErrorFileInfo(relPath, countSourceLines(src), "ParseError: Maximum AST nesting depth exceeded (fail-closed)", null);
    }
    const info = extractTsFileFacts(sf, relPath, undefined, { keepStripped: true });
    const mp = moduleAndPackage(relPath);
    info.module = mp.module;
    info.packageName = mp.packageName;
    return info;
  } catch (err) {
    if (err instanceof RangeError) {
      return makeParseErrorFileInfo(relPath, countSourceLines(src), `ParseError: ${err.message} (fail-closed)`, null);
    }
    throw err;
  }
}

function extractDirtyProdEntries(
  repoRoot: string,
  relFiles: readonly string[],
  dirtyProd: readonly string[],
  contract: JsonObject,
  env: ReturnType<typeof prepareTsProgramEnv>,
  fileHashes: ReadonlyMap<string, string>,
  cachedStateOwners: ReadonlySet<string>,
  resolveFor: (src: string, spec: string) => string | null,
  entries: Map<string, CachedTsEntry>,
  dirtyShards: Set<number>,
): void {
  const ctx = createTsProgramContext(repoRoot, relFiles, { rootRelFiles: dirtyProd, env });
  const dirtyProdFiles: Record<string, FileInfo> = {};
  for (const rel of dirtyProd) {
    const layer = classifyLayer(rel, contract);
    const ctxErr = ctx.fileErrors.get(rel);
    if (ctxErr) {
      dirtyProdFiles[rel] = makeParseErrorFileInfo(rel, 0, ctxErr, layer);
      continue;
    }
    const abs = ctx.relToAbs.get(rel)!;
    const sf = ctx.program.getSourceFile(abs);
    if (!sf) {
      dirtyProdFiles[rel] = makeParseErrorFileInfo(rel, 0, "ParseError: failed to read or parse file (fail-closed)", layer);
      continue;
    }
    try {
      const info = extractTsFileFacts(sf, rel, ctx.checker, { keepStripped: false });
      info.layer = layer;
      const mp = moduleAndPackage(rel);
      info.module = mp.module;
      info.packageName = mp.packageName;
      dirtyProdFiles[rel] = info;
    } catch (err) {
      if (err instanceof RangeError) {
        dirtyProdFiles[rel] = makeParseErrorFileInfo(rel, countSourceLines(sf.text), `ParseError: ${err.message} (fail-closed)`, layer);
        continue;
      }
      throw err;
    }
  }

  const df = extractProgramDataflowPerFile(ctx, dirtyProdFiles, contract, dirtyProd, env.knownFiles, cachedStateOwners);
  for (const rel of dirtyProd) {
    const info = dirtyProdFiles[rel]!;
    const abs = ctx.relToAbs.get(rel)!;
    const sf = ctx.program.getSourceFile(abs);
    const importedTargets: string[] = [];
    const seenT = new Set<string>();
    for (const imp of info.imports) {
      const dst = resolveFor(rel, imp.module);
      if (dst && dst !== rel && !seenT.has(dst)) { seenT.add(dst); importedTargets.push(dst); }
    }
    const refs = sf && !info.parseError
      ? collectFileNsAndCjsRefs(sf, rel, info, (sp) => resolveFor(rel, sp))
      : { nsMemberRefs: [], cjsAugSubs: [], cjsSubProps: [], cjsFacadeCalls: [] };
    const reexports = sf && !info.parseError ? collectFileReexports(ctx, rel) : {};
    entries.set(rel, {
      hash: fileHashes.get(rel) ?? "",
      isTest: false,
      info,
      doors: df.doorsByFile.get(rel) ?? [],
      rawCallEdges: df.rawCallsByFile.get(rel) ?? [],
      fnEffects: df.fnEffectsByFile.get(rel) ?? {},
      stateDecls: df.stateDeclsByFile.get(rel) ?? [],
      stateAccesses: df.stateAccessesByFile.get(rel) ?? [],
      reexports,
      importedTargets,
      nsMemberRefs: refs.nsMemberRefs,
      cjsAugSubs: refs.cjsAugSubs,
      cjsSubProps: refs.cjsSubProps,
      cjsFacadeCalls: refs.cjsFacadeCalls,
    });
    dirtyShards.add(shardForRel(rel));
  }
}

function buildTsDependencyEdges(
  files: Record<string, FileInfo>,
  knownFiles: ReadonlySet<string>,
  reexportsByFile: ReadonlyMap<string, Readonly<Record<string, CachedReexportOrigin>>>,
  resolveFor: (src: string, spec: string) => string | null,
): {
  readonly edges: DependencyEdge[];
  readonly uses: Record<string, string[]>;
  readonly usedBy: Record<string, string[]>;
  readonly symbolUsedBy: Record<string, string[]>;
} {
  const edges: DependencyEdge[] = [];
  const uses: Record<string, string[]> = {};
  const usedBy: Record<string, string[]> = {};
  const symbolUsedBy: Record<string, string[]> = {};

  for (const src of Object.keys(files).sort(cmpStr)) {
    const info = files[src]!;
    const tmap = new Map<string, { readonly syms: Set<string>; value: boolean }>();
    const extraPriv: PrivateImportFact[] = [];
    const seenPriv = new Set(info.privateImports.map((p) => `${p.line}:${p.module}:${p.name}`));
    const internalSpecs = new Set<string>();
    for (const imp of info.imports) {
      const dst = resolveFor(src, imp.module);
      if (dst && imp.module) internalSpecs.add(imp.module);
      if (!dst || dst === src) continue;
      detectBarrelDeepImports(src, dst, imp.line, knownFiles, extraPriv);
      for (const nm of imp.names) {
        if (nm.startsWith("_") && nm !== "_" && !nm.startsWith("__")) {
          const pk = `${imp.line}:${imp.module}:${nm}`;
          if (!seenPriv.has(pk)) {
            seenPriv.add(pk);
            extraPriv.push({ line: imp.line, module: imp.module, name: nm });
          }
        }
      }
      const isVal = !imp.typeOnly;
      const symLbl = imp.names.length > 0 ? imp.names.slice(0, 3).join(", ") : path.posix.basename(dst, path.posix.extname(dst));
      const cur = tmap.get(dst) ?? { syms: new Set<string>(), value: false };
      cur.syms.add(symLbl);
      cur.value = cur.value || isVal;
      tmap.set(dst, cur);
      const dstReexports = reexportsByFile.get(dst);
      for (const nm of imp.names) {
        if (nm !== "*") {
          const k = `${dst}::${nm}`;
          const bucket = symbolUsedBy[k] ?? [];
          symbolUsedBy[k] = bucket;
          if (!bucket.includes(src)) bucket.push(src);
          const reOrigin: CachedReexportOrigin | undefined = dstReexports && Object.hasOwn(dstReexports, nm) ? dstReexports[nm] : undefined;
          if (reOrigin && reOrigin.file !== dst && reOrigin.file !== src) {
            const ok = `${reOrigin.file}::${reOrigin.name}`;
            const ob = symbolUsedBy[ok] ?? [];
            symbolUsedBy[ok] = ob;
            if (!ob.includes(src)) ob.push(src);
          }
        }
      }
    }
    if (extraPriv.length > 0 || internalSpecs.size > 0) {
      files[src] = {
        ...info,
        ...(extraPriv.length > 0 ? { privateImports: [...info.privateImports, ...extraPriv] } : {}),
        ...(internalSpecs.size > 0 ? { internalImportSpecs: [...internalSpecs].sort(cmpStr) } : {}),
      };
    }
    for (const dst of [...tmap.keys()].sort(cmpStr)) {
      const entry = tmap.get(dst)!;
      edges.push({
        from: src,
        to: dst,
        fromLayer: info.layer,
        toLayer: files[dst]?.layer ?? null,
        symbols: [...entry.syms].sort(cmpStr),
        value: entry.value,
      });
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

function assembleTsBatchResult(
  relFiles: readonly string[],
  entries: ReadonlyMap<string, CachedTsEntry>,
  reexportsByFile: ReadonlyMap<string, Readonly<Record<string, CachedReexportOrigin>>>,
  contract: JsonObject,
  env: ReturnType<typeof prepareTsProgramEnv>,
  resolveFor: (src: string, spec: string) => string | null,
  keepStripped: boolean,
): BatchExtractionResult {
  const files: Record<string, FileInfo> = {};
  const doors: DoorNode[] = [];
  const rawCallEdges: CallEdge[] = [];
  const fnEffectsAll = new Map<string, Set<EffectTag>>();
  const allStateDecls: CachedStateDecl[] = [];
  const allStateAccesses: CachedStateAccess[] = [];

  const stripTargetLayers = keepStripped ? strippedLayersForContract(contract) : null;
  for (const rel of [...relFiles].sort(cmpStr)) {
    const ent = entries.get(rel);
    if (!ent) continue;
    const layer = classifyLayer(rel, contract);
    let stripped: string | undefined;
    if (keepStripped && !ent.info.parseError && (!stripTargetLayers || (layer !== null && stripTargetLayers.has(layer)))) {
      try {
        stripped = stripTsCommentsAndStrings(fs.readFileSync(env.relToAbs.get(rel)!, "utf-8"), rel);
      } catch {
        // allow-swallow unreadable file keeps empty stripped text
      }
    }
    const baseInfo: FileInfo = { ...ent.info, layer, ...(stripped !== undefined ? { stripped } : {}) };
    files[rel] = baseInfo;
    if (!baseInfo.parseError) {
      for (const d of ent.doors) doors.push(d);
      for (const ce of ent.rawCallEdges) rawCallEdges.push(ce);
      for (const sd of ent.stateDecls) allStateDecls.push(sd);
      for (const sa of ent.stateAccesses) allStateAccesses.push(sa);
      for (const [fnKey, tags] of Object.entries(ent.fnEffects)) {
        const k = `${rel}\0${fnKey}`;
        let set = fnEffectsAll.get(k);
        if (!set) { set = new Set(); fnEffectsAll.set(k, set); }
        for (const t of tags) set.add(t);
      }
    }
  }

  const { edges, uses, usedBy, symbolUsedBy } = buildTsDependencyEdges(files, env.knownFiles, reexportsByFile, resolveFor);
  resolveCjsFacadeEdgesAndNsSymbols(entries, files, reexportsByFile, rawCallEdges, symbolUsedBy);

  const callEdges = rawCallEdges
    .filter((c) => !files[c.fromFile]?.parseError && !files[c.toFile]?.parseError)
    .map((c) => {
      const merged = new Set<EffectTag>(fnEffectsAll.get(`${c.toFile}\0${c.toFn}`) ?? []);
      const ctorEffs = fnEffectsAll.get(`${c.toFile}\0${c.toFn}.constructor`);
      if (ctorEffs) for (const e of ctorEffs) merged.add(e);
      const tEffs = [...merged].sort();
      return tEffs.length > 0 ? { ...c, effects: tEffs } : c;
    });

  for (const [rel, info] of Object.entries(files)) {
    if (info.parseError) continue;
    let changed = false;
    const updatedFns = info.functions.map((fn) => {
      const fnKey = fn.owner ? `${fn.owner}.${fn.name}` : fn.name;
      const effs = [...(fnEffectsAll.get(`${rel}\0${fnKey}`) ?? [])].sort();
      if (effs.length === 0) return fn;
      changed = true;
      return { ...fn, effects: effs };
    });
    if (changed) files[rel] = { ...info, functions: updatedFns };
  }

  const states = assembleStatesFromCached(allStateDecls, allStateAccesses, files);
  return { files, edges, uses, usedBy, symbolUsedBy, doors, callEdges, states };
}

function extractTsBatch(
  repoRoot: string,
  relFiles: readonly string[],
  contract: JsonObject,
  opts: { readonly keepStripped?: boolean; readonly useCache?: boolean } = {},
): BatchExtractionResult {
  const env = prepareTsProgramEnv(repoRoot, relFiles);
  const { knownFiles, workspace, compilerOptions, absToRel, relToAbs } = env;
  const entryGlobs = Array.isArray(contract.entry_doors) ? contract.entry_doors.filter((g): g is string => typeof g === "string") : [];
  const useFileCache = Boolean(opts.useCache);
  const configHash = useFileCache ? computeTsConfigHash(compilerOptions, workspace, entryGlobs) : "";
  const prevCache = useFileCache ? loadTsAstCache(repoRoot, configHash) : new Map<string, CachedTsEntry>();

  const fileHashes = new Map<string, string>();
  if (useFileCache) {
    for (const rel of relFiles) {
      const h = hashFileBytesSha256(relToAbs.get(rel)!);
      if (h) fileHashes.set(rel, h);
    }
  }
  const { dirtyProd, dirtyTest, deleted } = useFileCache
    ? computeDirtyTsFiles(relFiles, fileHashes, prevCache)
    : {
        dirtyProd: relFiles.filter((r) => !isTestFilePath(r)),
        dirtyTest: relFiles.filter((r) => isTestFilePath(r)),
        deleted: [] as string[],
      };

  const resolveFor = (src: string, spec: string): string | null =>
    resolveTsSpecifier(src, spec, knownFiles, workspace, { repoRoot, compilerOptions, absToRel });

  const entries = new Map<string, CachedTsEntry>();
  const dirtyShards = new Set<number>();
  for (const rel of deleted) dirtyShards.add(shardForRel(rel));
  const cachedStateOwners = new Set<string>();
  const dirtySet = new Set<string>([...dirtyProd, ...dirtyTest]);
  for (const rel of relFiles) {
    if (dirtySet.has(rel)) continue;
    const hit = prevCache.get(rel);
    if (hit) {
      entries.set(rel, hit);
      if (hit.stateDecls.length > 0) cachedStateOwners.add(rel);
    }
  }

  if (dirtyProd.length > 0) {
    extractDirtyProdEntries(repoRoot, relFiles, dirtyProd, contract, env, fileHashes, cachedStateOwners, resolveFor, entries, dirtyShards);
  }

  const prodFilesForTests: Record<string, FileInfo> = {};
  const reexportsByFile = new Map<string, Readonly<Record<string, CachedReexportOrigin>>>();
  for (const [rel, ent] of entries) {
    if (!ent.isTest) prodFilesForTests[rel] = ent.info;
    if (Object.keys(ent.reexports).length > 0) reexportsByFile.set(rel, ent.reexports);
  }
  for (const rel of dirtyTest) {
    const ent = extractLightweightTestFile(
      repoRoot, rel, classifyLayer(rel, contract), fileHashes.get(rel) ?? "",
      (sp) => resolveFor(rel, sp), prodFilesForTests, reexportsByFile, { keepStripped: false },
    );
    entries.set(rel, ent);
    dirtyShards.add(shardForRel(rel));
  }

  if (useFileCache && dirtyShards.size > 0) {
    saveTsAstCacheShards(repoRoot, configHash, entries, dirtyShards);
  }

  return assembleTsBatchResult(relFiles, entries, reexportsByFile, contract, env, resolveFor, Boolean(opts.keepStripped));
}

export function createTypeScriptExtractor(): LanguageExtractor {
  return {
    name: "typescript",
    extensions: TS_JS_EXTENSIONS,
    parserLabel: `typescript compiler api ${ts.version}`,
    stripCommentsAndStrings(src: string, relPath = "file.ts"): string {
      return stripTsCommentsAndStrings(src, relPath);
    },
    parseSource(src: string, relPath: string): FileInfo {
      return parseSingleTsSource(src, relPath);
    },
    extractBatch(
      repoRoot: string,
      relFiles: readonly string[],
      contract: JsonObject,
      opts: { readonly keepStripped?: boolean; readonly useCache?: boolean } = {},
    ): BatchExtractionResult {
      return extractTsBatch(repoRoot, relFiles, contract, opts);
    },
  };
}
