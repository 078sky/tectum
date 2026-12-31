/** Structural wiring gates: symbol-level unused public exports and dead default-false boolean flags. */

import { DEFAULT_SCAN_ROOTS, isPlainObject, knownLayerIds } from "../core/contract.ts";
import { isTestFilePath, matchGlob } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import { expectedImportModule, type CallSiteFact, type GraphIR, type JsonObject } from "../core/ir.ts";
import { matchImportTargetFiles, resolveFileCallSites, resolveReexportedFnSig, type FileCallResolution } from "./broken-calls.ts";
import {
  buildMainFnSpans,
  buildMainGuardSpans,
  buildPublicApiAllowedPredicate,
  collectStrictLibraryLayers,
  getEntryDoorGlobs,
  isBarrelFile,
  isExcludedMainLine,
  isLineInSpans,
  isNonEntryLibraryFile,
  isSkippedExportFile,
} from "./gateway-checks.ts";

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function getScanRoots(contract: JsonObject): string[] {
  return Array.isArray(contract.scan_roots)
    ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [...DEFAULT_SCAN_ROOTS];
}

function resolveExportedLocalName(graph: GraphIR, dst: string, sym: string): string {
  const info = ownGet(graph.files, dst);
  if (!info) return sym;
  const aliased = info.localExportAliases && Object.hasOwn(info.localExportAliases, sym) ? info.localExportAliases[sym]! : sym;
  return aliased === "default" && info.defaultExportFn ? info.defaultExportFn : aliased;
}

function hasRuntimeValueSymbolUsage(
  graph: GraphIR,
  src: string,
  dst: string,
  sym: string,
  scanRoots: readonly string[],
  opts?: { readonly isExcludedLine?: (line: number) => boolean; readonly includeMainRefs?: boolean },
): boolean {
  const info = ownGet(graph.files, src);
  if (!info) return false;
  const depFiles = ownGet(graph.uses, src) ?? [];
  const isExcluded = opts?.isExcludedLine;
  const includeMainRefs = opts?.includeMainRefs !== false;
  const impTargetsDst = (imp: GraphIR["files"][string]["imports"][number], checkSym?: string): boolean => {
    const expMod = expectedImportModule(src, info.module, imp);
    const targets = expMod ? matchImportTargetFiles(src, expMod, depFiles, graph.files, scanRoots) : [];
    if (targets.includes(dst)) return true;
    for (const tdf of targets) {
      if (!isBarrelFile(tdf)) continue;
      if (checkSym) {
        if (resolveReexportedFnSig(graph, tdf, checkSym, scanRoots)?.file === dst) return true;
      } else if ((ownGet(graph.uses, tdf) ?? []).includes(dst)) {
        return true;
      }
    }
    return targets.length === 0 && !src.endsWith(".py") && depFiles.some((df) => df === dst || isBarrelFile(df));
  };
  const hasNsMemberRef = (modKey: string): boolean => {
    const prefix = `${modKey}.${sym}`;
    if (info.nonCallFnRefs?.includes(prefix)) return true;
    if (includeMainRefs && info.mainNonCallFnRefs?.includes(prefix)) return true;
    return info.callSites.some((cs) => cs.module === modKey && cs.name === sym && !isExcluded?.(cs.line));
  };
  for (const imp of info.imports) {
    if (imp.typeOnly || isExcluded?.(imp.line)) continue;
    if (imp.names.includes(sym) && impTargetsDst(imp, sym)) return true;
    if (imp.names.includes("*") && imp.asname && impTargetsDst(imp, sym) && hasNsMemberRef(imp.asname)) return true;
    if (imp.names.length === 0 && impTargetsDst(imp, sym) && hasNsMemberRef(imp.asname || imp.module)) return true;
  }
  return false;
}

function collectBarrelAndTestMentions(
  graph: GraphIR,
  scanRoots: readonly string[],
  isTestOnly: (rel: string) => boolean,
): { readonly barrelsByFn: Map<string, Set<string>>; readonly testsByFn: Map<string, Set<string>> } {
  const barrelsByFn = new Map<string, Set<string>>();
  const testsByFn = new Map<string, Set<string>>();
  const addTo = (m: Map<string, Set<string>>, fk: string, src: string): void => {
    let s = m.get(fk);
    if (!s) { s = new Set(); m.set(fk, s); }
    s.add(src);
  };
  for (const ce of graph.callEdges) {
    if (isTestOnly(ce.fromFile)) addTo(testsByFn, `${ce.toFile}\0${ce.toFn}`, ce.fromFile);
  }
  for (const [symKey, importers] of Object.entries(graph.symbolUsedBy)) {
    const sep = symKey.indexOf("::");
    if (sep <= 0) continue;
    const dst = symKey.slice(0, sep);
    const sym = symKey.slice(sep + 2);
    const fk = `${dst}\0${resolveExportedLocalName(graph, dst, sym)}`;
    for (const src of importers) {
      if (isTestOnly(src)) addTo(testsByFn, fk, src);
      else if (isBarrelFile(src) && hasRuntimeValueSymbolUsage(graph, src, dst, sym, scanRoots)) addTo(barrelsByFn, fk, src);
    }
  }
  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    if (!isBarrelFile(rel) || isTestOnly(rel)) continue;
    const info = ownGet(graph.files, rel)!;
    const depFiles = ownGet(graph.uses, rel) ?? [];
    for (const imp of info.imports) {
      if (imp.typeOnly || imp.local || imp.names.length === 0) continue;
      const expMod = expectedImportModule(rel, info.module, imp);
      const targets = expMod ? matchImportTargetFiles(rel, expMod, depFiles, graph.files, scanRoots) : [];
      for (const tdf of targets) {
        if (imp.names.includes("*")) {
          for (const fn of ownGet(graph.files, tdf)?.functions ?? []) {
            if (fn.topLevel && fn.owner === null && fn.access === "public") addTo(barrelsByFn, `${tdf}\0${fn.name}`, rel);
          }
        } else {
          for (const orig of imp.names) {
            const resolved = resolveReexportedFnSig(graph, tdf, orig, scanRoots);
            if (resolved) addTo(barrelsByFn, `${resolved.file}\0${resolved.name}`, rel);
          }
        }
      }
    }
  }
  return { barrelsByFn, testsByFn };
}

function recordNonCallRefTargets(
  graph: GraphIR,
  src: string,
  res: FileCallResolution,
  scanRoots: readonly string[],
  out: Set<string>,
  includeSameFile: boolean,
  includeMainRefs = true,
): void {
  const info = ownGet(graph.files, src);
  if (!info) return;
  const refLists = includeMainRefs
    ? [info.nonCallFnRefs, info.mainNonCallFnRefs]
    : [info.nonCallFnRefs];
  for (const refs of refLists) {
    if (!refs) continue;
    for (const ref of refs) {
      const dot = ref.lastIndexOf(".");
      if (dot > 0) {
        const modPart = ref.slice(0, dot);
        const symNm = ref.slice(dot + 1);
        const mf = res.fullModFiles.get(modPart);
        if (mf) {
          const sig = resolveReexportedFnSig(graph, mf, symNm, scanRoots);
          if (sig && (includeSameFile || sig.file !== src)) out.add(`${sig.file}\0${sig.name}`);
        }
      } else {
        const sig = res.fullSigs.get(ref);
        if (sig && (includeSameFile || sig.file !== src)) out.add(`${sig.file}\0${sig.name}`);
      }
    }
  }
}

export function computeLiveMainFiles(
  graph: GraphIR,
  contract: JsonObject,
  isTestOnlyFile?: (rel: string) => boolean,
): Set<string> {
  const hh = isPlainObject(contract.hygiene) ? contract.hygiene : {};
  const strictLibLayers = collectStrictLibraryLayers(hh, new Set());
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const scanRoots = getScanRoots(contract);
  const entryDoors = getEntryDoorGlobs(contract);
  const mainSpans = buildMainGuardSpans(graph);
  const mainFnSpans = buildMainFnSpans(graph);
  const allFiles = Object.keys(graph.files).sort(cmpStr);

  const liveMainFiles = new Set<string>();
  for (const rel of allFiles) {
    if (!isTestOnly(rel) && !isNonEntryLibraryFile(rel, graph, entryDoors, strictLibLayers)) liveMainFiles.add(rel);
  }
  const refEdges: { readonly src: string; readonly dst: string; readonly inSrcMain: boolean }[] = [];
  const isGuardLine = (rel: string, line: number): boolean =>
    isNonEntryLibraryFile(rel, graph, entryDoors, strictLibLayers) && isLineInSpans(mainSpans.get(rel), line);

  for (const ce of graph.callEdges) {
    if (isTestOnly(ce.fromFile) || ce.fromFile === ce.toFile || ce.toFn !== "main" || isGuardLine(ce.fromFile, ce.line)) continue;
    refEdges.push({ src: ce.fromFile, dst: ce.toFile, inSrcMain: isLineInSpans(mainFnSpans.get(ce.fromFile), ce.line) });
  }
  for (const src of allFiles) {
    if (isTestOnly(src) || isBarrelFile(src)) continue;
    const res = resolveFileCallSites(graph, src, scanRoots);
    for (const { callSite: cs, sig } of res.resolvedCalls) {
      if (sig.file === src || sig.name !== "main" || isGuardLine(src, cs.line)) continue;
      refEdges.push({ src, dst: sig.file, inSrcMain: isLineInSpans(mainFnSpans.get(src), cs.line) });
    }
    const nonMainRefs = new Set<string>();
    recordNonCallRefTargets(graph, src, res, scanRoots, nonMainRefs, false, false);
    for (const fk of nonMainRefs) {
      const sep = fk.indexOf("\0");
      if (sep > 0 && fk.slice(sep + 1) === "main") refEdges.push({ src, dst: fk.slice(0, sep), inSrcMain: false });
    }
    const allRefs = new Set<string>();
    recordNonCallRefTargets(graph, src, res, scanRoots, allRefs, false, true);
    for (const fk of allRefs) {
      if (nonMainRefs.has(fk)) continue;
      const sep = fk.indexOf("\0");
      if (sep > 0 && fk.slice(sep + 1) === "main") refEdges.push({ src, dst: fk.slice(0, sep), inSrcMain: true });
    }
    const info = ownGet(graph.files, src)!;
    const depFiles = ownGet(graph.uses, src) ?? [];
    for (const imp of info.imports) {
      if (!imp.local || imp.typeOnly || imp.names.length === 0 || imp.names.includes("*") || isGuardLine(src, imp.line)) continue;
      const expMod = expectedImportModule(src, info.module, imp);
      const targets = expMod ? matchImportTargetFiles(src, expMod, depFiles, graph.files, scanRoots) : [];
      const inSrcMain = isLineInSpans(mainFnSpans.get(src), imp.line);
      for (const orig of imp.names) {
        for (const tdf of targets) {
          if (isTestOnly(tdf)) continue;
          const resolved = resolveReexportedFnSig(graph, tdf, orig, scanRoots);
          if (resolved && resolved.file !== src && resolved.name === "main" && !isTestOnly(resolved.file)) {
            refEdges.push({ src, dst: resolved.file, inSrcMain });
            break;
          }
        }
      }
    }
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of refEdges) {
      if (!liveMainFiles.has(e.dst) && (!e.inSrcMain || liveMainFiles.has(e.src))) {
        liveMainFiles.add(e.dst);
        changed = true;
      }
    }
  }
  return liveMainFiles;
}

export function checkUnusedExports(
  graph: GraphIR,
  contract: JsonObject,
  exUnused: ReadonlyMap<string, number>,
  exUnusedUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
  liveMainFilesOpt?: ReadonlySet<string>,
): void {
  const hh = contract.hygiene;
  if (!isPlainObject(hh) || !("forbid_unused_exports_layers" in hh)) return;
  const knownLayers = knownLayerIds(contract);
  const rawLayers = hh.forbid_unused_exports_layers;
  if (!Array.isArray(rawLayers) || rawLayers.some((x) => typeof x !== "string" || !knownLayers.has(x))) {
    addV("hygiene", "hygiene.forbid_unused_exports_layers must be a list of known layer IDs (fail-closed)");
    return;
  }
  if (rawLayers.length === 0) return;

  const checkedLayers = new Set<string>(rawLayers as string[]);
  const strictEntryDoors = hh.strict_entry_doors === true;
  const strictLibLayers = strictEntryDoors ? collectStrictLibraryLayers(hh, checkedLayers) : checkedLayers;
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const scanRoots = getScanRoots(contract);
  const entryDoors = getEntryDoorGlobs(contract);
  const isPublicApiAllowed = buildPublicApiAllowedPredicate(contract);
  const mainSpans = buildMainGuardSpans(graph);
  const mainFnSpans = strictEntryDoors ? buildMainFnSpans(graph) : new Map<string, readonly { readonly start: number; readonly end: number }[]>();
  const liveMainFiles = strictEntryDoors ? (liveMainFilesOpt ?? computeLiveMainFiles(graph, contract, isTestOnlyFile)) : undefined;
  const ignoreMainFnIn = (rel: string): boolean =>
    strictEntryDoors && isNonEntryLibraryFile(rel, graph, entryDoors, strictLibLayers) && !liveMainFiles?.has(rel);
  const isExcludedLine = (rel: string, line: number): boolean =>
    isExcludedMainLine(rel, line, graph, mainSpans, mainFnSpans, entryDoors, strictLibLayers, strictEntryDoors, liveMainFiles);
  const isDeadMainTarget = (dst: string, name: string): boolean =>
    strictEntryDoors && name === "main" && isNonEntryLibraryFile(dst, graph, entryDoors, strictLibLayers) && !liveMainFiles?.has(dst);
  const allFiles = Object.keys(graph.files).sort(cmpStr);

  const doorFnKeys = new Set<string>();
  const nonMainDoorFiles = new Set<string>();
  if (!strictEntryDoors) {
    for (const d of graph.doors) {
      if (d.kind === "entrypoint" && d.symbol === "__main__") continue;
      nonMainDoorFiles.add(d.file);
      if (d.symbol) doorFnKeys.add(`${d.file}\0${d.symbol}`);
    }
  }

  const usedProd = new Set<string>();
  for (const rel of allFiles) {
    if (isTestOnly(rel)) continue;
    const info = ownGet(graph.files, rel)!;
    for (const nm of info.localFnRefs ?? []) usedProd.add(`${rel}\0${nm}`);
    if (!ignoreMainFnIn(rel)) {
      for (const nm of info.mainLocalFnRefs ?? []) usedProd.add(`${rel}\0${nm}`);
    }
  }
  for (const ce of graph.callEdges) {
    if (isTestOnly(ce.fromFile)) continue;
    if (ce.fromFile === ce.toFile && ce.fromFn === ce.toFn) continue;
    if (isExcludedLine(ce.fromFile, ce.line)) continue;
    usedProd.add(`${ce.toFile}\0${ce.toFn}`);
  }
  for (const [symKey, importers] of Object.entries(graph.symbolUsedBy)) {
    const sep = symKey.indexOf("::");
    if (sep <= 0) continue;
    const dst = symKey.slice(0, sep);
    const sym = symKey.slice(sep + 2);
    if (
      !importers.some(
        (src) =>
          !isTestOnly(src) &&
          !isBarrelFile(src) &&
          hasRuntimeValueSymbolUsage(graph, src, dst, sym, scanRoots, {
            isExcludedLine: (ln) => isExcludedLine(src, ln),
            includeMainRefs: !ignoreMainFnIn(src),
          }),
      )
    ) {
      continue;
    }
    const localName = resolveExportedLocalName(graph, dst, sym);
    if (isDeadMainTarget(dst, localName)) continue;
    usedProd.add(`${dst}\0${localName}`);
  }

  for (const src of allFiles) {
    if (isTestOnly(src) || isBarrelFile(src)) continue;
    const info = ownGet(graph.files, src)!;
    const res = resolveFileCallSites(graph, src, scanRoots);
    const dropMain = ignoreMainFnIn(src);
    for (const { callSite: cs, sig } of res.resolvedCalls) {
      const targetFn = ownGet(graph.files, sig.file)?.functions.find((f) => f.topLevel && f.owner === null && f.name === sig.name);
      if (src === sig.file && targetFn && cs.line >= targetFn.line && cs.line <= targetFn.endLine) continue;
      if (isExcludedLine(src, cs.line)) continue;
      usedProd.add(`${sig.file}\0${sig.name}`);
    }
    recordNonCallRefTargets(graph, src, res, scanRoots, usedProd, false, !dropMain);
    const depFiles = ownGet(graph.uses, src) ?? [];
    for (const imp of info.imports) {
      if (imp.typeOnly || imp.names.length === 0 || imp.names.includes("*") || isExcludedLine(src, imp.line)) continue;
      const expMod = expectedImportModule(src, info.module, imp);
      const targets = expMod ? matchImportTargetFiles(src, expMod, depFiles, graph.files, scanRoots) : [];
      imp.names.forEach((orig, idx) => {
        const al = imp.aliases[idx] ?? orig;
        const bound = !imp.local ? res.fullSigs.get(al) : undefined;
        if (bound && bound.file !== src) {
          if (!isDeadMainTarget(bound.file, bound.name)) usedProd.add(`${bound.file}\0${bound.name}`);
          return;
        }
        for (const tdf of targets) {
          const resolved = resolveReexportedFnSig(graph, tdf, orig, scanRoots);
          if (resolved && resolved.file !== src) {
            if (!isDeadMainTarget(resolved.file, resolved.name)) usedProd.add(`${resolved.file}\0${resolved.name}`);
            break;
          }
        }
      });
    }
  }

  const { barrelsByFn, testsByFn } = collectBarrelAndTestMentions(graph, scanRoots, isTestOnly);
  for (const rel of allFiles) {
    if (isTestOnly(rel) || isSkippedExportFile(rel) || isPublicApiAllowed(rel)) continue;
    if (entryDoors.some((g) => matchGlob(rel, g))) continue;
    const info = ownGet(graph.files, rel)!;
    if (!info.layer || !checkedLayers.has(info.layer)) continue;

    for (const fn of info.functions) {
      if (!fn.topLevel || fn.owner !== null || fn.access !== "public") continue;
      if ((!strictEntryDoors && fn.name === "main") || (fn.name.startsWith("__") && fn.name.endsWith("__"))) continue;
      if (fn.hasCustomDecorator) continue;
      const fk = `${rel}\0${fn.name}`;
      if (doorFnKeys.has(fk) || (fn.name === "default" && nonMainDoorFiles.has(rel)) || usedProd.has(fk)) continue;

      const exIdx = exUnused.get(fk);
      if (exIdx !== undefined) { exUnusedUsed.add(exIdx); continue; }
      const testRefs = [...(testsByFn.get(fk) ?? [])].sort(cmpStr);
      const barrelRefs = [...(barrelsByFn.get(fk) ?? [])].sort(cmpStr);
      const hints: string[] = [];
      if (testRefs.length > 0) hints.push(`referenced only by tests: ${testRefs.slice(0, 3).join(", ")}`);
      if (barrelRefs.length > 0) hints.push(`re-exported only in barrel(s): ${barrelRefs.slice(0, 3).join(", ")}`);
      const extraNote = hints.length > 0 ? ` (${hints.join("; ")})` : "";
      const privHint = info.language === "python" ? `'_${fn.name}'` : "non-exported";
      addV(
        "unused_export",
        `${rel}:${fn.line} (${info.layer}) public function '${fn.name}' has 0 production callers/references${extraNote} | FIX: Wire '${fn.name}' into production code, make it private (${privHint}), or delete the dead export.`,
      );
    }
  }
}

function collectInlineImportCallbackRefs(
  graph: GraphIR,
  src: string,
  scanRoots: readonly string[],
  callbackRefs: Set<string>,
  isExcludedLine?: (line: number) => boolean,
): void {
  const info = ownGet(graph.files, src);
  if (!info?.imports.some((imp) => imp.local && !imp.typeOnly)) return;
  const depFiles = ownGet(graph.uses, src) ?? [];
  const markAllPublicFns = (tdf: string): void => {
    for (const fn of ownGet(graph.files, tdf)?.functions ?? []) {
      if (fn.topLevel && fn.owner === null && fn.access === "public") callbackRefs.add(`${tdf}\0${fn.name}`);
    }
  };
  for (const imp of info.imports) {
    if (!imp.local || imp.typeOnly || isExcludedLine?.(imp.line)) continue;
    const expMod = expectedImportModule(src, info.module, imp);
    const targets = expMod ? matchImportTargetFiles(src, expMod, depFiles, graph.files, scanRoots) : [];
    if (imp.names.length === 0 || imp.names.includes("*")) {
      for (const tdf of targets) markAllPublicFns(tdf);
      continue;
    }
    for (const orig of imp.names) {
      const subMod = expMod ? `${expMod}.${orig}` : orig;
      const subTargets = matchImportTargetFiles(src, subMod, depFiles, graph.files, scanRoots);
      if (subTargets.length > 0) {
        for (const stdf of subTargets) markAllPublicFns(stdf);
        continue;
      }
      for (const tdf of targets) {
        const resolved = resolveReexportedFnSig(graph, tdf, orig, scanRoots);
        if (resolved) callbackRefs.add(`${resolved.file}\0${resolved.name}`);
      }
    }
  }
}

function isBoolFlagEnabledByCall(
  cs: CallSiteFact,
  param: { readonly name: string; readonly posIndex: number | null; readonly optObjIndex?: number },
): boolean {
  if (param.optObjIndex !== undefined) {
    const idxKey = String(param.optObjIndex);
    return (
      cs.hasVarArgs === true ||
      (cs.dynamicArgIndices?.includes(param.optObjIndex) ?? false) ||
      (cs.objArgSpreadIndices?.includes(param.optObjIndex) ?? false) ||
      (cs.objArgNonFalseKeys?.[idxKey]?.includes(param.name) ?? false)
    );
  }
  if (cs.hasVarKw === true || (cs.nonFalseKwArgs?.includes(param.name) ?? false)) return true;
  if (param.posIndex !== null) {
    return (
      cs.hasVarArgs === true ||
      ((cs.posArgCount ?? 0) > param.posIndex && !(cs.falsePosIndices?.includes(param.posIndex) ?? false))
    );
  }
  return false;
}

export function checkDeadDefaultFlags(
  graph: GraphIR,
  contract: JsonObject,
  exDdf: ReadonlyMap<string, number>,
  exDdfUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
  liveMainFilesOpt?: ReadonlySet<string>,
): void {
  const hh = contract.hygiene;
  if (!isPlainObject(hh) || !("forbid_dead_default_flags_layers" in hh)) return;
  const knownLayers = knownLayerIds(contract);
  const rawLayers = hh.forbid_dead_default_flags_layers;
  if (!Array.isArray(rawLayers) || rawLayers.some((x) => typeof x !== "string" || !knownLayers.has(x))) {
    addV("hygiene", "hygiene.forbid_dead_default_flags_layers must be a list of known layer IDs (fail-closed)");
    return;
  }
  if (rawLayers.length === 0) return;

  const checkedLayers = new Set<string>(rawLayers as string[]);
  const strictEntryDoors = hh.strict_entry_doors === true;
  const strictLibLayers = strictEntryDoors ? collectStrictLibraryLayers(hh, checkedLayers) : checkedLayers;
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const scanRoots = getScanRoots(contract);
  const entryDoors = getEntryDoorGlobs(contract);
  const mainSpans = buildMainGuardSpans(graph);
  const mainFnSpans = strictEntryDoors ? buildMainFnSpans(graph) : new Map<string, readonly { readonly start: number; readonly end: number }[]>();
  const liveMainFiles = strictEntryDoors ? (liveMainFilesOpt ?? computeLiveMainFiles(graph, contract, isTestOnlyFile)) : undefined;
  const ignoreMainFnIn = (rel: string): boolean =>
    strictEntryDoors && isNonEntryLibraryFile(rel, graph, entryDoors, strictLibLayers) && !liveMainFiles?.has(rel);
  const isExcludedLine = (rel: string, line: number): boolean =>
    isExcludedMainLine(rel, line, graph, mainSpans, mainFnSpans, entryDoors, strictLibLayers, strictEntryDoors, liveMainFiles);
  const allFiles = Object.keys(graph.files).sort(cmpStr);

  const doorFnKeys = new Set<string>();
  if (!strictEntryDoors) {
    for (const d of graph.doors) {
      if (d.kind === "entrypoint" && d.symbol === "__main__") continue;
      if (d.symbol) doorFnKeys.add(`${d.file}\0${d.symbol}`);
    }
  }

  const prodCallsByFn = new Map<string, { externalCount: number; readonly allCalls: CallSiteFact[] }>();
  const callbackRefs = new Set<string>();

  for (const src of allFiles) {
    if (isTestOnly(src)) continue;
    const res = resolveFileCallSites(graph, src, scanRoots);
    const dropMain = ignoreMainFnIn(src);
    for (const { callSite: cs, sig } of res.resolvedCalls) {
      if (isExcludedLine(src, cs.line)) continue;
      const targetFn = ownGet(graph.files, sig.file)?.functions.find((f) => f.topLevel && f.owner === null && f.name === sig.name);
      const isSelfCall = Boolean(src === sig.file && targetFn && cs.line >= targetFn.line && cs.line <= targetFn.endLine);
      const fk = `${sig.file}\0${sig.name}`;
      let slot = prodCallsByFn.get(fk);
      if (!slot) { slot = { externalCount: 0, allCalls: [] }; prodCallsByFn.set(fk, slot); }
      slot.allCalls.push(cs);
      if (!isSelfCall) slot.externalCount += 1;
    }
    recordNonCallRefTargets(graph, src, res, scanRoots, callbackRefs, true, !dropMain);
    collectInlineImportCallbackRefs(graph, src, scanRoots, callbackRefs, (ln) => isExcludedLine(src, ln));
  }

  for (const rel of allFiles) {
    if (isTestOnly(rel) || rel.endsWith(".d.ts")) continue;
    const info = ownGet(graph.files, rel)!;
    if (!info.layer || !checkedLayers.has(info.layer)) continue;

    for (const fn of info.functions) {
      if (!fn.topLevel || fn.owner !== null || fn.access !== "public" || fn.hasCustomDecorator) continue;
      const fk = `${rel}\0${fn.name}`;
      if (doorFnKeys.has(fk) || callbackRefs.has(fk)) continue;
      const sig = ownGet(info.fnSigs, fn.name);
      if (!sig?.boolDefaultFalseParams || sig.boolDefaultFalseParams.length === 0) continue;
      const slot = prodCallsByFn.get(fk);
      if (!slot || slot.externalCount === 0) continue;

      const falseLit = info.language === "python" ? "False" : "false";
      for (const param of sig.boolDefaultFalseParams) {
        if (slot.allCalls.some((cs) => isBoolFlagEnabledByCall(cs, param))) continue;
        const exIdx = exDdf.get(`${rel}\0${fn.name}\0${param.name}`);
        if (exIdx !== undefined) { exDdfUsed.add(exIdx); continue; }
        addV(
          "dead_default_flag",
          `${rel}:${fn.line} (${info.layer}) function '${fn.name}' boolean flag '${param.name}=${falseLit}' is never enabled across ${slot.allCalls.length} production call site(s) | FIX: Enable '${param.name}' at the appropriate production caller, pass it from configuration, or remove the dead feature flag.`,
        );
      }
    }
  }
}
