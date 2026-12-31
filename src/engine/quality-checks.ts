// @capability: engine.quality
/** Data boundaries (incl. Single-Writer state), structural hygiene, broken calls, and structural dedup checks. */

import fs from "node:fs";
import path from "node:path";

<<<<<<< HEAD
import { collectExtraCoupledPaths, DEFAULT_SCAN_ROOTS, isPlainObject, isStrictInt, knownLayerIds, safeRepoBase } from "../core/contract.ts";
import {
  detectDuplicateConstants,
  detectDuplicateFunctionNames,
  detectShingleClones,
  detectStructuralTypeDuplicates,
} from "../core/dedup.ts";
import { isTestFilePath, matchGlob } from "../core/glob.ts";
=======
import { DEFAULT_SCAN_ROOTS, isPlainObject, isStrictInt, knownLayerIds } from "../core/contract.ts";
import { detectDuplicateConstants, detectShingleClones, detectStructuralTypeDuplicates } from "../core/dedup.ts";
import { isNonIncludableCppSource, isTestFilePath, matchGlob } from "../core/glob.ts";
>>>>>>> ef58675 (fix(dedup,cpp,python,hygiene): hoist-to-header C++ FIX hints, ABI padding filter, #if 0 bodyLoc, forbid_unclosed_resources, and return-method leak detection)
import { cmpStr } from "../core/graph.ts";
import type { GraphIR, JsonObject } from "../core/ir.ts";
import { checkBrokenCalls } from "./broken-calls.ts";
import { checkLowCohesionModules, DEFAULT_MAX_COHESION_COMPONENTS, DEFAULT_MIN_COHESION_FAN_IN } from "./cohesion-checks.ts";
import { siblingGroup } from "./gate-checks.ts";

export interface DedupExceptionMaps {
  readonly typeDups: ReadonlyMap<string, number>;
  readonly typeDupsUsed: Set<number>;
  readonly funcClones: ReadonlyMap<string, number>;
  readonly funcClonesUsed: Set<number>;
  readonly dupConsts: ReadonlyMap<string, number>;
  readonly dupConstsUsed: Set<number>;
  readonly dupFnNames?: ReadonlyMap<string, number>;
  readonly dupFnNamesUsed?: Set<number>;
}

export function checkDataBoundaries(
  graph: GraphIR,
  contract: JsonObject,
  exSw: ReadonlyMap<string, number>,
  exSwUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  const db = contract.data_boundaries;
  if ("data_boundaries" in contract && !isPlainObject(db)) {
    addV("data_boundaries", "contract.data_boundaries must be a JSON object (fail-closed)");
    return;
  }
  if (!isPlainObject(db)) return;
  if ("forbid_stored_static_var_layers" in db) {
    addV("contract_schema", "data_boundaries.forbid_stored_static_var_layers belongs under 'hygiene', not 'data_boundaries' (fail-closed) | FIX: Move 'forbid_stored_static_var_layers' into 'hygiene'.");
  }
  const knownLayers = knownLayerIds(contract);
  const rawMl = "model_layers" in db ? db.model_layers : [];
  const rawUl = "forbid_untyped_dict_layers" in db ? db.forbid_untyped_dict_layers : [];
  if (!Array.isArray(rawMl) || !Array.isArray(rawUl)) {
    addV("data_boundaries", "data_boundaries.model_layers and forbid_untyped_dict_layers must be lists (fail-closed)");
    return;
  }
  if (rawMl.some((x) => typeof x !== "string" || !x.trim())) {
    addV("data_boundaries", "data_boundaries.model_layers must contain only non-empty layer ID strings (fail-closed)");
  }
  if (rawUl.some((x) => typeof x !== "string" || !x.trim())) {
    addV("data_boundaries", "data_boundaries.forbid_untyped_dict_layers must contain only non-empty layer ID strings (fail-closed)");
  }
  const modelLayers = rawMl.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  const untypedLayers = rawUl.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
  for (const [fld, list] of [["model_layers", modelLayers], ["forbid_untyped_dict_layers", untypedLayers]] as const) {
    for (const lid of list) {
      if (!knownLayers.has(lid)) addV("data_boundaries", `data_boundaries.${fld} references unknown layer '${lid}' (fail-closed)`);
    }
  }
  const modelSet = new Set(modelLayers);
  const untypedSet = new Set(untypedLayers);
  for (const bk of ["require_frozen_models", "forbid_multi_writer_state", "forbid_write_only_state"] as const) {
    if (bk in db && typeof db[bk] !== "boolean") {
      addV("data_boundaries", `data_boundaries.${bk} must be a boolean (fail-closed)`);
    }
  }
  const reqFrozen = db.require_frozen_models === true;
  const mlHint = modelLayers.length > 0 ? ` from [${modelLayers.join(", ")}]` : "";

  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    if (isTestOnlyFile?.(rel)) continue;
    const info = graph.files[rel]!;
    const fl = info.layer ?? "UNASSIGNED";
    for (const t of info.types) {
      if (!t.topLevel || t.local || !t.isDataModel || t.access !== "public") continue;
      if (modelSet.size > 0 && !modelSet.has(fl)) {
        addV("model_outside_layer", `${rel}:${t.line} (${fl}) declares data model '${t.name}' outside model_layers [${modelLayers.join(", ")}] | FIX: Move shared model '${t.name}' into [${modelLayers.join(", ")}], or make it file-private ('_${t.name}' in Python / non-exported in TS) if strictly internal.`);
      }
      if (reqFrozen && !t.isFrozenModel) {
        addV("mutable_model", `${rel}:${t.line} (${fl}) data model '${t.name}' is mutable | FIX: Mark fields readonly / frozen so dataflow cannot silently mutate it mid-flight.`);
      }
    }
    if (untypedSet.has(fl)) {
      const modelOwners = new Set(info.types.filter((t) => t.isDataModel && t.access === "public").map((t) => `${t.name}:${t.line}`));
      const pyHint = info.language === "python" ? " (prefer modern `dict[str, T]` or a frozen dataclass)" : "";
      for (const fn of info.functions) {
        const isPub = fn.access === "public" && (fn.topLevel || fn.ownerPublic) && !(fn.name.startsWith("__") && fn.name.endsWith("__"));
        if (isPub && fn.untypedDictSlots.length > 0) {
          const lbl = fn.owner ? `${fn.owner}.${fn.name}` : fn.name;
          addV("untyped_dict", `${rel}:${fn.line} (${fl}) public function '${lbl}' uses untyped dict/any in [${fn.untypedDictSlots.join(", ")}] | FIX: Use a typed data model${mlHint}${pyHint}.`);
        }
      }
      for (const p of info.typeStoredProps) {
        if (p.untypedDictField && p.ownerType && p.ownerLine !== null && modelOwners.has(`${p.ownerType}:${p.ownerLine}`)) {
          addV("untyped_dict", `${rel}:${p.line} (${fl}) data model field '${p.ownerType}.${p.name}' uses untyped dict/any | FIX: Use a typed data model${mlHint}${pyHint}.`);
        }
      }
      for (const au of info.untypedAnyUsages) {
        addV("untyped_dict", `${rel}:${au.line} (${fl}) uses untyped '${au.kind}' | FIX: Replace '${au.kind}' with an explicit typed model or 'unknown' with narrowing${mlHint}.`);
      }
    }
  }

  // First-class Dataflow Gate: Single-Writer State enforcement!
  if (db.forbid_multi_writer_state === true) {
    for (const st of graph.states) {
      const writerFiles = [...new Set(st.writers.map((w) => w.file))].sort(cmpStr);
      if (writerFiles.length <= 1) continue;
      const exIdx = exSw.get(`${st.name}\0${st.file}`);
      if (exIdx !== undefined) {
        exSwUsed.add(exIdx);
        continue;
      }
      addV(
        "multi_writer_state",
        `${st.file}:${st.line} state '${st.name}' (${st.kind}) is mutated by ${writerFiles.length} distinct modules [${writerFiles.join(", ")}] | FIX: Enforce Single-Writer ownership: route all writes through '${st.file}' and expose read-only selectors to other modules.`,
      );
    }
  }
}

export function checkHygieneAndFunctionCaps(
  graph: GraphIR,
  contract: JsonObject,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  const knownLayers = knownLayerIds(contract);
  const hh = contract.hygiene;
  if ("hygiene" in contract && !isPlainObject(hh)) {
    addV("hygiene", "contract.hygiene must be a JSON object (fail-closed)");
    return;
  }
  if (!isPlainObject(hh)) return;
  const allFiles = Object.keys(graph.files).sort(cmpStr);
  for (const bk of ["forbid_empty_layers", "forbid_missing_literal_layer_globs"] as const) {
    if (bk in hh && typeof hh[bk] !== "boolean") {
      addV("hygiene", `hygiene.${bk} must be a boolean (fail-closed)`);
    }
  }
  if (hh.forbid_empty_layers === true) {
    for (const lid of [...knownLayers].sort(cmpStr)) {
      if (!allFiles.some((f) => graph.files[f]!.layer === lid)) addV("layer_zero_match", `layer '${lid}' matches 0 scanned files (fail-closed)`);
    }
  }
  if (hh.forbid_missing_literal_layer_globs === true && Array.isArray(contract.layers)) {
    for (const layer of contract.layers) {
      if (!isPlainObject(layer) || typeof layer.id !== "string" || !Array.isArray(layer.globs)) continue;
      for (const g of layer.globs) {
        if (typeof g !== "string" || /[*?[\]]/.test(g)) continue;
        if (!allFiles.some((f) => matchGlob(f, g))) {
          addV("layer_glob_zero_match", `layer '${layer.id}' literal glob '${g}' matches 0 scanned files (fail-closed)`);
        }
      }
    }
  }
  if ("forbid_stored_static_var_layers" in hh) {
    const rawSl = hh.forbid_stored_static_var_layers;
    if (!Array.isArray(rawSl) || rawSl.some((x) => typeof x !== "string" || !knownLayers.has(x))) {
      addV("hygiene", "hygiene.forbid_stored_static_var_layers must be a list of known layer ID strings (fail-closed)");
    } else {
      const slSet = new Set(rawSl as string[]);
      for (const rel of allFiles) {
        if (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel)) continue;
        const info = graph.files[rel]!;
        if (!info.layer || !slSet.has(info.layer)) continue;
        for (const p of info.typeStoredProps) {
          if ((p.static || p.fileScope) && p.mut === "var") {
            addV("stored_static_var", `${rel}:${p.line} (${info.layer}) forbids mutable '${p.name}' in pure layer`);
          }
        }
      }
    }
  }
  if ("max_function_loc" in hh || "legacy_function_loc_caps" in hh || "layer_max_function_loc" in hh) {
    const maxLoc = hh.max_function_loc;
    const caps = "legacy_function_loc_caps" in hh ? hh.legacy_function_loc_caps : {};
    const layerCaps = "layer_max_function_loc" in hh ? hh.layer_max_function_loc : {};
    if (!isStrictInt(maxLoc) || maxLoc <= 0 || !isPlainObject(caps) || !isPlainObject(layerCaps)) {
      addV("hygiene", "invalid max_function_loc / legacy_function_loc_caps / layer_max_function_loc config (fail-closed)");
      return;
    }
    const validLayerCaps = new Map<string, number>();
    for (const [lid, lv] of Object.entries(layerCaps).sort((a, b) => cmpStr(a[0], b[0]))) {
      if (!knownLayers.has(lid) || !isStrictInt(lv) || lv <= 0) {
        addV("hygiene", `hygiene.layer_max_function_loc['${lid}'] is invalid or references unknown layer (fail-closed)`);
      } else {
        validLayerCaps.set(lid, lv);
      }
    }
    const validCaps = new Map<string, number>();
    const usedCaps = new Set<string>();
    for (const [ck, cv] of Object.entries(caps)) {
      if (isStrictInt(cv) && cv > 0) validCaps.set(ck, cv);
      else addV("hygiene", `hygiene.legacy_function_loc_caps['${ck}'] must be a positive int (fail-closed)`);
    }
    for (const rel of allFiles) {
      if (isTestOnlyFile?.(rel)) continue;
      const info = graph.files[rel]!;
      const lcap = info.layer ? validLayerCaps.get(info.layer) : undefined;
      const effMax = lcap !== undefined ? Math.min(maxLoc, lcap) : maxLoc;
      const bareCounts = new Map<string, number>();
      const qkeyCounts = new Map<string, number>();
      for (const fn of info.functions) {
        bareCounts.set(fn.name, (bareCounts.get(fn.name) ?? 0) + 1);
        const qk = fn.owner ? `${rel}:${fn.owner}.${fn.name}` : `${rel}:${fn.name}`;
        qkeyCounts.set(qk, (qkeyCounts.get(qk) ?? 0) + 1);
      }
      for (const fn of info.functions) {
        if (fn.gpuJit) continue;
        const qkey = fn.owner ? `${rel}:${fn.owner}.${fn.name}` : `${rel}:${fn.name}`;
        const bareKey = `${rel}:${fn.name}`;
        let matchedKey: string | null = null;
        if (validCaps.has(qkey) && (qkeyCounts.get(qkey) ?? 0) === 1) matchedKey = qkey;
        else if (validCaps.has(bareKey) && (bareCounts.get(fn.name) ?? 0) === 1) matchedKey = bareKey;
        if (matchedKey !== null) {
          usedCaps.add(matchedKey);
          const cap = validCaps.get(matchedKey)!;
          if (fn.effectiveLoc > cap) addV("hygiene", `legacy function '${qkey}' grew to ${fn.effectiveLoc} LOC (cap ${cap})`);
          else if (fn.effectiveLoc <= effMax) addV("stale_exception", `hygiene.legacy_function_loc_caps['${matchedKey}'] is no longer needed (${fn.effectiveLoc} <= ${effMax}) — delete it`);
        } else if (fn.effectiveLoc > effMax) {
          addV("hygiene", `function '${qkey}' is ${fn.effectiveLoc} LOC (limit ${effMax}) | FIX: Split into focused helpers.`);
        }
      }
    }
    for (const ck of [...validCaps.keys()].sort(cmpStr)) {
      if (!usedCaps.has(ck)) addV("stale_exception", `hygiene.legacy_function_loc_caps['${ck}'] matches 0 functions — delete it`);
    }
  }
}

const MAX_EXTRA_USER_PATH_BYTES = 2 * 1024 * 1024;
const EXTRA_HARDCODED_USER_PATH_RE =
  /(?:file:\/\/\/(?:Users\/(?!(?:foo|bar|user|test|example|demo|Shared)\/)|home\/(?!(?:project|node|app|user|foo|bar|test|example|demo|agent|op|runner|ubuntu)\/)|(?:mnt|root)\/)[^\s"')>]+|\/Users\/(?!(?:foo|bar|user|test|example|demo|Shared)\/)[A-Za-z0-9._-]+\/|\/home\/(?!(?:project|node|app|user|foo|bar|test|example|demo|agent|op|runner|ubuntu)\/)[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\(?!(?:foo|bar|user|test|example|demo|runneradmin|Public|Default)\\)[A-Za-z0-9._-]+\\)/;

function scanExtraCoupledUserPaths(
  graph: GraphIR,
  contract: JsonObject,
  addV: (rule: string, detail: string) => void,
): void {
  const rootAbs = path.resolve(graph.repoRoot);
  for (const rel of collectExtraCoupledPaths(rootAbs, contract)) {
    if (Object.hasOwn(graph.files, rel) || isTestFilePath(rel)) continue;
    const abs = safeRepoBase(rootAbs, rel);
    if (!abs || !fs.existsSync(abs)) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      // allow-swallow unreadable extra file skipped
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_EXTRA_USER_PATH_BYTES) continue;
    let buf: Buffer;
    try {
      buf = fs.readFileSync(abs);
    } catch {
      // allow-swallow unreadable extra file skipped
      continue;
    }
    if (buf.subarray(0, Math.min(buf.length, 8192)).includes(0)) continue;
    const lines = buf.toString("utf-8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const m = EXTRA_HARDCODED_USER_PATH_RE.exec(lines[i] ?? "");
      if (m) {
        addV(
          "hardcoded_user_path",
          `${rel}:${i + 1} hardcodes personal/ephemeral path '${m[0].trim().slice(0, 60)}' | FIX: Resolve path via CLI arg, env var, or repo-relative path.`,
        );
      }
    }
  }
}

export function checkStructuralHygiene(
  graph: GraphIR,
  contract: JsonObject,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  const hh = contract.hygiene;
  if (!isPlainObject(hh)) return;
  if ("python_globs" in hh) {
    addV("contract_schema", "hygiene.python_globs was removed (fail-closed) | FIX: Ensure target directories are covered by 'scan_roots' and delete 'python_globs'.");
  }
  const knownLayers = knownLayerIds(contract);

  const checkPosInt = (key: string): number | null => {
    if (!(key in hh)) return null;
    const v = hh[key];
    if (!isStrictInt(v) || v <= 0) {
      addV("hygiene", `hygiene.${key} must be a positive int (fail-closed)`);
      return null;
    }
    return v;
  };
  for (const bk of [
    "forbid_silent_except", "forbid_missing_context_manager", "forbid_unclosed_resources", "forbid_private_imports",
    "forbid_sys_path_mutation", "forbid_hardcoded_user_paths", "forbid_broken_calls",
    "forbid_low_cohesion_modules", "strict_entry_doors", "forbid_unscanned_source_dirs",
  ] as const) {
    if (bk in hh && typeof hh[bk] !== "boolean") {
      addV("hygiene", `hygiene.${bk} must be a boolean (fail-closed)`);
    }
  }
  if (hh.strict_entry_doors === true) {
    const entryDoors = Array.isArray(contract.entry_doors)
      ? contract.entry_doors.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
      : [];
    if (entryDoors.length === 0) {
      addV("hygiene", "hygiene.strict_entry_doors requires a non-empty contract.entry_doors list (fail-closed)");
    }
  }
  const maxFileLoc = checkPosInt("max_file_loc");
  const maxDirFiles = checkPosInt("max_dir_files");
  const maxParams = checkPosInt("max_function_params");
  const maxNest = checkPosInt("max_nesting_depth");
  const minCohesionFanIn = checkPosInt("min_cohesion_fan_in");
  const maxCohesionComps = checkPosInt("max_cohesion_components");

  const rawLfc = "layer_max_file_loc" in hh ? hh.layer_max_file_loc : {};
  const layerFileCaps = new Map<string, number>();
  if (!isPlainObject(rawLfc)) {
    addV("hygiene", "hygiene.layer_max_file_loc must be a JSON object (fail-closed)");
  } else {
    for (const [lid, lcap] of Object.entries(rawLfc).sort((a, b) => cmpStr(a[0], b[0]))) {
      if (!knownLayers.has(lid) || !isStrictInt(lcap) || lcap <= 0) {
        addV("hygiene", `hygiene.layer_max_file_loc['${lid}'] is invalid or references unknown layer (fail-closed)`);
      } else {
        layerFileCaps.set(lid, lcap);
      }
    }
  }

  const rawInline = "forbid_inline_imports_layers" in hh ? hh.forbid_inline_imports_layers : [];
  const inlineLayers = new Set<string>();
  if (!Array.isArray(rawInline) || rawInline.some((x) => typeof x !== "string" || !knownLayers.has(x))) {
    addV("hygiene", "hygiene.forbid_inline_imports_layers must be a list of known layer IDs (fail-closed)");
  } else {
    for (const lid of rawInline) inlineLayers.add(lid);
  }

  const dirCounts = new Map<string, number>();
  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    const info = graph.files[rel]!;
    const fl = info.layer ?? "UNASSIGNED";
    const testOnly = Boolean(isTestOnlyFile?.(rel));
    if (path.posix.basename(rel) !== "__init__.py" && !isTestFilePath(rel) && !testOnly) {
      const dir = path.posix.dirname(rel);
      dirCounts.set(dir, (dirCounts.get(dir) ?? 0) + 1);
    }
    const lcap = layerFileCaps.get(fl);
    const effFloc = lcap !== undefined && maxFileLoc !== null ? Math.min(maxFileLoc, lcap) : (lcap ?? maxFileLoc);
    if (!testOnly && effFloc !== null && info.loc > effFloc) {
      addV("file_too_large", `${rel} (${fl}) is ${info.loc} LOC (limit ${effFloc}) | FIX: Split responsibilities into focused cohesive modules under ${fl}.`);
    }
    if (!testOnly) {
      for (const fn of info.functions) {
        if (maxParams !== null && !fn.gpuJit && fn.paramCount > maxParams) {
          addV("too_many_params", `${rel}:${fn.line} function '${fn.name}' takes ${fn.paramCount} parameters (limit ${maxParams}) | FIX: Group related parameters into a config/request model.`);
        }
        if (maxNest !== null && fn.maxNesting > maxNest) {
          addV("deep_nesting", `${rel}:${fn.line} function '${fn.name}' has nesting depth ${fn.maxNesting} (limit ${maxNest}) | FIX: Flatten with early returns or extract helpers.`);
        }
      }
    }
    if (!isTestFilePath(rel)) {
      if (hh.forbid_silent_except === true) {
        const cmt = info.language === "python" ? "#" : "//";
        for (const ex of info.silentExcepts) addV("silent_except", `${rel}:${ex.line} silently swallows broad '${ex.handler}' with '${ex.body}' | FIX: Handle/log explicitly or annotate '${cmt} allow-swallow <reason>'.`);
      }
      if (inlineLayers.has(fl) && !testOnly) {
        for (const im of info.inlineImports) addV("inline_import", `${rel}:${im.line} (${fl}) function '${im.function}' performs inline import '${im.module}' | FIX: Move import to module top-level.`);
      }
      if (hh.forbid_missing_context_manager === true) {
        for (const cm of info.missingCtxManagers) addV("missing_context_manager", `${rel}:${cm.line} class '${cm.className}' acquires resources [${cm.resources.join(", ")}] without cleanup method | FIX: Implement close()/dispose() or context manager.`);
      }
      if (hh.forbid_missing_context_manager === true || hh.forbid_unclosed_resources === true) {
        for (const ur of info.unclosedResources) addV("unclosed_resource", `${rel}:${ur.line} function '${ur.function}' opens '${ur.resource}' without cleanup | FIX: Close/dispose '${ur.resource}' deterministically.`);
      }
      if (hh.forbid_private_imports === true) {
        for (const pi of info.privateImports) addV("private_import", `${rel}:${pi.line} imports private symbol '${pi.name}' from '${pi.module}' | FIX: Promote shared logic to a public API.`);
      }
      if (hh.forbid_sys_path_mutation === true) {
        for (const sp of info.sysPathMutations) addV("sys_path_mutation", `${rel}:${sp.line} mutates sys.path via '${sp.op}' | FIX: Configure package roots cleanly instead of mutating sys.path.`);
      }
      if (hh.forbid_hardcoded_user_paths === true) {
        for (const up of info.hardcodedUserPaths) addV("hardcoded_user_path", `${rel}:${up.line} hardcodes personal/ephemeral path '${up.sample}' | FIX: Resolve path via CLI arg, env var, or repo-relative path.`);
      }
    }
  }
  if (maxDirFiles !== null) {
    for (const [d, cnt] of [...dirCounts.entries()].sort((a, b) => cmpStr(a[0], b[0]))) {
      if (cnt > maxDirFiles) addV("dir_too_large", `directory '${d}' has ${cnt} direct source modules (limit ${maxDirFiles}) | FIX: Group modules into subdirectories.`);
    }
  }
  if (hh.forbid_hardcoded_user_paths === true) {
    scanExtraCoupledUserPaths(graph, contract, addV);
  }
  if (hh.forbid_broken_calls === true) {
    const scanRoots = Array.isArray(contract.scan_roots) ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0) : [...DEFAULT_SCAN_ROOTS];
    checkBrokenCalls(graph, addV, scanRoots);
  }
  if (hh.forbid_low_cohesion_modules === true) {
    checkLowCohesionModules(graph, minCohesionFanIn ?? DEFAULT_MIN_COHESION_FAN_IN, maxCohesionComps ?? DEFAULT_MAX_COHESION_COMPONENTS, addV, isTestOnlyFile);
  }
}

export interface DedupBoundaryCtx {
  readonly layerAllow?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly isolatedGlobs?: readonly string[];
}

function checkCanonicalImportAllowed(
  fromFile: string,
  fromLayer: string | null,
  toFile: string,
  toLayer: string | null,
  layerRank: Readonly<Record<string, number>>,
  boundary?: DedupBoundaryCtx,
  graph?: GraphIR,
): { readonly allowed: boolean; readonly commonLayers: readonly string[]; readonly blockedConsumerLayers: readonly string[] } {
  if (!boundary) return { allowed: true, commonLayers: [], blockedConsumerLayers: [] };
  const isoGlobs = boundary.isolatedGlobs ?? [];
  const isolated = isoGlobs.some((iso) => {
    const g1 = siblingGroup(fromFile, iso);
    const g2 = siblingGroup(toFile, iso);
    return Boolean(g1 && g2 && g1[0] === g2[0] && g1[1] !== g2[1]);
  });
  const layerAllow = boundary.layerAllow;
  const disallowedLayer = Boolean(
    layerAllow && fromLayer && toLayer && fromLayer !== toLayer && !layerAllow.get(fromLayer)?.has(toLayer),
  );
  if (!isolated && !disallowedLayer) {
    const blocked = new Set<string>();
    if (graph && layerAllow && toLayer) {
      for (const cf of graph.usedBy[fromFile] ?? []) {
        if (isTestFilePath(cf)) continue;
        const cl = graph.files[cf]?.layer ?? null;
        if (cl && cl !== toLayer && !layerAllow.get(cl)?.has(toLayer)) blocked.add(cl);
      }
    }
    return { allowed: true, commonLayers: [], blockedConsumerLayers: [...blocked].sort(cmpStr) };
  }
  const common: string[] = [];
  if (layerAllow && fromLayer && toLayer) {
    const allowA = layerAllow.get(toLayer);
    const allowB = layerAllow.get(fromLayer);
    if (allowA && allowB) {
      for (const lid of allowA) {
        if (allowB.has(lid) && (!isolated || lid !== fromLayer)) common.push(lid);
      }
    }
  }
  const rankOf = (l: string): number => (Object.hasOwn(layerRank, l) ? (layerRank[l] ?? 999) : 999);
  common.sort((a, b) => rankOf(a) - rankOf(b) || cmpStr(a, b));
  return { allowed: false, commonLayers: common, blockedConsumerLayers: [] };
}

function formatDedupFix(
  kind: "type_fields" | "type_methods" | "const",
  canonName: string,
  canonFile: string,
  dupName: string,
  dupFile: string,
  canonLayer: string | null,
  capHint: string,
  impCheck: { readonly allowed: boolean; readonly commonLayers: readonly string[]; readonly blockedConsumerLayers: readonly string[] },
): string {
  const subj = kind === "const" ? `'${canonName}'` : "shared type";
  if (!impCheck.allowed) {
    const target = impCheck.commonLayers.length > 0 ? `a common allowed layer ([${impCheck.commonLayers.join(", ")}])` : "a common lower layer";
    return `Hoist ${subj} into ${target} instead of duplicating across isolated/disallowed layers.`;
  }
  const needsHdr = canonFile !== dupFile && isNonIncludableCppSource(canonFile);
  const hdrHint = /\.metal$/i.test(canonFile) ? ".metalh/.h" : ".hpp/.h";
  const reVerb = kind === "const" ? "re-export" : "re-export/alias";
  if (impCheck.blockedConsumerLayers.length > 0) {
    const note = `(consumers in [${impCheck.blockedConsumerLayers.join(", ")}] cannot import ${canonLayer ?? canonFile} directly)`;
    return needsHdr
      ? `Hoist '${canonName}' from ${canonFile} into a shared header (${hdrHint}) and ${reVerb} it inside ${dupFile}${capHint} ${note}.`
      : `${reVerb[0]!.toUpperCase()}${reVerb.slice(1)} '${canonName}' from ${canonFile} inside ${dupFile}${capHint} ${note}.`;
  }
  if (needsHdr) {
    const tail = kind === "type_methods" ? `and unify with '${dupName}'` : `instead of duplicating across ${canonFile} and ${dupFile}`;
    return `Hoist ${kind === "const" ? `'${canonName}'` : `shared type '${canonName}'`} from ${canonFile} into a shared header (${hdrHint}) ${tail}${capHint}.`;
  }
  if (kind === "const") return `Import '${canonName}' from ${canonFile}.`;
  return kind === "type_methods" ? `Unify with '${canonName}' in ${canonFile}${capHint}.` : `Reuse or extend '${canonName}' in ${canonFile}${capHint}.`;
}

export function checkDedupRules(
  graph: GraphIR,
  contract: JsonObject,
  layerRank: Readonly<Record<string, number>>,
  ex: DedupExceptionMaps,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
  boundary?: DedupBoundaryCtx,
): void {
  const dd = contract.dedup;
  if ("dedup" in contract && !isPlainObject(dd)) {
    addV("dedup", "contract.dedup must be a JSON object (fail-closed)");
    return;
  }
  if (!isPlainObject(dd)) return;
  for (const rk of ["min_type_similarity", "min_type_compat", "min_clone_jaccard"] as const) {
    if (rk in dd) {
      const rv = dd[rk];
      if (typeof rv !== "number" || !Number.isFinite(rv) || rv <= 0 || rv > 1) {
        addV("dedup", `dedup.${rk} must be a number in (0, 1] (fail-closed)`);
        return;
      }
    }
  }
  for (const ik of ["min_type_fields", "min_clone_loc", "min_clone_shingles"] as const) {
    if (ik in dd && (!isStrictInt(dd[ik]) || dd[ik] <= 0)) {
      addV("dedup", `dedup.${ik} must be a positive int (fail-closed)`);
      return;
    }
  }
  for (const bk of ["forbid_type_duplicates", "forbid_function_clones", "forbid_duplicate_constants", "forbid_duplicate_function_names"] as const) {
    if (bk in dd && typeof dd[bk] !== "boolean") {
      addV("dedup", `dedup.${bk} must be a boolean (fail-closed)`);
    }
  }
  for (const lk of ["allow_constant_names", "allow_function_names"] as const) {
    if (lk in dd && (!Array.isArray(dd[lk]) || (dd[lk] as unknown[]).some((x) => typeof x !== "string"))) {
      addV("dedup", `dedup.${lk} must be a list of strings (fail-closed)`);
    }
  }
  if (dd.forbid_type_duplicates === true) {
    const dups = detectStructuralTypeDuplicates(graph.files, {
      minFields: Number(dd.min_type_fields ?? 3),
      minSimilarity: Number(dd.min_type_similarity ?? 0.7),
      minTypeCompat: Number(dd.min_type_compat ?? 0.75),
      layerRank,
    });
    for (const d of dups) {
      const key = [`${d.fileA}:${d.typeA}`, `${d.fileB}:${d.typeB}`].sort(cmpStr).join("\0");
      const exIdx = ex.typeDups.get(key);
      if (exIdx !== undefined) { ex.typeDupsUsed.add(exIdx); continue; }
      const capHint = d.capsA.length > 0 ? ` (@capability: ${d.capsA.join(", ")})` : "";
      const layerA = graph.files[d.fileA]?.layer ?? null;
      const impCheck = checkCanonicalImportAllowed(d.fileB, graph.files[d.fileB]?.layer ?? null, d.fileA, layerA, layerRank, boundary, graph);
      const fix = formatDedupFix(d.matchKind === "methods" ? "type_methods" : "type_fields", d.typeA, d.fileA, d.typeB, d.fileB, layerA, capHint, impCheck);
      if (d.matchKind === "methods") {
        addV("type_duplicate", `${d.fileB}:${d.lineB} '${d.typeB}' shares ${Math.round(d.similarity * 100)}% of lifecycle methods with ${d.fileA}:${d.lineA} '${d.typeA}' (shared: ${d.sharedFields.slice(0, 6).join(", ")}) | FIX: ${fix}`);
      } else {
        addV("type_duplicate", `${d.fileB}:${d.lineB} '${d.typeB}' is ${Math.round(d.similarity * 100)}% structurally identical to ${d.fileA}:${d.lineA} '${d.typeA}' (shared fields: ${d.sharedFields.slice(0, 6).join(", ")}) | FIX: ${fix}`);
      }
    }
  }
  if (dd.forbid_function_clones === true) {
    const clones = detectShingleClones(graph.files, {
      minLoc: Number(dd.min_clone_loc ?? 15),
      minShingles: Number(dd.min_clone_shingles ?? 25),
      minJaccard: Number(dd.min_clone_jaccard ?? 0.45),
    });
    for (const c of clones) {
      const key = [`${c.fileA}:${c.nameA}`, `${c.fileB}:${c.nameB}`].sort(cmpStr).join("\0");
      const exIdx = ex.funcClones.get(key);
      if (exIdx !== undefined) { ex.funcClonesUsed.add(exIdx); continue; }
      addV("function_clone", `${c.fileB}:${c.lineB} '${c.nameB}' (${c.locB}L) is a ${Math.round(c.jaccard * 100)}% structural clone of ${c.fileA}:${c.lineA} '${c.nameA}' (${c.locA}L) | FIX: Extract a shared helper instead of duplicating logic.`);
    }
  }
  if (dd.forbid_duplicate_constants === true) {
    const rawAllow = "allow_constant_names" in dd ? dd.allow_constant_names : [];
    if (Array.isArray(rawAllow) && rawAllow.every((x) => typeof x === "string")) {
      const cdups = detectDuplicateConstants(graph.files, { layerRank, allowNames: new Set(rawAllow as string[]) });
      const shortVal = (v: string): string => {
        const c = v.replace(/\s+/g, " ").trim();
        return c.length > 60 ? `${c.slice(0, 57)}...` : c;
      };
      for (const cd of cdups) {
        const exIdx = ex.dupConsts.get(`${cd.name}\0${cd.dupFile}`);
        if (exIdx !== undefined) { ex.dupConstsUsed.add(exIdx); continue; }
        const canonLayer = graph.files[cd.canonFile]?.layer ?? null;
        const impCheck = checkCanonicalImportAllowed(cd.dupFile, graph.files[cd.dupFile]?.layer ?? null, cd.canonFile, canonLayer, layerRank, boundary, graph);
        const fix = formatDedupFix("const", cd.canonName, cd.canonFile, cd.name, cd.dupFile, canonLayer, "", impCheck);
        if (cd.valueDrift) {
          addV("duplicate_constant", `${cd.dupFile}:${cd.dupLine} constant '${cd.name}'=${shortVal(cd.dupValue)} drifts from canonical ${cd.canonFile}:${cd.canonLine} (${shortVal(cd.canonValue)}) | FIX: ${fix}`);
        } else {
          addV("duplicate_constant", `${cd.dupFile}:${cd.dupLine} constant '${cd.name}' duplicates ${cd.canonFile}:${cd.canonLine} '${cd.canonName}' | FIX: ${fix}`);
        }
      }
    }
  }
  if (dd.forbid_duplicate_function_names === true) {
    const rawAllowFns = "allow_function_names" in dd ? dd.allow_function_names : [];
    if (Array.isArray(rawAllowFns) && rawAllowFns.every((x) => typeof x === "string")) {
      const fdups = detectDuplicateFunctionNames(graph.files, {
        layerRank,
        allowNames: new Set(rawAllowFns as string[]),
        ...(isTestOnlyFile ? { isTestOnlyFile } : {}),
      });
      for (const fd of fdups) {
        const exIdx = ex.dupFnNames?.get(`${fd.name}\0${fd.dupFile}`);
        if (exIdx !== undefined) { ex.dupFnNamesUsed?.add(exIdx); continue; }
        addV(
          "duplicate_function_name",
          `${fd.dupFile}:${fd.dupLine} public function '${fd.name}' duplicates canonical ${fd.canonFile}:${fd.canonLine} | FIX: Reuse '${fd.name}' from ${fd.canonFile} or rename if genuinely distinct.`,
        );
      }
    }
  }
}
