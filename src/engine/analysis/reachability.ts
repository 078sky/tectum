/** Fixed-point transitive reachability analysis for unused_export and unused_method gates. */

import path from "node:path";

import { DEFAULT_SCAN_ROOTS, isPlainObject } from "../../core/contract.ts";
import { matchGlob } from "../../core/glob.ts";
import { cmpStr } from "../../core/graph.ts";
import {
  expectedImportModule,
  importBoundNames,
  lexicalScopeChain,
  rootScopeName,
  type CallEdge,
  type CallSiteFact,
  type FileInfo,
  type GraphIR,
  type ImportFact,
  type JsonObject,
  type TypeFact,
} from "../../core/ir.ts";
import { matchImportTargetFiles, resolveFileCallSites, resolveNamespaceImportTargets, resolveReexportedFnSig, type FileCallResolution } from "../broken-calls.ts";
import {
  buildMainGuardSpans,
  buildPublicApiAllowedPredicate,
  collectStrictLibraryLayers,
  getEntryDoorGlobs,
  hasExecutableBarrelBody,
  isBarrelFile,
  isLineInSpans,
  isNonEntryLibraryFile,
  normalizeBaseTypeName,
} from "../gateway-checks.ts";
import { buildCppHeaderImplMap } from "./cpp-reachability.ts";

export const TRIVIAL_METHOD_BASES = new Set(["object", "ABC", "Generic", "BaseModel"]);
export const LIFECYCLE_METHOD_NAMES = new Set([
  "constructor", "toString", "valueOf", "toJSON",
  "close", "enter", "exit", "dispose", "destroy", "cleanup", "shutdown",
  "then", "catch", "finally", "next", "return", "throw",
]);

export interface LiveSymbolSet {
  readonly liveScopes: ReadonlySet<string>;
  readonly liveMemberNames: ReadonlySet<string>;
  readonly liveMainFiles: ReadonlySet<string>;
}

function pushMap<T>(map: Map<string, T[]>, key: string, val: T): void {
  let list = map.get(key);
  if (!list) { list = []; map.set(key, list); }
  list.push(val);
}

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function getScanRoots(contract: JsonObject): string[] {
  return Array.isArray(contract.scan_roots)
    ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [...DEFAULT_SCAN_ROOTS];
}

function resolveLocalExportTarget(graph: GraphIR, file: string, sym: string): string {
  const info = ownGet(graph.files, file);
  if (!info) return sym;
  const aliased = info.localExportAliases && Object.hasOwn(info.localExportAliases, sym) ? info.localExportAliases[sym]! : sym;
  return aliased === "default" && info.defaultExportFn ? info.defaultExportFn : aliased;
}

function resolveScopeAtLine(
  info: FileInfo,
  line: number,
  mainGuardSpans: ReadonlyMap<string, readonly { readonly start: number; readonly end: number }[]>,
): string {
  if (isLineInSpans(mainGuardSpans.get(info.path), line)) return "__main__";
  for (const fn of info.functions) {
    if (fn.topLevel && fn.owner === null && line >= fn.line && line <= fn.endLine) return fn.name;
  }
  for (const fn of info.functions) {
    if (!fn.topLevel && fn.owner !== null && line >= fn.line && line <= fn.endLine) return `${fn.owner}.${fn.name}`;
  }
  return "<module>";
}

function isStarVisible(info: FileInfo, name: string): boolean {
  if (info.explicitAll !== undefined) return info.explicitAll.includes(name);
  return !name.startsWith("_");
}

function resolveSymbolTargets(
  graph: GraphIR,
  file: string,
  sym: string,
  scanRoots: readonly string[],
  depth = 0,
  seen = new Set<string>(),
): { readonly file: string; readonly name: string }[] {
  const key = `${file}\0${sym}`;
  if (depth > 3 || seen.has(key)) return [];
  const info = ownGet(graph.files, file);
  if (!info) return [];
  seen.add(key);
  try {
    const fnSig = resolveReexportedFnSig(graph, file, sym, scanRoots);
    if (fnSig) return [{ file: fnSig.file, name: fnSig.name }];
    const localNm = resolveLocalExportTarget(graph, file, sym);
    if (
      info.functions.some((f) => (f.topLevel && f.owner === null ? f.name === localNm : `${f.owner}.${f.name}` === localNm)) ||
      info.types.some((t) => t.topLevel && !t.local && (t.name === localNm || t.simpleName === localNm))
    ) {
      return [{ file, name: localNm }];
    }
    const depFiles = ownGet(graph.uses, file) ?? [];
    const hits: { readonly file: string; readonly name: string }[] = [];
    for (const imp of info.imports) {
      if (imp.typeOnly || imp.local || imp.names.length === 0) continue;
      const isStar = imp.names.includes("*") && !imp.asname;
      const idx = isStar ? -1 : imp.names.findIndex((orig, i) => (imp.aliases[i] ?? orig) === sym);
      if (!isStar && idx === -1) continue;
      const origNm = isStar ? sym : imp.names[idx]!;
      const expMod = expectedImportModule(file, info.module, imp);
      const targets = expMod ? matchImportTargetFiles(file, expMod, depFiles, graph.files, scanRoots) : (isStar ? [] : depFiles);
      for (const tdf of targets) {
        const tInfo = ownGet(graph.files, tdf);
        if (isStar && (!tInfo || !isStarVisible(tInfo, origNm))) continue;
        hits.push(...resolveSymbolTargets(graph, tdf, origNm, scanRoots, depth + 1, seen));
      }
    }
    return hits;
  } finally {
    seen.delete(key);
  }
}

interface PerFileIndex {
  readonly res: FileCallResolution;
  readonly resolvedByScope: Map<string, { readonly callSite: CallSiteFact; readonly sig: { readonly file: string; readonly name: string } }[]>;
  readonly unresolvedByScope: Map<string, CallSiteFact[]>;
  readonly inlineImpsByScope: Map<string, ImportFact[]>;
  readonly childScopesByParent: Map<string, Set<string>>;
}

function registerNestedScope(childScopesByParent: Map<string, Set<string>>, scope: string): void {
  let cur = scope;
  while (true) {
    const idx = cur.lastIndexOf(".<locals>.");
    if (idx <= 0) break;
    const parent = cur.slice(0, idx);
    let set = childScopesByParent.get(parent);
    if (!set) { set = new Set(); childScopesByParent.set(parent, set); }
    set.add(cur);
    cur = parent;
  }
}

function buildPerFileIndex(
  graph: GraphIR,
  rel: string,
  scanRoots: readonly string[],
  mainGuardSpans: ReadonlyMap<string, readonly { readonly start: number; readonly end: number }[]>,
  callEdgesByScope: ReadonlyMap<string, readonly CallEdge[]>,
): PerFileIndex {
  const info = ownGet(graph.files, rel)!;
  const res = resolveFileCallSites(graph, rel, scanRoots);
  const childScopesByParent = new Map<string, Set<string>>();
  const resolvedByScope = new Map<string, { readonly callSite: CallSiteFact; readonly sig: { readonly file: string; readonly name: string } }[]>();
  const resolvedSet = new Set<CallSiteFact>();
  for (const rc of res.resolvedCalls) {
    resolvedSet.add(rc.callSite);
    const sc = rc.callSite.scope ?? resolveScopeAtLine(info, rc.callSite.line, mainGuardSpans);
    pushMap(resolvedByScope, sc, rc);
    registerNestedScope(childScopesByParent, sc);
  }
  const unresolvedByScope = new Map<string, CallSiteFact[]>();
  for (const cs of info.callSites) {
    if (!resolvedSet.has(cs)) {
      const sc = cs.scope ?? resolveScopeAtLine(info, cs.line, mainGuardSpans);
      pushMap(unresolvedByScope, sc, cs);
      registerNestedScope(childScopesByParent, sc);
    }
  }
  const inlineImpsByScope = new Map<string, ImportFact[]>();
  for (const imp of info.imports) {
    if (imp.local && !imp.typeOnly && imp.scope) {
      pushMap(inlineImpsByScope, imp.scope, imp);
      registerNestedScope(childScopesByParent, imp.scope);
    }
  }
  for (const map of [info.fnLocalRefs, info.fnNonCallRefs, info.fnMemberRefs]) {
    if (!map) continue;
    for (const sc of Object.keys(map)) registerNestedScope(childScopesByParent, sc);
  }
  const pfx = `${rel}\0`;
  for (const k of callEdgesByScope.keys()) {
    if (k.startsWith(pfx)) registerNestedScope(childScopesByParent, k.slice(pfx.length));
  }
  return { res, resolvedByScope, unresolvedByScope, inlineImpsByScope, childScopesByParent };
}

function resolveImportAliasTargets(
  graph: GraphIR,
  src: string,
  modName: string,
  symName: string,
  scanRoots: readonly string[],
  activeScope?: string,
): { readonly file: string; readonly name: string }[] {
  const hits: { readonly file: string; readonly name: string }[] = [];
  if (modName) {
    for (const tdf of resolveNamespaceImportTargets(graph, src, modName, scanRoots, false, activeScope)) {
      hits.push(...resolveSymbolTargets(graph, tdf, symName, scanRoots));
    }
    return hits;
  }
  const info = ownGet(graph.files, src);
  if (!info) return [];
  const depFiles = ownGet(graph.uses, src) ?? [];
  for (const sc of lexicalScopeChain(activeScope)) {
    let bound = false;
    for (const imp of info.imports) {
      if (!imp.local || imp.scope !== sc || imp.typeOnly) continue;
      if (importBoundNames(src, info.module, imp).includes(symName)) bound = true;
      const idx = imp.names.findIndex((orig, i) => orig !== "*" && (imp.aliases[i] ?? orig) === symName);
      if (idx === -1) continue;
      const orig = imp.names[idx]!;
      const expMod = expectedImportModule(src, info.module, imp);
      const targets = expMod ? matchImportTargetFiles(src, expMod, depFiles, graph.files, scanRoots) : depFiles;
      for (const tdf of targets) hits.push(...resolveSymbolTargets(graph, tdf, orig, scanRoots));
    }
    if (bound || hits.length > 0) return hits;
  }
  for (const imp of info.imports) {
    if (imp.local || imp.typeOnly) continue;
    const idx = imp.names.findIndex((orig, i) => orig !== "*" && (imp.aliases[i] ?? orig) === symName);
    if (idx === -1) continue;
    const orig = imp.names[idx]!;
    const expMod = expectedImportModule(src, info.module, imp);
    const targets = expMod ? matchImportTargetFiles(src, expMod, depFiles, graph.files, scanRoots) : depFiles;
    for (const tdf of targets) hits.push(...resolveSymbolTargets(graph, tdf, orig, scanRoots));
  }
  return hits;
}

interface ReachState {
  readonly graph: GraphIR;
  readonly scanRoots: readonly string[];
  readonly mainGuardSpans: ReadonlyMap<string, readonly { readonly start: number; readonly end: number }[]>;
  readonly classByFile: ReadonlyMap<string, ReadonlyMap<string, TypeFact>>;
  readonly globalCppClasses: ReadonlyMap<string, TypeFact>;
  readonly methodsByName: ReadonlyMap<string, readonly { readonly file: string; readonly scope: string }[]>;
  readonly callEdgesByScope: ReadonlyMap<string, readonly CallEdge[]>;
  readonly liveScopes: Set<string>;
  readonly liveMemberNames: Set<string>;
  readonly queue: { readonly file: string; readonly scope: string }[];
  readonly markScopeLive: (file: string, scope: string) => void;
  readonly markMemberLive: (memberName: string) => void;
  readonly activateSymbol: (file: string, name: string) => void;
  readonly activateAllPublic: (file: string, starOnly?: boolean) => void;
}

function activateTopImports(state: ReachState, rel: string, info: FileInfo): void {
  const depFiles = ownGet(state.graph.uses, rel) ?? [];
  for (const imp of info.imports) {
    if (imp.typeOnly || imp.local || imp.names.length === 0) continue;
    const expMod = expectedImportModule(rel, info.module, imp);
    const targets = expMod ? matchImportTargetFiles(rel, expMod, depFiles, state.graph.files, state.scanRoots) : depFiles;
    if (imp.names.includes("*")) {
      if (!imp.asname) for (const tdf of targets) state.activateAllPublic(tdf, true);
    } else {
      for (const orig of imp.names) {
        for (const tdf of targets) {
          for (const h of resolveSymbolTargets(state.graph, tdf, orig, state.scanRoots)) state.activateSymbol(h.file, h.name);
        }
      }
    }
  }
}

function computeReachableProdFiles(
  graph: GraphIR,
  rootFiles: ReadonlySet<string>,
  isTestOnly: (rel: string) => boolean,
): Set<string> {
  const prodAdj = new Map<string, string[]>();
  for (const e of graph.edges) {
    if (!Object.hasOwn(graph.files, e.from) || !Object.hasOwn(graph.files, e.to) || isTestOnly(e.from) || isTestOnly(e.to)) continue;
    pushMap(prodAdj, e.from, e.to);
  }
  const cppHeaderImpls = buildCppHeaderImplMap(graph, graph.edges, isTestOnly);
  const reachable = new Set<string>();
  const q: string[] = [];
  const enqueue = (rel: string): void => {
    if (!reachable.has(rel) && !isTestOnly(rel)) { reachable.add(rel); q.push(rel); }
  };
  for (const r of rootFiles) enqueue(r);
  for (let head = 0; head < q.length; head += 1) {
    const cur = q[head]!;
    if (cur.endsWith(".py")) {
      let dir = path.posix.dirname(cur);
      while (dir && dir !== ".") {
        const initRel = `${dir}/__init__.py`;
        if (Object.hasOwn(graph.files, initRel)) enqueue(initRel);
        const parent = path.posix.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    for (const imp of cppHeaderImpls.get(cur) ?? []) enqueue(imp);
    for (const nxt of prodAdj.get(cur) ?? []) enqueue(nxt);
  }
  return reachable;
}

function seedLiveScopes(
  state: ReachState,
  contract: JsonObject,
  checkedLayers: ReadonlySet<string>,
  strictEntryDoors: boolean,
  strictLibLayers: ReadonlySet<string>,
  isTestOnly: (rel: string) => boolean,
): void {
  const entryDoors = getEntryDoorGlobs(contract);
  const isPublicApiAllowed = buildPublicApiAllowedPredicate(contract);
  const doorFnKeys = new Set<string>();
  const nonMainDoorFiles = new Set<string>();
  if (!strictEntryDoors) {
    for (const d of state.graph.doors) {
      if (d.kind === "entrypoint" && d.symbol === "__main__") continue;
      nonMainDoorFiles.add(d.file);
      if (d.symbol) doorFnKeys.add(`${d.file}\0${d.symbol}`);
    }
  }

  const allFiles = Object.keys(state.graph.files).sort(cmpStr);
  const rootFiles = new Set<string>();
  const reachSeeds = new Set<string>();
  for (const rel of allFiles) {
    if (isTestOnly(rel)) continue;
    const info = ownGet(state.graph.files, rel)!;
    const isRoot =
      entryDoors.some((g) => matchGlob(rel, g)) ||
      isPublicApiAllowed(rel) ||
      !info.layer ||
      !checkedLayers.has(info.layer);
    if (isRoot) { rootFiles.add(rel); reachSeeds.add(rel); }
    else if (!strictEntryDoors && (!isBarrelFile(rel) || hasExecutableBarrelBody(info))) {
      const hasMain = info.functions.some((f) => f.topLevel && f.owner === null && f.name === "main");
      if (nonMainDoorFiles.has(rel) || info.doors.length > 0 || hasMain) reachSeeds.add(rel);
    }
  }
  if (!strictEntryDoors && entryDoors.length === 0 && reachSeeds.size === 0) {
    for (const rel of allFiles) {
      if (!isTestOnly(rel) && (!isBarrelFile(rel) || hasExecutableBarrelBody(ownGet(state.graph.files, rel)))) {
        reachSeeds.add(rel);
      }
    }
  }
  const reachableFiles = computeReachableProdFiles(state.graph, reachSeeds, isTestOnly);

  for (const rel of allFiles) {
    if (isTestOnly(rel)) continue;
    const info = ownGet(state.graph.files, rel)!;
    const isRoot = rootFiles.has(rel);
    const isNonEntryLib = isNonEntryLibraryFile(rel, state.graph, entryDoors, strictLibLayers);
    const isMainSeedLive = !strictEntryDoors || !isNonEntryLib;

    if (isBarrelFile(rel) && !hasExecutableBarrelBody(info)) {
      if (isRoot) {
        state.markScopeLive(rel, "<module>");
        activateTopImports(state, rel, info);
      }
      continue;
    }

    if (reachableFiles.has(rel)) state.markScopeLive(rel, "<module>");
    if (!isNonEntryLib) state.markScopeLive(rel, "__main__");
    if (isMainSeedLive) state.markScopeLive(rel, "main");

    const cmap = state.classByFile.get(rel)!;
    if (isRoot) {
      for (const fn of info.functions) {
        if (fn.topLevel && fn.owner === null) { if (fn.name !== "main" || isMainSeedLive) state.markScopeLive(rel, fn.name); }
        else if (!fn.topLevel && fn.owner) state.markScopeLive(rel, `${fn.owner}.${fn.name}`);
      }
      for (const clsName of cmap.keys()) { state.markScopeLive(rel, `${clsName}.__init__`); state.markScopeLive(rel, `${clsName}.constructor`); }
      activateTopImports(state, rel, info);
      continue;
    }

    if (!reachableFiles.has(rel)) continue;

    for (const fn of info.functions) {
      if (fn.topLevel && fn.owner === null) {
        if (fn.hasCustomDecorator || (fn.name.startsWith("__") && fn.name.endsWith("__")) || doorFnKeys.has(`${rel}\0${fn.name}`) || (fn.name === "default" && nonMainDoorFiles.has(rel))) {
          state.markScopeLive(rel, fn.name);
        }
      } else if (!fn.topLevel && fn.owner) {
        const cls = cmap.get(fn.owner) ?? ((info.language === "cpp" || info.language === "objcpp" || info.language === "metal") ? state.globalCppClasses.get(fn.owner) : undefined);
        const hasNonTrivialBase = Boolean(cls?.bases.some((b) => { const nb = normalizeBaseTypeName(b); return nb.length > 0 && !TRIVIAL_METHOD_BASES.has(nb); }));
        const isDunder = fn.name.startsWith("__") && fn.name.endsWith("__");
        if (
          fn.hasCustomDecorator || fn.isAccessor || (isDunder && fn.name !== "__init__") ||
          fn.kind === "constructor" || fn.kind === "destructor" || fn.name.startsWith("~") || fn.name.startsWith("operator") ||
          (LIFECYCLE_METHOD_NAMES.has(fn.name) && fn.name !== "constructor") || fn.name.startsWith("visit_") ||
          doorFnKeys.has(`${rel}\0${fn.name}`) || doorFnKeys.has(`${rel}\0${fn.owner}.${fn.name}`) || hasNonTrivialBase
        ) {
          state.markScopeLive(rel, `${fn.owner}.${fn.name}`);
        }
      }
    }
  }
}

function propagateLiveScopes(state: ReachState): void {
  const { graph, scanRoots, mainGuardSpans, callEdgesByScope, queue } = state;
  const fileIndexCache = new Map<string, PerFileIndex>();
  const getFileIdx = (rel: string): PerFileIndex => {
    let idx = fileIndexCache.get(rel);
    if (!idx) { idx = buildPerFileIndex(graph, rel, scanRoots, mainGuardSpans, callEdgesByScope); fileIndexCache.set(rel, idx); }
    return idx;
  };

  for (let head = 0; head < queue.length; head += 1) {
    const { file: srcFile, scope: srcScope } = queue[head]!;
    const info = ownGet(graph.files, srcFile);
    if (!info) continue;

    const rootSc = rootScopeName(srcScope);
    if (rootSc.includes(".")) {
      const clsNm = rootSc.slice(0, rootSc.indexOf("."));
      state.markScopeLive(srcFile, `${clsNm}.__init__`);
      state.markScopeLive(srcFile, `${clsNm}.constructor`);
    }
    for (const target of info.fnLocalRefs?.[srcScope] ?? []) {
      if (target !== srcScope) state.activateSymbol(srcFile, target);
    }
    for (const m of info.fnMemberRefs?.[srcScope] ?? []) state.markMemberLive(m);

    const fIdx = getFileIdx(srcFile);
    for (const childSc of fIdx.childScopesByParent.get(srcScope) ?? []) state.markScopeLive(srcFile, childSc);
    for (const { sig } of fIdx.resolvedByScope.get(srcScope) ?? []) {
      if (!(sig.file === srcFile && sig.name === srcScope)) state.activateSymbol(sig.file, sig.name);
    }
    for (const cs of fIdx.unresolvedByScope.get(srcScope) ?? []) {
      for (const h of resolveImportAliasTargets(graph, srcFile, cs.module, cs.name, scanRoots, srcScope)) {
        if (!(h.file === srcFile && h.name === srcScope)) state.activateSymbol(h.file, h.name);
      }
    }
    for (const ce of callEdgesByScope.get(`${srcFile}\0${srcScope}`) ?? []) {
      if (ce.toFile === srcFile && ce.toFn === srcScope) continue;
      if (ce.toFn === "*") state.activateAllPublic(ce.toFile);
      else if (isBarrelFile(ce.toFile)) {
        const hits = resolveSymbolTargets(graph, ce.toFile, ce.toFn, scanRoots);
        if (hits.length > 0) {
          for (const h of hits) state.activateSymbol(h.file, h.name);
        } else if (hasExecutableBarrelBody(ownGet(graph.files, ce.toFile))) {
          state.activateSymbol(ce.toFile, ce.toFn);
        }
      } else {
        state.activateSymbol(ce.toFile, ce.toFn);
      }
    }
    const scopeInlineNames = new Set<string>();
    for (const sc of lexicalScopeChain(srcScope)) {
      for (const imp of fIdx.inlineImpsByScope.get(sc) ?? []) {
        for (const bn of importBoundNames(srcFile, info.module, imp)) scopeInlineNames.add(bn);
      }
    }
    for (const ref of info.fnNonCallRefs?.[srcScope] ?? []) {
      const dot = ref.lastIndexOf(".");
      if (dot > 0) {
        const modPart = ref.slice(0, dot), symNm = ref.slice(dot + 1);
        const mf = scopeInlineNames.has(modPart.split(".")[0]!) ? undefined : fIdx.res.fullModFiles.get(modPart);
        const hits = mf ? resolveSymbolTargets(graph, mf, symNm, scanRoots) : resolveImportAliasTargets(graph, srcFile, modPart, symNm, scanRoots, srcScope);
        for (const h of hits) state.activateSymbol(h.file, h.name);
      } else if (!scopeInlineNames.has(ref)) {
        const sig = fIdx.res.fullSigs.get(ref);
        if (sig) {
          if (!(sig.file === srcFile && sig.name === srcScope)) state.activateSymbol(sig.file, sig.name);
        } else {
          const mf = fIdx.res.fullModFiles.get(ref);
          if (mf) state.activateAllPublic(mf);
          else for (const h of resolveImportAliasTargets(graph, srcFile, "", ref, scanRoots, srcScope)) state.activateSymbol(h.file, h.name);
        }
      }
    }
    const depFiles = ownGet(graph.uses, srcFile) ?? [];
    for (const imp of fIdx.inlineImpsByScope.get(srcScope) ?? []) {
      const expMod = expectedImportModule(srcFile, info.module, imp);
      const targets = expMod ? matchImportTargetFiles(srcFile, expMod, depFiles, graph.files, scanRoots) : depFiles;
      if (imp.names.includes("*")) {
        for (const tdf of targets) state.activateAllPublic(tdf, true);
      } else if (imp.names.length === 0) {
        const modAlias = imp.asname || imp.module.split(".")[0] || "";
        const scopeNonCalls = info.fnNonCallRefs?.[srcScope] ?? [];
        const scopeMembers = info.fnMemberRefs?.[srcScope] ?? [];
        if (modAlias && scopeNonCalls.includes(modAlias)) {
          for (const tdf of targets) state.activateAllPublic(tdf);
        } else {
          for (const tdf of targets) {
            for (const m of scopeMembers) {
              for (const h of resolveSymbolTargets(graph, tdf, m, scanRoots)) state.activateSymbol(h.file, h.name);
            }
          }
        }
      } else {
        for (const orig of imp.names) {
          const subMod = expMod ? `${expMod}.${orig}` : orig;
          const subTargets = matchImportTargetFiles(srcFile, subMod, depFiles, graph.files, scanRoots);
          if (subTargets.length > 0) { for (const stdf of subTargets) state.activateAllPublic(stdf); continue; }
          for (const tdf of targets) {
            for (const h of resolveSymbolTargets(graph, tdf, orig, scanRoots)) state.activateSymbol(h.file, h.name);
          }
        }
      }
    }
    if (srcScope === "<module>" && !isBarrelFile(srcFile)) {
      for (const imp of info.imports) {
        if (imp.typeOnly || imp.local || !imp.names.includes("*") || imp.asname) continue;
        const expMod = expectedImportModule(srcFile, info.module, imp);
        const targets = expMod ? matchImportTargetFiles(srcFile, expMod, depFiles, graph.files, scanRoots) : [];
        for (const tdf of targets) state.activateAllPublic(tdf, true);
      }
    }
  }
}

export function computeLiveSymbols(
  graph: GraphIR,
  contract: JsonObject,
  checkedLayers: ReadonlySet<string>,
  isTestOnly: (rel: string) => boolean,
): LiveSymbolSet {
  const hh = isPlainObject(contract.hygiene) ? contract.hygiene : {};
  const db = isPlainObject(contract.data_boundaries) ? contract.data_boundaries : undefined;
  const strictEntryDoors = hh.strict_entry_doors === true;
  const strictLibLayers = strictEntryDoors ? collectStrictLibraryLayers(hh, checkedLayers, db) : checkedLayers;
  const entryDoors = getEntryDoorGlobs(contract);
  const scanRoots = getScanRoots(contract);
  const mainGuardSpans = buildMainGuardSpans(graph);

  const classByFile = new Map<string, Map<string, TypeFact>>();
  const globalCppClasses = new Map<string, TypeFact>();
  const methodsByName = new Map<string, { readonly file: string; readonly scope: string }[]>();
  const allFiles = Object.keys(graph.files).sort(cmpStr);
  for (const rel of allFiles) {
    if (isTestOnly(rel)) continue;
    const info = ownGet(graph.files, rel)!;
    const cmap = new Map<string, TypeFact>();
    const isCppLang = info.language === "cpp" || info.language === "objcpp" || info.language === "metal";
    for (const t of info.types) {
      if ((t.kind === "class" || t.kind === "struct" || t.kind === "interface") && !t.local) {
        cmap.set(t.name, t);
        if (isCppLang && !globalCppClasses.has(t.name)) globalCppClasses.set(t.name, t);
      }
    }
    classByFile.set(rel, cmap);
    for (const fn of info.functions) {
      if (!fn.topLevel && fn.owner) pushMap(methodsByName, fn.name, { file: rel, scope: `${fn.owner}.${fn.name}` });
    }
  }

  const callEdgesByScope = new Map<string, CallEdge[]>();
  for (const ce of graph.callEdges) {
    if (isTestOnly(ce.fromFile) || isTestOnly(ce.toFile)) continue;
    const rawSc = ce.fromScope ?? (ce.fromFn || "<module>");
    const sc = !rawSc.includes(".<locals>.") && isLineInSpans(mainGuardSpans.get(ce.fromFile), ce.line) ? "__main__" : rawSc;
    pushMap(callEdgesByScope, `${ce.fromFile}\0${sc}`, ce);
  }

  const isDeadStarMain = (dst: string, name: string): boolean =>
    strictEntryDoors && name === "main" && isNonEntryLibraryFile(dst, graph, entryDoors, strictLibLayers);

  const liveScopes = new Set<string>();
  const liveMemberNames = new Set<string>();
  const queue: { readonly file: string; readonly scope: string }[] = [];

  const markScopeLive = (file: string, scope: string): void => {
    if (!Object.hasOwn(graph.files, file) || isTestOnly(file)) return;
    const key = `${file}\0${scope}`;
    if (!liveScopes.has(key)) { liveScopes.add(key); queue.push({ file, scope }); }
  };
  const markMemberLive = (memberName: string): void => {
    if (!memberName || liveMemberNames.has(memberName)) return;
    liveMemberNames.add(memberName);
    for (const item of methodsByName.get(memberName) ?? []) markScopeLive(item.file, item.scope);
  };
  const activateSymbol = (file: string, name: string): void => {
    if (!Object.hasOwn(graph.files, file) || isTestOnly(file) || !name) return;
    if (name.includes(".")) {
      const dot = name.indexOf(".");
      const clsNm = name.slice(0, dot), methNm = name.slice(dot + 1);
      markScopeLive(file, name); markScopeLive(file, `${clsNm}.__init__`); markScopeLive(file, `${clsNm}.constructor`);
      markMemberLive(methNm);
      return;
    }
    const localNm = resolveLocalExportTarget(graph, file, name);
    markScopeLive(file, localNm);
    if (localNm.includes("::")) {
      const leaf = localNm.slice(localNm.lastIndexOf("::") + 2);
      if (leaf) markScopeLive(file, leaf);
    }
    if (classByFile.get(file)?.has(localNm)) { markScopeLive(file, `${localNm}.__init__`); markScopeLive(file, `${localNm}.constructor`); }
  };
  const activateAllPublic = (file: string, starOnly = false): void => {
    const info = ownGet(graph.files, file);
    if (!info || isTestOnly(file)) return;
    for (const fn of info.functions) {
      if (fn.topLevel && fn.owner === null && fn.access === "public" && (!starOnly || isStarVisible(info, fn.name))) {
        if (!isDeadStarMain(file, fn.name)) markScopeLive(file, fn.name);
      }
    }
    for (const t of info.types) {
      if (t.kind === "class" && !t.local && t.access === "public" && (!starOnly || isStarVisible(info, t.name))) {
        markScopeLive(file, `${t.name}.__init__`);
        markScopeLive(file, `${t.name}.constructor`);
      }
    }
  };

  const state: ReachState = {
    graph, scanRoots, mainGuardSpans, classByFile, globalCppClasses, methodsByName, callEdgesByScope,
    liveScopes, liveMemberNames, queue,
    markScopeLive, markMemberLive, activateSymbol, activateAllPublic,
  };
  seedLiveScopes(state, contract, checkedLayers, strictEntryDoors, strictLibLayers, isTestOnly);
  propagateLiveScopes(state);
  const liveMainFiles = new Set<string>();
  for (const rel of allFiles) {
    if (!isTestOnly(rel) && liveScopes.has(`${rel}\0main`)) liveMainFiles.add(rel);
  }
  return { liveScopes, liveMemberNames, liveMainFiles };
}
