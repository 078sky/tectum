/** Python star re-export resolution and non-type constant alias disambiguation for public API boundary checks. */

import path from "node:path";

import { expectedImportModule, type GraphIR, type PublicDeclFact } from "../core/ir.ts";
import { matchImportTargetFiles } from "./broken-calls.ts";

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function fileMentionsSym(
  graph: GraphIR,
  targetFile: string,
  symName: string,
  scanRoots: readonly string[],
  depth = 0,
  seen = new Set<string>(),
): boolean {
  const k = `${targetFile}::${symName}`;
  if (depth > 6 || seen.has(k)) return false;
  seen.add(k);
  const di = ownGet(graph.files, targetFile);
  if (!di) return false;
  if (
    di.types.some((t) => t.simpleName === symName || t.name === symName) ||
    di.publicDecls.some((d) => d.name === symName) ||
    di.publicConstants.some((c) => c.name === symName) ||
    di.highEntropyConstants.some((c) => c.name === symName) ||
    Object.hasOwn(di.fnSigs, symName)
  ) return true;
  const depFiles = ownGet(graph.uses, targetFile) ?? [];
  for (const imp of di.imports) {
    if (imp.typeOnly || imp.local) continue;
    if (imp.names.length === 0) { if (imp.asname === symName) return true; continue; }
    if (imp.names.includes("*")) {
      const expMod = expectedImportModule(targetFile, di.module, imp);
      const hits = expMod ? matchImportTargetFiles(targetFile, expMod, depFiles, graph.files, scanRoots) : [];
      if (hits.length === 1 && fileMentionsSym(graph, hits[0]!, symName, scanRoots, depth + 1, seen)) return true;
      continue;
    }
    if (imp.names.some((orig, i) => (imp.aliases[i] ?? orig) === symName)) return true;
  }
  return false;
}

export function collectPythonStarReexportedDecls(
  graph: GraphIR,
  rel: string,
  scanRoots: readonly string[] = [],
  depth = 0,
  seen = new Set<string>(),
): PublicDeclFact[] {
  if (depth > 6 || seen.has(rel)) return [];
  seen.add(rel);
  const info = ownGet(graph.files, rel);
  if (info?.language !== "python") return [];
  const depFiles = ownGet(graph.uses, rel) ?? [];
  const out: PublicDeclFact[] = [];
  const isAllowedByMod = (fi: GraphIR["files"][string], declName: string): boolean => {
    const root = declName.includes(".") ? declName.slice(0, declName.indexOf(".")) : declName;
    if (fi.explicitAll !== undefined) return fi.explicitAll.includes(root);
    return !root.startsWith("_");
  };
  const resolveImportedReexports = (srcF: string, d: number, vis: Set<string>): PublicDeclFact[] => {
    if (d > 6 || vis.has(`re:${srcF}`)) return [];
    vis.add(`re:${srcF}`);
    const si = ownGet(graph.files, srcF);
    if (!si) return [];
    const sDeps = ownGet(graph.uses, srcF) ?? [];
    const res: PublicDeclFact[] = [];
    for (const im of si.imports) {
      if (im.typeOnly || im.local || im.names.length === 0 || im.names.includes("*")) continue;
      const em = expectedImportModule(srcF, si.module, im);
      const th = em ? matchImportTargetFiles(srcF, em, sDeps, graph.files, scanRoots) : [];
      if (th.length === 0) {
        im.names.forEach((origNm, idx) => {
          const al = im.aliases[idx] ?? origNm;
          if (!al || !isAllowedByMod(si, al)) return;
          res.push({ kind: "reexport", name: al, sig: `from ${im.module} import ${origNm} as ${al}`, access: "public", enclosingNonPublic: false, line: im.line });
        });
        continue;
      }
      if (th.length !== 1) continue;
      const tInfo = ownGet(graph.files, th[0]!);
      if (!tInfo) continue;
      const tDecls = [...tInfo.publicDecls, ...collectPythonStarReexportedDecls(graph, th[0]!, scanRoots, d + 1, vis), ...resolveImportedReexports(th[0]!, d + 1, vis)];
      im.names.forEach((origNm, idx) => {
        const al = im.aliases[idx] ?? origNm;
        if (!al || !isAllowedByMod(si, al)) return;
        const matched = tDecls.filter((td) => (td.name === origNm || td.name.startsWith(`${origNm}.`)) && !td.enclosingNonPublic);
        for (const md of matched) {
          const outNm = md.name === origNm ? al : `${al}${md.name.slice(origNm.length)}`;
          res.push({ kind: "reexport", name: outNm, sig: md.sig, access: "public", enclosingNonPublic: false, line: im.line });
        }
      });
    }
    return res;
  };
  for (const imp of info.imports) {
    if (imp.typeOnly || imp.local || !imp.names.includes("*")) continue;
    const expMod = expectedImportModule(rel, info.module, imp);
    const hits = expMod ? matchImportTargetFiles(rel, expMod, depFiles, graph.files, scanRoots) : [];
    if (hits.length !== 1) continue;
    const tf = hits[0]!;
    const ti = ownGet(graph.files, tf);
    if (!ti) continue;
    for (const d of [...ti.publicDecls, ...collectPythonStarReexportedDecls(graph, tf, scanRoots, depth + 1, seen), ...resolveImportedReexports(tf, depth + 1, seen)]) {
      if (isAllowedByMod(ti, d.name) && !d.enclosingNonPublic) {
        out.push({ kind: "reexport", name: d.name, sig: d.sig, access: "public", enclosingNonPublic: false, line: imp.line });
      }
    }
  }
  return out;
}

function isFileNonTypeSymbol(
  graph: GraphIR,
  targetFile: string,
  symName: string,
  scanRoots: readonly string[],
  depth = 0,
  seen: Set<string> = new Set(),
): boolean {
  const key = `${targetFile}::${symName}`;
  if (depth > 8 || seen.has(key)) return false;
  seen.add(key);
  const di = ownGet(graph.files, targetFile);
  if (!di) return false;
  if (di.types.some((t) => t.simpleName === symName || t.name === symName)) return false;
  if (di.publicDecls.some((d) => d.name === symName && (d.kind === "type" || d.kind === "class" || d.kind === "reexport" || (d.kind === "var" && (/\b(?:type|Type|TypeAlias)\b/.test(d.sig) || d.sig.includes(" = ")))))) return false;
  const depFiles = ownGet(graph.uses, targetFile) ?? [];
  let lastImpHit: { readonly imp: GraphIR["files"][string]["imports"][number]; readonly origNm: string } | null = null;
  const starImps: GraphIR["files"][string]["imports"][number][] = [];
  for (const imp of di.imports) {
    if (imp.typeOnly || imp.local) continue;
    if (imp.names.length === 0) { if (imp.asname === symName) return false; continue; }
    if (imp.names.includes("*")) { starImps.push(imp); continue; }
    const idx = imp.names.findIndex((orig, i) => (imp.aliases[i] ?? orig) === symName);
    if (idx !== -1) lastImpHit = { imp, origNm: imp.names[idx]! };
  }
  if (lastImpHit !== null) {
    const expMod = expectedImportModule(targetFile, di.module, lastImpHit.imp);
    const targets = expMod ? matchImportTargetFiles(targetFile, expMod, depFiles, graph.files, scanRoots) : [];
    return targets.length === 1 && isFileNonTypeSymbol(graph, targets[0]!, lastImpHit.origNm, scanRoots, depth + 1, seen);
  }
  const locallyDefinedConst = di.publicConstants.some((c) => c.name === symName) || di.highEntropyConstants.some((c) => c.name === symName);
  if (!locallyDefinedConst && starImps.length > 0) {
    for (const sImp of starImps) {
      const expMod = expectedImportModule(targetFile, di.module, sImp);
      const targets = expMod ? matchImportTargetFiles(targetFile, expMod, depFiles, graph.files, scanRoots) : [];
      if (targets.length !== 1 || !isFileNonTypeSymbol(graph, targets[0]!, symName, scanRoots, depth + 1, seen)) return false;
    }
  }
  return true;
}

export function isPythonNonTypeConstAlias(
  graph: GraphIR,
  rel: string,
  declSig: string,
  declLine: number,
  scanRoots: readonly string[] = [],
): boolean {
  const aliasM = /\s+\[alias:\s*([A-Za-z_][A-Za-z0-9_.]*)\]$/.exec(declSig);
  const cm = /^type\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*(?:([A-Za-z_][A-Za-z0-9_.]*)\.)?([A-Za-z_][A-Za-z0-9_]*)(?:\s+\[(?:refs|alias):[^\]]*\])?$/.exec(declSig);
  if (!cm) return false;
  const effRhs = aliasM ? aliasM[1]! : (cm[1] ? `${cm[1]}.${cm[2]!}` : cm[2]!);
  const dotIdx = effRhs.lastIndexOf(".");
  const modQual = dotIdx !== -1 ? effRhs.slice(0, dotIdx) : "";
  const cNm = dotIdx !== -1 ? effRhs.slice(dotIdx + 1) : effRhs;
  const info = ownGet(graph.files, rel);
  if (info?.language !== "python") return false;
  const depFiles = ownGet(graph.uses, rel) ?? [];
  if (modQual) {
    let targetFile: string | null = null;
    for (const exactAlias of [true, false]) {
      for (const imp of info.imports) {
        if (imp.typeOnly || imp.local || imp.line > declLine) continue;
        const expMod = expectedImportModule(rel, info.module, imp);
        if (imp.names.length === 0) {
          if ((exactAlias ? imp.asname === modQual : (!imp.asname && expMod === modQual) || expMod === modQual || expMod.endsWith(`.${modQual}`))) {
            const cands = matchImportTargetFiles(rel, expMod, depFiles, graph.files, scanRoots);
            if (cands.length === 1) targetFile = cands[0]!;
          }
        } else {
          imp.names.forEach((nm, idx) => {
            const al = imp.aliases[idx] ?? nm;
            const subMod = expMod ? `${expMod}.${nm}` : nm;
            const hit = exactAlias ? al === modQual : (nm === modQual || subMod === modQual);
            if (hit) {
              let cands = matchImportTargetFiles(rel, subMod, depFiles, graph.files, scanRoots);
              if (cands.length === 0 && !expMod) {
                const relDir = path.posix.dirname(rel);
                cands = depFiles.filter((df) => path.posix.dirname(df) === relDir && path.posix.basename(df, path.posix.extname(df)) === nm);
              }
              if (cands.length === 1) targetFile = cands[0]!;
            }
          });
        }
      }
      if (targetFile !== null) break;
    }
    return targetFile !== null && isFileNonTypeSymbol(graph, targetFile, cNm, scanRoots);
  }
  let resolvedPair: readonly [string, string] | null = null;
  for (const imp of info.imports) {
    if (imp.typeOnly || imp.local || imp.line > declLine || imp.names.length === 0) continue;
    const expMod = expectedImportModule(rel, info.module, imp);
    const modHits = expMod ? matchImportTargetFiles(rel, expMod, depFiles, graph.files, scanRoots) : [];
    if (imp.names.includes("*")) {
      if (modHits.length === 1 && fileMentionsSym(graph, modHits[0]!, cNm, scanRoots)) resolvedPair = [modHits[0]!, cNm];
      continue;
    }
    imp.names.forEach((nm, idx) => {
      if ((imp.aliases[idx] ?? nm) === cNm && modHits.length === 1) resolvedPair = [modHits[0]!, nm];
    });
  }
  return resolvedPair !== null && isFileNonTypeSymbol(graph, resolvedPair[0], resolvedPair[1], scanRoots);
}
