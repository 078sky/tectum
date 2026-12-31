/** Non-blocking architectural advisories: competing entrypoints and scattered external imports. */

import { DEFAULT_SCAN_ROOTS, isPlainObject } from "../../core/contract.ts";
import { isTestFilePath, matchGlob } from "../../core/glob.ts";
import { cmpStr } from "../../core/graph.ts";
import type { CheckAdvisory, GraphIR, JsonObject } from "../../core/ir.ts";
import { matchImportTargetFiles } from "../broken-calls.ts";
import { getEntryDoorGlobs, isBarrelFile } from "../gateway-checks.ts";

const STDLIB_IGNORE = new Set([
  "typing", "typing_extensions", "dataclasses", "pathlib", "os", "sys", "re", "json", "math",
  "collections", "functools", "itertools", "datetime", "time", "logging", "enum", "abc", "copy",
  "hashlib", "uuid", "warnings", "contextlib", "argparse", "io", "shutil", "tempfile", "traceback",
  "inspect", "types", "builtins", "__future__", "statistics", "decimal", "fractions", "string",
  "textwrap", "csv", "glob", "fnmatch", "struct", "base64", "operator", "bisect", "heapq",
  "weakref", "threading", "concurrent", "asyncio",
  "node:path", "node:fs", "node:os", "node:crypto", "node:url", "node:util", "node:events",
  "node:stream", "node:buffer", "node:timers", "node:assert", "node:test",
  "path", "fs", "os", "crypto", "url", "util", "events", "stream", "buffer", "react", "zod",
]);

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function getScanRoots(contract: JsonObject): string[] {
  return Array.isArray(contract.scan_roots)
    ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [...DEFAULT_SCAN_ROOTS];
}

function collectCoveredImportRegexes(contract: JsonObject): RegExp[] {
  const out: RegExp[] = [];
  for (const key of ["gateways", "effects"] as const) {
    const raw = contract[key];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (!isPlainObject(item) || typeof item.forbidden_imports !== "string" || !item.forbidden_imports) continue;
      try {
        out.push(new RegExp(item.forbidden_imports));
      } catch {
        // allow-swallow invalid regex already reported by schema validation
      }
    }
  }
  return out;
}

function detectCompetingEntrypoints(
  graph: GraphIR,
  contract: JsonObject,
  isTestOnly: (rel: string) => boolean,
): CheckAdvisory[] {
  const prodFiles = Object.keys(graph.files).filter((f) => !isTestOnly(f)).sort(cmpStr);
  const prodAdj = new Map<string, string[]>();
  const prodImporters = new Map<string, Set<string>>();

  for (const e of graph.edges) {
    if (e.from === e.to || !Object.hasOwn(graph.files, e.from) || !Object.hasOwn(graph.files, e.to)) continue;
    if (isTestOnly(e.from) || isTestOnly(e.to)) continue;
    let nxt = prodAdj.get(e.from);
    if (!nxt) { nxt = []; prodAdj.set(e.from, nxt); }
    nxt.push(e.to);
    let imps = prodImporters.get(e.to);
    if (!imps) { imps = new Set(); prodImporters.set(e.to, imps); }
    imps.add(e.from);
  }

  const entryDoors = getEntryDoorGlobs(contract);
  const isExplicitDoor = (rel: string): boolean => entryDoors.some((g) => matchGlob(rel, g));
  const doorFiles = new Set<string>(graph.doors.map((d) => d.file));

  const candidates: string[] = [];
  for (const rel of prodFiles) {
    if (isBarrelFile(rel) || rel.endsWith(".d.ts")) continue;
    if ((prodImporters.get(rel)?.size ?? 0) > 0) continue;
    const info = ownGet(graph.files, rel)!;
    const hasTopMain = info.functions.some((f) => f.topLevel && f.owner === null && f.name === "main");
    if (doorFiles.has(rel) || info.doors.length > 0 || hasTopMain || isExplicitDoor(rel)) {
      candidates.push(rel);
    }
  }
  if (candidates.length < 2) return [];

  const cones = new Map<string, Set<string>>();
  for (const c of candidates) {
    const visited = new Set<string>([c]);
    const queue: string[] = [c];
    for (let head = 0; head < queue.length; head += 1) {
      for (const nxt of prodAdj.get(queue[head]!) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    visited.delete(c);
    cones.set(c, visited);
  }

  const pairs: { readonly a: string; readonly b: string; readonly shared: number }[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const a = candidates[i]!;
    const coneA = cones.get(a)!;
    if (coneA.size < 2) continue;
    for (let j = i + 1; j < candidates.length; j += 1) {
      const b = candidates[j]!;
      if (isExplicitDoor(a) && isExplicitDoor(b)) continue;
      const coneB = cones.get(b)!;
      if (coneB.size < 2) continue;
      let shared = 0;
      for (const m of coneA) if (coneB.has(m)) shared += 1;
      if (shared >= 2) pairs.push({ a, b, shared });
    }
  }

  pairs.sort((x, y) => y.shared - x.shared || cmpStr(x.a, y.a) || cmpStr(x.b, y.b));
  return pairs.slice(0, 5).map(({ a, b, shared }) => ({
    kind: "competing_entrypoints",
    detail: `Competing entrypoints: '${a}' and '${b}' share ${shared} downstream module(s) | ACTION: Inspect both with 'tectum flow ${a} ${b}'; if both are intentional, list both in .tectum/contract.json 'entry_doors' (and enable 'hygiene.strict_entry_doors: true'); if one is superseded, merge needed logic and archive/delete the legacy script.`,
  }));
}

function detectScatteredExternalImports(
  graph: GraphIR,
  contract: JsonObject,
  isTestOnly: (rel: string) => boolean,
): CheckAdvisory[] {
  const scanRoots = getScanRoots(contract);
  const coveredRes = collectCoveredImportRegexes(contract);
  const prodFiles = Object.keys(graph.files).filter((f) => !isTestOnly(f)).sort(cmpStr);

  const repoPyTops = new Set<string>();
  const repoPkgNames = new Set<string>();
  for (const rel of Object.keys(graph.files)) {
    const info = ownGet(graph.files, rel)!;
    if (info.packageName) repoPkgNames.add(info.packageName);
    if (info.language === "python") {
      if (info.module) repoPyTops.add(info.module.split(".")[0]!);
      const seg0 = rel.split("/")[0] ?? "";
      if (seg0 && !seg0.endsWith(".py")) repoPyTops.add(seg0);
    }
  }
  for (const sr of scanRoots) {
    const seg0 = sr.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "").split("/")[0] ?? "";
    if (seg0 && seg0 !== ".") repoPyTops.add(seg0);
  }

  const byMod = new Map<string, { readonly files: Set<string>; readonly layers: Set<string> }>();
  for (const rel of prodFiles) {
    const info = ownGet(graph.files, rel)!;
    if (!info.layer) continue;
    const depFiles = ownGet(graph.uses, rel) ?? [];
    for (const imp of info.imports) {
      if (imp.typeOnly || imp.level > 0) continue;
      const spec = imp.module.trim();
      if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("@/") || spec.startsWith("~/") || spec.startsWith("#")) {
        continue;
      }
      if (info.internalImportSpecs?.includes(spec)) continue;
      const modKey = info.language === "python"
        ? (imp.topModule || spec.split(".")[0] || "")
        : (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (imp.topModule || spec.split("/")[0] || ""));
      if (!modKey || STDLIB_IGNORE.has(modKey) || STDLIB_IGNORE.has(spec)) continue;
      if (info.language === "python" && repoPyTops.has(modKey)) continue;
      if (repoPkgNames.has(modKey)) continue;
      if (matchImportTargetFiles(rel, spec, depFiles, graph.files, scanRoots).length > 0) continue;
      if (coveredRes.some((re) => re.test(modKey) || re.test(spec))) continue;

      let bucket = byMod.get(modKey);
      if (!bucket) { bucket = { files: new Set(), layers: new Set() }; byMod.set(modKey, bucket); }
      bucket.files.add(rel);
      bucket.layers.add(info.layer);
    }
  }

  const hits = [...byMod.entries()]
    .filter(([, b]) => b.files.size >= 4 && b.layers.size >= 2)
    .map(([mod, b]) => ({ mod, fileCount: b.files.size, layers: [...b.layers].sort(cmpStr) }))
    .sort((a, b) => b.fileCount - a.fileCount || cmpStr(a.mod, b.mod));

  return hits.slice(0, 5).map(({ mod, fileCount, layers }) => ({
    kind: "scattered_external_import",
    detail: `Scattered external import '${mod}' used directly in ${fileCount} files across ${layers.length} layers (${layers.join(", ")}) | ACTION: Consolidate '${mod}' behind one adapter module and add a '.tectum/contract.json' 'gateways' rule with 'owners' pointing to it.`,
  }));
}

export function computeAdvisories(
  graph: GraphIR,
  contract: JsonObject,
  isTestOnlyFile?: (rel: string) => boolean,
): CheckAdvisory[] {
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  return [
    ...detectCompetingEntrypoints(graph, contract, isTestOnly),
    ...detectScatteredExternalImports(graph, contract, isTestOnly),
  ];
}
