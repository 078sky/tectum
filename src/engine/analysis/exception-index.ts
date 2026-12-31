/** Exception schema indexing, stale-exception detection, and debt count aggregation for the contract gate. */

import { cmpStr } from "../../core/graph.ts";
import type { JsonObject } from "../../core/ir.ts";

function indexPairMap(
  list: readonly JsonObject[],
  kind: string,
  keys: readonly [string, string, string, string],
  addV: (rule: string, detail: string) => void,
): Map<string, number> {
  const m = new Map<string, number>();
  list.forEach((e, i) => {
    const [fa, sa, fb, sb] = keys;
    if (typeof e[fa] === "string" && typeof e[sa] === "string" && typeof e[fb] === "string" && typeof e[sb] === "string") {
      m.set([`${e[fa]}:${e[sa]}`, `${e[fb]}:${e[sb]}`].sort(cmpStr).join("\0"), i);
    } else addV("contract_schema", `exceptions.${kind}[${i}] requires string ${keys.join("/")} (fail-closed)`);
  });
  return m;
}

function indexFieldMap(
  list: readonly JsonObject[],
  kind: string,
  fields: readonly string[],
  nonEmpty: boolean,
  addV: (rule: string, detail: string) => void,
): { readonly list: readonly JsonObject[]; readonly used: Set<number>; readonly map: Map<string, number> } {
  const used = new Set<number>();
  const map = new Map<string, number>();
  const reqDesc = fields.map((f) => `'${f}'`).join(" and ");
  list.forEach((e, i) => {
    const vals: string[] = [];
    for (const f of fields) {
      const v = e[f];
      if (typeof v !== "string" || (nonEmpty && v.trim().length === 0)) {
        addV("contract_schema", `exceptions.${kind}[${i}] requires ${nonEmpty ? "non-empty " : ""}string ${reqDesc} (fail-closed)`);
        return;
      }
      vals.push(v);
    }
    map.set(vals.join("\0"), i);
  });
  return { list, used, map };
}

function indexStateMap(
  list: readonly JsonObject[],
  kind: string,
  addV: (rule: string, detail: string) => void,
): { readonly list: readonly JsonObject[]; readonly used: Set<number>; readonly map: Map<string, number> } {
  const used = new Set<number>();
  const map = new Map<string, number>();
  list.forEach((e, i) => {
    const nm = "name" in e ? e.name : e.state;
    if (typeof nm === "string" && typeof e.file === "string") map.set(`${nm}\0${e.file}`, i);
    else addV("contract_schema", `exceptions.${kind}[${i}] requires string 'name'/'state' and 'file' (fail-closed)`);
  });
  return { list, used, map };
}

export function indexExceptions(
  exceptionLists: Readonly<Record<string, JsonObject[]>>,
  allowedCycles: readonly JsonObject[],
  addV: (rule: string, detail: string) => void,
) {
  const exLayer = indexFieldMap(exceptionLists.layer_edges ?? [], "layer_edges", ["from", "to"], false, addV);
  const exCycleList = exceptionLists.cycles ?? [], exCycleUsed = new Set<number>(), exCycleByKey = new Map<string, number[]>();
  exCycleList.forEach((e, i) => {
    if (Array.isArray(e.files) && e.files.length >= 2 && e.files.every((f) => typeof f === "string")) {
      const k = (e.files as string[]).slice().sort(cmpStr).join(" <-> ");
      (exCycleByKey.get(k) ?? exCycleByKey.set(k, []).get(k)!).push(i);
    } else addV("contract_schema", `exceptions.cycles[${i}] requires 'files' (>=2 strings) (fail-closed)`);
  });
  const allowedCycleUsed = new Set<number>(), allowedCycleByKey = new Map<string, number[]>();
  allowedCycles.forEach((e, i) => {
    const k = (e.files as string[]).slice().sort(cmpStr).join(" <-> ");
    (allowedCycleByKey.get(k) ?? allowedCycleByKey.set(k, []).get(k)!).push(i);
  });
  const exEffect = indexFieldMap(exceptionLists.effects ?? [], "effects", ["rule", "file"], false, addV);
  const exGw = indexFieldMap(exceptionLists.gateways ?? [], "gateways", ["rule", "file"], false, addV);
  const exNamingList = exceptionLists.naming ?? [], exNamingUsed = new Set<number>(), exNamingMap = new Map<string, number>();
  exNamingList.forEach((e, i) => {
    if (typeof e.rule === "string" && typeof e.file === "string") {
      if ("symbol" in e && e.symbol !== undefined && typeof e.symbol !== "string") {
        addV("contract_schema", `exceptions.naming[${i}].symbol must be a string when present (fail-closed)`);
      } else exNamingMap.set(`${e.rule}\0${e.file}\0${typeof e.symbol === "string" ? e.symbol : ""}`, i);
    } else addV("contract_schema", `exceptions.naming[${i}] requires string 'rule' and 'file' (fail-closed)`);
  });
  const exTdupList = exceptionLists.type_duplicates ?? [], exTdupUsed = new Set<number>();
  const exTdupMap = indexPairMap(exTdupList, "type_duplicates", ["file_a", "type_a", "file_b", "type_b"], addV);
  const exFcloneList = exceptionLists.function_clones ?? [], exFcloneUsed = new Set<number>();
  const exFcloneMap = indexPairMap(exFcloneList, "function_clones", ["file_a", "func_a", "file_b", "func_b"], addV);
  const exDconst = indexFieldMap(exceptionLists.duplicate_constants ?? [], "duplicate_constants", ["name", "file"], false, addV);
  const exDfn = indexFieldMap(exceptionLists.duplicate_function_names ?? [], "duplicate_function_names", ["name", "file"], true, addV);
  const exSw = indexStateMap(exceptionLists.single_writer ?? [], "single_writer", addV);
  const exWos = indexStateMap(exceptionLists.write_only_state ?? [], "write_only_state", addV);
  const exWof = indexFieldMap(exceptionLists.write_only_fields ?? [], "write_only_fields", ["file", "symbol"], true, addV);
  const exOrphan = indexFieldMap(exceptionLists.orphan_modules ?? [], "orphan_modules", ["file"], true, addV);
  const exUnused = indexFieldMap(exceptionLists.unused_exports ?? [], "unused_exports", ["file", "symbol"], true, addV);
  const exUnusedMethods = indexFieldMap(exceptionLists.unused_methods ?? [], "unused_methods", ["file", "symbol"], true, addV);
  const exDdf = indexFieldMap(exceptionLists.dead_default_flags ?? [], "dead_default_flags", ["file", "symbol", "param"], true, addV);
  const exUndef = indexFieldMap(exceptionLists.undefined_names ?? [], "undefined_names", ["file", "symbol"], true, addV);
  const exBrokenImp = indexFieldMap(exceptionLists.broken_imports ?? [], "broken_imports", ["file", "symbol"], true, addV);
  return {
    exLayer, exEffect, exGw, exDconst, exDfn, exSw, exWos, exWof, exOrphan, exUnused, exUnusedMethods, exDdf, exUndef, exBrokenImp,
    exCycleList, exCycleUsed, exCycleByKey,
    allowedCycleUsed, allowedCycleByKey,
    exNamingList, exNamingUsed, exNamingMap,
    exTdupList, exTdupUsed, exTdupMap,
    exFcloneList, exFcloneUsed, exFcloneMap,
  };
}

export function finalizeExceptionsAndDebt(
  ex: ReturnType<typeof indexExceptions>,
  allowedCycles: readonly JsonObject[],
  addV: (rule: string, detail: string) => void,
): Record<string, number> {
  const excBuckets: readonly (readonly [string, readonly JsonObject[], ReadonlySet<number>])[] = [
    ["exceptions.layer_edges", ex.exLayer.list, ex.exLayer.used], ["exceptions.cycles", ex.exCycleList, ex.exCycleUsed],
    ["allowed_cycles", allowedCycles, ex.allowedCycleUsed], ["exceptions.effects", ex.exEffect.list, ex.exEffect.used],
    ["exceptions.gateways", ex.exGw.list, ex.exGw.used], ["exceptions.naming", ex.exNamingList, ex.exNamingUsed],
    ["exceptions.type_duplicates", ex.exTdupList, ex.exTdupUsed], ["exceptions.function_clones", ex.exFcloneList, ex.exFcloneUsed],
    ["exceptions.duplicate_constants", ex.exDconst.list, ex.exDconst.used], ["exceptions.duplicate_function_names", ex.exDfn.list, ex.exDfn.used],
    ["exceptions.single_writer", ex.exSw.list, ex.exSw.used], ["exceptions.write_only_state", ex.exWos.list, ex.exWos.used],
    ["exceptions.write_only_fields", ex.exWof.list, ex.exWof.used], ["exceptions.orphan_modules", ex.exOrphan.list, ex.exOrphan.used],
    ["exceptions.unused_exports", ex.exUnused.list, ex.exUnused.used], ["exceptions.unused_methods", ex.exUnusedMethods.list, ex.exUnusedMethods.used],
    ["exceptions.dead_default_flags", ex.exDdf.list, ex.exDdf.used], ["exceptions.undefined_names", ex.exUndef.list, ex.exUndef.used],
    ["exceptions.broken_imports", ex.exBrokenImp.list, ex.exBrokenImp.used],
  ];
  for (const [label, lst, used] of excBuckets) {
    lst.forEach((e, i) => {
      if (!used.has(i)) addV("stale_exception", `${label}[${i}] matches 0 violations — delete it: ${JSON.stringify(e)}`);
    });
  }
  return {
    layer_edges: ex.exLayer.used.size, cycles: ex.exCycleUsed.size, effects: ex.exEffect.used.size,
    gateways: ex.exGw.used.size, naming: ex.exNamingUsed.size, type_duplicates: ex.exTdupUsed.size,
    function_clones: ex.exFcloneUsed.size, duplicate_constants: ex.exDconst.used.size,
    duplicate_function_names: ex.exDfn.used.size,
    single_writer: ex.exSw.used.size, write_only_state: ex.exWos.used.size,
    write_only_fields: ex.exWof.used.size, orphan_modules: ex.exOrphan.used.size,
    unused_exports: ex.exUnused.used.size, unused_methods: ex.exUnusedMethods.used.size,
    dead_default_flags: ex.exDdf.used.size, undefined_names: ex.exUndef.used.size,
    broken_imports: ex.exBrokenImp.used.size,
  };
}
