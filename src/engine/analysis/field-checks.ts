/** Write-only data model field detection (`data_boundaries.forbid_write_only_fields_layers`). */

import { DEFAULT_SCAN_ROOTS, isPlainObject, knownLayerIds } from "../../core/contract.ts";
import { isAbiPaddingFieldName, isTestFilePath } from "../../core/glob.ts";
import { cmpStr } from "../../core/graph.ts";
import { expectedImportModule, importBoundNames, lexicalScopeChain, rootScopeName, type FileInfo, type GraphIR, type JsonObject } from "../../core/ir.ts";
import { matchImportTargetFiles, resolveFileCallSites, resolveNamespaceImportTargets } from "../broken-calls.ts";
import {
  buildPublicApiAllowedPredicate,
  collectStrictLibraryLayers,
  getEntryDoorGlobs,
  isBarrelFile,
  isNonEntryLibraryFile,
  normalizeBaseTypeName,
} from "../gateway-checks.ts";

const TRIVIAL_FIELD_BASES = new Set(["object", "BaseModel", "TypedDict", "NamedTuple", "Generic"]);
const MODEL_SERIALIZER_METHODS = new Set(["to_dict", "model_dump", "model_dump_json", "toJSON", "toDict"]);
const TYPE_TOKEN_RE = /[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*/g;

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function getScanRoots(contract: JsonObject): string[] {
  return Array.isArray(contract.scan_roots)
    ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [...DEFAULT_SCAN_ROOTS];
}

function extractTypeTokens(typeText: string): string[] {
  return typeText ? (typeText.match(TYPE_TOKEN_RE) ?? []) : [];
}

function isScopeAllowed(
  rel: string,
  scope: string,
  graph: GraphIR,
  entryDoors: readonly string[],
  strictLibLayers: ReadonlySet<string>,
  strictEntryDoors: boolean,
  liveMainFiles?: ReadonlySet<string>,
): boolean {
  const isNonEntryLib = isNonEntryLibraryFile(rel, graph, entryDoors, strictLibLayers);
  const rootSc = rootScopeName(scope);
  if (rootSc === "__main__" && isNonEntryLib) return false;
  if (rootSc === "main" && strictEntryDoors && isNonEntryLib && !liveMainFiles?.has(rel)) return false;
  return true;
}

function resolveModelInFile(
  graph: GraphIR,
  srcFile: string,
  ident: string,
  scanRoots: readonly string[],
  publicModelsByFile: ReadonlyMap<string, ReadonlySet<string>>,
  activeScope?: string,
  depth = 0,
  seen = new Set<string>(),
): string[] {
  if (!ident || depth > 3) return [];
  const visitKey = `${srcFile}\0${ident}\0${depth === 0 ? (activeScope ?? "") : ""}`;
  if (seen.has(visitKey)) return [];
  seen.add(visitKey);
  try {
    const info = ownGet(graph.files, srcFile);
    if (!info) return [];
    const depFiles = ownGet(graph.uses, srcFile) ?? [];
    if (depth === 0 && activeScope) {
      for (const sc of lexicalScopeChain(activeScope)) {
        const scopedOut: string[] = [];
        let boundInScope = false;
        for (const imp of info.imports) {
          if (!imp.local || imp.scope !== sc) continue;
          const bns = importBoundNames(srcFile, info.module, imp);
          if (bns.includes(ident)) boundInScope = true;
          if (imp.names.length === 0) continue;
          const isStar = imp.names.includes("*") && !imp.asname;
          const idx = isStar ? -1 : imp.names.findIndex((orig, i) => (imp.aliases[i] ?? orig) === ident);
          if (!isStar && idx === -1) continue;
          const origNm = isStar ? ident : imp.names[idx]!;
          const expMod = expectedImportModule(srcFile, info.module, imp);
          const targets = expMod ? matchImportTargetFiles(srcFile, expMod, depFiles, graph.files, scanRoots) : depFiles;
          for (const tdf of targets) {
            scopedOut.push(...resolveModelInFile(graph, tdf, origNm, scanRoots, publicModelsByFile, undefined, depth + 1, seen));
          }
        }
        if (boundInScope || scopedOut.length > 0) return scopedOut;
      }
    }
    if (publicModelsByFile.get(srcFile)?.has(ident)) return [`${srcFile}\0${ident}`];
    if (info.language === "cpp" || info.language === "objcpp" || info.language === "metal") {
      const hits: string[] = [];
      for (const m of publicModelsByFile.get(srcFile) ?? []) {
        if (m === ident || (m.includes("::") && m.slice(m.lastIndexOf("::") + 2) === ident)) hits.push(`${srcFile}\0${m}`);
      }
      if (hits.length > 0) return hits;
      for (const tdf of depFiles) {
        hits.push(...resolveModelInFile(graph, tdf, ident, scanRoots, publicModelsByFile, undefined, depth + 1, seen));
      }
      return hits;
    }
    const topOut: string[] = [];
    for (const imp of info.imports) {
      if (imp.local || imp.names.length === 0) continue;
      const isStar = imp.names.includes("*") && !imp.asname;
      const idx = isStar ? -1 : imp.names.findIndex((orig, i) => (imp.aliases[i] ?? orig) === ident);
      if (!isStar && idx === -1) continue;
      const origNm = isStar ? ident : imp.names[idx]!;
      const expMod = expectedImportModule(srcFile, info.module, imp);
      const targets = expMod ? matchImportTargetFiles(srcFile, expMod, depFiles, graph.files, scanRoots) : depFiles;
      for (const tdf of targets) {
        topOut.push(...resolveModelInFile(graph, tdf, origNm, scanRoots, publicModelsByFile, undefined, depth + 1, seen));
      }
    }
    return topOut;
  } finally {
    seen.delete(visitKey);
  }
}

function resolveTypeRefInFile(
  graph: GraphIR,
  srcFile: string,
  ref: string,
  scanRoots: readonly string[],
  publicModelsByFile: ReadonlyMap<string, ReadonlySet<string>>,
  activeScope?: string,
): string[] {
  const dot = ref.lastIndexOf(".");
  if (dot > 0) {
    const modAlias = ref.slice(0, dot), symName = ref.slice(dot + 1);
    const out: string[] = [];
    for (const tdf of resolveNamespaceImportTargets(graph, srcFile, modAlias, scanRoots, true, activeScope)) {
      out.push(...resolveModelInFile(graph, tdf, symName, scanRoots, publicModelsByFile));
    }
    return out;
  }
  return resolveModelInFile(graph, srcFile, ref, scanRoots, publicModelsByFile, activeScope);
}

function collectScopeDirectModels(
  graph: GraphIR,
  srcFile: string,
  info: FileInfo,
  scope: string,
  scanRoots: readonly string[],
  publicModelsByFile: ReadonlyMap<string, ReadonlySet<string>>,
  out: Set<string>,
): void {
  const addRef = (ref: string, useScope: boolean): void => {
    for (const mk of resolveTypeRefInFile(graph, srcFile, ref, scanRoots, publicModelsByFile, useScope ? scope : undefined)) out.add(mk);
  };
  if (info.language === "cpp" || info.language === "objcpp" || info.language === "metal") {
    for (const t of info.fnTypeRefs?.[scope] ?? []) addRef(t, false);
    return;
  }
  const rootSc = rootScopeName(scope);
  const dot = rootSc.indexOf(".");
  if (dot > 0) addRef(rootSc.slice(0, dot), false);
  for (const t of info.fnTypeRefs?.[scope] ?? []) addRef(t, true);
  for (const l of info.fnLocalRefs?.[scope] ?? []) addRef(l, false);
  for (const ref of info.fnNonCallRefs?.[scope] ?? []) addRef(ref, true);
  for (const cs of info.callSites) {
    if (cs.scope !== scope) continue;
    addRef(cs.module ? `${cs.module}.${cs.name}` : cs.name, true);
  }
  const fn = scope.includes(".<locals>.") ? undefined : info.functions.find((f) => (f.topLevel && f.owner === null ? f.name === scope : `${f.owner}.${f.name}` === scope));
  if (fn) {
    for (const tok of extractTypeTokens(fn.returnType)) addRef(tok, false);
    for (const pt of fn.paramTypes) for (const tok of extractTypeTokens(pt)) addRef(tok, false);
  }
}

function collectSerializedModels(
  graph: GraphIR,
  allFiles: readonly string[],
  scanRoots: readonly string[],
  publicModelsByFile: ReadonlyMap<string, ReadonlySet<string>>,
  isTestOnly: (rel: string) => boolean,
  scopeAllowed: (rel: string, scope: string) => boolean,
): Set<string> {
  const serialized = new Set<string>();

  // Step A: models defining their own whole-model serializer method
  for (const rel of allFiles) {
    if (isTestOnly(rel)) continue;
    for (const t of ownGet(graph.files, rel)!.types) {
      if (t.isDataModel && t.access === "public" && !t.local && t.methodNames.some((m) => MODEL_SERIALIZER_METHODS.has(m))) {
        serialized.add(`${rel}\0${t.name}`);
      }
    }
  }

  // Step B: live serializer scopes (direct mentions + aliases + local type annotations + factory callee return types)
  const callEdgesByScope = new Map<string, { readonly toFile: string; readonly toFn: string }[]>();
  for (const ce of graph.callEdges) {
    if (isTestOnly(ce.fromFile) || isTestOnly(ce.toFile)) continue;
    const key = `${ce.fromFile}\0${ce.fromScope ?? (ce.fromFn || "<module>")}`;
    let list = callEdgesByScope.get(key);
    if (!list) { list = []; callEdgesByScope.set(key, list); }
    list.push({ toFile: ce.toFile, toFn: ce.toFn });
  }

  const addCalleeReturnModels = (calleeFile: string, calleeFnName: string): void => {
    const cInfo = ownGet(graph.files, calleeFile);
    if (!cInfo) return;
    const cFn = cInfo.functions.find((f) =>
      f.topLevel && f.owner === null ? f.name === calleeFnName : `${f.owner}.${f.name}` === calleeFnName,
    );
    if (!cFn?.returnType) return;
    for (const tok of extractTypeTokens(cFn.returnType)) {
      for (const mk of resolveTypeRefInFile(graph, calleeFile, tok, scanRoots, publicModelsByFile)) serialized.add(mk);
    }
  };

  for (const src of allFiles) {
    if (isTestOnly(src)) continue;
    const info = ownGet(graph.files, src)!;
    const liveScopes = (info.serializerScopes ?? []).filter((sc) => scopeAllowed(src, sc));
    if (liveScopes.length === 0) continue;
    const callRes = resolveFileCallSites(graph, src, scanRoots);
    for (const sc of liveScopes) {
      collectScopeDirectModels(graph, src, info, sc, scanRoots, publicModelsByFile, serialized);
      for (const localFn of info.fnLocalRefs?.[sc] ?? []) addCalleeReturnModels(src, localFn);
      for (const rc of callRes.resolvedCalls) {
        if (rc.callSite.scope === sc) addCalleeReturnModels(rc.sig.file, rc.sig.name);
      }
      for (const ce of callEdgesByScope.get(`${src}\0${sc}`) ?? []) addCalleeReturnModels(ce.toFile, ce.toFn);
    }
  }

  // Step C: fixed-point propagation through nested data model fields (Outer -> list[Inner] / tuple[Inner, ...] / Inner[])
  const queue = [...serialized];
  for (let head = 0; head < queue.length; head += 1) {
    const mk = queue[head]!;
    const sep = mk.indexOf("\0");
    if (sep <= 0) continue;
    const mFile = mk.slice(0, sep), mName = mk.slice(sep + 1);
    const info = ownGet(graph.files, mFile);
    if (!info) continue;
    for (const prop of info.typeStoredProps) {
      if (prop.ownerType !== mName || prop.static || !prop.type) continue;
      for (const tok of extractTypeTokens(prop.type)) {
        for (const innerKey of resolveTypeRefInFile(graph, mFile, tok, scanRoots, publicModelsByFile)) {
          if (!serialized.has(innerKey)) {
            serialized.add(innerKey);
            queue.push(innerKey);
          }
        }
      }
    }
  }
  return serialized;
}

export function checkWriteOnlyFields(
  graph: GraphIR,
  contract: JsonObject,
  exWof: ReadonlyMap<string, number>,
  exWofUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
  liveMainFiles?: ReadonlySet<string>,
): void {
  const db = contract.data_boundaries;
  if (!isPlainObject(db) || !("forbid_write_only_fields_layers" in db)) return;
  const knownLayers = knownLayerIds(contract);
  const rawLayers = db.forbid_write_only_fields_layers;
  if (!Array.isArray(rawLayers) || rawLayers.some((x) => typeof x !== "string" || !knownLayers.has(x))) {
    addV("data_boundaries", "data_boundaries.forbid_write_only_fields_layers must be a list of known layer IDs (fail-closed)");
    return;
  }
  if (rawLayers.length === 0) return;

  const checkedLayers = new Set<string>(rawLayers as string[]);
  const hh = isPlainObject(contract.hygiene) ? contract.hygiene : {};
  const strictEntryDoors = hh.strict_entry_doors === true;
  const strictLibLayers = strictEntryDoors ? collectStrictLibraryLayers(hh, checkedLayers, db) : checkedLayers;
  const entryDoors = getEntryDoorGlobs(contract);
  const isPublicApiAllowed = buildPublicApiAllowedPredicate(contract);
  const scanRoots = getScanRoots(contract);
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const scopeAllowed = (rel: string, sc: string): boolean =>
    isScopeAllowed(rel, sc, graph, entryDoors, strictLibLayers, strictEntryDoors, liveMainFiles);
  const allFiles = Object.keys(graph.files).sort(cmpStr);

  const publicModelsByFile = new Map<string, Set<string>>();
  const prodFieldReads = new Set<string>();
  for (const src of allFiles) {
    if (isTestOnly(src)) continue;
    const info = ownGet(graph.files, src)!;
    const mset = new Set<string>();
    for (const t of info.types) if (t.isDataModel && t.access === "public" && !t.local) mset.add(t.name);
    if (mset.size > 0) publicModelsByFile.set(src, mset);
    if (info.fnMemberRefs) {
      for (const [sc, members] of Object.entries(info.fnMemberRefs)) {
        if (scopeAllowed(src, sc)) for (const m of members) prodFieldReads.add(m);
      }
    } else {
      for (const m of info.memberRefs ?? []) prodFieldReads.add(m);
      if (scopeAllowed(src, "main")) for (const m of info.mainMemberRefs ?? []) prodFieldReads.add(m);
      if (scopeAllowed(src, "__main__")) for (const m of info.mainGuardMemberRefs ?? []) prodFieldReads.add(m);
    }
    if (info.fnSubscriptKeys) {
      for (const [sc, keys] of Object.entries(info.fnSubscriptKeys)) {
        if (scopeAllowed(src, sc)) for (const k of keys) prodFieldReads.add(k);
      }
    }
  }

  const serializedModels = collectSerializedModels(graph, allFiles, scanRoots, publicModelsByFile, isTestOnly, scopeAllowed);

  for (const rel of allFiles) {
    if (isTestOnly(rel) || isBarrelFile(rel) || rel.endsWith(".d.ts") || isPublicApiAllowed(rel)) continue;
    const info = ownGet(graph.files, rel)!;
    if (!info.layer || !checkedLayers.has(info.layer)) continue;

    for (const t of info.types) {
      if (!t.isDataModel || t.access !== "public" || t.local) continue;
      if (t.bases.some((b) => { const nb = normalizeBaseTypeName(b); return nb.length > 0 && !TRIVIAL_FIELD_BASES.has(nb); })) continue;
      if (serializedModels.has(`${rel}\0${t.name}`)) continue;

      const testImporters = (ownGet(graph.symbolUsedBy, `${rel}::${t.name}`) ?? [])
        .filter((src) => isTestOnly(src))
        .sort(cmpStr);
      const testSuffix = testImporters.length > 0 ? ` (model referenced in tests: ${testImporters.slice(0, 3).join(", ")})` : "";

      for (const prop of info.typeStoredProps) {
        if (prop.ownerType !== t.name || prop.static || prop.name.startsWith("_") || prop.name === "model_config") continue;
        const leafName = prop.name.includes(".") ? prop.name.slice(prop.name.lastIndexOf(".") + 1) : prop.name;
        if (isAbiPaddingFieldName(leafName, info.language)) continue;
        if (prodFieldReads.has(prop.name) || prodFieldReads.has(leafName)) continue;
        const sym = `${t.name}.${prop.name}`;
        const exIdx = exWof.get(`${rel}\0${sym}`);
        if (exIdx !== undefined) { exWofUsed.add(exIdx); continue; }
        addV(
          "write_only_field",
          `${rel}:${prop.line} (${info.layer}) data model field '${sym}' has 0 production readers${testSuffix} | FIX: Read '${prop.name}' in production code, remove the dead field, or move the model to a public_api_boundary.`,
        );
      }
    }
  }
}
