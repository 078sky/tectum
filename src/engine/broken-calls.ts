/** Static broken-call resolution: import target matching, conditional/rebind-aware re-export tracking, and call-site validation. */

import path from "node:path";

import { cmpStr } from "../core/graph.ts";
import { expectedImportModule, importBoundNames, lexicalScopeChain, type FnSigFact, type GraphIR } from "../core/ir.ts";

type BindEvent =
  | { readonly kind: "imp"; readonly line: number; readonly imp: GraphIR["files"][string]["imports"][number] }
  | { readonly kind: "fn"; readonly line: number; readonly name: string; readonly sig: FnSigFact }
  | { readonly kind: "type"; readonly line: number; readonly name: string }
  | { readonly kind: "unbind"; readonly line: number; readonly name: string };

export type ResolvedFnSig = FnSigFact & { readonly file: string; readonly name: string };

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function stripModuleExt(sub: string): string {
  if (sub.endsWith("/__init__.py")) return sub.slice(0, -12);
  if (sub.endsWith(".py")) return sub.slice(0, -3);
  const noExt = sub.replace(/\.[^.]+$/, "");
  return noExt.endsWith("/index") ? noExt.slice(0, -6) : noExt;
}

function fileMatchesModuleKey(df: string, rel: string, modKey: string, scanRoots: readonly string[]): boolean {
  const target = modKey.replaceAll(".", "/");
  const normDf = df.replaceAll("\\", "/");
  const bases = new Set<string>(["", "src", path.posix.dirname(rel.replaceAll("\\", "/"))]);
  for (const r of scanRoots) {
    const nr = r.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (!nr || nr === ".") continue;
    bases.add(nr);
    if (nr.includes("/")) bases.add(nr.slice(0, nr.lastIndexOf("/")));
  }
  for (const base of bases) {
    const sub = base === "" || base === "." ? normDf : normDf.startsWith(`${base}/`) ? normDf.slice(base.length + 1) : "";
    if (sub && sub !== "__init__.py" && stripModuleExt(sub) === target) return true;
  }
  return false;
}

export function matchImportTargetFiles(
  rel: string,
  modKey: string,
  cands: readonly string[],
  files: GraphIR["files"],
  scanRoots: readonly string[] = [],
): string[] {
  if (!modKey) return [];
  const exact = cands.filter((df) => ownGet(files, df)?.module === modKey);
  if (exact.length > 0) return exact;
  if (modKey.startsWith(".")) {
    const clean = modKey.replace(/\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/, "");
    const normBase = path.posix.normalize(path.posix.join(path.posix.dirname(rel), clean));
    const relHits = cands.filter((df) => {
      const noExt = df.replace(/\.[^.]+$/, "");
      return noExt === normBase || noExt === `${normBase}/index`;
    });
    if (relHits.length > 0) return relHits;
  }
  return cands.filter((df) => fileMatchesModuleKey(df, rel, modKey, scanRoots));
}

function matchNamespaceImpTargets(
  graph: GraphIR,
  srcFile: string,
  info: GraphIR["files"][string],
  depFiles: readonly string[],
  imp: GraphIR["files"][string]["imports"][number],
  modAlias: string,
  scanRoots: readonly string[],
  includeTypeOnly: boolean,
  out: Set<string>,
): void {
  const defIdx = imp.names.indexOf("default");
  const bindsMod =
    (imp.names.includes("*") && imp.asname === modAlias) ||
    (defIdx >= 0 && (imp.asname === modAlias || imp.aliases[defIdx] === modAlias)) ||
    (imp.names.length === 0 && (imp.asname || imp.module) === modAlias);
  if (bindsMod) {
    const expMod = expectedImportModule(srcFile, info.module, imp);
    const targets = expMod ? matchImportTargetFiles(srcFile, expMod, depFiles, graph.files, scanRoots) : (includeTypeOnly ? depFiles : []);
    for (const tdf of targets) out.add(tdf);
    return;
  }
  const subIdx = imp.names.findIndex((orig, i) => orig !== "*" && orig !== "default" && (imp.aliases[i] ?? orig) === modAlias);
  if (subIdx >= 0) {
    const expMod = expectedImportModule(srcFile, info.module, imp);
    const subMod = expMod ? `${expMod}.${imp.names[subIdx]!}` : imp.names[subIdx]!;
    for (const tdf of matchImportTargetFiles(srcFile, subMod, depFiles, graph.files, scanRoots)) out.add(tdf);
  }
}

export function resolveNamespaceImportTargets(
  graph: GraphIR,
  srcFile: string,
  modAlias: string,
  scanRoots: readonly string[],
  includeTypeOnly: boolean,
  activeScope?: string,
): string[] {
  const info = ownGet(graph.files, srcFile);
  if (!info || !modAlias) return [];
  const depFiles = ownGet(graph.uses, srcFile) ?? [];
  const aliasRoot = modAlias.split(".")[0]!;
  for (const sc of lexicalScopeChain(activeScope)) {
    const scopedOut = new Set<string>();
    let bound = false;
    for (const imp of info.imports) {
      if (!imp.local || imp.scope !== sc || (!includeTypeOnly && imp.typeOnly)) continue;
      const bns = importBoundNames(srcFile, info.module, imp);
      if (bns.includes(modAlias) || bns.includes(aliasRoot)) bound = true;
      matchNamespaceImpTargets(graph, srcFile, info, depFiles, imp, modAlias, scanRoots, includeTypeOnly, scopedOut);
    }
    if (scopedOut.size > 0 || bound) return [...scopedOut];
  }
  const topOut = new Set<string>();
  for (const imp of info.imports) {
    if (imp.local || (!includeTypeOnly && imp.typeOnly)) continue;
    matchNamespaceImpTargets(graph, srcFile, info, depFiles, imp, modAlias, scanRoots, includeTypeOnly, topOut);
  }
  return [...topOut];
}

function mergeConditionalSig(prev: ResolvedFnSig, next: ResolvedFnSig): ResolvedFnSig {
  const kwNames = [...new Set([...prev.kwNames, ...next.kwNames])];
  const prevB = prev.boolDefaultFalseParams ?? [];
  const nextB = next.boolDefaultFalseParams ?? [];
  const nextKeys = new Set(nextB.map((p) => `${p.name}\0${String(p.posIndex)}\0${String(p.optObjIndex ?? "")}`));
  const mergedB = prevB.filter((p) => nextKeys.has(`${p.name}\0${String(p.posIndex)}\0${String(p.optObjIndex ?? "")}`));
  return {
    line: next.line,
    file: next.file,
    name: next.name,
    kwNames,
    hasVarKw: prev.hasVarKw || next.hasVarKw,
    fixedReturnTupleLen: prev.fixedReturnTupleLen === next.fixedReturnTupleLen ? prev.fixedReturnTupleLen : null,
    ...(mergedB.length > 0 ? { boolDefaultFalseParams: mergedB } : {}),
  };
}

function setBoundSig(sigs: Map<string, ResolvedFnSig>, name: string, sig: ResolvedFnSig, conditional: boolean): void {
  const prev = conditional ? sigs.get(name) : undefined;
  sigs.set(name, prev ? mergeConditionalSig(prev, sig) : sig);
}

function setBoundModFile(modFiles: Map<string, string>, name: string, file: string, conditional: boolean): void {
  const prev = conditional ? modFiles.get(name) : undefined;
  if (prev && prev !== file) modFiles.delete(name);
  else modFiles.set(name, file);
}

function isStarVisible(info: GraphIR["files"][string], name: string): boolean {
  if (info.explicitAll !== undefined) return info.explicitAll.includes(name);
  return !name.startsWith("_");
}

export function resolveReexportedFnSig(
  graph: GraphIR,
  df: string,
  nm: string,
  scanRoots: readonly string[],
  depth = 0,
  seen = new Set<string>(),
): ResolvedFnSig | null {
  const key = `${df}::${nm}`;
  if (depth > 3 || seen.has(key)) return null;
  const info = ownGet(graph.files, df);
  if (!info) return null;
  seen.add(key);
  try {
    type ReexportEvent =
      | { readonly line: number; readonly order: number; readonly kind: "imp"; readonly imp: GraphIR["files"][string]["imports"][number] }
      | { readonly line: number; readonly order: number; readonly kind: "fn"; readonly sig: ResolvedFnSig }
      | { readonly line: number; readonly order: number; readonly kind: "unbind" };

    const events: ReexportEvent[] = [];
    const aliasedNm = info.localExportAliases && Object.hasOwn(info.localExportAliases, nm) ? info.localExportAliases[nm]! : nm;
    const lookupNm = aliasedNm === "default" && info.defaultExportFn ? info.defaultExportFn : aliasedNm;
    const ownFn = ownGet(info.fnSigs, lookupNm);
    if (ownFn) {
      if (ownFn.reboundLine === undefined || ownFn.reboundLine > ownFn.line) {
        events.push({ line: ownFn.line, order: 1, kind: "fn", sig: { ...ownFn, file: df, name: lookupNm } });
      }
      if (ownFn.reboundLine !== undefined) {
        events.push({ line: ownFn.reboundLine, order: 2, kind: "unbind" });
      }
    }
    for (const fn of info.functions) {
      if (fn.topLevel && fn.name === nm && !Object.hasOwn(info.fnSigs, nm)) {
        events.push({ line: fn.line, order: 2, kind: "unbind" });
      }
    }
    for (const t of info.types) {
      if (t.topLevel && (t.simpleName === nm || t.name === nm)) events.push({ line: t.line, order: 2, kind: "unbind" });
    }
    for (const c of info.publicConstants) {
      if (c.name === nm) events.push({ line: c.line, order: 2, kind: "unbind" });
    }
    for (const imp of info.imports) {
      if (imp.typeOnly || imp.local || imp.names.length === 0) continue;
      if (imp.names.includes("*") || imp.names.some((orig, i) => (imp.aliases[i] ?? orig) === nm)) {
        events.push({ line: imp.line, order: 0, kind: "imp", imp });
      }
    }
    events.sort((a, b) => a.line - b.line || a.order - b.order);

    const depFiles = ownGet(graph.uses, df) ?? [];
    let bestSig: ResolvedFnSig | null = null;
    let dynamicBound = false;

    for (const ev of events) {
      if (ev.kind === "fn") {
        bestSig = ev.sig;
        dynamicBound = false;
        continue;
      }
      if (ev.kind === "unbind") {
        bestSig = null;
        dynamicBound = true;
        continue;
      }
      const imp = ev.imp;
      const isCond = Boolean(imp.conditional);
      const isStar = imp.names.includes("*");
      const idx = isStar ? -1 : imp.names.findIndex((orig, i) => (imp.aliases[i] ?? orig) === nm);
      const origNm = isStar ? nm : imp.names[idx]!;
      const expMod = expectedImportModule(df, info.module, imp);
      const targets = expMod ? matchImportTargetFiles(df, expMod, depFiles, graph.files, scanRoots) : (isStar ? [] : depFiles);
      let hit: ResolvedFnSig | null = null;
      for (const tdf of targets) {
        const tInfo = ownGet(graph.files, tdf);
        if (isStar && (!tInfo || !isStarVisible(tInfo, origNm))) continue;
        const resolved = resolveReexportedFnSig(graph, tdf, origNm, scanRoots, depth + 1, seen);
        if (resolved) { hit = resolved; break; }
      }
      if (hit) {
        if (isCond) {
          if (!dynamicBound) bestSig = bestSig ? mergeConditionalSig(bestSig, hit) : hit;
        } else {
          bestSig = hit;
          dynamicBound = false;
        }
      } else if (!isStar) {
        bestSig = null;
        dynamicBound = true;
      }
    }
    return bestSig;
  } finally {
    seen.delete(key);
  }
}

function collectStarExportedFns(
  graph: GraphIR,
  targetRel: string,
  scanRoots: readonly string[],
  depth = 0,
  seen: Set<string> = new Set(),
): Map<string, ResolvedFnSig> {
  const out = new Map<string, ResolvedFnSig>();
  if (depth > 6 || seen.has(targetRel)) return out;
  seen.add(targetRel);
  const targetInfo = ownGet(graph.files, targetRel);
  if (!targetInfo) return out;
  const depFiles = ownGet(graph.uses, targetRel) ?? [];
  const evs: (
    | readonly [number, "imp", GraphIR["files"][string]["imports"][number]]
    | readonly [number, "fn", string, FnSigFact]
    | readonly [number, "del", string]
  )[] = [];
  for (const subImp of targetInfo.imports) {
    if (!subImp.typeOnly && !subImp.local && subImp.names.length > 0) evs.push([subImp.line, "imp", subImp]);
  }
  for (const [fnNm, fnSig] of Object.entries(targetInfo.fnSigs)) {
    if (fnSig.reboundLine === undefined) evs.push([fnSig.line, "fn", fnNm, fnSig]);
    else evs.push([fnSig.reboundLine, "del", fnNm]);
  }
  if (targetInfo.localExportAliases) {
    for (const [aliasNm, localNm] of Object.entries(targetInfo.localExportAliases)) {
      const fnSig = ownGet(targetInfo.fnSigs, localNm);
      if (fnSig && fnSig.reboundLine === undefined) {
        out.set(aliasNm, { ...fnSig, file: targetRel, name: localNm });
      }
    }
  }
  for (const fn of targetInfo.functions) {
    if (fn.topLevel && !Object.hasOwn(targetInfo.fnSigs, fn.name)) evs.push([fn.line, "del", fn.name]);
  }
  for (const t of targetInfo.types) if (t.topLevel) evs.push([t.line, "del", t.simpleName]);
  for (const c of targetInfo.publicConstants) evs.push([c.line, "del", c.name]);
  evs.sort((a, b) => a[0] - b[0]);
  for (const ev of evs) {
    if (ev[1] === "fn") { out.set(ev[2], { ...ev[3], file: targetRel, name: ev[2] }); continue; }
    if (ev[1] === "del") { out.delete(ev[2]); continue; }
    const subImp = ev[2];
    const isCond = Boolean(subImp.conditional);
    if (subImp.names.includes("*")) {
      const expMod = expectedImportModule(targetRel, targetInfo.module, subImp);
      const modHits = expMod ? matchImportTargetFiles(targetRel, expMod, depFiles, graph.files, scanRoots) : [];
      if (modHits.length === 1) {
        for (const [k, v] of collectStarExportedFns(graph, modHits[0]!, scanRoots, depth + 1, seen)) {
          setBoundSig(out, k, v, isCond);
        }
      }
      continue;
    }
    subImp.names.forEach((snm, sidx) => {
      const sal = subImp.aliases[sidx] ?? snm;
      if (!sal) return;
      const resolved = resolveReexportedFnSig(graph, targetRel, sal, scanRoots);
      if (resolved) setBoundSig(out, sal, resolved, isCond);
      else out.delete(sal);
    });
  }
  for (const k of [...out.keys()]) {
    if (!isStarVisible(targetInfo, k)) out.delete(k);
  }
  return out;
}

function sameDirModuleFiles(rel: string, nm: string, depFiles: readonly string[]): string[] {
  const relDir = path.posix.dirname(rel);
  const pkgInit = relDir === "." ? `${nm}/__init__.py` : `${relDir}/${nm}/__init__.py`;
  return depFiles.filter((df) => df === pkgInit || (path.posix.dirname(df) === relDir && path.posix.basename(df, path.posix.extname(df)) === nm));
}

function applyBrokenCallBindEvent(
  graph: GraphIR,
  rel: string,
  info: GraphIR["files"][string],
  depFiles: readonly string[],
  scanRoots: readonly string[],
  ev: BindEvent,
  sigs: Map<string, ResolvedFnSig>,
  modFiles: Map<string, string>,
): void {
  const files = graph.files;
  if (ev.kind === "fn") { sigs.set(ev.name, { ...ev.sig, file: rel, name: ev.name }); return; }
  if (ev.kind === "type" || ev.kind === "unbind") { sigs.delete(ev.name); return; }
  const imp = ev.imp;
  const isCond = Boolean(imp.conditional);
  const expMod = expectedImportModule(rel, info.module, imp);
  if (imp.names.length === 0) {
    const asname = imp.asname || (expMod.includes(".") ? expMod.split(".")[0]! : expMod);
    if (asname && !isCond) sigs.delete(asname);
    if (asname && expMod) {
      const cands = matchImportTargetFiles(rel, expMod, depFiles, files, scanRoots);
      if (cands.length === 1) {
        const key = expMod.includes(".") && asname === expMod.split(".")[0] ? expMod : asname;
        setBoundModFile(modFiles, key, cands[0]!, isCond);
      } else if (!isCond) {
        modFiles.delete(asname);
        if (expMod.includes(".")) modFiles.delete(expMod);
      }
    }
    return;
  }
  const modHits = expMod ? matchImportTargetFiles(rel, expMod, depFiles, files, scanRoots) : [];
  if (imp.names.includes("*")) {
    if (modHits.length === 1) {
      if (imp.asname) {
        setBoundModFile(modFiles, imp.asname, modHits[0]!, isCond);
      } else {
        for (const [fnNm, fnSig] of collectStarExportedFns(graph, modHits[0]!, scanRoots)) {
          setBoundSig(sigs, fnNm, fnSig, isCond);
        }
      }
    }
    return;
  }
  imp.names.forEach((nm, idx) => {
    const al = imp.aliases[idx] ?? nm;
    const candFiles = modHits.length > 0
      ? modHits
      : (!expMod || !rel.endsWith(".py")
        ? depFiles.filter((df) => (ownGet(graph.symbolUsedBy, `${df}::${nm}`) ?? []).includes(rel))
        : []);
    const matches: ResolvedFnSig[] = [];
    for (const df of candFiles) {
      const resolved = resolveReexportedFnSig(graph, df, nm, scanRoots);
      if (resolved) matches.push(resolved);
    }
    if (matches.length === 1) setBoundSig(sigs, al, matches[0]!, isCond);
    else sigs.delete(al);

    const subMod = expMod ? `${expMod}.${nm}` : nm;
    let subCands = matchImportTargetFiles(rel, subMod, depFiles, files, scanRoots);
    if (subCands.length === 0 && !expMod) {
      subCands = sameDirModuleFiles(rel, nm, depFiles);
    }
    if (subCands.length === 1) setBoundModFile(modFiles, al, subCands[0]!, isCond);
    else if (!isCond) modFiles.delete(al);
  });
}

interface ResolvedCallBinding {
  readonly callSite: GraphIR["files"][string]["callSites"][number];
  readonly sig: ResolvedFnSig;
}

export interface FileCallResolution {
  readonly fullSigs: ReadonlyMap<string, ResolvedFnSig>;
  readonly fullModFiles: ReadonlyMap<string, string>;
  readonly resolvedCalls: readonly ResolvedCallBinding[];
}

function resolveWithScopedInlineImports(
  graph: GraphIR,
  rel: string,
  info: GraphIR["files"][string],
  depFiles: readonly string[],
  scanRoots: readonly string[],
  fullSigs: ReadonlyMap<string, ResolvedFnSig>,
  fullModFiles: ReadonlyMap<string, string>,
  localImpsByScope: ReadonlyMap<string, readonly GraphIR["files"][string]["imports"][number][]>,
  scopeChain: readonly string[],
  cs: GraphIR["files"][string]["callSites"][number],
): { readonly sigs: ReadonlyMap<string, ResolvedFnSig>; readonly modFiles: ReadonlyMap<string, string> } {
  const scopedSigs = new Map(fullSigs);
  const scopedModFiles = new Map(fullModFiles);
  for (let idx = scopeChain.length - 1; idx >= 0; idx -= 1) {
    const localImps = localImpsByScope.get(scopeChain[idx]!);
    if (!localImps || localImps.length === 0) continue;
    if (idx > 0) {
      for (const imp of localImps) applyBrokenCallBindEvent(graph, rel, info, depFiles, scanRoots, { kind: "imp", line: imp.line, imp }, scopedSigs, scopedModFiles);
      continue;
    }
    const preBound = new Set<string>();
    const postImps: GraphIR["files"][string]["imports"][number][] = [];
    for (const imp of localImps) {
      if (imp.line > cs.line) { postImps.push(imp); continue; }
      applyBrokenCallBindEvent(graph, rel, info, depFiles, scanRoots, { kind: "imp", line: imp.line, imp }, scopedSigs, scopedModFiles);
      for (const bn of importBoundNames(rel, info.module, imp)) preBound.add(bn);
    }
    const key = cs.module || cs.name;
    if (!preBound.has(key) && !(cs.module && preBound.has(cs.module.split(".")[0]!))) {
      for (const imp of postImps) applyBrokenCallBindEvent(graph, rel, info, depFiles, scanRoots, { kind: "imp", line: imp.line, imp }, scopedSigs, scopedModFiles);
    }
  }
  return { sigs: scopedSigs, modFiles: scopedModFiles };
}

export function resolveFileCallSites(graph: GraphIR, rel: string, scanRoots: readonly string[] = []): FileCallResolution {
  const info = ownGet(graph.files, rel);
  if (!info) return { fullSigs: new Map(), fullModFiles: new Map(), resolvedCalls: [] };
  const depFiles = ownGet(graph.uses, rel) ?? [];
  const localTypeLine = new Map<string, number>();
  for (const t of info.types) if (t.topLevel) localTypeLine.set(t.simpleName, Math.max(localTypeLine.get(t.simpleName) ?? 0, t.line));
  const inlineScopeByKey = new Map<string, string>();
  for (const ii of info.inlineImports) inlineScopeByKey.set(`${ii.line}:${ii.module}`, ii.function);
  const events: BindEvent[] = [];
  const localImpsByScope = new Map<string, GraphIR["files"][string]["imports"][number][]>();
  for (const imp of info.imports) {
    if (imp.typeOnly) continue;
    const inlineKey = `${imp.line}:${imp.module}`;
    if (imp.local || inlineScopeByKey.has(inlineKey)) {
      const sc = imp.scope ?? inlineScopeByKey.get(inlineKey);
      if (sc) {
        const list = localImpsByScope.get(sc);
        if (list) list.push(imp);
        else localImpsByScope.set(sc, [imp]);
      }
      continue;
    }
    events.push({ kind: "imp", line: imp.line, imp });
  }
  for (const list of localImpsByScope.values()) list.sort((a, b) => a.line - b.line);
  for (const [nm, s] of Object.entries(info.fnSigs)) {
    if (s.reboundLine === undefined || s.reboundLine > s.line) events.push({ kind: "fn", line: s.line, name: nm, sig: s });
    if (s.reboundLine !== undefined) events.push({ kind: "unbind", line: s.reboundLine, name: nm });
  }
  for (const fn of info.functions) if (fn.topLevel && !Object.hasOwn(info.fnSigs, fn.name)) events.push({ kind: "unbind", line: fn.line, name: fn.name });
  for (const [tnm, tln] of localTypeLine) events.push({ kind: "type", line: tln, name: tnm });
  events.sort((a, b) => a.line - b.line || (a.kind === "unbind" ? 1 : 0) - (b.kind === "unbind" ? 1 : 0));

  const fullSigs = new Map<string, ResolvedFnSig>();
  const fullModFiles = new Map<string, string>();
  for (const ev of events) applyBrokenCallBindEvent(graph, rel, info, depFiles, scanRoots, ev, fullSigs, fullModFiles);
  if (info.callSites.length === 0) return { fullSigs, fullModFiles, resolvedCalls: [] };

  const topSigs = new Map<string, ResolvedFnSig>();
  const topModFiles = new Map<string, string>();
  let evIdx = 0;
  const resolvedCalls: ResolvedCallBinding[] = [];
  for (const cs of [...info.callSites].sort((a, b) => a.line - b.line)) {
    while (evIdx < events.length && (events[evIdx]!.line < cs.line || (events[evIdx]!.line === cs.line && events[evIdx]!.kind !== "unbind"))) {
      applyBrokenCallBindEvent(graph, rel, info, depFiles, scanRoots, events[evIdx]!, topSigs, topModFiles);
      evIdx += 1;
    }
    const scopeChain = cs.inFn ? lexicalScopeChain(cs.scope) : [];
    const scoped = scopeChain.some((sc) => localImpsByScope.has(sc))
      ? resolveWithScopedInlineImports(graph, rel, info, depFiles, scanRoots, fullSigs, fullModFiles, localImpsByScope, scopeChain, cs)
      : null;
    const activeSigs: ReadonlyMap<string, ResolvedFnSig> = scoped ? scoped.sigs : cs.inFn ? fullSigs : topSigs;
    const activeModFiles: ReadonlyMap<string, string> = scoped ? scoped.modFiles : cs.inFn ? fullModFiles : topModFiles;
    const directFile = cs.module && !activeModFiles.has(cs.module) && Object.hasOwn(graph.files, cs.module) ? cs.module : undefined;
    const directSig = directFile ? ownGet(ownGet(graph.files, directFile)!.fnSigs, cs.name) : undefined;
    const sig = cs.module
      ? (activeModFiles.get(cs.module)
          ? (resolveReexportedFnSig(graph, activeModFiles.get(cs.module)!, cs.name, scanRoots) ?? undefined)
          : directSig
            ? { ...directSig, file: directFile!, name: cs.name }
            : undefined)
      : activeSigs.get(cs.name);
    if (sig) resolvedCalls.push({ callSite: cs, sig });
  }
  return { fullSigs, fullModFiles, resolvedCalls };
}

export function checkBrokenCalls(graph: GraphIR, addV: (rule: string, detail: string) => void, scanRoots: readonly string[] = []): void {
  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    if (ownGet(graph.files, rel)!.callSites.length === 0) continue;
    for (const { callSite: cs, sig } of resolveFileCallSites(graph, rel, scanRoots).resolvedCalls) {
      const callLbl = cs.module ? `${cs.module}.${cs.name}` : cs.name;
      if (!sig.hasVarKw && cs.kwArgs.length > 0) {
        const allowed = new Set(sig.kwNames);
        const bad = cs.kwArgs.filter((k) => !allowed.has(k));
        if (bad.length > 0) {
          addV("broken_call", `${rel}:${cs.line} call '${callLbl}(...)' passes unknown keyword argument(s) ${JSON.stringify(bad)} (target ${sig.file}:${sig.line} accepts ${JSON.stringify(sig.kwNames.slice(0, 8))}) | FIX: Update call site to match '${callLbl}' signature.`);
        }
      }
      if (cs.unpackLen !== null && sig.fixedReturnTupleLen !== null && cs.unpackLen !== sig.fixedReturnTupleLen) {
        addV("broken_call", `${rel}:${cs.line} unpacks ${cs.unpackLen} values from '${callLbl}(...)', which always returns a ${sig.fixedReturnTupleLen}-tuple (${sig.file}:${sig.line}) | FIX: Fix tuple unpacking to match return arity.`);
      }
    }
  }
}
