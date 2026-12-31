/** Section, exception, boundary, naming, hygiene, and capability anti-weakening ratchet checks. */

import {
  DEFAULT_CAP_ID_REGEX,
  isForbiddenIdentifier,
  isPlainObject,
  KNOWN_EXCEPTION_KINDS,
} from "./contract.ts";
import { globHasTraversal, normalizeBoundaryRoot, normGlobKey } from "./glob.ts";
import { cmpStr, minRotation } from "./graph.ts";
import type { JsonObject } from "./ir.ts";

export interface SectionSpec {
  readonly nonShrink: readonly string[];
  readonly layerNonShrink?: readonly string[];
  readonly nonGrow: readonly string[];
  readonly flags: readonly string[];
  readonly maxNums: readonly string[];
}

export const SECTION_SPECS: Readonly<Record<string, SectionSpec>> = {
  naming: {
    nonShrink: ["banned_file_stems", "banned_file_suffixes", "banned_function_names", "banned_function_prefixes"],
    nonGrow: [],
    flags: ["require_public_docstrings"],
    maxNums: [],
  },
  data_boundaries: {
    nonShrink: [],
    layerNonShrink: ["forbid_untyped_dict_layers", "forbid_write_only_fields_layers"],
    nonGrow: [],
    flags: ["require_frozen_models", "forbid_multi_writer_state", "forbid_write_only_state"],
    maxNums: [],
  },
  hooks: {
    nonShrink: ["protected_branches", "append_only_files", "isolated_files"],
    nonGrow: [],
    flags: ["require_stamp_on_protected_merge", "require_stamp_on_protected_push", "forbid_tainted_stamps"],
    maxNums: [],
  },
  dedup: {
    nonShrink: [],
    nonGrow: ["allow_constant_names", "allow_function_names"],
    flags: ["forbid_type_duplicates", "forbid_function_clones", "forbid_duplicate_constants", "forbid_duplicate_function_names"],
    maxNums: ["min_type_fields", "min_type_similarity", "min_type_compat", "min_clone_loc", "min_clone_shingles", "min_clone_jaccard"],
  },
  hygiene: {
    nonShrink: [],
    layerNonShrink: [
      "forbid_stored_static_var_layers",
      "forbid_inline_imports_layers",
      "forbid_orphan_modules_layers",
      "forbid_unused_exports_layers",
      "forbid_unused_methods_layers",
      "forbid_dead_default_flags_layers",
    ],
    nonGrow: [],
    flags: [
      "forbid_empty_layers", "forbid_missing_literal_layer_globs", "forbid_silent_except",
      "forbid_broken_calls", "forbid_missing_context_manager", "forbid_unclosed_resources", "forbid_private_imports",
      "forbid_sys_path_mutation", "forbid_hardcoded_user_paths", "forbid_low_cohesion_modules",
      "strict_entry_doors", "forbid_unscanned_source_dirs",
      "forbid_undefined_names", "forbid_broken_imports",
    ],
    maxNums: [
      "max_function_loc", "max_file_loc", "max_dir_files", "max_function_params", "max_nesting_depth",
      "min_cohesion_fan_in", "max_cohesion_components",
    ],
  },
  public_api_boundary: {
    nonShrink: ["forbidden_public_types"],
    nonGrow: ["allowed_public_globs"],
    flags: [],
    maxNums: [],
  },
};

export const DEDUP_NUM_DEFAULTS: Readonly<Record<string, number>> = {
  min_type_fields: 3, min_type_similarity: 0.7, min_type_compat: 0.75,
  min_clone_loc: 15, min_clone_shingles: 25, min_clone_jaccard: 0.45,
};

export const HYGIENE_NUM_DEFAULTS: Readonly<Record<string, number>> = {
  min_cohesion_fan_in: 6, max_cohesion_components: 2,
};

export function isFiniteNum(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val);
}

export function sortedJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(sortedJson).join(",")}]`;
  const obj = val as JsonObject;
  return `{${Object.keys(obj).sort(cmpStr).map((k) => `${JSON.stringify(k)}:${sortedJson(obj[k])}`).join(",")}}`;
}

function strictStr(v: unknown): string {
  return typeof v === "string" ? v : `\x01non-string:${sortedJson(v)}`;
}

export function expandLayerIds(
  raw: unknown,
  validParts: ReadonlyMap<string, ReadonlySet<string>>,
  retiredEmpty?: ReadonlySet<string>,
): unknown {
  if (!Array.isArray(raw)) return raw;
  const out: unknown[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      if (retiredEmpty?.has(item)) continue;
      const part = validParts.get(item);
      if (part) {
        for (const cid of [...part].sort(cmpStr)) out.push(cid);
        continue;
      }
    }
    out.push(item);
  }
  return out;
}

function excKey(kind: string, entry: unknown): string {
  if (!isPlainObject(entry)) return `\x01raw:${sortedJson(entry)}`;
  if (kind === "layer_edges") return `${strictStr(entry.from ?? "")}\0${strictStr(entry.to ?? "")}`;
  if (kind === "cycles") return Array.isArray(entry.files) ? entry.files.map(strictStr).sort(cmpStr).join("\0") : strictStr(entry.files ?? "");
  if (kind === "effects" || kind === "gateways") return `${strictStr(entry.rule ?? "")}\0${strictStr(entry.file ?? "")}`;
  if (kind === "naming") return ["rule", "file", "symbol"].map((k) => (k in entry ? strictStr(entry[k]) : "")).join("\0");
  if (kind === "type_duplicates") {
    return [`${strictStr(entry.file_a ?? "")}:${strictStr(entry.type_a ?? "")}`, `${strictStr(entry.file_b ?? "")}:${strictStr(entry.type_b ?? "")}`].sort(cmpStr).join("\0");
  }
  if (kind === "function_clones") {
    return [`${strictStr(entry.file_a ?? "")}:${strictStr(entry.func_a ?? "")}`, `${strictStr(entry.file_b ?? "")}:${strictStr(entry.func_b ?? "")}`].sort(cmpStr).join("\0");
  }
  if (kind === "duplicate_function_names") {
    return `${strictStr(entry.name ?? "")}\0${strictStr(entry.file ?? "")}`;
  }
  if (kind === "duplicate_constants" || kind === "single_writer" || kind === "write_only_state") {
    return `${strictStr(entry.name ?? entry.state ?? "")}\0${strictStr(entry.file ?? "")}`;
  }
  if (kind === "orphan_modules") return strictStr(entry.file ?? "");
  if (
    kind === "unused_exports" ||
    kind === "unused_methods" ||
    kind === "write_only_fields" ||
    kind === "undefined_names" ||
    kind === "broken_imports"
  ) {
    return `${strictStr(entry.file ?? "")}\0${strictStr(entry.symbol ?? "")}`;
  }
  if (kind === "dead_default_flags") return `${strictStr(entry.file ?? "")}\0${strictStr(entry.symbol ?? "")}\0${strictStr(entry.param ?? "")}`;
  return sortedJson(entry);
}

function ruleIdFor(sec: string, entry: unknown): string {
  if (isPlainObject(entry)) {
    for (const k of ["name", "id"] as const) {
      if (typeof entry[k] === "string" && (entry[k] as string).length > 0) return `obj:${entry[k] as string}`;
    }
    if (sec === "manifest_checks" && typeof entry.file === "string" && entry.file.length > 0) {
      const sp = typeof entry.scope_pattern === "string" ? entry.scope_pattern : "";
      const fp = typeof entry.forbidden_pattern === "string" ? entry.forbidden_pattern : "";
      return `obj:${entry.file}\0${sp}\0${fp}`;
    }
    if (typeof entry.file === "string" && entry.file.length > 0) return `obj:${entry.file}`;
    return `obj:${sortedJson(entry)}`;
  }
  return `raw:${sortedJson(entry)}`;
}

export function checkNoRetiredLayerIds(
  label: string,
  newVal: unknown,
  retiredEmpty: ReadonlySet<string> | undefined,
  cpath: string,
): string[] {
  if (!retiredEmpty || retiredEmpty.size === 0 || !Array.isArray(newVal)) return [];
  const stale = [...new Set(newVal.filter((x): x is string => typeof x === "string" && retiredEmpty.has(x)))].sort(cmpStr);
  return stale.length > 0
    ? [`${cpath}: ${label} still references retired layer(s) ${JSON.stringify(stale)} (contract weakening forbidden)`]
    : [];
}

export function checkListBound(label: string, oldVal: unknown, newVal: unknown, cpath: string, nonGrowing = false): string[] {
  if (nonGrowing) {
    if (newVal === undefined) return [];
    if (!Array.isArray(newVal)) return [`${cpath}: ${label} must remain a list (contract weakening forbidden)`];
    if (newVal.some((x) => typeof x !== "string")) {
      return [`${cpath}: ${label} contains non-string entry (contract weakening forbidden)`];
    }
    const oldSet = new Set(Array.isArray(oldVal) ? oldVal.filter((x): x is string => typeof x === "string") : []);
    const added = [...new Set(newVal as string[])].filter((x) => !oldSet.has(x)).sort(cmpStr);
    return added.length > 0 ? [`${cpath}: ${label} added ${JSON.stringify(added)} (contract weakening forbidden)`] : [];
  }
  if (!Array.isArray(oldVal)) return [];
  if (!Array.isArray(newVal)) return [`${cpath}: ${label} must remain a list (contract weakening forbidden)`];
  if (newVal.some((x) => typeof x !== "string")) {
    return [`${cpath}: ${label} contains non-string entry (contract weakening forbidden)`];
  }
  const newSet = new Set(newVal as string[]);
  const rem = [...new Set(oldVal.filter((x): x is string => typeof x === "string"))].filter((x) => !newSet.has(x)).sort(cmpStr);
  return rem.length > 0 ? [`${cpath}: ${label} removed ${JSON.stringify(rem)} (contract weakening forbidden)`] : [];
}

function checkCycleEntryRatchet(
  label: string,
  oldEntries: readonly JsonObject[],
  newEntry: JsonObject,
  cpath: string,
): string[] {
  const files = newEntry.files;
  if (!Array.isArray(files) || files.length < 2 || files.some((f) => typeof f !== "string" || !f.trim())) {
    return [`${cpath}: ${label} entry must have >=2 string files`];
  }
  const sfiles = files as string[];
  const key = sfiles.slice().sort(cmpStr).join("\0");
  const newRot = minRotation(sfiles).join("\0");
  const matching = oldEntries.filter((oe) => {
    if (!Array.isArray(oe.files) || oe.files.some((f) => typeof f !== "string")) return false;
    return (oe.files as string[]).slice().sort(cmpStr).join("\0") === key;
  });
  if (matching.length === 0) {
    return [`${cpath}: new entry added to ${label}: ${JSON.stringify(sfiles)} (contract weakening forbidden)`];
  }
  const okMatch = matching.some((oe) => {
    if (oe.kind === "type" && newEntry.kind !== "type") return false;
    if (oe.directed === true) {
      if (newEntry.directed !== true) return false;
      if (minRotation(oe.files as string[]).join("\0") !== newRot) return false;
    }
    return true;
  });
  if (okMatch) return [];
  const sample = matching[0]!;
  if (sample.kind === "type" && newEntry.kind !== "type") {
    return [`${cpath}: ${label} ${key} escalated 'kind' ('type' -> ${String(newEntry.kind)}) (contract weakening forbidden)`];
  }
  return [`${cpath}: ${label} ${key} loosened or reversed 'directed' (contract weakening forbidden)`];
}

export function ratchetSection(
  label: string,
  oldD: unknown,
  newD: unknown,
  spec: SectionSpec,
  cpath: string,
  validParts: ReadonlyMap<string, ReadonlySet<string>>,
  numDefaults?: Readonly<Record<string, number>>,
  retiredEmpty?: ReadonlySet<string>,
): string[] {
  if (!isPlainObject(oldD)) {
    if (!isPlainObject(newD) || !retiredEmpty || retiredEmpty.size === 0) return [];
    const errs: string[] = [];
    for (const k of spec.layerNonShrink ?? []) {
      errs.push(...checkNoRetiredLayerIds(`${label}['${k}']`, newD[k], retiredEmpty, cpath));
    }
    return errs;
  }
  if (!isPlainObject(newD)) return [`${cpath}: ${label} deleted (contract weakening forbidden)`];
  const errs: string[] = [];
  for (const k of spec.nonShrink) errs.push(...checkListBound(`${label}['${k}']`, oldD[k], newD[k], cpath));
  for (const k of spec.layerNonShrink ?? []) {
    errs.push(...checkListBound(`${label}['${k}']`, expandLayerIds(oldD[k], validParts, retiredEmpty), newD[k], cpath));
    errs.push(...checkNoRetiredLayerIds(`${label}['${k}']`, newD[k], retiredEmpty, cpath));
  }
  for (const k of spec.nonGrow) {
    if (Array.isArray(oldD[k]) || newD[k] !== undefined) {
      errs.push(...checkListBound(`${label}['${k}']`, Array.isArray(oldD[k]) ? oldD[k] : [], newD[k], cpath, true));
    }
  }
  for (const flag of spec.flags) {
    if (oldD[flag] === true && newD[flag] !== true) errs.push(`${cpath}: ${label}.${flag} disabled (contract weakening forbidden)`);
  }
  for (const nk of spec.maxNums) {
    const ov = oldD[nk];
    const nv = newD[nk];
    if (isFiniteNum(ov)) {
      if (!isFiniteNum(nv) || nv <= 0 || nv > ov) {
        errs.push(`${cpath}: ${label}.${nk} raised or removed (${ov} -> ${String(nv)}) (contract weakening forbidden)`);
      }
    } else if (numDefaults && Object.hasOwn(numDefaults, nk) && nv !== undefined && nv !== null) {
      const def = numDefaults[nk]!;
      if (!isFiniteNum(nv) || nv <= 0 || nv > def) {
        errs.push(`${cpath}: ${label}.${nk} raised above default (${def} -> ${String(nv)}) (contract weakening forbidden)`);
      }
    }
  }
  return errs;
}

function checkScopedRuleExceptionMatch(kind: string, oeFx: JsonObject, entry: JsonObject, key: string, cpath: string): string[] {
  const errs: string[] = [];
  const hasAnyScope = ["allowed_imports", "allowed_patterns"].some((sk) => sk in oeFx && oeFx[sk] !== undefined);
  for (const sk of ["allowed_imports", "allowed_patterns"] as const) {
    if (sk in oeFx && oeFx[sk] !== undefined) {
      if (!(sk in entry) || !Array.isArray(entry[sk])) {
        errs.push(`${cpath}: exceptions.${kind} ${key} removed scoping '${sk}' (contract weakening forbidden)`);
      } else {
        errs.push(...checkListBound(`exceptions.${kind}[${key}]['${sk}']`, oeFx[sk], entry[sk], cpath, true));
      }
    } else if (hasAnyScope && entry[sk] !== undefined) {
      errs.push(...checkListBound(`exceptions.${kind}[${key}]['${sk}']`, [], entry[sk], cpath, true));
    }
  }
  return errs;
}

function checkExceptions(oldData: JsonObject, newData: JsonObject, cpath: string): string[] {
  const errs: string[] = [];
  const newExc = newData.exceptions ?? {};
  const oldExc: JsonObject = isPlainObject(oldData.exceptions) ? oldData.exceptions : {};
  if (!isPlainObject(newExc)) return errs;
  for (const [kind, entries] of Object.entries(newExc)) {
    if (isForbiddenIdentifier(kind)) {
      errs.push(`${cpath}: exceptions identifier '${kind}' is a reserved prototype property name (contract weakening forbidden)`);
      continue;
    }
    if (!KNOWN_EXCEPTION_KINDS.has(kind) && (Array.isArray(entries) ? entries.length > 0 : Boolean(entries))) {
      errs.push(`${cpath}: unknown exception category '${kind}' added`);
    } else if (!Array.isArray(entries)) {
      errs.push(`${cpath}: exceptions['${kind}'] must be a list`);
    } else {
      const oldEntriesRaw = Array.isArray(oldExc[kind]) ? (oldExc[kind] as unknown[]) : [];
      const oldByK = new Map<string, unknown[]>();
      for (const e of oldEntriesRaw) {
        const ek = excKey(kind, e);
        const list = oldByK.get(ek) ?? [];
        list.push(e);
        oldByK.set(ek, list);
      }
      const seenEffectKeys = new Set<string>();
      for (const entry of entries) {
        if (kind === "cycles") {
          if (!isPlainObject(entry)) {
            errs.push(`${cpath}: exceptions['cycles'] entry must be an object`);
            continue;
          }
          const oldCycleObjs = oldEntriesRaw.filter(isPlainObject);
          errs.push(...checkCycleEntryRatchet("exceptions.cycles", oldCycleObjs, entry, cpath));
          continue;
        }
        const key = excKey(kind, entry);
        if (kind === "effects" || kind === "gateways") {
          if (seenEffectKeys.has(key)) {
            errs.push(`${cpath}: exceptions.${kind} has duplicate rule/file key '${key}' (contract weakening forbidden)`);
            continue;
          }
          seenEffectKeys.add(key);
        }
        const prevList = oldByK.get(key);
        if (!prevList || prevList.length === 0) {
          errs.push(`${cpath}: new exception added in exceptions['${kind}']: ${key} (debt may only shrink)`);
        } else if ((kind === "effects" || kind === "gateways") && isPlainObject(entry)) {
          const prevObjs = prevList.filter(isPlainObject);
          if (prevObjs.length > 0 && !prevObjs.some((oe) => checkScopedRuleExceptionMatch(kind, oe, entry, key, cpath).length === 0)) {
            errs.push(...checkScopedRuleExceptionMatch(kind, prevObjs[0]!, entry, key, cpath));
          }
        }
      }
    }
  }
  return errs;
}

function isRuleFullyRetired(sec: string, oe: unknown, retiredEmpty?: ReadonlySet<string>): boolean {
  if (!retiredEmpty || retiredEmpty.size === 0 || !isPlainObject(oe)) return false;
  const key = sec === "effects" ? "forbidden_layers" : sec === "gateways" ? "scopes" : "";
  if (!key) return false;
  const list = oe[key];
  return Array.isArray(list) && list.length > 0 && list.every((x) => typeof x === "string" && retiredEmpty.has(x));
}

export function checkRulesAndExceptions(
  oldData: JsonObject,
  newData: JsonObject,
  validParts: ReadonlyMap<string, ReadonlySet<string>>,
  cpath: string,
  retiredEmpty?: ReadonlySet<string>,
): string[] {
  const errs = checkExceptions(oldData, newData, cpath);
  if ("allowed_cycles" in newData && !Array.isArray(newData.allowed_cycles)) {
    errs.push(`${cpath}: 'allowed_cycles' must be a list (contract weakening forbidden)`);
  }
  const oldAcList = Array.isArray(oldData.allowed_cycles) ? oldData.allowed_cycles.filter(isPlainObject) : [];
  if (Array.isArray(newData.allowed_cycles)) {
    for (const entry of newData.allowed_cycles) {
      if (!isPlainObject(entry)) {
        errs.push(`${cpath}: allowed_cycles entry must be a JSON object`);
        continue;
      }
      errs.push(...checkCycleEntryRatchet("allowed_cycles", oldAcList, entry, cpath));
    }
  }

  const ruleSecs: readonly [string, readonly string[]][] = [
    ["effects", ["forbidden_imports", "pattern"]],
    ["gateways", ["forbidden_imports", "pattern"]],
    ["manifest_checks", ["file", "scope_pattern", "forbidden_pattern"]],
  ];
  for (const [sec, lockedKeys] of ruleSecs) {
    const oldL = oldData[sec] ?? [];
    const newL = newData[sec] ?? [];
    if (Array.isArray(oldL) && oldL.length > 0 && !Array.isArray(newL)) {
      errs.push(`${cpath}: '${sec}' replaced with non-list (contract weakening forbidden)`);
      continue;
    }
    if (!Array.isArray(oldL) || !Array.isArray(newL)) continue;
    const newMap = new Map<string, unknown>();
    for (const e of newL) {
      if (!isPlainObject(e)) {
        errs.push(`${cpath}: '${sec}' contains non-object entry (contract weakening forbidden)`);
      } else {
        const rid = ruleIdFor(sec, e);
        if (newMap.has(rid)) {
          errs.push(`${cpath}: '${sec}' has duplicate rule id '${rid}' (contract weakening forbidden)`);
        } else {
          newMap.set(rid, e);
          if (retiredEmpty && retiredEmpty.size > 0 && (sec === "effects" || sec === "gateways")) {
            const lk = sec === "effects" ? "forbidden_layers" : "scopes";
            errs.push(...checkNoRetiredLayerIds(`${sec}['${rid}']['${lk}']`, e[lk], retiredEmpty, cpath));
          }
        }
      }
    }
    for (const oe of oldL) {
      const rid = ruleIdFor(sec, oe);
      if (!newMap.has(rid)) {
        if (!isRuleFullyRetired(sec, oe, retiredEmpty)) {
          errs.push(`${cpath}: rule '${rid}' deleted from '${sec}' (contract weakening forbidden)`);
        }
        continue;
      }
      const ne = newMap.get(rid);
      if (!isPlainObject(oe) || !isPlainObject(ne)) continue;
      for (const pk of lockedKeys) {
        if (typeof oe[pk] === "string" && (oe[pk] as string).length > 0 && ne[pk] !== oe[pk]) {
          errs.push(`${cpath}: ${sec}['${rid}']['${pk}'] weakened or mutated (contract weakening forbidden)`);
        } else if (Array.isArray(oe[pk]) && (oe[pk] as unknown[]).length > 0) {
          errs.push(...checkListBound(`${sec}['${rid}']['${pk}']`, oe[pk], ne[pk], cpath));
        }
      }
      if (sec === "manifest_checks" && !(typeof oe.scope_pattern === "string" && oe.scope_pattern.length > 0) && typeof ne.scope_pattern === "string" && ne.scope_pattern.length > 0) {
        errs.push(`${cpath}: manifest_checks['${rid}']['scope_pattern'] narrowed whole-file check (contract weakening forbidden)`);
      }
      if (sec === "effects" && Array.isArray(oe.forbidden_layers)) {
        errs.push(...checkListBound(`effects['${rid}']['forbidden_layers']`, expandLayerIds(oe.forbidden_layers, validParts, retiredEmpty), ne.forbidden_layers, cpath));
        if (Array.isArray(ne.forbidden_layers) && ne.forbidden_layers.length === 0) {
          errs.push(`${cpath}: effects['${rid}']['forbidden_layers'] must remain a non-empty list (contract weakening forbidden)`);
        }
      }
      if (sec === "gateways") {
        if (Array.isArray(oe.scopes)) {
          errs.push(...checkListBound(`gateways['${rid}']['scopes']`, expandLayerIds(oe.scopes, validParts, retiredEmpty), ne.scopes, cpath));
          if (Array.isArray(ne.scopes) && ne.scopes.length === 0) {
            errs.push(`${cpath}: gateways['${rid}']['scopes'] must remain a non-empty list (contract weakening forbidden)`);
          }
        }
        if (!Array.isArray(ne.owners) || ne.owners.length === 0) {
          errs.push(`${cpath}: gateways['${rid}']['owners'] must remain a non-empty list (contract weakening forbidden)`);
        } else {
          errs.push(...checkListBound(`gateways['${rid}']['owners']`, Array.isArray(oe.owners) ? oe.owners : [], ne.owners, cpath, true));
        }
      }
    }
  }
  return errs;
}

export function checkBoundariesAndNaming(
  oldData: JsonObject,
  newData: JsonObject,
  validParts: ReadonlyMap<string, ReadonlySet<string>>,
  cpath: string,
  retiredEmpty?: ReadonlySet<string>,
): string[] {
  const errs: string[] = [];
  const oldDb = isPlainObject(oldData.data_boundaries) ? oldData.data_boundaries : null;
  const newDb = isPlainObject(newData.data_boundaries) ? newData.data_boundaries : null;
  const oldMl = oldDb?.model_layers;
  const newMl = newDb?.model_layers;
  if (newDb && "model_layers" in newDb && newMl !== undefined) {
    if (!Array.isArray(newMl) || newMl.some((x) => typeof x !== "string" || !x.trim())) {
      errs.push(`${cpath}: data_boundaries['model_layers'] must be a list of non-empty strings (contract weakening forbidden)`);
    } else if (!Array.isArray(oldMl) || oldMl.length === 0) {
      errs.push(...checkNoRetiredLayerIds("data_boundaries['model_layers']", newMl, retiredEmpty, cpath));
    }
  }
  if (Array.isArray(oldMl) && oldMl.length > 0) {
    if (!newDb || !Array.isArray(newMl) || newMl.length === 0) {
      errs.push(`${cpath}: data_boundaries.model_layers emptied or deleted (contract weakening forbidden)`);
    } else {
      errs.push(...checkListBound("data_boundaries['model_layers']", expandLayerIds(oldMl, validParts, retiredEmpty), newMl, cpath, true));
    }
  }
  const oldHh = isPlainObject(oldData.hygiene) ? oldData.hygiene : null;
  const hasPublicSymbolWiringGate = Boolean(
    (oldHh &&
      ["forbid_unused_exports_layers", "forbid_unused_methods_layers"].some(
        (k) => Array.isArray(oldHh[k]) && (oldHh[k] as unknown[]).length > 0,
      )) ||
      (oldDb && Array.isArray(oldDb.forbid_write_only_fields_layers) && oldDb.forbid_write_only_fields_layers.length > 0),
  );
  const hasNonEmptyAllowedPublicGlobs = (obj: unknown): boolean =>
    isPlainObject(obj) &&
    "allowed_public_globs" in obj &&
    obj.allowed_public_globs !== undefined &&
    (!Array.isArray(obj.allowed_public_globs) || obj.allowed_public_globs.length > 0);
  if (isPlainObject(oldData.public_api_boundary) && isPlainObject(newData.public_api_boundary)) {
    if (oldData.public_api_boundary.module_root && newData.public_api_boundary.module_root !== oldData.public_api_boundary.module_root) {
      errs.push(`${cpath}: public_api_boundary.module_root mutated (contract weakening forbidden)`);
    }
  } else if (hasPublicSymbolWiringGate && !isPlainObject(oldData.public_api_boundary) && hasNonEmptyAllowedPublicGlobs(newData.public_api_boundary)) {
    errs.push(`${cpath}: public_api_boundary added with allowed_public_globs while hygiene.forbid_unused_exports_layers/forbid_unused_methods_layers is active (contract weakening forbidden)`);
  }
  const newPubRoot = isPlainObject(newData.public_api_boundary) ? normalizeBoundaryRoot(newData.public_api_boundary.module_root) : "";
  const oldExtraRoots = new Set<string>();
  if (Array.isArray(oldData.extra_public_api_boundaries)) {
    for (const oe of oldData.extra_public_api_boundaries) {
      const normMr = isPlainObject(oe) ? normalizeBoundaryRoot(oe.module_root) : "";
      if (normMr) oldExtraRoots.add(normMr);
    }
  }
  if (Array.isArray(newData.extra_public_api_boundaries)) {
    const seenMr = new Set<string>();
    for (const x of newData.extra_public_api_boundaries) {
      const normMr = isPlainObject(x) ? normalizeBoundaryRoot(x.module_root) : "";
      if (!normMr) {
        errs.push(`${cpath}: extra_public_api_boundaries entry must have valid relative string 'module_root' (contract weakening forbidden)`);
      } else if (seenMr.has(normMr)) {
        errs.push(`${cpath}: extra_public_api_boundaries has duplicate module_root '${normMr}' (contract weakening forbidden)`);
      } else {
        seenMr.add(normMr);
        if (newPubRoot && normMr === newPubRoot) {
          errs.push(`${cpath}: extra_public_api_boundaries duplicates public_api_boundary.module_root '${normMr}' (contract weakening forbidden)`);
        }
        if (hasPublicSymbolWiringGate && !oldExtraRoots.has(normMr) && hasNonEmptyAllowedPublicGlobs(x)) {
          errs.push(`${cpath}: extra_public_api_boundaries['${normMr}'] added with allowed_public_globs while hygiene.forbid_unused_exports_layers/forbid_unused_methods_layers is active (contract weakening forbidden)`);
        }
      }
    }
  }
  if (Array.isArray(oldData.extra_public_api_boundaries) && oldData.extra_public_api_boundaries.length > 0) {
    const newEpab = newData.extra_public_api_boundaries;
    if (!Array.isArray(newEpab)) {
      errs.push(`${cpath}: extra_public_api_boundaries deleted or non-list (contract weakening forbidden)`);
    } else {
      const newByMr = new Map<string, JsonObject>();
      for (const x of newEpab) {
        if (isPlainObject(x)) {
          const normMr = normalizeBoundaryRoot(x.module_root);
          if (normMr && !newByMr.has(normMr)) newByMr.set(normMr, x);
        }
      }
      for (const oe of oldData.extra_public_api_boundaries) {
        if (isPlainObject(oe)) {
          const normMr = normalizeBoundaryRoot(oe.module_root);
          if (!normMr) continue;
          const nm = newByMr.get(normMr);
          if (!nm) errs.push(`${cpath}: extra_public_api_boundaries['${String(oe.module_root)}'] deleted (contract weakening forbidden)`);
          else errs.push(...ratchetSection(`extra_public_api_boundaries['${String(oe.module_root)}']`, oe, nm, SECTION_SPECS.public_api_boundary!, cpath, validParts));
        }
      }
    }
  }
  if (isPlainObject(oldData.naming) || isPlainObject(newData.naming)) {
    const oldNm: JsonObject = isPlainObject(oldData.naming) ? oldData.naming : {};
    const newNm: JsonObject = isPlainObject(newData.naming) ? newData.naming : {};
    const oldCapRe = typeof oldNm.capability_id_regex === "string" && oldNm.capability_id_regex ? oldNm.capability_id_regex : DEFAULT_CAP_ID_REGEX;
    const newCapRe = "capability_id_regex" in newNm ? newNm.capability_id_regex : DEFAULT_CAP_ID_REGEX;
    if (newCapRe !== oldCapRe) {
      errs.push(`${cpath}: naming.capability_id_regex mutated (contract weakening forbidden)`);
    }
    if (isPlainObject(oldNm.enforced_dir_suffixes) && Object.keys(oldNm.enforced_dir_suffixes).length > 0) {
      const newEds = newNm.enforced_dir_suffixes;
      if (!isPlainObject(newEds)) {
        errs.push(`${cpath}: naming.enforced_dir_suffixes deleted (contract weakening forbidden)`);
      } else {
        const normNew = new Map<string, unknown>();
        for (const nk of Object.keys(newEds).sort(cmpStr)) {
          const nd = normGlobKey(nk);
          if (!nd || globHasTraversal(nk) || nk.startsWith("/") || nk.startsWith("\\")) {
            errs.push(`${cpath}: naming.enforced_dir_suffixes['${nk}'] has invalid/empty/traversal directory key (contract weakening forbidden)`);
          } else if (normNew.has(nd)) {
            errs.push(`${cpath}: naming.enforced_dir_suffixes has duplicate normalized key '${nd}' (contract weakening forbidden)`);
          } else {
            normNew.set(nd, newEds[nk]);
          }
        }
        const normOld = new Map<string, unknown>();
        for (const dk of Object.keys(oldNm.enforced_dir_suffixes).sort(cmpStr)) {
          const nd = normGlobKey(dk);
          normOld.set(nd, oldNm.enforced_dir_suffixes[dk]);
          if (!normNew.has(nd)) errs.push(`${cpath}: naming.enforced_dir_suffixes['${dk}'] deleted (contract weakening forbidden)`);
          else errs.push(...checkListBound(`naming.enforced_dir_suffixes['${dk}']`, oldNm.enforced_dir_suffixes[dk], normNew.get(nd), cpath, true));
        }
        for (const [newNd, newV] of normNew) {
          if (normOld.has(newNd)) continue;
          for (const [oldNd, oldV] of normOld) {
            if (newNd !== oldNd && newNd.startsWith(`${oldNd}/`)) {
              errs.push(...checkListBound(`naming.enforced_dir_suffixes['${newNd}'] (subdir of '${oldNd}')`, oldV, newV, cpath, true));
            }
          }
        }
      }
    }
    if (isPlainObject(oldNm.physical_unit_suffix_rule)) {
      errs.push(...ratchetSection(
        "naming.physical_unit_suffix_rule",
        oldNm.physical_unit_suffix_rule,
        newNm.physical_unit_suffix_rule,
        { nonShrink: ["dirs", "numeric_types", "ambiguous_exact_names", "ambiguous_stems"], nonGrow: ["approved_unit_suffixes"], flags: [], maxNums: [] },
        cpath,
        validParts,
      ));
    }
  }
  return errs;
}
