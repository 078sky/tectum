/** Single-gateway ownership, write-only state, orphan-module reachability, and unused public class method checks. */

import path from "node:path";

import { isForbiddenIdentifier, isPlainObject, knownLayerIds } from "../core/contract.ts";
import { globHasTraversal, isTestFilePath, matchGlob, normalizeBoundaryRoot } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { DependencyEdge, GraphIR, JsonObject } from "../core/ir.ts";
import { reportScopedFileMatch, validateScopedRuleExceptions } from "./gate-checks.ts";

const TS_BARREL_RE = /(?:^|\/)index\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const TRIVIAL_METHOD_BASES = new Set(["object", "ABC", "Generic", "BaseModel"]);
const LIFECYCLE_METHOD_NAMES = new Set([
  "constructor", "toString", "valueOf", "toJSON",
  "close", "enter", "exit", "dispose", "destroy", "cleanup", "shutdown",
  "then", "catch", "finally", "next", "return", "throw",
]);

function normalizeBaseTypeName(base: string): string {
  const noGen = base.replace(/[<[].*$/, "").trim();
  return noGen.slice(noGen.lastIndexOf(".") + 1);
}

export function isBarrelFile(rel: string): boolean {
  return rel === "__init__.py" || rel.endsWith("/__init__.py") || TS_BARREL_RE.test(rel);
}

export function isSkippedExportFile(rel: string): boolean {
  return isBarrelFile(rel) || rel === "__main__.py" || rel.endsWith("/__main__.py") || rel.endsWith(".d.ts");
}

export function getEntryDoorGlobs(contract: JsonObject): string[] {
  return Array.isArray(contract.entry_doors)
    ? contract.entry_doors.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    : [];
}

export function buildPublicApiAllowedPredicate(contract: JsonObject): (rel: string) => boolean {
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

export function collectStrictLibraryLayers(hh: JsonObject, checkedLayers: ReadonlySet<string>): Set<string> {
  const out = new Set<string>(checkedLayers);
  for (const k of [
    "forbid_orphan_modules_layers",
    "forbid_unused_exports_layers",
    "forbid_unused_methods_layers",
    "forbid_dead_default_flags_layers",
  ] as const) {
    const raw = hh[k];
    if (Array.isArray(raw)) {
      for (const lid of raw) if (typeof lid === "string") out.add(lid);
    }
  }
  return out;
}

export function isNonEntryLibraryFile(
  rel: string,
  graph: GraphIR,
  entryDoors: readonly string[],
  libraryLayers: ReadonlySet<string>,
): boolean {
  if (entryDoors.some((g) => matchGlob(rel, g))) return false;
  const layer = ownGet(graph.files, rel)?.layer;
  return Boolean(layer && libraryLayers.has(layer));
}

export function buildMainGuardSpans(graph: GraphIR): Map<string, readonly { readonly start: number; readonly end: number }[]> {
  const spans = new Map<string, { readonly start: number; readonly end: number }[]>();
  for (const rel of Object.keys(graph.files)) {
    const list: { readonly start: number; readonly end: number }[] = [];
    for (const d of ownGet(graph.files, rel)!.doors) {
      if (d.kind === "entrypoint" && d.symbol === "__main__") list.push({ start: d.line, end: d.endLine ?? d.line });
    }
    if (list.length > 0) spans.set(rel, list);
  }
  return spans;
}

export function buildMainFnSpans(graph: GraphIR): Map<string, readonly { readonly start: number; readonly end: number }[]> {
  const spans = new Map<string, { readonly start: number; readonly end: number }[]>();
  for (const rel of Object.keys(graph.files)) {
    const list: { readonly start: number; readonly end: number }[] = [];
    for (const fn of ownGet(graph.files, rel)!.functions) {
      if (fn.topLevel && fn.owner === null && fn.name === "main") list.push({ start: fn.line, end: fn.endLine });
    }
    if (list.length > 0) spans.set(rel, list);
  }
  return spans;
}

export function isLineInSpans(spans: readonly { readonly start: number; readonly end: number }[] | undefined, line: number): boolean {
  return Boolean(spans?.some((s) => line >= s.start && line <= s.end));
}

export function isExcludedMainLine(
  rel: string,
  line: number,
  graph: GraphIR,
  mainSpans: ReadonlyMap<string, readonly { readonly start: number; readonly end: number }[]>,
  mainFnSpans: ReadonlyMap<string, readonly { readonly start: number; readonly end: number }[]>,
  entryDoors: readonly string[],
  libraryLayers: ReadonlySet<string>,
  strictEntryDoors: boolean,
  liveMainFiles?: ReadonlySet<string>,
): boolean {
  if (!isNonEntryLibraryFile(rel, graph, entryDoors, libraryLayers)) return false;
  if (isLineInSpans(mainSpans.get(rel), line)) return true;
  return strictEntryDoors && !liveMainFiles?.has(rel) && isLineInSpans(mainFnSpans.get(rel), line);
}

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function compileOptRegex(
  gw: JsonObject,
  key: "forbidden_imports" | "pattern",
  flags: string,
  name: string,
  addV: (rule: string, detail: string) => void,
): RegExp | null | "invalid" {
  const raw = gw[key];
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") {
    addV("contract_schema", `gateways['${name}'].${key} must be a regex string (fail-closed)`);
    return "invalid";
  }
  try { return new RegExp(raw, flags); } catch (exc) {
    addV("contract_schema", `gateways['${name}'] has invalid ${key} regex (fail-closed): ${String(exc)}`);
    return "invalid";
  }
}

function validateGatewayEntry(
  gw: unknown,
  idx: number,
  seenNames: Set<string>,
  knownLayers: ReadonlySet<string>,
  prodFiles: readonly string[],
  addV: (rule: string, detail: string) => void,
): { readonly name: string; readonly owners: readonly string[]; readonly scopes: ReadonlySet<string>; readonly impRe: RegExp | null; readonly patRe: RegExp | null } | null {
  if (!isPlainObject(gw) || typeof gw.name !== "string" || !gw.name.trim()) {
    addV("contract_schema", `contract.gateways[${idx}] must be an object with non-empty string 'name' (fail-closed)`);
    return null;
  }
  const name = gw.name;
  if (isForbiddenIdentifier(name)) {
    addV("contract_schema", `contract.gateways[${idx}].name '${name}' is a reserved prototype property name (fail-closed)`);
    return null;
  }
  if (seenNames.has(name)) {
    addV("contract_schema", `contract.gateways has duplicate gateway name '${name}' (fail-closed)`);
    return null;
  }
  seenNames.add(name);
  const rawOwners = gw.owners;
  if (!Array.isArray(rawOwners) || rawOwners.length === 0 || rawOwners.some((o) => typeof o !== "string" || !o.trim() || globHasTraversal(o) || o.startsWith("/") || o.startsWith("\\") || path.isAbsolute(o))) {
    addV("contract_schema", `gateways['${name}'].owners must be a non-empty list of repo-relative paths/globs without '..' (fail-closed)`);
    return null;
  }
  const owners = rawOwners as string[];
  const rawScopes = gw.scopes;
  if (!Array.isArray(rawScopes) || rawScopes.length === 0 || rawScopes.some((s) => typeof s !== "string" || !knownLayers.has(s))) {
    addV("contract_schema", `gateways['${name}'].scopes must be a non-empty list of known layer IDs (fail-closed)`);
    return null;
  }
  const impRe = compileOptRegex(gw, "forbidden_imports", "", name, addV);
  const patRe = compileOptRegex(gw, "pattern", "gm", name, addV);
  if (impRe === "invalid" || patRe === "invalid") return null;
  if (!impRe && !patRe) {
    addV("contract_schema", `gateways['${name}'] defines neither 'forbidden_imports' nor 'pattern' (fail-closed)`);
    return null;
  }
  for (const og of owners) {
    if (!prodFiles.some((f) => matchGlob(f, og))) {
      addV("gateway_zero_owner", `gateways['${name}'] owner glob '${og}' matches 0 non-test scanned files (fail-closed) | FIX: Point owners to an existing production module or remove the stale glob.`);
    }
  }
  return { name, owners, scopes: new Set<string>(rawScopes as string[]), impRe, patRe };
}

export function checkGatewayRules(
  graph: GraphIR,
  gatewayRules: unknown,
  knownLayers: ReadonlySet<string>,
  exGwList: readonly JsonObject[],
  exGwMap: ReadonlyMap<string, number>,
  exGwUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  if (!Array.isArray(gatewayRules)) {
    addV("contract_schema", "contract.gateways must be a JSON array (fail-closed)");
    return;
  }
  const invalidExc = validateScopedRuleExceptions(exGwList, "exceptions.gateways", "contract_schema", addV);
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const prodFiles = Object.keys(graph.files).filter((f) => !isTestOnly(f)).sort(cmpStr);
  const strippedMap = graph.stripped ?? {};
  const seenNames = new Set<string>();

  gatewayRules.forEach((rawGw, idx) => {
    const gw = validateGatewayEntry(rawGw, idx, seenNames, knownLayers, prodFiles, addV);
    if (!gw) return;
    const ownersStr = gw.owners.join(", ");
    for (const rel of prodFiles) {
      const info = ownGet(graph.files, rel)!;
      if (!info.layer || !gw.scopes.has(info.layer)) continue;
      if (gw.owners.some((og) => matchGlob(rel, og))) continue;
      reportScopedFileMatch({
        rel,
        info,
        ruleName: gw.name,
        impRe: gw.impRe,
        patRe: gw.patRe,
        strippedMap,
        excLabel: "exceptions.gateways",
        exList: exGwList,
        exMap: exGwMap,
        exUsed: exGwUsed,
        invalidExc,
        emitUnexcepted: (reason, f, layer) =>
          addV(
            "gateway_bypass",
            `${f} (${layer}) bypasses gateway '${gw.name}' (${reason}) | FIX: Route through approved gateway owner(s) [${ownersStr}] instead of direct ${reason}.`,
          ),
        emitScopedMiss: (kind, hit, f, layer) =>
          addV(
            "gateway_bypass",
            `${f} (${layer}) bypasses gateway '${gw.name}' (${kind === "import" ? `unexcepted import '${hit}'` : `unexcepted '${hit}'`}) | FIX: Route through approved gateway owner(s) [${ownersStr}] instead of direct '${hit}'.`,
          ),
        addV,
      });
    }
  });
}

export function checkWriteOnlyState(
  graph: GraphIR,
  contract: JsonObject,
  exWos: ReadonlyMap<string, number>,
  exWosUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  const db = contract.data_boundaries;
  if (!isPlainObject(db) || db.forbid_write_only_state !== true) return;
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  for (const st of graph.states) {
    if (isTestOnly(st.file)) continue;
    const prodWriters = st.writers.filter((w) => !isTestOnly(w.file));
    if (prodWriters.length === 0) continue;
    const prodReaders = st.readers.filter((r) => !isTestOnly(r.file));
    if (prodReaders.length > 0) continue;
    const exIdx = exWos.get(`${st.name}\0${st.file}`);
    if (exIdx !== undefined) {
      exWosUsed.add(exIdx);
      continue;
    }
    const writerFiles = [...new Set(prodWriters.map((w) => w.file))].sort(cmpStr);
    addV(
      "write_only_state",
      `${st.file}:${st.line} state '${st.name}' (${st.kind}) is written by [${writerFiles.join(", ")}] but has 0 production readers | FIX: Wire a production reader for '${st.name}' or remove the unused write-only state.`,
    );
  }
}

export function checkOrphanModules(
  graph: GraphIR,
  edges: readonly DependencyEdge[],
  contract: JsonObject,
  exOrphan: ReadonlyMap<string, number>,
  exOrphanUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  const hh = contract.hygiene;
  if (!isPlainObject(hh) || !("forbid_orphan_modules_layers" in hh)) return;
  const knownLayers = knownLayerIds(contract);
  const rawOrphan = hh.forbid_orphan_modules_layers;
  if (!Array.isArray(rawOrphan) || rawOrphan.some((x) => typeof x !== "string" || !knownLayers.has(x))) {
    addV("hygiene", "hygiene.forbid_orphan_modules_layers must be a list of known layer IDs (fail-closed)");
    return;
  }
  if (rawOrphan.length === 0) return;

  const orphanLayers = new Set<string>(rawOrphan as string[]);
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const entryDoors = getEntryDoorGlobs(contract);
  const doorFiles = new Set<string>(graph.doors.map((d) => d.file));
  const allFiles = Object.keys(graph.files).sort(cmpStr);

  const prodAdj = new Map<string, string[]>();
  const reachable = new Set<string>();
  const queue: string[] = [];
  const enqueue = (rel: string): void => {
    if (!reachable.has(rel)) { reachable.add(rel); queue.push(rel); }
  };

  for (const e of edges) {
    if (!Object.hasOwn(graph.files, e.to) || isTestOnly(e.to)) continue;
    if (Object.hasOwn(graph.files, e.from)) {
      if (isTestOnly(e.from)) continue;
      let next = prodAdj.get(e.from);
      if (!next) { next = []; prodAdj.set(e.from, next); }
      next.push(e.to);
    } else if (e.symbols.includes("<dir-symlink>") && e.fromLayer !== null && !orphanLayers.has(e.fromLayer)) {
      const dirProbe = e.from ? `${e.from}/__dir__` : "__dir__";
      if (!isTestOnly(dirProbe)) enqueue(e.to);
    }
  }

  const strictEntryDoors = hh.strict_entry_doors === true;
  for (const rel of allFiles) {
    if (isTestOnly(rel)) continue;
    const info = graph.files[rel]!;
    const inOrphanLayer = info.layer !== null && orphanLayers.has(info.layer);
    const isExplicitDoor = entryDoors.some((g) => matchGlob(rel, g));
    const isAutoDoor = !strictEntryDoors && (doorFiles.has(rel) || info.doors.length > 0);
    if ((info.layer !== null && !inOrphanLayer) || isExplicitDoor || isAutoDoor) enqueue(rel);
  }

  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    if (cur.endsWith(".py")) {
      let dir = path.posix.dirname(cur);
      while (dir && dir !== ".") {
        const initRel = `${dir}/__init__.py`;
        if (Object.hasOwn(graph.files, initRel) && !isTestOnly(initRel)) enqueue(initRel);
        const parent = path.posix.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    const nexts = prodAdj.get(cur);
    if (nexts) for (const nxt of nexts) enqueue(nxt);
  }

  for (const rel of allFiles) {
    if (isTestOnly(rel) || path.posix.basename(rel) === "__init__.py") continue;
    const info = graph.files[rel]!;
    if (!info.layer || !orphanLayers.has(info.layer) || reachable.has(rel)) continue;
    const exIdx = exOrphan.get(rel);
    if (exIdx !== undefined) { exOrphanUsed.add(exIdx); continue; }
    const importers = Object.hasOwn(graph.usedBy, rel) ? graph.usedBy[rel]! : [];
    const testImporters = importers.filter((imp) => isTestOnly(imp));
    const fixNote = testImporters.length > 0
      ? `Wire '${rel}' into production code (currently imported only by tests: ${testImporters.slice(0, 3).join(", ")}), mark it in entry_doors, or delete it.`
      : `Wire '${rel}' into production code, mark it in entry_doors if dynamically loaded, or delete the unused module.`;
    addV("orphan_module", `${rel} (${info.layer}) is unreachable from any production entrypoint or non-checked layer | FIX: ${fixNote}`);
  }
}

export function checkUnusedMethods(
  graph: GraphIR,
  contract: JsonObject,
  exUnusedMethods: ReadonlyMap<string, number>,
  exUnusedMethodsUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
  liveMainFiles?: ReadonlySet<string>,
): void {
  const hh = contract.hygiene;
  if (!isPlainObject(hh) || !("forbid_unused_methods_layers" in hh)) return;
  const knownLayers = knownLayerIds(contract);
  const rawLayers = hh.forbid_unused_methods_layers;
  if (!Array.isArray(rawLayers) || rawLayers.some((x) => typeof x !== "string" || !knownLayers.has(x))) {
    addV("hygiene", "hygiene.forbid_unused_methods_layers must be a list of known layer IDs (fail-closed)");
    return;
  }
  if (rawLayers.length === 0) return;

  const checkedLayers = new Set<string>(rawLayers as string[]);
  const strictEntryDoors = hh.strict_entry_doors === true;
  const strictLibLayers = strictEntryDoors ? collectStrictLibraryLayers(hh, checkedLayers) : checkedLayers;
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const entryDoors = getEntryDoorGlobs(contract);
  const isPublicApiAllowed = buildPublicApiAllowedPredicate(contract);
  const allFiles = Object.keys(graph.files).sort(cmpStr);

  const doorFnKeys = new Set<string>();
  if (!strictEntryDoors) {
    for (const d of graph.doors) {
      if (d.kind === "entrypoint" && d.symbol === "__main__") continue;
      if (d.symbol) doorFnKeys.add(`${d.file}\0${d.symbol}`);
    }
  }

  const prodMemberRefs = new Set<string>();
  for (const src of allFiles) {
    if (isTestOnly(src)) continue;
    const info = ownGet(graph.files, src)!;
    for (const m of info.memberRefs ?? []) prodMemberRefs.add(m);
    const isNonEntryLib = isNonEntryLibraryFile(src, graph, entryDoors, strictLibLayers);
    if (!strictEntryDoors || !isNonEntryLib || liveMainFiles?.has(src)) {
      for (const m of info.mainMemberRefs ?? []) prodMemberRefs.add(m);
    }
    if (!isNonEntryLib) {
      for (const m of info.mainGuardMemberRefs ?? []) prodMemberRefs.add(m);
    }
  }

  const testCallsByMethod = new Map<string, Set<string>>();
  for (const ce of graph.callEdges) {
    if (!isTestOnly(ce.fromFile)) continue;
    const k = `${ce.toFile}\0${ce.toFn}`;
    let s = testCallsByMethod.get(k);
    if (!s) { s = new Set(); testCallsByMethod.set(k, s); }
    s.add(ce.fromFile);
  }

  for (const rel of allFiles) {
    if (isTestOnly(rel) || isSkippedExportFile(rel) || isPublicApiAllowed(rel)) continue;
    if (entryDoors.some((g) => matchGlob(rel, g))) continue;
    const info = ownGet(graph.files, rel)!;
    if (!info.layer || !checkedLayers.has(info.layer)) continue;

    const classByName = new Map<string, (typeof info.types)[number]>();
    for (const t of info.types) {
      if (t.kind === "class" && !t.local) classByName.set(t.name, t);
    }

    for (const fn of info.functions) {
      if (fn.topLevel || !fn.owner || !fn.ownerPublic || fn.access !== "public") continue;
      if (fn.hasCustomDecorator || fn.isAccessor) continue;
      if ((fn.name.startsWith("__") && fn.name.endsWith("__")) || fn.name.startsWith("[")) continue;
      if (LIFECYCLE_METHOD_NAMES.has(fn.name) || fn.name.startsWith("visit_")) continue;
      const cls = classByName.get(fn.owner);
      if (!cls) continue;
      if (cls.bases.some((b) => { const nb = normalizeBaseTypeName(b); return nb.length > 0 && !TRIVIAL_METHOD_BASES.has(nb); })) continue;
      if (doorFnKeys.has(`${rel}\0${fn.name}`) || doorFnKeys.has(`${rel}\0${fn.owner}.${fn.name}`)) continue;
      if (prodMemberRefs.has(fn.name)) continue;

      const sym = `${fn.owner}.${fn.name}`;
      const exIdx = exUnusedMethods.get(`${rel}\0${sym}`);
      if (exIdx !== undefined) { exUnusedMethodsUsed.add(exIdx); continue; }
      const uniqTests = [...new Set([
        ...(testCallsByMethod.get(`${rel}\0${sym}`) ?? []),
        ...(testCallsByMethod.get(`${rel}\0${fn.name}`) ?? []),
      ])].sort(cmpStr);
      const testHint = uniqTests.length > 0 ? ` (referenced only by tests: ${uniqTests.slice(0, 3).join(", ")})` : "";
      const privHint = info.language === "python" ? `'_${fn.name}'` : `'private ${fn.name}'`;
      addV(
        "unused_method",
        `${rel}:${fn.line} (${info.layer}) public method '${sym}' has 0 production callers/references${testHint} | FIX: Wire '${sym}' into production code, make it private (${privHint}), or delete the dead method.`,
      );
    }
  }
}
