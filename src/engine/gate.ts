// @capability: engine.gate
/** Deterministic Architecture, Naming, Effect, Cycle, Manifest, Dataflow & SSOT Contract Gate over GraphIR. */

import fs from "node:fs";

import {
  CANON_LANG_ALIASES,
  classifyLayer,
  collectDirSymlinks,
  collectExternalSymlinks,
  DEFAULT_SCAN_ROOTS,
  defaultScanExtensionsForContract,
  findUnscannedSourceDirs,
  isPlainObject,
  normalizeContractRootPath,
  safeRepoBase,
  symlinkTargetRel,
  validateContractTop,
} from "../core/contract.ts";
import { escapeRegex, isTestFilePath, matchGlob, normalizeBoundaryRoot, stripTsSignatureLiterals } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { DependencyEdge, GateResult, GraphIR, JsonObject, TruncatedScc, Violation } from "../core/ir.ts";
import type { LanguageExtractor } from "../extractors/protocol.ts";
import { builtinExtractors, extractorByExtension, extractorsForContract } from "../extractors/registry.ts";
import { computeAdvisories } from "./analysis/advisories.ts";
import { checkDedupRules } from "./analysis/dedup-checks.ts";
import { finalizeExceptionsAndDebt, indexExceptions } from "./analysis/exception-index.ts";
import { checkWriteOnlyFields } from "./analysis/field-checks.ts";
import { checkBrokenImports, checkUndefinedNames } from "./analysis/symbol-checks.ts";
import { applyBaselineReconciliation } from "./baseline-reconcile.ts";
import { buildRepoGraph } from "./build-map.ts";
import { checkEffectRules, checkLayerCycles, checkLayerEdges, reconcileTruncatedSccs } from "./gate-checks.ts";
import { checkGatewayRules, checkOrphanModules, checkWriteOnlyState } from "./gateway-checks.ts";
import { checkNamingAndCapabilities } from "./naming-checks.ts";
import { collectPythonStarReexportedDecls, isPythonNonTypeConstAlias } from "./py-reexports.ts";
import { checkDataBoundaries, checkHygieneAndFunctionCaps, checkStructuralHygiene } from "./quality-checks.ts";
import { checkDeadDefaultFlags, checkUnusedExports, checkUnusedMethods, computeLiveMainFiles } from "./wiring-checks.ts";

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function getScanRoots(contract: JsonObject): string[] {
  return Array.isArray(contract.scan_roots)
    ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [...DEFAULT_SCAN_ROOTS];
}

function getIndexedRoots(contract: JsonObject): string[] {
  const roots = getScanRoots(contract);
  if (Array.isArray(contract.test_roots)) {
    for (const tr of contract.test_roots) {
      if (typeof tr === "string" && tr.trim().length > 0 && !roots.includes(tr)) roots.push(tr);
    }
  }
  return roots;
}

function isPathInsideScanRoots(relPath: string, scanRoots: readonly string[]): boolean {
  const norm = normalizeContractRootPath(relPath);
  return scanRoots.some((r) => {
    const nr = normalizeContractRootPath(r);
    return nr === "." || norm === nr || norm.startsWith(`${nr}/`);
  });
}

function checkPublicApiBoundaries(
  graph: GraphIR,
  contract: JsonObject,
  scanRoots: readonly string[],
  addV: (rule: string, detail: string) => void,
): void {
  const rawEpab = "extra_public_api_boundaries" in contract ? contract.extra_public_api_boundaries : [];
  const epabList: unknown[] = [];
  if ("extra_public_api_boundaries" in contract && !Array.isArray(rawEpab)) {
    addV("public_api_leak", "contract.extra_public_api_boundaries must be a JSON array (fail-closed)");
  } else if (Array.isArray(rawEpab)) {
    epabList.push(...rawEpab);
  }
  const entries: [string, unknown][] = [
    ...("public_api_boundary" in contract ? [["contract.public_api_boundary", contract.public_api_boundary] as [string, unknown]] : []),
    ...epabList.map((x, i) => [`contract.extra_public_api_boundaries[${i}]`, x] as [string, unknown]),
  ];
  for (const [lbl, cfg] of entries) {
    if (!isPlainObject(cfg)) {
      addV("public_api_leak", `${lbl} must be a JSON object with string 'module_root' (fail-closed)`);
      continue;
    }
    const normRoot = normalizeBoundaryRoot(cfg.module_root);
    if (!normRoot) {
      addV("public_api_leak", `${lbl}.module_root must be a non-empty relative string path (fail-closed)`);
      continue;
    }
    const prefix = `${normRoot}/`;
    const coreRels = Object.keys(graph.files).filter((r) => r.startsWith(prefix)).sort(cmpStr);
    if (coreRels.length === 0) {
      addV("public_api_leak", `${lbl}.module_root '${normRoot}' matches 0 scanned files (fail-closed)`);
      continue;
    }
    const rawApg = "allowed_public_globs" in cfg ? cfg.allowed_public_globs : [];
    const rawFpt = "forbidden_public_types" in cfg ? cfg.forbidden_public_types : [];
    if (!Array.isArray(rawApg) || rawApg.some((x) => typeof x !== "string") || !Array.isArray(rawFpt) || rawFpt.some((x) => typeof x !== "string")) {
      addV("public_api_leak", `${lbl}.allowed_public_globs and forbidden_public_types must be lists of strings (fail-closed)`);
      continue;
    }
    const allowedGlobs = (rawApg as string[]).filter((g) => g.trim().length > 0);
    const allowedSet = new Set(coreRels.filter((r) => allowedGlobs.some((g) => matchGlob(r, g))));
    const forbTypes = [...new Set((rawFpt as string[]).map((t) => t.trim()).filter(Boolean))].sort(cmpStr);
    const forbRe = forbTypes.length > 0 ? new RegExp(`(?<![A-Za-z0-9_$])(?:${forbTypes.map(escapeRegex).join("|")})(?![A-Za-z0-9_$])`, "g") : null;
    const allowedTop = new Set<string>();
    for (const r of allowedSet) {
      for (const t of ownGet(graph.files, r)!.types) if (t.topLevel && t.access !== "private") allowedTop.add(t.name);
    }
    const internalOwners = new Map<string, string>();
    for (const r of coreRels) {
      if (allowedSet.has(r)) continue;
      const rInfo = ownGet(graph.files, r)!;
      for (const t of rInfo.types) {
        if (t.topLevel && !t.local && (t.access !== "private" || rInfo.language === "python") && !allowedTop.has(t.name) && !internalOwners.has(t.name)) {
          internalOwners.set(t.name, r);
        }
      }
      for (const d of rInfo.publicDecls) {
        if ((d.kind === "type" || (d.kind === "var" && (/:\s*(?:typing\.)?(?:type|Type|TypeAlias)\b/.test(d.sig) || d.sig.includes(" = ")))) && !allowedTop.has(d.name) && !internalOwners.has(d.name)) {
          internalOwners.set(d.name, r);
        }
      }
    }
    const intNames = [...internalOwners.keys()].sort(cmpStr);
    const intRe = intNames.length > 0 ? new RegExp(`(?<![A-Za-z0-9_$])(?:${intNames.map(escapeRegex).join("|")})(?![A-Za-z0-9_$])`, "g") : null;
    for (const rel of coreRels) {
      const info = ownGet(graph.files, rel)!;
      const isPyFile = info.language === "python";
      const effDecls = isPyFile ? [...info.publicDecls, ...collectPythonStarReexportedDecls(graph, rel, scanRoots)] : info.publicDecls;
      for (const decl of effDecls) {
        if (isPyFile && decl.kind === "type" && isPythonNonTypeConstAlias(graph, rel, decl.sig, decl.line, scanRoots)) continue;
        if (!allowedSet.has(rel)) {
          addV("public_api_leak", `${rel}:${decl.line} exposes public '${decl.name}' outside allowed_public_globs`);
        }
        const sigForTypeCheck = stripTsSignatureLiterals(decl.sig);
        if (!decl.enclosingNonPublic && forbRe) {
          const hits = [...new Set(sigForTypeCheck.match(forbRe) ?? [])].sort(cmpStr);
          if (hits.length > 0) addV("public_api_leak", `${rel}:${decl.line} public '${decl.name}' exposes forbidden type(s) ${JSON.stringify(hits)} in '${decl.sig}'`);
        }
        if (allowedSet.has(rel) && !decl.enclosingNonPublic && intRe) {
          const pins = [...new Set(sigForTypeCheck.match(intRe) ?? [])].sort(cmpStr).map((t) => `${t} (${internalOwners.get(t)})`);
          if (pins.length > 0) addV("public_internal_pin", `${rel}:${decl.line} public ${decl.kind} '${decl.name}' pins internal type(s): ${pins.join(", ")}`);
        }
      }
    }
  }
}

function checkManifestRules(
  repoRoot: string,
  contract: JsonObject,
  addV: (rule: string, detail: string) => void,
): void {
  const rawManifests = "manifest_checks" in contract ? contract.manifest_checks : [];
  if (!Array.isArray(rawManifests)) {
    addV("manifest", "contract.manifest_checks must be a JSON array (fail-closed)");
    return;
  }
  rawManifests.forEach((mc, idxM) => {
    if (!isPlainObject(mc) || typeof mc.name !== "string" || !mc.name.trim() || typeof mc.file !== "string" || !mc.file.trim()) {
      addV("manifest", `contract.manifest_checks[${idxM}] must be an object with string 'name' and 'file' (fail-closed)`);
      return;
    }
    const target = safeRepoBase(repoRoot, mc.file);
    if (!target || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
      addV("manifest", `${mc.file} does not exist inside repo for rule '${mc.name}' (fail-closed)`);
      return;
    }
    let text = fs.readFileSync(target, "utf-8");
    try {
      if ("scope_pattern" in mc && mc.scope_pattern !== undefined && mc.scope_pattern !== null && mc.scope_pattern !== "") {
        if (typeof mc.scope_pattern !== "string") {
          addV("manifest", `${mc.file} rule '${mc.name}' scope_pattern must be a string (fail-closed)`);
          return;
        }
        const m = new RegExp(mc.scope_pattern, "ms").exec(text);
        if (!m) {
          addV("manifest", `${mc.file} scope_pattern did not match for rule '${mc.name}' (fail-closed)`);
          return;
        }
        text = m[0];
      }
      if (typeof mc.forbidden_pattern !== "string" || !mc.forbidden_pattern) {
        addV("manifest", `${mc.file} rule '${mc.name}' missing 'forbidden_pattern' (fail-closed)`);
        return;
      }
      const fm = new RegExp(mc.forbidden_pattern, "m").exec(text);
      if (fm) {
        addV("manifest", `${mc.file} violates manifest rule '${mc.name}' (matched '${fm[0].trim()}')`);
      }
    } catch (exc) {
      addV("manifest", `${mc.file} rule '${mc.name}' has invalid regex (fail-closed): ${String(exc)}`);
    }
  });
}

function collectSymlinkViolationsAndEdges(
  repoRoot: string,
  graph: GraphIR,
  contract: JsonObject,
  scanRoots: readonly string[],
  addV: (rule: string, detail: string) => void,
): DependencyEdge[] {
  for (const hit of collectExternalSymlinks(repoRoot, contract)) {
    addV(
      "symlink_escape",
      `${hit.fromRel} (${hit.kind} symlink -> ${hit.target}) escapes repository root (fail-closed) | FIX: Replace external symlink with an in-repo file or exclude it in scan_excludes.`,
    );
  }
  const edges: DependencyEdge[] = [];
  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    const symTarget = symlinkTargetRel(repoRoot, rel);
    if (symTarget && symTarget !== rel) {
      const fromLayer = ownGet(graph.files, rel)!.layer;
      const toLayer = ownGet(graph.files, symTarget)?.layer ?? classifyLayer(symTarget, contract);
      if (!isPathInsideScanRoots(symTarget, scanRoots) || toLayer === null) {
        addV(
          "symlink_escape",
          `${rel} (${fromLayer ?? "UNASSIGNED"}) symlink -> ${symTarget} points outside scan_roots or to an unclassified path (fail-closed) | FIX: Point symlink to a scanned, layered module or remove it.`,
        );
      }
      edges.push({ from: rel, to: symTarget, fromLayer, toLayer, symbols: ["<symlink>"], value: true });
    }
  }
  const exts = Array.isArray(contract.scan_extensions)
    ? contract.scan_extensions.filter((e): e is string => typeof e === "string" && e.startsWith("."))
    : [...defaultScanExtensionsForContract(contract)];
  const classifyDir = (dirRel: string): string | null => {
    const base = dirRel ? `${dirRel}/__dir__` : "__dir__";
    const direct = classifyLayer(base, contract);
    if (direct !== null) return direct;
    for (const ext of exts) {
      const hit = classifyLayer(`${base}${ext}`, contract);
      if (hit !== null) return hit;
    }
    return null;
  };
  for (const { fromRel, toDirRel } of collectDirSymlinks(repoRoot, contract)) {
    const fLayer = classifyDir(fromRel);
    const matched = Object.keys(graph.files)
      .filter((f) => toDirRel === "" || f === toDirRel || f.startsWith(`${toDirRel}/`))
      .sort(cmpStr);
    const dirLayer = classifyDir(toDirRel);
    if (!isPathInsideScanRoots(toDirRel, scanRoots) || (matched.length === 0 && dirLayer === null)) {
      addV(
        "symlink_escape",
        `${fromRel} (${fLayer ?? "UNASSIGNED"}) dir symlink -> ${toDirRel || "."} points outside scan_roots or to an unclassified directory (fail-closed) | FIX: Move target inside scan_roots and assign it a layer, or remove the symlink.`,
      );
      continue;
    }
    if (matched.length > 0) {
      for (const dst of matched) {
        edges.push({ from: fromRel, to: dst, fromLayer: fLayer, toLayer: ownGet(graph.files, dst)!.layer, symbols: ["<dir-symlink>"], value: true });
      }
    } else {
      edges.push({ from: fromRel, to: toDirRel || ".", fromLayer: fLayer, toLayer: dirLayer, symbols: ["<dir-symlink>"], value: true });
    }
  }
  return edges;
}

function validateHooksSchema(contract: JsonObject, addV: (rule: string, detail: string) => void): void {
  if (!("hooks" in contract)) return;
  const hk = contract.hooks;
  if (!isPlainObject(hk)) {
    addV("contract_schema", "contract.hooks must be a JSON object (fail-closed)");
    return;
  }
  for (const lk of ["protected_branches", "append_only_files", "isolated_files"] as const) {
    if (lk in hk && (!Array.isArray(hk[lk]) || (hk[lk] as unknown[]).some((x) => typeof x !== "string"))) {
      addV("contract_schema", `contract.hooks.${lk} must be a list of strings (fail-closed)`);
    }
  }
  for (const bk of ["require_stamp_on_protected_merge", "require_stamp_on_protected_push", "forbid_tainted_stamps"] as const) {
    if (bk in hk && typeof hk[bk] !== "boolean") {
      addV("contract_schema", `contract.hooks.${bk} must be a boolean (fail-closed)`);
    }
  }
  for (const sk of ["stamp_filename", "check_command"] as const) {
    if (sk in hk && (typeof hk[sk] !== "string" || !(hk[sk] as string).trim())) {
      addV("contract_schema", `contract.hooks.${sk} must be a non-empty string (fail-closed)`);
    }
  }
  if (typeof hk.stamp_filename === "string" && hk.stamp_filename.trim()) {
    const sf = hk.stamp_filename.trim();
    if (sf.includes("/") || sf.includes("\\") || sf.includes("..") || sf.startsWith(".") || !/^[A-Za-z0-9._-]+\.json$/.test(sf)) {
      addV("contract_schema", `contract.hooks.stamp_filename '${sf}' must be a safe basename ending in .json (fail-closed)`);
    }
  }
}

function validateConfiguredLanguagesAndExts(
  contract: JsonObject,
  availableExtractors: readonly LanguageExtractor[],
  addV: (rule: string, detail: string) => void,
): boolean {
  const supportedNames = new Set(availableExtractors.map((e) => e.name));
  const supportedList = [...supportedNames].sort(cmpStr).join(", ");
  let hasUnsupportedLang = false;
  if (Array.isArray(contract.languages)) {
    for (const raw of contract.languages) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const low = raw.trim().toLowerCase();
      const canon = Object.hasOwn(CANON_LANG_ALIASES, low) ? (CANON_LANG_ALIASES[low] ?? low) : low;
      if (!supportedNames.has(canon)) {
        hasUnsupportedLang = true;
        addV("contract_schema", `contract.languages contains unsupported language '${raw}' (supported: ${supportedList}) (fail-closed)`);
      }
    }
  }
  if (Array.isArray(contract.scan_extensions)) {
    const active = extractorsForContract(contract, availableExtractors);
    if (active.length > 0) {
      const extMap = extractorByExtension(active);
      for (const rawExt of contract.scan_extensions) {
        if (typeof rawExt !== "string" || !rawExt.trim()) continue;
        if (!extMap.has(rawExt)) {
          addV("contract_schema", `contract.scan_extensions contains unsupported extension '${rawExt}' (no active extractor handles it) (fail-closed)`);
        }
      }
    }
  }
  return hasUnsupportedLang;
}

export function evaluateContract(
  repoRoot: string,
  contract: JsonObject,
  opts: {
    readonly useCache?: boolean;
    readonly useBaseline?: boolean;
    readonly respectGitIgnore?: boolean;
    readonly extractors?: readonly LanguageExtractor[];
  } = {},
): GateResult {
  const hasPatternRule = (raw: unknown): boolean =>
    Array.isArray(raw) && raw.some((e) => isPlainObject(e) && typeof e.pattern === "string" && e.pattern.length > 0);
  const needsStripped = hasPatternRule(contract.effects) || hasPatternRule(contract.gateways);
  const availableExtractors = opts.extractors ? [...opts.extractors] : builtinExtractors();
  const graph = buildRepoGraph(repoRoot, contract, {
    useCache: opts.useCache ?? true,
    keepStripped: needsStripped,
    ...(opts.respectGitIgnore !== undefined ? { respectGitIgnore: opts.respectGitIgnore } : {}),
    ...(opts.extractors ? { extractors: opts.extractors } : {}),
  });
  const violations: Violation[] = [];
  const addV = (rule: string, detail: string): void => { violations.push({ rule, detail }); };
  const { layerAllow, layerRank, isolatedGlobs, exceptionLists, allowedCycles } = validateContractTop(contract, addV);
  const hasUnsupportedLang = validateConfiguredLanguagesAndExts(contract, availableExtractors, addV);
  validateHooksSchema(contract, addV);
  const ex = indexExceptions(exceptionLists, allowedCycles, addV);

  const rawScanRoots = contract.scan_roots;
  const scanRoots = getScanRoots(contract);
  const indexedRoots = getIndexedRoots(contract);
  const isTestOnlyFile = (rel: string): boolean => !isPathInsideScanRoots(rel, scanRoots) || isTestFilePath(rel);
  const fileCount = Object.keys(graph.files).length;
  const prodFileCount = Object.keys(graph.files).filter((f) => isPathInsideScanRoots(f, scanRoots)).length;
  if (!Array.isArray(rawScanRoots) || !rawScanRoots.some((r) => typeof r === "string" && r.trim().length > 0)) {
    addV("scan_zero_files", "contract.scan_roots is missing or empty (fail-closed)");
  } else if (prodFileCount === 0 && !hasUnsupportedLang) {
    addV("scan_zero_files", `contract.scan_roots ${JSON.stringify(rawScanRoots)} matched 0 source files (fail-closed)`);
  }
  const layerIdsStr = [...layerAllow.keys()].join(", ");
  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    const info = ownGet(graph.files, rel)!;
    if (info.parseError && !isTestOnlyFile(rel) && !isTestFilePath(rel)) {
      const suffix = info.parseError.includes("(fail-closed)") ? "" : " (fail-closed)";
      addV("parse_error", `${rel}: ${info.parseError}${suffix}`);
    }
    if (info.layer === null) addV("unassigned_file", `${rel} matches no layer in contract.layers | FIX: Place under (${layerIdsStr}).`);
  }
  const symlinkEdges = collectSymlinkViolationsAndEdges(repoRoot, graph, contract, indexedRoots, addV);
  const allEdges = [...graph.edges, ...symlinkEdges];

  const { adjAll, adjVal } = checkLayerEdges(allEdges, layerAllow, isolatedGlobs, ex.exLayer.map, ex.exLayer.used, addV);
  const knownLayerSet = new Set(layerAllow.keys());
  checkEffectRules(graph, "effects" in contract ? contract.effects : [], knownLayerSet, ex.exEffect.list, ex.exEffect.map, ex.exEffect.used, addV);
  checkGatewayRules(graph, "gateways" in contract ? contract.gateways : [], knownLayerSet, ex.exGw.list, ex.exGw.map, ex.exGw.used, addV, isTestOnlyFile);
  const truncatedSccs: TruncatedScc[] = [];
  checkLayerCycles(
    graph, adjAll, adjVal, contract,
    { exList: ex.exCycleList, exByKey: ex.exCycleByKey, exUsed: ex.exCycleUsed, allowed: allowedCycles, allowedByKey: ex.allowedCycleByKey, allowedUsed: ex.allowedCycleUsed },
    addV,
    isTestOnlyFile,
    truncatedSccs,
  );
  checkNamingAndCapabilities(graph, contract, ex.exNamingMap, ex.exNamingUsed, addV, isTestOnlyFile);
  checkPublicApiBoundaries(graph, contract, scanRoots, addV);
  checkManifestRules(repoRoot, contract, addV);
  checkHygieneAndFunctionCaps(graph, contract, addV, isTestOnlyFile);
  checkStructuralHygiene(graph, contract, addV, isTestOnlyFile);
  checkUndefinedNames(graph, contract, ex.exUndef.map, ex.exUndef.used, addV, isTestOnlyFile);
  checkBrokenImports(graph, contract, ex.exBrokenImp.map, ex.exBrokenImp.used, addV);
  checkOrphanModules(graph, allEdges, contract, ex.exOrphan.map, ex.exOrphan.used, addV, isTestOnlyFile);
  const liveMainFiles = isPlainObject(contract.hygiene) && contract.hygiene.strict_entry_doors === true
    ? computeLiveMainFiles(graph, contract, isTestOnlyFile)
    : undefined;
  checkUnusedExports(graph, contract, ex.exUnused.map, ex.exUnused.used, addV, isTestOnlyFile);
  checkUnusedMethods(graph, contract, ex.exUnusedMethods.map, ex.exUnusedMethods.used, addV, isTestOnlyFile);
  checkDeadDefaultFlags(graph, contract, ex.exDdf.map, ex.exDdf.used, addV, isTestOnlyFile, liveMainFiles);
  checkDataBoundaries(graph, contract, ex.exSw.map, ex.exSw.used, addV, isTestOnlyFile);
  checkWriteOnlyState(graph, contract, ex.exWos.map, ex.exWos.used, addV, isTestOnlyFile);
  checkWriteOnlyFields(graph, contract, ex.exWof.map, ex.exWof.used, addV, isTestOnlyFile, liveMainFiles);
  checkDedupRules(
    graph, contract, layerRank,
    {
      typeDups: ex.exTdupMap, typeDupsUsed: ex.exTdupUsed,
      funcClones: ex.exFcloneMap, funcClonesUsed: ex.exFcloneUsed,
      dupConsts: ex.exDconst.map, dupConstsUsed: ex.exDconst.used,
      dupFnNames: ex.exDfn.map, dupFnNamesUsed: ex.exDfn.used,
    },
    addV,
    isTestOnlyFile,
    { layerAllow, isolatedGlobs },
  );
  const unscannedSourceDirs = findUnscannedSourceDirs(repoRoot, contract);
  if (isPlainObject(contract.hygiene) && contract.hygiene.forbid_unscanned_source_dirs === true) {
    for (const dir of unscannedSourceDirs) {
      addV("unscanned_source_dir", `directory '${dir}/' contains source files outside contract.scan_roots | FIX: Add '${dir}' to contract.scan_roots (and assign a layer), move files into an existing scan root, or exclude non-production directories in scan_excludes.`);
    }
  }
  const debtCounts = finalizeExceptionsAndDebt(ex, allowedCycles, addV);

  const rawAdvisories = computeAdvisories(graph, contract, isTestOnlyFile);
  let finalViolations = violations;
  let advisories = rawAdvisories;
  let baselinedCount = 0;
  let baselineApplied = false;
  if (opts.useBaseline !== false) {
    const res = applyBaselineReconciliation(repoRoot, graph, violations, truncatedSccs, addV, rawAdvisories);
    finalViolations = res.finalViolations;
    advisories = res.finalAdvisories;
    baselinedCount = res.baselinedCount;
    baselineApplied = res.applied;
  }
  if (!baselineApplied && truncatedSccs.length > 0) {
    reconcileTruncatedSccs(graph, truncatedSccs, undefined, (rule, detail) => violations.push({ rule, detail }));
  }

  return {
    ok: finalViolations.length === 0,
    filesChecked: fileCount,
    edgesChecked: graph.edges.length,
    capabilitiesChecked: isPlainObject(contract.capabilities) ? Object.keys(contract.capabilities).length : 0,
    coupledWires: Object.keys(graph.coupled).length,
    allowedCycles: ex.allowedCycleUsed.size,
    ...(baselinedCount > 0 ? { baselinedViolations: baselinedCount } : {}),
    ...(truncatedSccs.length > 0 ? { truncatedSccs } : {}),
    ...(unscannedSourceDirs.length > 0 ? { unscannedSourceDirs } : {}),
    ...(advisories.length > 0 ? { advisories } : {}),
    debtCounts,
    violations: finalViolations,
  };
}
