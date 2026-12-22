// @capability: core.ratchet
/** Declarative anti-weakening contract ratchet and append-only ledger verification (5-property core model Lean 4 DRT verified). */

import {
  CANON_LANG_ALIASES,
  DEFAULT_SCAN_EXCLUDES,
  DEFAULT_SCAN_EXTENSIONS,
  DEFAULT_SCAN_ROOTS,
  isForbiddenIdentifier,
  isPlainObject,
  isStrictInt,
} from "./contract.ts";
import { matchGlob } from "./glob.ts";
import { cmpStr } from "./graph.ts";
import type { JsonObject } from "./ir.ts";
import { checkLayers } from "./ratchet-layers.ts";
import {
  checkBoundariesAndNaming,
  checkListBound,
  checkRulesAndExceptions,
  DEDUP_NUM_DEFAULTS,
  expandLayerIds,
  isFiniteNum,
  ratchetSection,
  SECTION_SPECS,
  sortedJson,
} from "./ratchet-rules.ts";

const HOOKS_DEFAULTS: Readonly<JsonObject> = {
  protected_branches: ["main", "master"],
  append_only_files: [],
  isolated_files: [],
  stamp_filename: "tectum_check_stamps.json",
  require_stamp_on_protected_merge: false,
  require_stamp_on_protected_push: false,
  forbid_tainted_stamps: true,
  check_command: "tectum check --no-cache",
};

const TOP_NON_SHRINKING = [
  "languages", "scan_roots", "scan_extensions", "frozen", "isolated_siblings",
  "strict_type_cycle_layers", "entry_doors", "coupled_extra_globs",
] as const;
const TOP_NON_GROWING = ["scan_excludes"] as const;

function canonicalLang(raw: string): string {
  const low = raw.trim().toLowerCase();
  return Object.hasOwn(CANON_LANG_ALIASES, low) ? (CANON_LANG_ALIASES[low] ?? low) : low;
}

function effectiveLanguages(data: JsonObject): unknown {
  if ("languages" in data) {
    if (!Array.isArray(data.languages)) return data.languages;
    if (data.languages.some((x) => typeof x !== "string")) return data.languages;
    return [...new Set((data.languages as string[]).map(canonicalLang))].sort(cmpStr);
  }
  const exts = "scan_extensions" in data && Array.isArray(data.scan_extensions)
    ? data.scan_extensions.filter((e): e is string => typeof e === "string")
    : DEFAULT_SCAN_EXTENSIONS;
  const langs = new Set<string>();
  for (const e of exts) {
    if ([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"].includes(e)) langs.add("typescript");
    else if (e === ".py") langs.add("python");
  }
  return langs.size > 0 ? [...langs].sort(cmpStr) : ["python", "typescript"];
}

function checkLayerLocCaps(
  oldHh: JsonObject | null,
  newHh: JsonObject | null,
  validParts: ReadonlyMap<string, ReadonlySet<string>>,
  cpath: string,
): string[] {
  const errs: string[] = [];
  for (const [mapKey, globalKey] of [["layer_max_function_loc", "max_function_loc"], ["layer_max_file_loc", "max_file_loc"]] as const) {
    const oldLc = oldHh?.[mapKey];
    const newLc = newHh?.[mapKey];
    if (newHh && mapKey in newHh && newLc !== undefined && !isPlainObject(newLc)) {
      errs.push(`${cpath}: hygiene.${mapKey} must be a JSON object (contract weakening forbidden)`);
      continue;
    }
    const covered = new Set<string>();
    if (isPlainObject(oldLc) && Object.keys(oldLc).length > 0) {
      if (!isPlainObject(newLc)) {
        errs.push(`${cpath}: hygiene.${mapKey} deleted (contract weakening forbidden)`);
      } else {
        for (const lid of Object.keys(oldLc).sort(cmpStr)) {
          const ov = oldLc[lid];
          if (!isFiniteNum(ov)) continue;
          const targets = validParts.has(lid) ? [...validParts.get(lid)!].sort(cmpStr) : [lid];
          for (const tid of targets) {
            covered.add(tid);
            const nv = Object.hasOwn(newLc, tid) ? newLc[tid] : undefined;
            if (!isStrictInt(nv) || nv <= 0 || nv > ov) {
              errs.push(`${cpath}: hygiene.${mapKey}['${tid}'] raised or removed (${ov} -> ${String(nv)}) (contract weakening forbidden)`);
            }
          }
        }
      }
    }
    const gcap = oldHh?.[globalKey];
    if (isPlainObject(newLc)) {
      for (const lid of Object.keys(newLc).sort(cmpStr)) {
        if (isForbiddenIdentifier(lid)) {
          errs.push(`${cpath}: hygiene.${mapKey}['${lid}'] is a reserved prototype property name (contract weakening forbidden)`);
          continue;
        }
        if (covered.has(lid)) continue;
        const nv = newLc[lid];
        if (!isStrictInt(nv) || nv <= 0) {
          errs.push(`${cpath}: hygiene.${mapKey}['${lid}'] must be a positive integer (${String(nv)}) (contract weakening forbidden)`);
        } else if (isFiniteNum(gcap) && nv > gcap) {
          errs.push(`${cpath}: hygiene.${mapKey}['${lid}'] exceeds global ${globalKey} (${gcap}) (contract weakening forbidden)`);
        }
      }
    }
  }
  return errs;
}

function checkHooksHygieneAndCaps(
  oldData: JsonObject,
  newData: JsonObject,
  validParts: ReadonlyMap<string, ReadonlySet<string>>,
  cpath: string,
): string[] {
  const errs: string[] = [];
  if ("hooks" in oldData || "hooks" in newData) {
    const oldHk: JsonObject = { ...HOOKS_DEFAULTS, ...(isPlainObject(oldData.hooks) ? oldData.hooks : {}) };
    const newHkRaw = newData.hooks;
    if (newHkRaw !== undefined && newHkRaw !== null && !isPlainObject(newHkRaw)) {
      errs.push(`${cpath}: hooks must be a JSON object (contract weakening forbidden)`);
    } else {
      const newHk: JsonObject = { ...HOOKS_DEFAULTS, ...(isPlainObject(newHkRaw) ? newHkRaw : {}) };
      errs.push(...ratchetSection("hooks", oldHk, newHk, SECTION_SPECS.hooks!, cpath, validParts));
      if (newHk.stamp_filename !== oldHk.stamp_filename) errs.push(`${cpath}: hooks.stamp_filename mutated (contract weakening forbidden)`);
      if (newHk.check_command !== oldHk.check_command) errs.push(`${cpath}: hooks.check_command mutated (contract weakening forbidden)`);
    }
  }
  const oldHh = isPlainObject(oldData.hygiene) ? oldData.hygiene : null;
  const newHh = isPlainObject(newData.hygiene) ? newData.hygiene : null;
  if (oldHh && newHh) {
    const oldCaps = isPlainObject(oldHh.legacy_function_loc_caps) ? oldHh.legacy_function_loc_caps : {};
    if (isPlainObject(newHh.legacy_function_loc_caps)) {
      for (const k of Object.keys(newHh.legacy_function_loc_caps).sort(cmpStr)) {
        const nv = newHh.legacy_function_loc_caps[k];
        if (!Object.hasOwn(oldCaps, k)) errs.push(`${cpath}: new entry added to legacy_function_loc_caps['${k}'] (contract weakening forbidden)`);
        else if (!isFiniteNum(nv) || (isFiniteNum(oldCaps[k]) && nv > (oldCaps[k] as number))) errs.push(`${cpath}: legacy_function_loc_caps['${k}'] raised (contract weakening forbidden)`);
      }
    }
  }
  errs.push(...checkLayerLocCaps(oldHh, newHh, validParts, cpath));

  if (isPlainObject(newData.capabilities)) {
    for (const cid of Object.keys(newData.capabilities).sort(cmpStr)) {
      if (isForbiddenIdentifier(cid)) {
        errs.push(`${cpath}: capabilities identifier '${cid}' is a reserved prototype property name (contract weakening forbidden)`);
      }
    }
  }
  if (isPlainObject(oldData.capabilities) && Object.keys(oldData.capabilities).length > 0) {
    const newCaps = newData.capabilities;
    if (!isPlainObject(newCaps)) {
      errs.push(`${cpath}: capabilities deleted (contract weakening forbidden)`);
    } else {
      for (const cid of Object.keys(oldData.capabilities).sort(cmpStr)) {
        const ospec = oldData.capabilities[cid];
        const nspec = newCaps[cid];
        if (!Object.hasOwn(newCaps, cid) || !isPlainObject(nspec)) {
          errs.push(`${cpath}: capability '${cid}' deleted (contract weakening forbidden)`);
          continue;
        }
        if (isPlainObject(ospec)) {
          if ((ospec.single_owner ?? true) === true && (nspec.single_owner ?? true) !== true) {
            errs.push(`${cpath}: capabilities['${cid}'].single_owner disabled (contract weakening forbidden)`);
          }
          if (typeof ospec.owner_layer === "string" && ospec.owner_layer) {
            const oldOl = ospec.owner_layer;
            const allowedOl = validParts.get(oldOl) ?? new Set([oldOl]);
            if (typeof nspec.owner_layer !== "string" || !allowedOl.has(nspec.owner_layer)) {
              errs.push(`${cpath}: capabilities['${cid}'].owner_layer removed or mutated (${oldOl} -> ${sortedJson(nspec.owner_layer)}) (contract weakening forbidden)`);
            }
          }
        }
      }
    }
  }
  return errs;
}

export function checkContractRatchet(
  oldJsonText: string | null,
  newJsonText: string | null,
  contractPath = ".tectum/contract.json",
): string[] {
  if (newJsonText === null) return [`${contractPath} was deleted or is unreadable`];
  let newData: unknown;
  try {
    newData = JSON.parse(newJsonText.replace(/^\uFEFF/, ""));
  } catch (exc) {
    return [`${contractPath} is invalid JSON: ${String(exc)}`];
  }
  if (!isPlainObject(newData)) return [`${contractPath} root must be a JSON object`];
  const topErrs: string[] = [];
  for (const topKey of Object.keys(newData).sort(cmpStr)) {
    if (isForbiddenIdentifier(topKey)) {
      topErrs.push(`${contractPath}: section identifier '${topKey}' is a reserved prototype property name (contract weakening forbidden)`);
    }
  }
  if (!Array.isArray(newData.layers) || newData.layers.length === 0) return [...topErrs, `${contractPath}: required section 'layers' must be a non-empty list`];
  for (const layer of newData.layers) {
    if (isPlainObject(layer) && typeof layer.id === "string" && isForbiddenIdentifier(layer.id)) {
      topErrs.push(`${contractPath}: layer id '${layer.id}' is a reserved prototype property name (contract weakening forbidden)`);
    }
  }
  if ("exceptions" in newData && newData.exceptions !== undefined && !isPlainObject(newData.exceptions)) return [...topErrs, `${contractPath}: 'exceptions' must be a JSON object`];
  if (oldJsonText === null) return topErrs;
  let oldData: unknown;
  try {
    oldData = JSON.parse(oldJsonText.replace(/^\uFEFF/, ""));
  } catch (exc) {
    return [...topErrs, `baseline ${contractPath} is invalid JSON: ${String(exc)}`];
  }
  if (!isPlainObject(oldData)) return topErrs;

  const { errs: layerErrs, validParts } = checkLayers(oldData, newData, contractPath);
  const errs = [...topErrs, ...layerErrs];
  errs.push(...checkRulesAndExceptions(oldData, newData, validParts, contractPath));
  for (const k of TOP_NON_SHRINKING) {
    if (k === "languages") {
      if ("languages" in oldData || "languages" in newData) {
        errs.push(...checkListBound("'languages'", effectiveLanguages(oldData), effectiveLanguages(newData), contractPath));
      }
      continue;
    }
    if (k === "scan_roots") {
      const oldList = !(k in oldData) ? DEFAULT_SCAN_ROOTS : oldData[k];
      const newList = !(k in newData) ? DEFAULT_SCAN_ROOTS : newData[k];
      if (Array.isArray(newList) && newList.length === 0) {
        errs.push(`${contractPath}: 'scan_roots' must be a non-empty list (contract weakening forbidden)`);
      }
      errs.push(...checkListBound("'scan_roots'", oldList, newList, contractPath));
      continue;
    }
    if (k === "strict_type_cycle_layers") {
      errs.push(...checkListBound("'strict_type_cycle_layers'", expandLayerIds(oldData[k], validParts), newData[k], contractPath));
      continue;
    }
    const oldList = k === "scan_extensions" && !(k in oldData) ? DEFAULT_SCAN_EXTENSIONS : oldData[k];
    const newList = k === "scan_extensions" && !(k in newData) ? DEFAULT_SCAN_EXTENSIONS : newData[k];
    errs.push(...checkListBound(`'${k}'`, oldList, newList, contractPath));
  }
  for (const k of TOP_NON_GROWING) {
    const oldList = k === "scan_excludes" && !(k in oldData) ? DEFAULT_SCAN_EXCLUDES : oldData[k];
    const newList = k === "scan_excludes" && !(k in newData) ? DEFAULT_SCAN_EXCLUDES : newData[k];
    errs.push(...checkListBound(`'${k}'`, oldList ?? [], newList, contractPath, true));
  }
  for (const [sec, spec] of Object.entries(SECTION_SPECS)) {
    if (sec === "hooks") continue;
    errs.push(...ratchetSection(sec, oldData[sec], newData[sec], spec, contractPath, validParts, sec === "dedup" ? DEDUP_NUM_DEFAULTS : undefined));
  }
  errs.push(...checkBoundariesAndNaming(oldData, newData, validParts, contractPath));
  errs.push(...checkHooksHygieneAndCaps(oldData, newData, validParts, contractPath));
  return errs;
}

function isOrderedSubsequence(needle: readonly string[], haystack: readonly string[]): boolean {
  let hi = 0;
  for (const item of needle) {
    while (hi < haystack.length && haystack[hi] !== item) hi++;
    if (hi >= haystack.length) return false;
    hi++;
  }
  return true;
}

export function checkAppendOnlyLedger(oldText: string | null, newText: string | null, filePath: string): string[] {
  if (oldText === null) return [];
  if (newText === null) return [`${filePath}: append-only file was deleted`];
  const oldLines = oldText.split(/\r?\n/).filter((ln) => ln.trim().length > 0);
  const newLines = newText.split(/\r?\n/).filter((ln) => ln.trim().length > 0);
  if (newLines.length < oldLines.length) {
    return [`${filePath}: historical rows deleted (${oldLines.length} -> ${newLines.length}); file is strictly append-only`];
  }
  for (let i = 0; i < oldLines.length; i++) {
    if (oldLines[i] !== newLines[i]) return [`${filePath}: historical row ${i + 1} was modified; file is strictly append-only`];
  }
  return [];
}

export function checkMergeLedgerPreservation(
  parentTexts: readonly (readonly [string, string | null])[],
  newText: string | null,
  filePath: string,
): string[] {
  if (parentTexts.length === 0) return [];
  const firstErrs = checkAppendOnlyLedger(parentTexts[0]![1], newText, filePath);
  if (firstErrs.length > 0) return firstErrs;
  const newLines = newText !== null ? newText.split(/\r?\n/).filter((ln) => ln.trim().length > 0) : [];
  const newCounts = new Map<string, number>();
  for (const ln of newLines) newCounts.set(ln, (newCounts.get(ln) ?? 0) + 1);
  for (const [label, pText] of parentTexts.slice(1)) {
    if (pText === null) continue;
    if (newText === null) return [`${filePath}: append-only file was deleted in merge (present in ${label})`];
    const pLines = pText.split(/\r?\n/).filter((ln) => ln.trim().length > 0);
    const pCounts = new Map<string, number>();
    for (const ln of pLines) pCounts.set(ln, (pCounts.get(ln) ?? 0) + 1);
    let missing = false;
    for (const [ln, cnt] of pCounts) {
      if ((newCounts.get(ln) ?? 0) < cnt) {
        missing = true;
        break;
      }
    }
    if (missing || !isOrderedSubsequence(pLines, newLines)) {
      return [`${filePath}: merge dropped or reordered rows from ${label} (${pLines.length} parent rows); file is strictly append-only`];
    }
  }
  return [];
}

export function checkIsolatedFileCommit(
  changedFiles: readonly string[],
  isolatedFiles: readonly string[],
  codeGlobs: readonly string[],
): string[] {
  const errors: string[] = [];
  for (const iso of isolatedFiles) {
    if (!changedFiles.includes(iso)) continue;
    const codeHits = changedFiles.filter((f) => f !== iso && codeGlobs.some((g) => matchGlob(f, g)));
    if (codeHits.length > 0) {
      const preview = codeHits.slice(0, 4).join(", ") + (codeHits.length > 4 ? " ..." : "");
      errors.push(`${iso} modified in the same commit as code (${preview}); commit isolated artifacts separately`);
    }
  }
  return errors;
}
