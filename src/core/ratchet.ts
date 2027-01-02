// @capability: core.ratchet
/** Declarative anti-weakening contract ratchet and append-only ledger verification (5-property core model Lean 4 DRT verified). */

import {
  CANON_LANG_ALIASES,
  CPP_DEFAULT_SCAN_EXTENSIONS,
  DEFAULT_SCAN_EXCLUDES,
  DEFAULT_SCAN_EXTENSIONS,
  DEFAULT_SCAN_ROOTS,
  defaultScanExtensionsForContract,
  isForbiddenIdentifier,
  isPlainObject,
  isStrictInt,
} from "./contract.ts";
import { globHasTraversal, matchGlob, normGlobKey } from "./glob.ts";
import { cmpStr } from "./graph.ts";
import type { JsonObject, TruncatedScc } from "./ir.ts";
import { checkLayers } from "./ratchet-layers.ts";
import {
  checkBoundariesAndNaming,
  checkListBound,
  checkNoRetiredLayerIds,
  checkRulesAndExceptions,
  DEDUP_NUM_DEFAULTS,
  expandLayerIds,
  HYGIENE_NUM_DEFAULTS,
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
  check_command: "tectum check",
};

const TOP_NON_SHRINKING = [
  "languages", "scan_roots", "scan_extensions", "frozen", "isolated_siblings",
  "strict_type_cycle_layers", "entry_doors", "coupled_extra_globs",
] as const;
const TOP_NON_GROWING = ["scan_excludes", "test_roots"] as const;

function canonicalLang(raw: string): string {
  const low = raw.trim().toLowerCase();
  return Object.hasOwn(CANON_LANG_ALIASES, low) ? (CANON_LANG_ALIASES[low] ?? low) : low;
}

const CPP_EXT_SET = new Set<string>(CPP_DEFAULT_SCAN_EXTENSIONS);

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
    else if (CPP_EXT_SET.has(e)) langs.add("cpp");
  }
  return langs.size > 0 ? [...langs].sort(cmpStr) : ["python", "typescript"];
}

export interface ContractRatchetOptions {
  readonly currentFiles?: readonly string[];
}

function checkLayerLocCaps(
  oldHh: JsonObject | null,
  newHh: JsonObject | null,
  validParts: ReadonlyMap<string, ReadonlySet<string>>,
  cpath: string,
  retiredEmpty: ReadonlySet<string>,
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
    const survivingOldIds = isPlainObject(oldLc) ? Object.keys(oldLc).filter((lid) => !retiredEmpty.has(lid)).sort(cmpStr) : [];
    if (survivingOldIds.length > 0 && isPlainObject(oldLc)) {
      if (!isPlainObject(newLc)) {
        errs.push(`${cpath}: hygiene.${mapKey} deleted (contract weakening forbidden)`);
      } else {
        for (const lid of survivingOldIds) {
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
        if (retiredEmpty.has(lid)) {
          errs.push(`${cpath}: hygiene.${mapKey}['${lid}'] references retired layer '${lid}' (contract weakening forbidden)`);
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

const ENTRY_DOOR_WILDCARD_RE = /[*?[\]{}]/;

function isNonConcreteEntryDoor(raw: string): boolean {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith("\\") ||
    /^[A-Za-z]:/.test(trimmed) ||
    globHasTraversal(trimmed) ||
    ENTRY_DOOR_WILDCARD_RE.test(trimmed)
  ) {
    return true;
  }
  return !normGlobKey(trimmed);
}

function checkHooksHygieneAndCaps(
  oldData: JsonObject,
  newData: JsonObject,
  validParts: ReadonlyMap<string, ReadonlySet<string>>,
  cpath: string,
  retiredEmpty: ReadonlySet<string>,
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
  const oldDb = isPlainObject(oldData.data_boundaries) ? oldData.data_boundaries : null;
  const hasEntryDoorGate = Boolean(
    (oldHh &&
      (oldHh.strict_entry_doors === true ||
        [
          "forbid_orphan_modules_layers",
          "forbid_unused_exports_layers",
          "forbid_unused_methods_layers",
          "forbid_dead_default_flags_layers",
        ].some((k) => Array.isArray(oldHh[k]) && (oldHh[k] as unknown[]).length > 0))) ||
      (oldDb && Array.isArray(oldDb.forbid_write_only_fields_layers) && oldDb.forbid_write_only_fields_layers.length > 0),
  );
  if (hasEntryDoorGate) {
    const oldStrictEntryDoors = oldHh?.strict_entry_doors === true;
    const newStrictEntryDoors = newHh?.strict_entry_doors === true;
    const oldEntryDoors = Array.isArray(oldData.entry_doors) ? oldData.entry_doors : [];
    const isOneTimeStrictMigration = !oldStrictEntryDoors && newStrictEntryDoors && oldEntryDoors.length === 0;
    if (isOneTimeStrictMigration) {
      if (!Array.isArray(newData.entry_doors) || newData.entry_doors.length === 0 || newData.entry_doors.some((x) => typeof x !== "string")) {
        errs.push(`${cpath}: 'entry_doors' must be a non-empty list of concrete repo-relative file paths when enabling hygiene.strict_entry_doors (contract weakening forbidden)`);
      } else {
        for (const g of newData.entry_doors as string[]) {
          if (isNonConcreteEntryDoor(g)) {
            errs.push(`${cpath}: 'entry_doors' entry '${g}' must be a concrete repo-relative file path without glob wildcards for one-time strict_entry_doors migration (contract weakening forbidden)`);
          }
        }
      }
    } else {
      errs.push(...checkListBound("'entry_doors'", oldEntryDoors, newData.entry_doors, cpath, true));
    }
  }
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
  errs.push(...checkLayerLocCaps(oldHh, newHh, validParts, cpath, retiredEmpty));

  if (isPlainObject(newData.capabilities)) {
    for (const cid of Object.keys(newData.capabilities).sort(cmpStr)) {
      if (isForbiddenIdentifier(cid)) {
        errs.push(`${cpath}: capabilities identifier '${cid}' is a reserved prototype property name (contract weakening forbidden)`);
      }
      const nspec = newData.capabilities[cid];
      if (isPlainObject(nspec) && typeof nspec.owner_layer === "string" && retiredEmpty.has(nspec.owner_layer)) {
        errs.push(`${cpath}: capabilities['${cid}'].owner_layer references retired layer '${nspec.owner_layer}' (contract weakening forbidden)`);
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
            if (retiredEmpty.has(oldOl)) {
              if (nspec.owner_layer !== oldOl) {
                errs.push(`${cpath}: capabilities['${cid}'].owner_layer references retired layer '${oldOl}' (contract weakening forbidden)`);
              }
            } else {
              const allowedOl = validParts.get(oldOl) ?? new Set([oldOl]);
              if (typeof nspec.owner_layer !== "string" || !allowedOl.has(nspec.owner_layer)) {
                errs.push(`${cpath}: capabilities['${cid}'].owner_layer removed or mutated (${oldOl} -> ${sortedJson(nspec.owner_layer)}) (contract weakening forbidden)`);
              }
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
  opts?: ContractRatchetOptions,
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

  const { errs: layerErrs, validParts, retiredEmpty } = checkLayers(oldData, newData, contractPath, opts?.currentFiles);
  const errs = [...topErrs, ...layerErrs];
  errs.push(...checkRulesAndExceptions(oldData, newData, validParts, contractPath, retiredEmpty));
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
      errs.push(...checkListBound("'strict_type_cycle_layers'", expandLayerIds(oldData[k], validParts, retiredEmpty), newData[k], contractPath));
      errs.push(...checkNoRetiredLayerIds("'strict_type_cycle_layers'", newData[k], retiredEmpty, contractPath));
      continue;
    }
    const oldList = k === "scan_extensions" && !(k in oldData) ? defaultScanExtensionsForContract(oldData) : oldData[k];
    const newList = k === "scan_extensions" && !(k in newData) ? defaultScanExtensionsForContract(newData) : newData[k];
    errs.push(...checkListBound(`'${k}'`, oldList, newList, contractPath));
  }
  for (const k of TOP_NON_GROWING) {
    const oldList = k === "scan_excludes" && !(k in oldData) ? DEFAULT_SCAN_EXCLUDES : oldData[k];
    const newList = k === "scan_excludes" && !(k in newData) ? DEFAULT_SCAN_EXCLUDES : newData[k];
    errs.push(...checkListBound(`'${k}'`, oldList ?? [], newList, contractPath, true));
  }
  for (const [sec, spec] of Object.entries(SECTION_SPECS)) {
    if (sec === "hooks") continue;
    const defaults =
      sec === "dedup"
        ? DEDUP_NUM_DEFAULTS
        : sec === "hygiene" && isPlainObject(oldData.hygiene) && oldData.hygiene.forbid_low_cohesion_modules === true
          ? HYGIENE_NUM_DEFAULTS
          : undefined;
    errs.push(...ratchetSection(sec, oldData[sec], newData[sec], spec, contractPath, validParts, defaults, retiredEmpty));
  }
  errs.push(...checkBoundariesAndNaming(oldData, newData, validParts, contractPath, retiredEmpty));
  errs.push(...checkHooksHygieneAndCaps(oldData, newData, validParts, contractPath, retiredEmpty));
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

export const DEFAULT_BASELINE_REL = ".tectum/baseline.json";

export const UNBASELINABLE_RULES: ReadonlySet<string> = new Set([
  "contract_schema",
  "scan_zero_files",
  "symlink_escape",
  "unassigned_file",
  "baseline_schema",
  "gateway_zero_owner",
  "unscanned_source_dir",
]);

export function violationFingerprint(rule: string, detail: string): string {
  const core = detail.replace(/\s*\|\s*FIX:.*$/, "").trim();
  const norm = core
    .replace(/([A-Za-z0-9_./@-]+):\d+\b/g, "$1")
    .replace(/\s*\(shared[^)]*\)/gi, "")
    .replace(/,\s*shared[^)]*/gi, "")
    .replace(/\s*\(\d+L\)/g, "")
    .replace(/\b\d+(?:\.\d+)?%/g, "%")
    .replace(/\b\d+L\b/g, "L")
    .replace(/\b\d+\s+(?:LOC|lines)\b/gi, "LOC")
    .replace(/\s{2,}/g, " ")
    .trim();
  return `${rule}::${norm}`;
}

export function advisoryFingerprint(kind: string, detail: string): string {
  const core = detail.replace(/\s*\|\s*ACTION:.*$/, "").trim();
  const norm = core
    .replace(/([A-Za-z0-9_./@-]+):\d+\b/g, "$1")
    .replace(/\bin \d+ files\b/g, "in N files")
    .replace(/\bshare \d+ downstream module\(s\)/g, "share N downstream module(s)")
    .replace(/\(\+\d+\)/g, "(+N)")
    .replace(/\s{2,}/g, " ")
    .trim();
  return `${kind}::${norm}`;
}

/** Rewrite renamed file paths inside a violation detail back to their pre-rename paths for baseline matching (`#107`). */
export function remapViolationDetailPaths(detail: string, renameNewToOld: ReadonlyMap<string, string>): string {
  if (renameNewToOld.size === 0) return detail;
  const ordered = [...renameNewToOld.entries()].sort((a, b) => b[0].length - a[0].length);
  let out = detail;
  for (const [newPath, oldPath] of ordered) {
    if (out.includes(newPath)) out = out.replaceAll(newPath, oldPath);
  }
  return out;
}

export function buildBaselinePayload(
  violations: readonly { readonly rule: string; readonly detail: string }[],
  truncatedSccs?: readonly TruncatedScc[],
  advisories?: readonly { readonly kind: string; readonly detail: string }[],
): {
  readonly schema_version: 1;
  readonly violations: Record<string, number>;
  readonly sccs?: Record<string, string[]>;
  readonly advisories?: string[];
} {
  const counts = new Map<string, number>();
  for (const v of violations) {
    if (UNBASELINABLE_RULES.has(v.rule)) continue;
    const fp = violationFingerprint(v.rule, v.detail);
    counts.set(fp, (counts.get(fp) ?? 0) + 1);
  }
  const sorted: Record<string, number> = {};
  for (const k of [...counts.keys()].sort(cmpStr)) sorted[k] = counts.get(k)!;
  let sccs: Record<string, string[]> | undefined;
  if (truncatedSccs && truncatedSccs.length > 0) {
    sccs = {};
    const ordered = [...truncatedSccs].sort(
      (a, b) => cmpStr(a.kind, b.kind) || cmpStr(a.members[0] ?? "", b.members[0] ?? "") || a.members.length - b.members.length,
    );
    ordered.forEach((s, idx) => {
      sccs![`${s.kind}:${idx}`] = [...new Set(s.members)].sort(cmpStr);
    });
  }
  const advList = advisories && advisories.length > 0
    ? [...new Set(advisories.map((a) => advisoryFingerprint(a.kind, a.detail)))].sort(cmpStr)
    : undefined;
  return {
    schema_version: 1,
    violations: sorted,
    ...(sccs ? { sccs } : {}),
    ...(advList ? { advisories: advList } : {}),
  };
}

export function parseBaselineJson(
  rawText: string,
  label = DEFAULT_BASELINE_REL,
): {
  readonly counts: Record<string, number> | null;
  readonly sccs?: Record<string, string[]>;
  readonly advisories?: readonly string[];
  readonly error: string | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText.replace(/^\uFEFF/, ""));
  } catch (exc) {
    return { counts: null, error: `${label}: invalid JSON (fail-closed): ${exc instanceof Error ? exc.message : String(exc)}` };
  }
  if (!isPlainObject(parsed) || parsed.schema_version !== 1 || !isPlainObject(parsed.violations)) {
    return { counts: null, error: `${label}: expected { schema_version: 1, violations: { ... } } (fail-closed)` };
  }
  const out: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const [k, v] of Object.entries(parsed.violations)) {
    if (isForbiddenIdentifier(k)) {
      return { counts: null, error: `${label}: forbidden prototype key '${k}' (fail-closed)` };
    }
    if (!isStrictInt(v) || v <= 0) {
      return { counts: null, error: `${label}: count for '${k}' must be a positive integer (fail-closed)` };
    }
    out[k] = v;
  }
  let sccsOut: Record<string, string[]> | undefined;
  if ("sccs" in parsed && parsed.sccs !== undefined) {
    if (!isPlainObject(parsed.sccs)) {
      return { counts: null, error: `${label}: sccs must be a JSON object of string arrays (fail-closed)` };
    }
    sccsOut = Object.create(null) as Record<string, string[]>;
    for (const [k, v] of Object.entries(parsed.sccs)) {
      if (isForbiddenIdentifier(k) || !Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== "string" || !x)) {
        return { counts: null, error: `${label}: sccs['${k}'] must be a non-empty string array (fail-closed)` };
      }
      sccsOut[k] = [...new Set(v as string[])].sort(cmpStr);
    }
  }
  let advOut: string[] | undefined;
  if ("advisories" in parsed && parsed.advisories !== undefined) {
    if (!Array.isArray(parsed.advisories) || parsed.advisories.some((x) => typeof x !== "string" || !x.trim() || isForbiddenIdentifier(x))) {
      return { counts: null, error: `${label}: advisories must be a JSON array of non-empty strings (fail-closed)` };
    }
    advOut = [...new Set(parsed.advisories as string[])].sort(cmpStr);
  }
  return {
    counts: out,
    ...(sccsOut ? { sccs: sccsOut } : {}),
    ...(advOut ? { advisories: advOut } : {}),
    error: null,
  };
}

export function checkBaselineRatchet(
  oldBaselineText: string | null,
  newBaselineText: string | null,
  hadOldContract: boolean,
  filePath = DEFAULT_BASELINE_REL,
): string[] {
  if (newBaselineText === null) return [];
  const next = parseBaselineJson(newBaselineText, filePath);
  if (next.error || !next.counts) return [next.error ?? `${filePath}: invalid baseline (fail-closed)`];
  if (oldBaselineText === null) {
    if (hadOldContract) {
      return [`${filePath}: cannot introduce baseline after contract already exists (contract weakening forbidden)`];
    }
    return [];
  }
  const prev = parseBaselineJson(oldBaselineText, filePath);
  if (prev.error || !prev.counts) return [prev.error ?? `${filePath}: previous baseline unreadable (fail-closed)`];
  const errs: string[] = [];
  for (const [fp, cnt] of Object.entries(next.counts)) {
    const oldCnt = Object.hasOwn(prev.counts, fp) ? prev.counts[fp]! : 0;
    if (oldCnt === 0) {
      errs.push(`${filePath}: new baselined violation '${fp}' added (baseline is ratchet-only)`);
    } else if (cnt > oldCnt) {
      errs.push(`${filePath}: baselined count for '${fp}' grew (${oldCnt} -> ${cnt}; baseline is ratchet-only)`);
    }
  }
  if (next.sccs) {
    const prevByKind = new Map<string, Set<string>[]>();
    for (const [k, ms] of Object.entries(prev.sccs ?? {})) {
      const kind = k.split(":")[0] ?? "";
      const list = prevByKind.get(kind) ?? [];
      list.push(new Set(ms));
      prevByKind.set(kind, list);
    }
    for (const [k, ms] of Object.entries(next.sccs)) {
      const kind = k.split(":")[0] ?? "";
      const pools = prevByKind.get(kind) ?? [];
      const covered = pools.some((pool) => ms.every((f) => pool.has(f)));
      if (!covered) {
        errs.push(`${filePath}: sccs['${k}'] added or expanded beyond previous baseline (baseline is ratchet-only)`);
      }
    }
  }
  if (next.advisories) {
    const prevAdvs = new Set(prev.advisories ?? []);
    for (const afp of next.advisories) {
      if (!prevAdvs.has(afp)) {
        errs.push(`${filePath}: new baselined advisory '${afp}' added (baseline is ratchet-only)`);
      }
    }
  }
  return errs;
}
