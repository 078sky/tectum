// @capability: engine.quality
/** Data boundaries (incl. Single-Writer state), structural hygiene, broken calls, and structural dedup checks. */

import fs from "node:fs";
import path from "node:path";

import { collectExtraCoupledPaths, DEFAULT_SCAN_ROOTS, isPlainObject, isStrictInt, knownLayerIds, safeRepoBase } from "../core/contract.ts";
import { isTestFilePath, matchGlob } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { GraphIR, JsonObject } from "../core/ir.ts";
import { checkBrokenCalls } from "./broken-calls.ts";
import { checkLowCohesionModules, DEFAULT_MAX_COHESION_COMPONENTS, DEFAULT_MIN_COHESION_FAN_IN } from "./cohesion-checks.ts";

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
