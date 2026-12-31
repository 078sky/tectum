// @capability: engine.naming
/** Naming conventions, entry doors, and capability ownership/staleness checks over GraphIR. */

import path from "node:path";

import { DEFAULT_CAP_ID_REGEX, isPlainObject } from "../core/contract.ts";
import { globHasTraversal, isTestFilePath, matchGlob, normalizeScalarType, normGlobKey, splitIdentifierWords } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { GraphIR, JsonObject } from "../core/ir.ts";

function matchNamingExc(
  exMap: ReadonlyMap<string, number>,
  exUsed: Set<number>,
  rule: string,
  rel: string,
  symbol = "",
): boolean {
  for (const key of [`${rule}\0${rel}\0${symbol}`, `${rule}\0${rel}\0`]) {
    const idx = exMap.get(key);
    if (idx !== undefined) {
      exUsed.add(idx);
      return true;
    }
  }
  return false;
}

function parseUnitRule(
  naming: JsonObject,
  addV: (rule: string, detail: string) => void,
): {
  readonly dirs: readonly string[];
  readonly types: ReadonlySet<string>;
  readonly exact: ReadonlySet<string>;
  readonly stems: readonly (readonly string[])[];
  readonly sufs: readonly string[];
  readonly sufsLow: ReadonlySet<string>;
} | null {
  if (!("physical_unit_suffix_rule" in naming)) return null;
  if (!isPlainObject(naming.physical_unit_suffix_rule)) {
    addV("naming", "naming.physical_unit_suffix_rule must be a JSON object (fail-closed)");
    return null;
  }
  const ur = naming.physical_unit_suffix_rule;
  for (const uk of ["dirs", "numeric_types", "ambiguous_exact_names", "ambiguous_stems", "approved_unit_suffixes"] as const) {
    if (uk in ur && (!Array.isArray(ur[uk]) || (ur[uk] as unknown[]).some((x) => typeof x !== "string"))) {
      addV("naming", `naming.physical_unit_suffix_rule.${uk} must be a list of strings (fail-closed)`);
      return null;
    }
  }
  const list = (k: string): string[] => (Array.isArray(ur[k]) ? (ur[k] as string[]) : []);
  const dirs = list("dirs").map((d) => d.trim().replace(/\/+$/, "")).filter(Boolean).map((d) => `${d}/`);
  const types = new Set(list("numeric_types").map((t) => t.trim()).filter(Boolean));
  const exact = new Set(list("ambiguous_exact_names").map((x) => x.trim().toLowerCase()).filter(Boolean));
  const stems = list("ambiguous_stems")
    .map((st) => splitIdentifierWords(st).map((w) => w.toLowerCase()))
    .filter((w) => w.length > 0);
  const sufs = list("approved_unit_suffixes").map((s) => s.trim()).filter(Boolean);
  return { dirs, types, exact, stems, sufs, sufsLow: new Set(sufs.map((s) => s.toLowerCase())) };
}

function parseEnforcedDirs(naming: JsonObject, addV: (rule: string, detail: string) => void): [string, string[]][] {
  const enforcedDirs: [string, string[]][] = [];
  if (!("enforced_dir_suffixes" in naming)) return enforcedDirs;
  const rawEds = naming.enforced_dir_suffixes;
  if (!isPlainObject(rawEds)) {
    addV("naming", "naming.enforced_dir_suffixes must be a JSON object (fail-closed)");
    return enforcedDirs;
  }
  const seenNd = new Set<string>();
  const sortedEntries = Object.entries(rawEds).sort((a, b) => normGlobKey(b[0]).length - normGlobKey(a[0]).length || cmpStr(a[0], b[0]));
  for (const [dp, sufs] of sortedEntries) {
    const trimmed = dp.trim();
    const nd = normGlobKey(trimmed);
    if (
      !nd ||
      globHasTraversal(trimmed) ||
      trimmed.startsWith("/") ||
      trimmed.startsWith("\\") ||
      path.isAbsolute(trimmed) ||
      seenNd.has(nd) ||
      !Array.isArray(sufs) ||
      sufs.length === 0 ||
      sufs.some((s) => typeof s !== "string" || !s.trim())
    ) {
      addV("naming", `naming.enforced_dir_suffixes['${dp}'] is invalid, duplicate, or has empty suffixes (fail-closed)`);
      continue;
    }
    seenNd.add(nd);
    enforcedDirs.push([nd, sufs as string[]]);
  }
  return enforcedDirs;
}

export function checkNamingAndCapabilities(
  graph: GraphIR,
  contract: JsonObject,
  exNamingMap: ReadonlyMap<string, number>,
  exNamingUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  const rawNaming = "naming" in contract ? contract.naming : {};
  let naming: JsonObject = {};
  if (!isPlainObject(rawNaming)) {
    addV("naming", "contract.naming must be a JSON object (fail-closed)");
  } else {
    naming = rawNaming;
  }
  const strListOpt = (k: string): string[] => {
    if (!(k in naming)) return [];
    const v = naming[k];
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) {
      addV("naming", `naming.${k} must be a list of strings (fail-closed)`);
      return [];
    }
    return v as string[];
  };

  const bannedStems = new Set(strListOpt("banned_file_stems"));
  const bannedSufs = strListOpt("banned_file_suffixes");
  const bannedFnNames = new Set(strListOpt("banned_function_names").map((x) => x.trim().toLowerCase()).filter(Boolean));
  const bannedFnPrefs = strListOpt("banned_function_prefixes").map((x) => x.trim().toLowerCase()).filter(Boolean);
  if ("require_public_docstrings" in naming && typeof naming.require_public_docstrings !== "boolean") {
    addV("naming", "naming.require_public_docstrings must be a boolean (fail-closed)");
  }
  const reqDocs = naming.require_public_docstrings === true;
  const enforcedDirs = parseEnforcedDirs(naming, addV);

  let capIdRe = new RegExp(DEFAULT_CAP_ID_REGEX);
  if ("capability_id_regex" in naming) {
    if (typeof naming.capability_id_regex !== "string") {
      addV("naming", "naming.capability_id_regex must be a string (fail-closed)");
    } else {
      try {
        capIdRe = new RegExp(naming.capability_id_regex);
      } catch (exc) {
        addV("naming", `naming.capability_id_regex is invalid (fail-closed): ${String(exc)}`);
      }
    }
  }
  const unitRule = parseUnitRule(naming, addV);
  const capHits = new Map<string, { readonly file: string; readonly layer: string | null }[]>();

  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    const info = graph.files[rel]!;
    const testOnly = isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel);
    if (!testOnly) {
      const base = path.posix.basename(rel);
      const stem = path.posix.basename(base, path.posix.extname(base));
      const parentDir = path.posix.dirname(rel);
      if (bannedStems.has(stem) || bannedSufs.some((s) => s.length > 0 && stem.endsWith(s))) {
        if (!matchNamingExc(exNamingMap, exNamingUsed, "banned_file_stem", rel)) {
          addV("naming", `${rel} uses banned generic file stem/suffix '${stem}' | FIX: Rename file after its concrete domain responsibility.`);
        }
      }
      for (const [nd, allowedSufs] of enforcedDirs) {
        if (parentDir === nd || parentDir.startsWith(`${nd}/`)) {
          if (!allowedSufs.some((s) => stem.endsWith(s))) {
            if (!matchNamingExc(exNamingMap, exNamingUsed, "dir_suffix", rel)) {
              addV("naming", `${rel} stem '${stem}' under '${nd}' must end with one of ${JSON.stringify(allowedSufs)}`);
            }
          }
          break;
        }
      }
      if (unitRule?.dirs.some((d) => rel.startsWith(d))) {
        for (const prop of info.typeStoredProps) {
          const effTy = prop.type;
          if (prop.inLocalType || !effTy || effTy === "<inferred>" || !unitRule.types.has(normalizeScalarType(effTy))) continue;
          const pname = prop.name;
          const pwords = splitIdentifierWords(pname).map((w) => w.toLowerCase());
          const lastW = pwords[pwords.length - 1] ?? "";
          if (unitRule.sufsLow.has(pname.toLowerCase()) || unitRule.sufs.some((s) => pname.endsWith(s)) || unitRule.sufsLow.has(lastW)) {
            continue;
          }
          const matchesStem = unitRule.stems.some(
            (sw) => pwords.length >= sw.length && sw.every((w, i) => pwords[pwords.length - sw.length + i] === w),
          );
          if (unitRule.exact.has(pname.toLowerCase()) || matchesStem) {
            if (!matchNamingExc(exNamingMap, exNamingUsed, "physical_unit_suffix", rel, pname)) {
              addV("naming", `${rel}:${prop.line} physical/budget field '${pname}: ${effTy}' must end with an explicit unit suffix (${unitRule.sufs.slice(0, 8).join(", ")})`);
            }
          }
        }
      }
    }
    const seenCaps = new Set<string>();
    for (const c of info.capabilities) {
      if (!c.id || !capIdRe.test(c.id)) {
        addV("naming", `${rel}:${c.line} invalid/empty @capability id '${c.id}'`);
      } else if (seenCaps.has(c.id)) {
        addV("capability_collision", `${rel}:${c.line} duplicate @capability '${c.id}' in same file`);
      } else {
        seenCaps.add(c.id);
        const list = capHits.get(c.id) ?? [];
        list.push({ file: rel, layer: info.layer });
        capHits.set(c.id, list);
      }
    }
    for (const cp of info.coupled) {
      if (!cp.id || !capIdRe.test(cp.id)) {
        addV("naming", `${rel}:${cp.line} invalid/empty COUPLED id '${cp.id}'`);
      }
    }
    if (!testOnly && reqDocs) {
      for (const t of info.types) {
        if (t.topLevel && t.access === "public" && !t.doc && !(info.language === "python" && t.kind === "type")) {
          if (!matchNamingExc(exNamingMap, exNamingUsed, "missing_docstring", rel, t.name)) {
            addV("missing_docstring", `${rel}:${t.line} public ${t.kind} '${t.name}' has no docstring | FIX: Add a concise 1-line docstring explaining WHAT '${t.name}' represents.`);
          }
        }
      }
      for (const fn of info.functions) {
        if (fn.topLevel && fn.access === "public" && fn.name !== "main" && !fn.doc) {
          if (!matchNamingExc(exNamingMap, exNamingUsed, "missing_docstring", rel, fn.name)) {
            addV("missing_docstring", `${rel}:${fn.line} public function '${fn.name}' has no docstring | FIX: Add a concise 1-line docstring explaining WHAT '${fn.name}' does.`);
          }
        }
      }
    }
    if (!testOnly && (bannedFnNames.size > 0 || bannedFnPrefs.length > 0)) {
      for (const fn of info.functions) {
        if (!(fn.topLevel && fn.access === "public")) continue;
        const low = fn.name.toLowerCase();
        if (bannedFnNames.has(low) || bannedFnPrefs.some((p) => low.startsWith(p))) {
          if (!matchNamingExc(exNamingMap, exNamingUsed, "banned_function_name", rel, fn.name)) {
            addV("naming", `${rel}:${fn.line} public function '${fn.name}' uses vague/banned name | FIX: Rename '${fn.name}' to describe its concrete domain responsibility.`);
          }
        }
      }
    }
  }

  checkDoorsAndCapabilities(graph, contract, capIdRe, capHits, addV);
}

function checkDoorsAndCapabilities(
  graph: GraphIR,
  contract: JsonObject,
  capIdRe: RegExp,
  capHits: ReadonlyMap<string, readonly { readonly file: string; readonly layer: string | null }[]>,
  addV: (rule: string, detail: string) => void,
): void {
  const allFiles = Object.keys(graph.files).sort(cmpStr);
  const rawEd = "entry_doors" in contract ? contract.entry_doors : [];
  let entryDoors: string[] = [];
  if (!Array.isArray(rawEd) || rawEd.some((g) => typeof g !== "string" || !g.trim())) {
    addV("contract_schema", "contract.entry_doors must be a list of strings (fail-closed)");
  } else {
    entryDoors = rawEd as string[];
  }
  for (const g of entryDoors) {
    if (!allFiles.some((rel) => matchGlob(rel, g))) {
      addV("entry_door_zero_match", `contract.entry_doors glob '${g}' matches 0 scanned files (fail-closed)`);
    }
  }
  const rawCaps = "capabilities" in contract ? contract.capabilities : {};
  let capDict: JsonObject = {};
  if (!isPlainObject(rawCaps) || Object.values(rawCaps).some((v) => !isPlainObject(v))) {
    addV("contract_schema", "contract.capabilities must be a JSON object mapping id -> object (fail-closed)");
  } else {
    capDict = rawCaps;
  }

  if (Object.keys(capDict).length > 0) {
    for (const rel of allFiles) {
      const info = graph.files[rel]!;
      if (entryDoors.some((g) => matchGlob(rel, g)) && !info.capabilities.some((c) => c.id && capIdRe.test(c.id))) {
        addV("capability_missing", `${rel} is an entry door without any valid '@capability: <id>' tag | FIX: Tag the file with a declared capability from contract.capabilities.`);
      }
    }
  }

  for (const [cid, locs] of [...capHits.entries()].sort((a, b) => cmpStr(a[0], b[0]))) {
    if (!Object.hasOwn(capDict, cid)) {
      addV("capability_unknown", `@capability '${cid}' is not declared in contract.capabilities | FIX: Reuse an existing capability ID or declare '${cid}' in .tectum/contract.json.`);
      continue;
    }
    const spec = capDict[cid] as JsonObject;
    const distinct = [...new Set(locs.map((x) => x.file))].sort(cmpStr);
    if (spec.single_owner !== false && distinct.length > 1) {
      addV("capability_collision", `@capability '${cid}' has single_owner=true but is tagged in [${distinct.join(", ")}]`);
    }
    if ("owner_layer" in spec && spec.owner_layer !== undefined && spec.owner_layer !== null) {
      if (typeof spec.owner_layer !== "string" || !spec.owner_layer.trim()) {
        addV("contract_schema", `contract.capabilities['${cid}'].owner_layer must be a non-empty string (fail-closed)`);
      } else {
        for (const loc of locs) {
          if (loc.layer !== spec.owner_layer) {
            addV("capability_layer", `@capability '${cid}' expects owner_layer='${spec.owner_layer}', found in ${loc.file} (${loc.layer ?? "UNASSIGNED"})`);
          }
        }
      }
    }
  }
  for (const cid of Object.keys(capDict).sort(cmpStr)) {
    if (!capHits.has(cid)) {
      addV("capability_stale", `contract.capabilities['${cid}'] has 0 tags in code — delete stale entry`);
    }
  }
  for (const [cid, hits] of Object.entries(graph.coupled).sort((a, b) => cmpStr(a[0], b[0]))) {
    if (!cid || !capIdRe.test(cid)) {
      for (const h of hits) {
        if (!Object.hasOwn(graph.files, h.file)) {
          addV("naming", `${h.file}:${h.line} invalid/empty COUPLED id '${cid}'`);
        }
      }
      continue;
    }
    if (new Set(hits.map((h) => h.file)).size < 2) {
      addV("coupled_dangling", `COUPLED '${cid}' only appears in 1 file (${hits[0]!.file}:${hits[0]!.line}) | FIX: Pair with its counterpart or remove stale tag.`);
    }
  }
}
