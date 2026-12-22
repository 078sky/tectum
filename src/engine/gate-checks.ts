/** Layer-edge, isolated-sibling, effect, and cycle contract checks over GraphIR. */

import { isPlainObject, isStrictInt, knownLayerIds } from "../core/contract.ts";
import { matchGlob } from "../core/glob.ts";
import { cmpStr, enumerateElementaryCycles, minRotation } from "../core/graph.ts";
import type { DependencyEdge, GraphIR, JsonObject } from "../core/ir.ts";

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

function siblingGroup(relPath: string, prefixGlob: string): readonly [string, string] | null {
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
  const invalidExc = new Set<number>();
  exEffectList.forEach((ex, idx) => {
    const unk = Object.keys(ex).filter((k) => !EFFECT_EXC_ALLOWED_KEYS.has(k)).sort(cmpStr);
    if (unk.length > 0) { invalidExc.add(idx); addV("effects", `exceptions.effects[${idx}] has unknown key(s) ${JSON.stringify(unk)} (fail-closed)`); }
    for (const sk of ["allowed_imports", "allowed_patterns"] as const) {
      if (sk in ex && (!Array.isArray(ex[sk]) || (ex[sk] as unknown[]).some((x) => typeof x !== "string"))) {
        invalidExc.add(idx);
        addV("effects", `exceptions.effects[${idx}]['${sk}'] must be a list of strings (fail-closed)`);
      }
    }
  });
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
    for (const rel of Object.keys(graph.files).sort(cmpStr)) {
      const info = ownGet(graph.files, rel)!;
      if (!info.layer || !forbLayers.has(info.layer)) continue;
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
      if (impHits.length === 0 && patHits.length === 0) continue;
      const exIdx = exEffectMap.get(`${eff.name}\0${rel}`);
      if (exIdx === undefined || invalidExc.has(exIdx)) {
        const reason = impHits.length > 0 ? `imports '${impHits[0]}'` : `matches '${patHits[0]![1]}'`;
        addV("effect", `${rel} (${info.layer}) violates effect rule '${eff.name}' (${reason}) | FIX: Move side-effectful code out of ${info.layer}.`);
        continue;
      }
      const ex = exEffectList[exIdx]!;
      if (!("allowed_imports" in ex) && !("allowed_patterns" in ex)) { exEffectUsed.add(exIdx); continue; }
      const aImps = new Set((Array.isArray(ex.allowed_imports) ? ex.allowed_imports : []) as string[]);
      const rawAPats = (Array.isArray(ex.allowed_patterns) ? ex.allowed_patterns : []) as string[];
      const aPats = new Set(rawAPats.map((p) => p.replace(/\s+/g, "")));
      const uImps = new Set<string>();
      const uPats = new Set<string>();
      for (const m of impHits) if (aImps.has(m)) uImps.add(m); else addV("effect", `${rel} (${info.layer}) violates effect rule '${eff.name}' (unexcepted import '${m}')`);
      for (const [np, disp] of patHits) if (aPats.has(np)) uPats.add(np); else addV("effect", `${rel} (${info.layer}) violates effect rule '${eff.name}' (unexcepted '${disp}')`);
      if (uImps.size > 0 || uPats.size > 0) exEffectUsed.add(exIdx);
      for (const ai of [...aImps].sort(cmpStr)) {
        if (!uImps.has(ai)) addV("stale_exception", `exceptions.effects[${exIdx}].allowed_imports entry '${ai}' in ${rel} matches 0 violations — delete it`);
      }
      for (const ap of rawAPats) {
        if (!uPats.has(ap.replace(/\s+/g, ""))) addV("stale_exception", `exceptions.effects[${exIdx}].allowed_patterns entry '${ap}' in ${rel} matches 0 violations — delete it`);
      }
    }
  });
}

export function checkLayerCycles(
  graph: GraphIR,
  adjAll: Readonly<Record<string, readonly string[]>>,
  adjVal: Readonly<Record<string, readonly string[]>>,
  contract: JsonObject,
  cy: CycleAllowances,
  addV: (rule: string, detail: string) => void,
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
  for (const cyc of enumerateElementaryCycles(allNodes, adjVal, maxC, truncV)) record(cyc, "runtime value cycle", true);
  for (const scc of truncV) addV("cycle", `value-cycle SCC (${scc.length} files: ${scc.slice(0, 5).join(", ")}) exceeded max_cycles_per_scc=${maxC} (fail-closed)`);

  const frozenSet = new Set(allNodes.filter((f) => rawFrozen.some((g) => matchGlob(f, g))));
  if (frozenSet.size > 0) {
    const truncT: string[][] = [];
    for (const cyc of enumerateElementaryCycles(allNodes, adjAll, maxC, truncT)) {
      if (cyc.some((f) => frozenSet.has(f))) record(cyc, "frozen type cycle", false);
    }
    for (const scc of truncT) {
      if (scc.some((f) => frozenSet.has(f))) {
        addV("cycle", `type-cycle SCC (${scc.length} files) exceeded max_cycles_per_scc=${maxC} (fail-closed)`);
      }
    }
  }
  if (strictLayers.size > 0) {
    const strictNodes = allNodes.filter((f) => strictLayers.has(ownGet(graph.files, f)?.layer ?? ""));
    const strictNodeSet = new Set(strictNodes);
    const adjStrict = Object.create(null) as Record<string, string[]>;
    for (const f of strictNodes) adjStrict[f] = (ownGet(adjAll, f) ?? []).filter((t) => strictNodeSet.has(t));
    const truncS: string[][] = [];
    for (const cyc of enumerateElementaryCycles(strictNodes, adjStrict, maxC, truncS)) {
      record(cyc, "strict type cycle", false);
    }
    for (const scc of truncS) {
      addV("cycle", `strict type-cycle SCC (${scc.length} files: ${scc.slice(0, 5).join(", ")}) exceeded max_cycles_per_scc=${maxC} (fail-closed)`);
    }
  }
}
