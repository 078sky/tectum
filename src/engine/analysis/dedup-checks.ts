/** Structural deduplication gate checks: type duplicates, function clones, duplicate constants, and duplicate function names. */

import { isPlainObject, isStrictInt } from "../../core/contract.ts";
import {
  detectDuplicateConstants,
  detectDuplicateFunctionNames,
  detectShingleClones,
  detectStructuralTypeDuplicates,
} from "../../core/dedup.ts";
import { isNonIncludableCppSource, isTestFilePath } from "../../core/glob.ts";
import { cmpStr } from "../../core/graph.ts";
import type { GraphIR, JsonObject } from "../../core/ir.ts";
import { siblingGroup } from "../gate-checks.ts";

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
