/** Static symbol checks: Python undefined names (`undefined_name`) and cross-file broken symbol imports (`broken_import`). */

import path from "node:path";

import { DEFAULT_SCAN_ROOTS, isPlainObject } from "../../core/contract.ts";
import { isTestFilePath } from "../../core/glob.ts";
import { cmpStr } from "../../core/graph.ts";
import { expectedImportModule, type DependencyEdge, type GraphIR, type JsonObject } from "../../core/ir.ts";
import { matchImportTargetFiles } from "../broken-calls.ts";

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function getScanRoots(contract: JsonObject): string[] {
  return Array.isArray(contract.scan_roots)
    ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [...DEFAULT_SCAN_ROOTS];
}

export function checkUndefinedNames(
  graph: GraphIR,
  contract: JsonObject,
  exUndef: ReadonlyMap<string, number>,
  exUndefUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  const hh = contract.hygiene;
  if (!isPlainObject(hh) || !("forbid_undefined_names" in hh)) return;
  if (typeof hh.forbid_undefined_names !== "boolean") {
    addV("hygiene", "hygiene.forbid_undefined_names must be a boolean (fail-closed)");
    return;
  }
  if (hh.forbid_undefined_names !== true) return;

  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    if (isTestOnly(rel)) continue;
    const info = ownGet(graph.files, rel)!;
    if (info.parseError || !info.undefinedNames || info.undefinedNames.length === 0) continue;
    for (const hit of info.undefinedNames) {
      const exIdx = exUndef.get(`${rel}\0${hit.name}`);
      if (exIdx !== undefined) {
        exUndefUsed.add(exIdx);
        continue;
      }
      addV(
        "undefined_name",
        `${rel}:${hit.line} references undefined name '${hit.name}' in scope '${hit.scope}' | FIX: Import or define '${hit.name}' before referencing it.`,
      );
    }
  }
}

type ExportLookup = "yes" | "no" | "dynamic";

function targetExportsSymbol(
  graph: GraphIR,
  tdf: string,
  sym: string,
  scanRoots: readonly string[],
  depth = 0,
  seen = new Set<string>(),
): ExportLookup {
  if (depth > 4) return "no";
  const visitKey = `${tdf}\0${sym}`;
  if (seen.has(visitKey)) return "no";
  const tInfo = ownGet(graph.files, tdf);
  if (!tInfo || tInfo.parseError || tInfo.hasDynamicExports || tInfo.moduleDefinedNames === undefined) {
    return "dynamic";
  }
  if (tInfo.moduleDefinedNames.includes(sym)) return "yes";
  if (tInfo.language === "python" && (tdf === "__init__.py" || tdf.endsWith("/__init__.py"))) {
    const dir = path.posix.dirname(tdf);
    const subPy = dir === "." ? `${sym}.py` : `${dir}/${sym}.py`;
    const subPkg = dir === "." ? `${sym}/__init__.py` : `${dir}/${sym}/__init__.py`;
    if (Object.hasOwn(graph.files, subPy) || Object.hasOwn(graph.files, subPkg)) return "yes";
  }

  seen.add(visitKey);
  try {
    const depFiles = ownGet(graph.uses, tdf) ?? [];
    let sawDynamic = false;
    for (const reImp of tInfo.imports) {
      if (reImp.local || !reImp.names.includes("*") || reImp.asname) continue;
      const expMod = expectedImportModule(tdf, tInfo.module, reImp);
      const reTargets = expMod ? matchImportTargetFiles(tdf, expMod, depFiles, graph.files, scanRoots) : [];
      if (reTargets.length === 0) return "dynamic";
      for (const rt of reTargets) {
        const res = targetExportsSymbol(graph, rt, sym, scanRoots, depth + 1, seen);
        if (res === "yes") return "yes";
        if (res === "dynamic") sawDynamic = true;
      }
    }
    return sawDynamic ? "dynamic" : "no";
  } finally {
    seen.delete(visitKey);
  }
}

function isRelativeSiblingPythonSubmodule(graph: GraphIR, rel: string, level: number, sym: string): boolean {
  let dir = path.posix.dirname(rel);
  for (let i = 0; i < level - 1; i += 1) {
    const parent = path.posix.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  const subPy = dir === "." ? `${sym}.py` : `${dir}/${sym}.py`;
  const subPkg = dir === "." ? `${sym}/__init__.py` : `${dir}/${sym}/__init__.py`;
  return Object.hasOwn(graph.files, subPy) || Object.hasOwn(graph.files, subPkg);
}

export function checkBrokenImports(
  graph: GraphIR,
  contract: JsonObject,
  exBrokenImp: ReadonlyMap<string, number>,
  exBrokenImpUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
): void {
  const hh = contract.hygiene;
  if (!isPlainObject(hh) || !("forbid_broken_imports" in hh)) return;
  if (typeof hh.forbid_broken_imports !== "boolean") {
    addV("hygiene", "hygiene.forbid_broken_imports must be a boolean (fail-closed)");
    return;
  }
  if (hh.forbid_broken_imports !== true) return;

  const scanRoots = getScanRoots(contract);
  const edgesByFrom = new Map<string, DependencyEdge[]>();
  for (const e of graph.edges) {
    let list = edgesByFrom.get(e.from);
    if (!list) { list = []; edgesByFrom.set(e.from, list); }
    list.push(e);
  }

  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    const info = ownGet(graph.files, rel)!;
    if (info.parseError) continue;
    const depFiles = ownGet(graph.uses, rel) ?? [];
    const seenViol = new Set<string>();

    for (const imp of info.imports) {
      if (imp.names.length === 0 || imp.names.includes("*")) continue;
      const expMod = expectedImportModule(rel, info.module, imp);
      const baseTargets = expMod ? matchImportTargetFiles(rel, expMod, depFiles, graph.files, scanRoots) : [];

      for (const sym of imp.names) {
        if (!sym || sym === "default" || sym === "*") continue;
        if (info.language === "python") {
          const subMod = expMod ? `${expMod}.${sym}` : sym;
          if (matchImportTargetFiles(rel, subMod, depFiles, graph.files, scanRoots).length > 0) continue;
          if (imp.level >= 1 && !imp.module && isRelativeSiblingPythonSubmodule(graph, rel, imp.level, sym)) continue;
        }
        let targets = baseTargets;
        if (
          targets.length === 0 &&
          info.language === "typescript" &&
          !imp.module.startsWith(".") &&
          info.internalImportSpecs?.includes(imp.module)
        ) {
          const edgeHits = (edgesByFrom.get(rel) ?? []).filter((e) => e.symbols.includes(sym)).map((e) => e.to);
          if (edgeHits.length === 1) targets = edgeHits;
        }
        if (targets.length === 0) continue;

        let okOrDynamic = false;
        for (const tdf of targets) {
          const lookup = targetExportsSymbol(graph, tdf, sym, scanRoots);
          if (lookup === "yes" || lookup === "dynamic") {
            okOrDynamic = true;
            break;
          }
        }
        if (okOrDynamic) continue;

        const tdf = targets[0]!;
        const exIdx = exBrokenImp.get(`${rel}\0${sym}`);
        if (exIdx !== undefined) {
          exBrokenImpUsed.add(exIdx);
          continue;
        }
        const vkey = `${imp.line}\0${sym}\0${tdf}`;
        if (seenViol.has(vkey)) continue;
        seenViol.add(vkey);
        addV(
          "broken_import",
          `${rel}:${imp.line} imports missing symbol '${sym}' from '${tdf}' | FIX: Update the import to an existing symbol in '${tdf}' or restore '${sym}'.`,
        );
      }
    }
  }
}
