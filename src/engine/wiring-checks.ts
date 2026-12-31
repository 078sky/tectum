/** Structural wiring gates: symbol-level unused public exports and dead default-false boolean flags. */

import { DEFAULT_SCAN_ROOTS, isPlainObject, knownLayerIds } from "../core/contract.ts";
import { isTestFilePath, matchGlob, normalizeBoundaryRoot } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import { expectedImportModule, type CallSiteFact, type GraphIR, type JsonObject } from "../core/ir.ts";
import { matchImportTargetFiles, resolveFileCallSites, resolveReexportedFnSig, type FileCallResolution } from "./broken-calls.ts";

const TS_BARREL_RE = /(?:^|\/)index\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function isBarrelFile(rel: string): boolean {
  return rel === "__init__.py" || rel.endsWith("/__init__.py") || TS_BARREL_RE.test(rel);
}

function isSkippedExportFile(rel: string): boolean {
  return isBarrelFile(rel) || rel === "__main__.py" || rel.endsWith("/__main__.py") || rel.endsWith(".d.ts");
}

function getScanRoots(contract: JsonObject): string[] {
  return Array.isArray(contract.scan_roots)
    ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [...DEFAULT_SCAN_ROOTS];
}

function getEntryDoorGlobs(contract: JsonObject): string[] {
  return Array.isArray(contract.entry_doors)
    ? contract.entry_doors.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    : [];
}

function buildPublicApiAllowedPredicate(contract: JsonObject): (rel: string) => boolean {
  const entries: unknown[] = [
    ...("public_api_boundary" in contract ? [contract.public_api_boundary] : []),
    ...(Array.isArray(contract.extra_public_api_boundaries) ? contract.extra_public_api_boundaries : []),
  ];
  const rules: { readonly prefix: string; readonly globs: readonly string[] }[] = [];
  for (const cfg of entries) {
    if (!isPlainObject(cfg)) continue;
    const normRoot = normalizeBoundaryRoot(cfg.module_root);
    if (!normRoot || !Array.isArray(cfg.allowed_public_globs)) continue;
    const globs = cfg.allowed_public_globs.filter((g): g is string => typeof g === "string" && g.trim().length > 0);
    if (globs.length > 0) rules.push({ prefix: `${normRoot}/`, globs });
  }
  return (rel: string): boolean => rules.some((r) => rel.startsWith(r.prefix) && r.globs.some((g) => matchGlob(rel, g)));
}

function resolveExportedLocalName(graph: GraphIR, dst: string, sym: string): string {
  const info = ownGet(graph.files, dst);
  if (!info) return sym;
  const aliased = info.localExportAliases && Object.hasOwn(info.localExportAliases, sym) ? info.localExportAliases[sym]! : sym;
  return aliased === "default" && info.defaultExportFn ? info.defaultExportFn : aliased;
}

function buildMainGuardSpans(graph: GraphIR): Map<string, readonly { readonly start: number; readonly end: number }[]> {
  const spans = new Map<string, { readonly start: number; readonly end: number }[]>();
  for (const rel of Object.keys(graph.files)) {
    const info = ownGet(graph.files, rel)!;
    const list: { readonly start: number; readonly end: number }[] = [];
    for (const d of info.doors) {
      if (d.kind === "entrypoint" && d.symbol === "__main__") {
        list.push({ start: d.line, end: d.endLine ?? d.line });
      }
    }
    if (list.length > 0) spans.set(rel, list);
  }
  return spans;
}

function isNonEntryMainGuardLine(
  rel: string,
  line: number,
  graph: GraphIR,
  mainSpans: ReadonlyMap<string, readonly { readonly start: number; readonly end: number }[]>,
  entryDoors: readonly string[],
  checkedLayers: ReadonlySet<string>,
): boolean {
  const spans = mainSpans.get(rel);
  if (!spans?.some((s) => line >= s.start && line <= s.end)) return false;
  if (entryDoors.some((g) => matchGlob(rel, g))) return false;
  const layer = ownGet(graph.files, rel)?.layer;
  return Boolean(layer && checkedLayers.has(layer));
}

function hasRuntimeValueSymbolUsage(
  graph: GraphIR,
  src: string,
  dst: string,
  sym: string,
  scanRoots: readonly string[],
): boolean {
  const info = ownGet(graph.files, src);
  if (!info) return false;
  const depFiles = ownGet(graph.uses, src) ?? [];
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
  for (const imp of info.imports) {
    if (imp.typeOnly) continue;
    if (imp.names.includes(sym) && impTargetsDst(imp, sym)) return true;
    if (imp.names.includes("*") && imp.asname && impTargetsDst(imp, sym)) {
      const prefix = `${imp.asname}.${sym}`;
      if (info.nonCallFnRefs?.includes(prefix) || info.callSites.some((cs) => cs.module === imp.asname && cs.name === sym)) return true;
    }
    if (imp.names.length === 0 && impTargetsDst(imp, sym)) {
      const modKey = imp.asname || imp.module;
      const prefix = `${modKey}.${sym}`;
      if (info.nonCallFnRefs?.includes(prefix) || info.callSites.some((cs) => cs.module === modKey && cs.name === sym)) return true;
    }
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
): void {
  const info = ownGet(graph.files, src);
  if (!info?.nonCallFnRefs) return;
  for (const ref of info.nonCallFnRefs) {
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

export function checkUnusedExports(
  graph: GraphIR,
  contract: JsonObject,
  exUnused: ReadonlyMap<string, number>,
  exUnusedUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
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
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const scanRoots = getScanRoots(contract);
  const entryDoors = getEntryDoorGlobs(contract);
  const isPublicApiAllowed = buildPublicApiAllowedPredicate(contract);
  const mainSpans = buildMainGuardSpans(graph);
  const allFiles = Object.keys(graph.files).sort(cmpStr);

  const doorFnKeys = new Set<string>();
  const nonMainDoorFiles = new Set<string>();
  for (const d of graph.doors) {
    if (d.kind === "entrypoint" && d.symbol === "__main__") continue;
    nonMainDoorFiles.add(d.file);
    if (d.symbol) doorFnKeys.add(`${d.file}\0${d.symbol}`);
  }

  const usedProd = new Set<string>();
  for (const rel of allFiles) {
    if (isTestOnly(rel)) continue;
    for (const nm of ownGet(graph.files, rel)?.localFnRefs ?? []) usedProd.add(`${rel}\0${nm}`);
  }
  for (const ce of graph.callEdges) {
    if (isTestOnly(ce.fromFile)) continue;
    if (ce.fromFile === ce.toFile && ce.fromFn === ce.toFn) continue;
    if (ce.fromFn === "<module>" && isNonEntryMainGuardLine(ce.fromFile, ce.line, graph, mainSpans, entryDoors, checkedLayers)) continue;
    usedProd.add(`${ce.toFile}\0${ce.toFn}`);
  }
  for (const [symKey, importers] of Object.entries(graph.symbolUsedBy)) {
    const sep = symKey.indexOf("::");
    if (sep <= 0) continue;
    const dst = symKey.slice(0, sep);
    const sym = symKey.slice(sep + 2);
    if (!importers.some((src) => !isTestOnly(src) && !isBarrelFile(src) && hasRuntimeValueSymbolUsage(graph, src, dst, sym, scanRoots))) continue;
    usedProd.add(`${dst}\0${resolveExportedLocalName(graph, dst, sym)}`);
  }

  for (const src of allFiles) {
    if (isTestOnly(src) || isBarrelFile(src)) continue;
    const info = ownGet(graph.files, src)!;
    const res = resolveFileCallSites(graph, src, scanRoots);
    for (const { callSite: cs, sig } of res.resolvedCalls) {
      const targetFn = ownGet(graph.files, sig.file)?.functions.find((f) => f.topLevel && f.owner === null && f.name === sig.name);
      if (src === sig.file && targetFn && cs.line >= targetFn.line && cs.line <= targetFn.endLine) continue;
      if (!cs.inFn && isNonEntryMainGuardLine(src, cs.line, graph, mainSpans, entryDoors, checkedLayers)) continue;
      usedProd.add(`${sig.file}\0${sig.name}`);
    }
    recordNonCallRefTargets(graph, src, res, scanRoots, usedProd, false);
    const depFiles = ownGet(graph.uses, src) ?? [];
    for (const imp of info.imports) {
      if (imp.typeOnly || imp.names.length === 0 || imp.names.includes("*")) continue;
      const expMod = expectedImportModule(src, info.module, imp);
      const targets = expMod ? matchImportTargetFiles(src, expMod, depFiles, graph.files, scanRoots) : [];
      imp.names.forEach((orig, idx) => {
        const al = imp.aliases[idx] ?? orig;
        const bound = !imp.local ? res.fullSigs.get(al) : undefined;
        if (bound && bound.file !== src) { usedProd.add(`${bound.file}\0${bound.name}`); return; }
        for (const tdf of targets) {
          const resolved = resolveReexportedFnSig(graph, tdf, orig, scanRoots);
          if (resolved && resolved.file !== src) { usedProd.add(`${resolved.file}\0${resolved.name}`); break; }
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
      if (fn.name === "main" || (fn.name.startsWith("__") && fn.name.endsWith("__"))) continue;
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
    if (!imp.local || imp.typeOnly) continue;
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
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const scanRoots = getScanRoots(contract);
  const entryDoors = getEntryDoorGlobs(contract);
  const mainSpans = buildMainGuardSpans(graph);
  const allFiles = Object.keys(graph.files).sort(cmpStr);

  const doorFnKeys = new Set<string>();
  for (const d of graph.doors) {
    if (d.kind === "entrypoint" && d.symbol === "__main__") continue;
    if (d.symbol) doorFnKeys.add(`${d.file}\0${d.symbol}`);
  }

  const prodCallsByFn = new Map<string, { externalCount: number; readonly allCalls: CallSiteFact[] }>();
  const callbackRefs = new Set<string>();

  for (const src of allFiles) {
    if (isTestOnly(src)) continue;
    const res = resolveFileCallSites(graph, src, scanRoots);
    for (const { callSite: cs, sig } of res.resolvedCalls) {
      if (!cs.inFn && isNonEntryMainGuardLine(src, cs.line, graph, mainSpans, entryDoors, checkedLayers)) continue;
      const targetFn = ownGet(graph.files, sig.file)?.functions.find((f) => f.topLevel && f.owner === null && f.name === sig.name);
      const isSelfCall = Boolean(src === sig.file && targetFn && cs.line >= targetFn.line && cs.line <= targetFn.endLine);
      const fk = `${sig.file}\0${sig.name}`;
      let slot = prodCallsByFn.get(fk);
      if (!slot) { slot = { externalCount: 0, allCalls: [] }; prodCallsByFn.set(fk, slot); }
      slot.allCalls.push(cs);
      if (!isSelfCall) slot.externalCount += 1;
    }
    recordNonCallRefTargets(graph, src, res, scanRoots, callbackRefs, true);
    collectInlineImportCallbackRefs(graph, src, scanRoots, callbackRefs);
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
