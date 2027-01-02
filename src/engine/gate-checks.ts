/** Layer-edge, isolated-sibling, effect, and cycle contract checks over GraphIR. */

import { isPlainObject, isStrictInt, knownLayerIds } from "../core/contract.ts";
import { matchGlob } from "../core/glob.ts";
import { cmpStr, enumerateElementaryCycles, minRotation } from "../core/graph.ts";
import type { DependencyEdge, GraphIR, JsonObject, TruncatedScc } from "../core/ir.ts";

const EFFECT_EXC_ALLOWED_KEYS = new Set(["rule", "file", "allowed_imports", "allowed_patterns", "reason", "note", "owner", "expires"]);

export interface CycleAllowances {
  readonly exList: readonly JsonObject[];
  readonly exByKey: ReadonlyMap<string, number[]>;
  readonly exUsed: Set<number>;
  readonly allowed: readonly JsonObject[];
  readonly allowedByKey: ReadonlyMap<string, number[]>;
  readonly allowedUsed: Set<number>;
}

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

export function siblingGroup(relPath: string, prefixGlob: string): readonly [string, string] | null {
  const base = `${prefixGlob.slice(0, -2).replace(/\/+$/, "")}/`;
  if (!relPath.startsWith(base)) return null;
  const rest = relPath.slice(base.length);
  const slash = rest.indexOf("/");
  return slash === -1 ? null : [base.slice(0, -1), rest.slice(0, slash)];
}

function flatInSiblingRoot(relPath: string, prefixGlob: string): string | null {
  const base = `${prefixGlob.slice(0, -2).replace(/\/+$/, "")}/`;
  return relPath.startsWith(base) && !relPath.slice(base.length).includes("/") ? base.slice(0, -1) : null;
}

function mapToNullRecord(m: ReadonlyMap<string, string[]>): Record<string, string[]> {
  const rec = Object.create(null) as Record<string, string[]>;
  for (const [k, v] of m) rec[k] = v;
  return rec;
}

export function checkLayerEdges(
  edges: readonly DependencyEdge[],
  layerAllow: ReadonlyMap<string, ReadonlySet<string>>,
  isolatedGlobs: readonly string[],
  exLayerMap: ReadonlyMap<string, number>,
  exLayerUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
): { readonly adjAll: Record<string, string[]>; readonly adjVal: Record<string, string[]> } {
  const adjAllMap = new Map<string, string[]>();
  const adjValMap = new Map<string, string[]>();
  const flatFams = new Map<string, Map<string, Set<string>>>();
  const flatAdj = new Map<string, Map<string, Set<string>>>();

  for (const e of edges) {
    const allList = adjAllMap.get(e.from) ?? [];
    adjAllMap.set(e.from, allList);
    allList.push(e.to);
    if (e.value) {
      const valList = adjValMap.get(e.from) ?? [];
      adjValMap.set(e.from, valList);
      valList.push(e.to);
    }
    for (const iso of isolatedGlobs) {
      const g1 = siblingGroup(e.from, iso);
      const g2 = siblingGroup(e.to, iso);
      if (g1 && g2 && g1[0] === g2[0] && g1[1] !== g2[1]) {
        const idx = exLayerMap.get(`${e.from}\0${e.to}`);
        if (idx !== undefined) exLayerUsed.add(idx);
        else addV("isolated_sibling", `${e.from} -> ${e.to} (${g1[1]} -> ${g2[1]} via ${e.symbols.slice(0, 4).join(", ")}${e.value ? "" : ", type-only"}) | FIX: Sibling families under '${g1[0]}' cannot import each other.`);
      }
      const f1 = flatInSiblingRoot(e.from, iso);
      const f2 = flatInSiblingRoot(e.to, iso);
      if (f1 && g2 && g2[0] === f1) {
        const m = flatFams.get(f1) ?? new Map<string, Set<string>>();
        flatFams.set(f1, m);
        const s = m.get(e.from) ?? new Set<string>();
        s.add(g2[1]);
        m.set(e.from, s);
      }
      if (f2 && g1 && g1[0] === f2) {
        const m = flatFams.get(f2) ?? new Map<string, Set<string>>();
        flatFams.set(f2, m);
        const s = m.get(e.to) ?? new Set<string>();
        s.add(g1[1]);
        m.set(e.to, s);
      }
      if (f1 && f2 && f1 === f2 && e.from !== e.to) {
        const m = flatAdj.get(f1) ?? new Map<string, Set<string>>();
        flatAdj.set(f1, m);
        (m.get(e.from) ?? m.set(e.from, new Set()).get(e.from)!).add(e.to);
        (m.get(e.to) ?? m.set(e.to, new Set()).get(e.to)!).add(e.from);
      }
    }
    if (e.fromLayer && e.toLayer && e.fromLayer !== e.toLayer && !layerAllow.get(e.fromLayer)?.has(e.toLayer)) {
      const idx = exLayerMap.get(`${e.from}\0${e.to}`);
      if (idx !== undefined) exLayerUsed.add(idx);
      else {
        const allowedT = [...(layerAllow.get(e.fromLayer) ?? [])].sort(cmpStr).join(", ") || "NONE";
        addV("layer_edge", `${e.from} (${e.fromLayer}) -> ${e.to} (${e.toLayer}) via [${e.symbols.slice(0, 4).join(", ")}] | FIX: Allowed targets for ${e.fromLayer}: [${allowedT}].`);
      }
    }
  }
  for (const flatRoot of [...new Set([...flatFams.keys(), ...flatAdj.keys()])].sort(cmpStr)) {
    const fams = flatFams.get(flatRoot) ?? new Map<string, Set<string>>();
    const adj = flatAdj.get(flatRoot) ?? new Map<string, Set<string>>();
    const visited = new Set<string>();
    for (const startF of [...new Set([...fams.keys(), ...adj.keys()])].sort(cmpStr)) {
      if (visited.has(startF)) continue;
      const comp: string[] = [];
      const q = [startF];
      visited.add(startF);
      while (q.length > 0) {
        const cur = q.shift()!;
        comp.push(cur);
        for (const nxt of [...(adj.get(cur) ?? [])].sort(cmpStr)) {
          if (!visited.has(nxt)) { visited.add(nxt); q.push(nxt); }
        }
      }
      const touched = new Set<string>();
      for (const f of comp) for (const fam of fams.get(f) ?? []) touched.add(fam);
      if (touched.size > 1) {
        comp.sort(cmpStr);
        addV("isolated_sibling", `${comp.join(" <-> ")} is a flat bridge in '${flatRoot}' touching multiple sibling families: ${JSON.stringify([...touched].sort(cmpStr))}`);
      }
    }
  }
  return { adjAll: mapToNullRecord(adjAllMap), adjVal: mapToNullRecord(adjValMap) };
}

function matchForbiddenImports(imports: GraphIR["files"][string]["imports"], impRe: RegExp): string[] {
  const hits: string[] = [];
  const seen = new Set<string>();
  for (const im of imports) {
    if (impRe.test(im.module) || (im.topModule && impRe.test(im.topModule))) {
      if (!seen.has(im.module)) { seen.add(im.module); hits.push(im.module); }
    } else if (im.module && im.names.length > 0) {
      for (const nm of im.names) {
        if (!nm || nm === "*") continue;
        const qual = `${im.module}.${nm}`;
        if (impRe.test(qual) && !seen.has(qual)) {
          seen.add(qual);
          hits.push(qual);
        }
      }
    }
  }
  return hits;
}

export function validateScopedRuleExceptions(
  exList: readonly JsonObject[],
  excLabel: string,
  schemaRule: string,
  addV: (rule: string, detail: string) => void,
): Set<number> {
  const invalidExc = new Set<number>();
  exList.forEach((ex, idx) => {
    const unk = Object.keys(ex).filter((k) => !EFFECT_EXC_ALLOWED_KEYS.has(k)).sort(cmpStr);
    if (unk.length > 0) {
      invalidExc.add(idx);
      addV(schemaRule, `${excLabel}[${idx}] has unknown key(s) ${JSON.stringify(unk)} (fail-closed)`);
    }
    for (const sk of ["allowed_imports", "allowed_patterns"] as const) {
      if (sk in ex && (!Array.isArray(ex[sk]) || (ex[sk] as unknown[]).some((x) => typeof x !== "string"))) {
        invalidExc.add(idx);
        addV(schemaRule, `${excLabel}[${idx}]['${sk}'] must be a list of strings (fail-closed)`);
      }
    }
  });
  return invalidExc;
}

export function reportScopedFileMatch(
  opts: {
    readonly rel: string;
    readonly info: GraphIR["files"][string];
    readonly ruleName: string;
    readonly impRe: RegExp | null;
    readonly patRe: RegExp | null;
    readonly strippedMap: Readonly<Record<string, string>>;
    readonly excLabel: string;
    readonly exList: readonly JsonObject[];
    readonly exMap: ReadonlyMap<string, number>;
    readonly exUsed: Set<number>;
    readonly invalidExc: ReadonlySet<number>;
    readonly emitUnexcepted: (reason: string, rel: string, layer: string) => void;
    readonly emitScopedMiss: (kind: "import" | "pattern", hit: string, rel: string, layer: string) => void;
    readonly addV: (rule: string, detail: string) => void;
  },
): void {
  const { rel, info, ruleName, impRe, patRe, strippedMap, excLabel, exList, exMap, exUsed, invalidExc, emitUnexcepted, emitScopedMiss, addV } = opts;
  const impHits = impRe ? matchForbiddenImports(info.imports, impRe) : [];
  const patHits: [string, string][] = [];
  if (patRe) {
    const seen = new Set<string>();
    patRe.lastIndex = 0;
    const text = ownGet(strippedMap, rel) ?? "";
    for (const m of text.matchAll(patRe)) {
      const disp = m[0].trim();
      const np = disp.replace(/\s+/g, "");
      if (!seen.has(np)) { seen.add(np); patHits.push([np, disp]); }
    }
  }
  if (impHits.length === 0 && patHits.length === 0) return;
  const layer = info.layer ?? "UNASSIGNED";
  const exIdx = exMap.get(`${ruleName}\0${rel}`);
  if (exIdx === undefined || invalidExc.has(exIdx)) {
    const reason = impHits.length > 0 ? `imports '${impHits[0]}'` : `matches '${patHits[0]![1]}'`;
    emitUnexcepted(reason, rel, layer);
    return;
  }
  const ex = exList[exIdx]!;
  if (!("allowed_imports" in ex) && !("allowed_patterns" in ex)) { exUsed.add(exIdx); return; }
  const aImps = new Set((Array.isArray(ex.allowed_imports) ? ex.allowed_imports : []) as string[]);
  const rawAPats = (Array.isArray(ex.allowed_patterns) ? ex.allowed_patterns : []) as string[];
  const aPats = new Set(rawAPats.map((p) => p.replace(/\s+/g, "")));
  const uImps = new Set<string>();
  const uPats = new Set<string>();
  for (const m of impHits) if (aImps.has(m)) uImps.add(m); else emitScopedMiss("import", m, rel, layer);
  for (const [np, disp] of patHits) if (aPats.has(np)) uPats.add(np); else emitScopedMiss("pattern", disp, rel, layer);
  if (uImps.size > 0 || uPats.size > 0) exUsed.add(exIdx);
  for (const ai of [...aImps].sort(cmpStr)) {
    if (!uImps.has(ai)) addV("stale_exception", `${excLabel}[${exIdx}].allowed_imports entry '${ai}' in ${rel} matches 0 violations — delete it`);
  }
  for (const ap of rawAPats) {
    if (!uPats.has(ap.replace(/\s+/g, ""))) addV("stale_exception", `${excLabel}[${exIdx}].allowed_patterns entry '${ap}' in ${rel} matches 0 violations — delete it`);
  }
}

export function checkEffectRules(
  graph: GraphIR,
  effectRules: unknown,
  knownLayers: ReadonlySet<string>,
  exEffectList: readonly JsonObject[],
  exEffectMap: ReadonlyMap<string, number>,
  exEffectUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
): void {
  if (!Array.isArray(effectRules)) {
    addV("effects", "contract.effects must be a JSON array (fail-closed)");
    return;
  }
  const invalidExc = validateScopedRuleExceptions(exEffectList, "exceptions.effects", "effects", addV);
  const strippedMap = graph.stripped ?? {};
  effectRules.forEach((eff, idxE) => {
    if (!isPlainObject(eff) || typeof eff.name !== "string" || !eff.name.trim()) {
      addV("effects", `contract.effects[${idxE}] missing string 'name' (fail-closed)`);
      return;
    }
    const rawFl = eff.forbidden_layers;
    if (!Array.isArray(rawFl) || rawFl.length === 0 || rawFl.some((x) => typeof x !== "string" || !knownLayers.has(x))) {
      addV("effects", `effects['${eff.name}'].forbidden_layers is invalid or references unknown layer (fail-closed)`);
      return;
    }
    const forbLayers = new Set<string>(rawFl as string[]);
    let impRe: RegExp | null = null;
    let patRe: RegExp | null = null;
    if ("forbidden_imports" in eff && eff.forbidden_imports !== undefined && eff.forbidden_imports !== null && eff.forbidden_imports !== "") {
      if (typeof eff.forbidden_imports !== "string") {
        addV("effects", `effects['${eff.name}'].forbidden_imports must be a regex string (fail-closed)`);
        return;
      }
      try { impRe = new RegExp(eff.forbidden_imports); } catch (exc) {
        addV("effects", `effects['${eff.name}'] has invalid regex (fail-closed): ${String(exc)}`);
        return;
      }
    }
    if ("pattern" in eff && eff.pattern !== undefined && eff.pattern !== null && eff.pattern !== "") {
      if (typeof eff.pattern !== "string") {
        addV("effects", `effects['${eff.name}'].pattern must be a regex string (fail-closed)`);
        return;
      }
      try { patRe = new RegExp(eff.pattern, "gm"); } catch (exc) {
        addV("effects", `effects['${eff.name}'] has invalid regex (fail-closed): ${String(exc)}`);
        return;
      }
    }
    if (!impRe && !patRe) {
      addV("effects", `effects['${eff.name}'] defines neither 'forbidden_imports' nor 'pattern' (fail-closed)`);
      return;
    }
    const effName = eff.name;
    for (const rel of Object.keys(graph.files).sort(cmpStr)) {
      const info = ownGet(graph.files, rel)!;
      if (!info.layer || !forbLayers.has(info.layer)) continue;
      reportScopedFileMatch({
        rel,
        info,
        ruleName: effName,
        impRe,
        patRe,
        strippedMap,
        excLabel: "exceptions.effects",
        exList: exEffectList,
        exMap: exEffectMap,
        exUsed: exEffectUsed,
        invalidExc,
        emitUnexcepted: (reason, f, layer) =>
          addV("effect", `${f} (${layer}) violates effect rule '${effName}' (${reason}) | FIX: Move side-effectful code out of ${layer}.`),
        emitScopedMiss: (kind, hit, f, layer) =>
          addV("effect", `${f} (${layer}) violates effect rule '${effName}' (${kind === "import" ? `unexcepted import '${hit}'` : `unexcepted '${hit}'`})`),
        addV,
      });
    }
  });
}

function shortestCycleWitness(
  start: string,
  sccSet: ReadonlySet<string>,
  adj: Readonly<Record<string, readonly string[]>>,
): string[] {
  const prev = new Map<string, string>();
  const q: string[] = [];
  for (const nb of ownGet(adj, start) ?? []) {
    if (!sccSet.has(nb)) continue;
    if (nb === start) return [start, start];
    if (!prev.has(nb)) {
      prev.set(nb, start);
      q.push(nb);
    }
  }
  let qi = 0;
  while (qi < q.length) {
    const u = q[qi++]!;
    for (const nb of ownGet(adj, u) ?? []) {
      if (!sccSet.has(nb)) continue;
      if (nb === start) {
        const pathRev = [start, u];
        let cur = u;
        while (cur !== start) {
          const p = prev.get(cur);
          if (!p) break;
          pathRev.push(p);
          cur = p;
        }
        return pathRev.reverse();
      }
      if (!prev.has(nb)) {
        prev.set(nb, u);
        q.push(nb);
      }
    }
  }
  return [];
}

export function reconcileTruncatedSccs(
  graph: GraphIR,
  truncatedSccs: readonly TruncatedScc[],
  baselinedSccs: Readonly<Record<string, readonly string[]>> | undefined,
  addV: (rule: string, detail: string) => void,
  renameNewToOld?: ReadonlyMap<string, string>,
): number {
  if (truncatedSccs.length === 0) return 0;
  const adjVal: Record<string, string[]> = Object.create(null);
  const adjAll: Record<string, string[]> = Object.create(null);
  for (const e of graph.edges) {
    const allList = adjAll[e.from] ?? [];
    adjAll[e.from] = allList;
    allList.push(e.to);
    if (e.value) {
      const valList = adjVal[e.from] ?? [];
      adjVal[e.from] = valList;
      valList.push(e.to);
    }
  }
  const baseByKind = new Map<string, ReadonlySet<string>[]>();
  if (baselinedSccs) {
    for (const [k, ms] of Object.entries(baselinedSccs)) {
      const kind = k.split(":")[0] ?? "";
      const list = baseByKind.get(kind) ?? [];
      list.push(new Set(ms));
      baseByKind.set(kind, list);
    }
  }
  const inBase = (pool: ReadonlySet<string>, file: string): boolean => {
    if (pool.has(file)) return true;
    const oldPath = renameNewToOld?.get(file);
    return Boolean(oldPath && pool.has(oldPath));
  };
  let baselined = 0;
  for (const scc of truncatedSccs) {
    const lbl = scc.kind === "value" ? "value-cycle" : (scc.kind === "strict" ? "strict type-cycle" : "type-cycle");
    const adj = scc.kind === "value" ? adjVal : adjAll;
    const pools = baseByKind.get(scc.kind) ?? [];
    if (pools.length > 0) {
      let bestBase = pools[0]!;
      let bestOverlap = -1;
      for (const p of pools) {
        let ov = 0;
        for (const f of scc.members) if (inBase(p, f)) ov += 1;
        if (ov > bestOverlap) { bestOverlap = ov; bestBase = p; }
      }
      const added = scc.members.filter((f) => !inBase(bestBase, f));
      if (added.length === 0) {
        baselined += 1;
        continue;
      }
      const sccSet = new Set(scc.members);
      const w = shortestCycleWitness(added[0]!, sccSet, adj);
      const wTxt = w.length > 0 ? `. Shortest cycle: ${w.join(" -> ")}` : "";
      const outInScc = [...new Set((adj[added[0]!] ?? []).filter((t) => t !== added[0] && sccSet.has(t)))].sort(cmpStr);
      const outTxt =
        outInScc.length > 1
          ? `. Outgoing SCC imports from ${added[0]}: ${outInScc.slice(0, 6).join(", ")}${outInScc.length > 6 ? ` (+${outInScc.length - 6} more)` : ""}`
          : "";
      addV("cycle", `${lbl} SCC expanded (+${added.length} file(s): ${added.slice(0, 5).join(", ")}; ${bestBase.size} -> ${scc.members.length} files)${wTxt}${outTxt} | FIX: Break this cycle via a lower layer, import type, or dependency inversion.`);
      continue;
    }
    const w = scc.witness && scc.witness.length > 0 ? scc.witness : shortestCycleWitness(scc.members[0]!, new Set(scc.members), adj);
    const wTxt = w.length > 0 ? `. Shortest cycle: ${w.join(" -> ")}` : "";
    addV("cycle", `${lbl} SCC (${scc.members.length} files: ${scc.members.slice(0, 5).join(", ")}) exceeded max_cycles_per_scc=${scc.maxCycles}${wTxt} (fail-closed)`);
  }
  return baselined;
}

export function checkLayerCycles(
  graph: GraphIR,
  adjAll: Readonly<Record<string, readonly string[]>>,
  adjVal: Readonly<Record<string, readonly string[]>>,
  contract: JsonObject,
  cy: CycleAllowances,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
  truncatedSccsOut?: TruncatedScc[],
): void {
  const { exList: exCycleList, exByKey: exCycleByKey, exUsed: exCycleUsed, allowed: allowedCycles, allowedByKey: allowedCycleByKey, allowedUsed: allowedCycleUsed } = cy;
  const knownLayers = knownLayerIds(contract);
  const rawStrict = "strict_type_cycle_layers" in contract ? contract.strict_type_cycle_layers : [];
  const strictLayers = new Set<string>();
  if (!Array.isArray(rawStrict) || rawStrict.some((x) => typeof x !== "string" || !knownLayers.has(x))) {
    addV("cycle", "contract.strict_type_cycle_layers must be a list of known layer IDs (fail-closed)");
  } else {
    for (const lid of rawStrict) strictLayers.add(lid);
  }
  const rawFrozen = Array.isArray(contract.frozen) ? contract.frozen.filter((g): g is string => typeof g === "string") : [];
  const rawMaxC = "max_cycles_per_scc" in contract ? contract.max_cycles_per_scc : 256;
  let maxC = 256;
  if (isStrictInt(rawMaxC) && rawMaxC > 0) {
    maxC = rawMaxC;
  } else {
    addV("cycle", "contract.max_cycles_per_scc must be a positive int (fail-closed)");
  }

  const allNodes = Object.keys(graph.files).sort(cmpStr);
  const reported = new Set<string>();
  const matchEntry = (entries: readonly JsonObject[], byKey: ReadonlyMap<string, number[]>, ckey: string, rotKey: string): number | null => {
    for (const i of byKey.get(ckey) ?? []) {
      const ent = entries[i]!;
      if (ent.directed === true && minRotation(ent.files as string[]).join("\0") !== rotKey) continue;
      return i;
    }
    return null;
  };
  const record = (cycle: readonly string[], kind: string, isValue: boolean): void => {
    if (isTestOnlyFile && cycle.every(isTestOnlyFile)) return;
    const rot = minRotation(cycle);
    const rotKey = rot.join("\0");
    if (reported.has(rotKey)) return;
    reported.add(rotKey);
    const ckey = [...cycle].sort(cmpStr).join(" <-> ");
    for (const [entries, byKey, used, lbl] of [
      [allowedCycles, allowedCycleByKey, allowedCycleUsed, "allowed_cycle"],
      [exCycleList, exCycleByKey, exCycleUsed, "exception"],
    ] as const) {
      const idx = matchEntry(entries, byKey, ckey, rotKey);
      if (idx !== null) {
        used.add(idx);
        if (entries[idx]!.kind === "type" && isValue) {
          addV("cycle", `${rot.join(" -> ")} -> ${rot[0]} (runtime value cycle — escalated from type-only ${lbl})`);
        }
        return;
      }
    }
    addV("cycle", `${rot.join(" -> ")} -> ${rot[0]} (${kind}) | FIX: Break the cycle via a lower layer, import type, or dependency inversion.`);
  };

  const truncV: string[][] = [];
  const rawValCycles = enumerateElementaryCycles(allNodes, adjVal, maxC, truncV);
  const truncVNodes = new Set(truncV.flat());
  for (const cyc of rawValCycles) {
    if (!cyc.some((f) => truncVNodes.has(f))) record(cyc, "runtime value cycle", true);
  }
  for (const scc of truncV) {
    if (isTestOnlyFile && scc.every(isTestOnlyFile)) continue;
    const sorted = [...scc].sort(cmpStr);
    const witness = shortestCycleWitness(sorted[0]!, new Set(sorted), adjVal);
    if (truncatedSccsOut) truncatedSccsOut.push({ kind: "value", members: sorted, maxCycles: maxC, witness });
    else addV("cycle", `value-cycle SCC (${sorted.length} files: ${sorted.slice(0, 5).join(", ")}) exceeded max_cycles_per_scc=${maxC} (fail-closed)`);
  }

  const frozenSet = new Set(allNodes.filter((f) => rawFrozen.some((g) => matchGlob(f, g))));
  if (frozenSet.size > 0) {
    const truncT: string[][] = [];
    const rawTypeCycles = enumerateElementaryCycles(allNodes, adjAll, maxC, truncT);
    const truncTNodes = new Set(truncT.flat());
    for (const cyc of rawTypeCycles) {
      if (!cyc.some((f) => truncTNodes.has(f)) && cyc.some((f) => frozenSet.has(f))) record(cyc, "frozen type cycle", false);
    }
    for (const scc of truncT) {
      if (scc.some((f) => frozenSet.has(f))) {
        const sorted = [...scc].sort(cmpStr);
        const witness = shortestCycleWitness(sorted[0]!, new Set(sorted), adjAll);
        if (truncatedSccsOut) truncatedSccsOut.push({ kind: "type", members: sorted, maxCycles: maxC, witness });
        else addV("cycle", `type-cycle SCC (${sorted.length} files) exceeded max_cycles_per_scc=${maxC} (fail-closed)`);
      }
    }
  }
  if (strictLayers.size > 0) {
    const strictNodes = allNodes.filter((f) => strictLayers.has(ownGet(graph.files, f)?.layer ?? ""));
    const strictNodeSet = new Set(strictNodes);
    const adjStrict = Object.create(null) as Record<string, string[]>;
    for (const f of strictNodes) adjStrict[f] = (ownGet(adjAll, f) ?? []).filter((t) => strictNodeSet.has(t));
    const truncS: string[][] = [];
    const rawStrictCycles = enumerateElementaryCycles(strictNodes, adjStrict, maxC, truncS);
    const truncSNodes = new Set(truncS.flat());
    for (const cyc of rawStrictCycles) {
      if (!cyc.some((f) => truncSNodes.has(f))) record(cyc, "strict type cycle", false);
    }
    for (const scc of truncS) {
      const sorted = [...scc].sort(cmpStr);
      const witness = shortestCycleWitness(sorted[0]!, new Set(sorted), adjStrict);
      if (truncatedSccsOut) truncatedSccsOut.push({ kind: "strict", members: sorted, maxCycles: maxC, witness });
      else addV("cycle", `strict type-cycle SCC (${sorted.length} files: ${sorted.slice(0, 5).join(", ")}) exceeded max_cycles_per_scc=${maxC} (fail-closed)`);
    }
  }
}
