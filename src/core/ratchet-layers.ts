/** Layer-order, rank-locking, partition-inference, and glob-shadowing ratchet checks. */

import path from "node:path";

import {
  classifyLayer,
  filterPathsByContractScan,
  isForbiddenIdentifier,
  isPlainObject,
  isStrictInt,
} from "./contract.ts";
import { globHasTraversal, globStaticPrefix, matchGlob, normGlobKey } from "./glob.ts";
import { cmpStr } from "./graph.ts";
import type { JsonObject } from "./ir.ts";

function prefixesOverlap(a: string, b: string): boolean {
  if (a === "" || b === "") return true;
  return a.startsWith(b) || b.startsWith(a);
}

function isValidLayerGlob(g: unknown): g is string {
  if (typeof g !== "string") return false;
  if (!g.trim() || globHasTraversal(g) || g !== normGlobKey(g)) return false;
  if (g.startsWith("/") || g.startsWith("\\") || path.isAbsolute(g)) return false;
  return true;
}

function globSubsumedBy(childG: string, parentG: string): boolean {
  if (!childG || !parentG) return false;
  if (childG === parentG || parentG === "**") return true;
  if (parentG.endsWith("/**")) {
    const pref = parentG.slice(0, -3);
    if (!/[*?[]/.test(pref) && (childG.startsWith(`${pref}/`) || childG === pref)) return true;
  }
  return !/[*?[]/.test(childG) && matchGlob(childG, parentG);
}

function globInsideParent(childG: string, parentG: string): boolean {
  if (globHasTraversal(childG) || globHasTraversal(parentG)) return false;
  const nc = normGlobKey(childG);
  const np = normGlobKey(parentG);
  if (!nc || !np) return false;
  if (globSubsumedBy(nc, np)) return true;
  if (!/[*?[\]]/.test(np)) return false;
  const pp = globStaticPrefix(np);
  const cp = globStaticPrefix(nc);
  if (pp !== "" && (!pp.endsWith("/") || !cp.startsWith(pp))) return false;
  const pTail = np.slice(pp.length);
  const cTail = nc.slice(pp.length);
  if (pTail === "**") return true;
  // Recursive suffix parent ONLY when shape is exact `**/*<litSuffix>` (no intermediate dirs like `**/cli/*.ts`, no filename prefix like `**/foo*.ts`).
  if (pTail.startsWith("**/*")) {
    const pSfx = pTail.slice(4);
    if (pSfx.length > 0 && !/[/*?[\]]/.test(pSfx)) {
      return cTail.endsWith(pSfx);
    }
    return false;
  }
  // Recursive exact/prefixed shapes (`**/cli/*.ts`, `**/foo*.ts`, `**/exact.ts`): only literal child paths matched by globSubsumedBy above are safe.
  if (pTail.includes("**") || pTail.includes("/")) return false;
  // Single-level wildcard parent (`*.ts`, `foo*.ts`, NOT `*_a*.ts` with multiple wildcards): forbid `**` or `/` in child and enforce literal prefix+suffix.
  if (cTail.includes("**") || cTail.includes("/")) return false;
  if (/[?[\]]/.test(pTail)) return false;
  const firstStar = pTail.indexOf("*");
  const lastStar = pTail.lastIndexOf("*");
  if (firstStar === -1 || firstStar !== lastStar) return false;
  const pPref = pTail.slice(0, firstStar);
  const pSfx = pTail.slice(lastStar + 1);
  return cTail.startsWith(pPref) && cTail.endsWith(pSfx) && cTail.length >= pPref.length + pSfx.length;
}

function strGlobs(layer: JsonObject): string[] {
  return Array.isArray(layer.globs) ? layer.globs.filter((g): g is string => typeof g === "string") : [];
}

function nonEmptyPrefixes(layer: JsonObject): string[] {
  return strGlobs(layer).map(normGlobKey).filter(Boolean).map((g) => globStaticPrefix(g));
}

function checkLayerRanks(
  oldValid: readonly JsonObject[],
  oldOrigIdx: ReadonlyMap<string, number>,
  newById: ReadonlyMap<string, JsonObject>,
  newPos: ReadonlyMap<string, number>,
  validParts: ReadonlyMap<string, ReadonlySet<string>>,
  cpath: string,
): string[] {
  const errs: string[] = [];
  const oldEffRank = new Map<string, number>();
  for (const ol of oldValid) {
    const lid = String(ol.id);
    const idx = oldOrigIdx.get(lid) ?? 0;
    oldEffRank.set(lid, "rank" in ol && isStrictInt(ol.rank) ? ol.rank : idx);
  }
  const newEffRank = new Map<string, number>();
  for (const [lid, nl] of newById) {
    const idx = newPos.get(lid) ?? 0;
    if ("rank" in nl && nl.rank !== undefined && !isStrictInt(nl.rank)) {
      errs.push(`${cpath}: layer '${lid}'.rank must be an integer (contract weakening forbidden)`);
      newEffRank.set(lid, idx);
    } else {
      newEffRank.set(lid, "rank" in nl && isStrictInt(nl.rank) ? nl.rank : idx);
    }
  }
  for (const ol of oldValid) {
    const lid = String(ol.id);
    const oldRk = oldEffRank.get(lid)!;
    if (newById.has(lid)) {
      const nl = newById.get(lid)!;
      const newRk = newEffRank.get(lid)!;
      if ("rank" in ol && isStrictInt(ol.rank)) {
        if (newRk !== ol.rank) {
          errs.push(`${cpath}: layer '${lid}'.rank mutated (${ol.rank} -> ${newRk}) (contract weakening forbidden)`);
        }
      } else if ("rank" in nl && isStrictInt(nl.rank) && nl.rank !== oldRk) {
        errs.push(`${cpath}: layer '${lid}'.rank mutated (${oldRk} -> ${nl.rank}) (contract weakening forbidden)`);
      }
    } else if (validParts.has(lid)) {
      for (const cid of [...validParts.get(lid)!].sort(cmpStr)) {
        const newRk = newEffRank.get(cid)!;
        if (oldRk < 999 && newRk >= 999) {
          errs.push(`${cpath}: partition child '${cid}' of '${lid}' raised rank to ${newRk} (contract weakening forbidden)`);
        }
      }
    }
  }
  const rankGroups: [string, string[]][] = [];
  for (const ol of oldValid) {
    const lid = String(ol.id);
    if (validParts.has(lid)) rankGroups.push([lid, [...validParts.get(lid)!].sort(cmpStr)]);
    else if (newById.has(lid)) rankGroups.push([lid, [lid]]);
  }
  for (let i = 0; i < rankGroups.length; i++) {
    const [la, idsA] = rankGroups[i]!;
    for (let j = i + 1; j < rankGroups.length; j++) {
      const [lb, idsB] = rankGroups[j]!;
      const oldCmp = Math.sign(oldEffRank.get(la)! - oldEffRank.get(lb)!);
      for (const a of idsA) {
        for (const b of idsB) {
          const newCmp = Math.sign(newEffRank.get(a)! - newEffRank.get(b)!);
          if (newCmp !== oldCmp) {
            errs.push(
              `${cpath}: layer rank order changed between '${a}' (rank ${newEffRank.get(a)!}) and '${b}' (rank ${newEffRank.get(b)!}) (contract weakening forbidden)`,
            );
          }
        }
      }
    }
  }
  return errs;
}

function checkLayerOrderAndGlobs(
  oldValid: readonly JsonObject[],
  newById: ReadonlyMap<string, JsonObject>,
  newPos: ReadonlyMap<string, number>,
  newOnly: readonly JsonObject[],
  validParts: ReadonlyMap<string, ReadonlySet<string>>,
  claimed: ReadonlySet<string>,
  cpath: string,
): string[] {
  const errs: string[] = [];
  const oldPos = new Map<string, number>();
  const oldById = new Map<string, JsonObject>();
  const allOldPrefs = new Map<string, string[]>();
  oldValid.forEach((ol, idx) => {
    const lid = String(ol.id);
    oldPos.set(lid, idx);
    oldById.set(lid, ol);
    allOldPrefs.set(lid, nonEmptyPrefixes(ol));
  });
  const childToParent = new Map<string, string>();
  for (const [pid, cids] of validParts) {
    for (const cid of cids) childToParent.set(cid, pid);
  }

  const orderGroups: [string, string[]][] = [];
  for (const ol of oldValid) {
    const lid = String(ol.id);
    if (validParts.has(lid)) orderGroups.push([lid, [...validParts.get(lid)!].sort(cmpStr)]);
    else if (newPos.has(lid)) orderGroups.push([lid, [lid]]);
  }
  for (let i = 0; i < orderGroups.length; i++) {
    const [la, idsA] = orderGroups[i]!;
    const maxA = Math.max(...idsA.map((x) => newPos.get(x)!));
    for (let j = i + 1; j < orderGroups.length; j++) {
      const [lb, idsB] = orderGroups[j]!;
      const minB = Math.min(...idsB.map((y) => newPos.get(y)!));
      if (maxA >= minB) {
        if (validParts.has(la)) {
          errs.push(`${cpath}: partition child of '${la}' moved behind later layer '${lb}' (contract weakening forbidden)`);
        } else if (validParts.has(lb)) {
          errs.push(`${cpath}: partition child of '${lb}' moved ahead of earlier layer '${la}' (contract weakening forbidden)`);
        } else {
          errs.push(`${cpath}: layer order changed ('${lb}' moved ahead of '${la}') (contract weakening forbidden)`);
        }
      }
    }
  }

  for (const pid of [...validParts.keys()].sort(cmpStr)) {
    const cids = validParts.get(pid)!;
    const pGlobs = new Set(strGlobs(oldById.get(pid)!).map(normGlobKey).filter(Boolean));
    const pPrefs = allOldPrefs.get(pid)!;
    const maxCpos = Math.max(...[...cids].map((cid) => newPos.get(cid)!));
    for (const cid of [...cids].sort(cmpStr)) {
      for (const g of strGlobs(newById.get(cid)!)) {
        const ng = normGlobKey(g);
        if (!ng || pGlobs.has(ng) || [...pGlobs].some((pg) => globSubsumedBy(ng, pg))) continue;
        const gPref = globStaticPrefix(ng);
        for (const otherOl of oldValid) {
          const oid = String(otherOl.id);
          if (oldPos.get(oid)! > oldPos.get(pid)! && (allOldPrefs.get(oid) ?? []).some((op) => prefixesOverlap(gPref, op))) {
            errs.push(`${cpath}: partition child '${cid}' of '${pid}' added glob '${g}' overlapping later layer '${oid}' (contract weakening forbidden)`);
          }
        }
      }
    }
    let laterOverlaps = false;
    for (const [otherId, otherObj] of newById) {
      if (cids.has(otherId) || newPos.get(otherId)! <= maxCpos) continue;
      const oPrefs = nonEmptyPrefixes(otherObj);
      if (pPrefs.some((pp) => oPrefs.some((op) => prefixesOverlap(pp, op)))) {
        laterOverlaps = true;
        break;
      }
    }
    const childGlobs = new Set([...cids].flatMap((cid) => strGlobs(newById.get(cid)!).map(normGlobKey).filter(Boolean)));
    if (laterOverlaps) {
      if ([...pGlobs].some((pg) => !childGlobs.has(pg))) {
        errs.push(`${cpath}: partition of '${pid}' narrowed globs with overlapping later catch-all layer (contract weakening forbidden)`);
      }
    } else {
      const droppedRoot = [...pGlobs].filter((pg) => globStaticPrefix(pg) === "" && !childGlobs.has(pg)).sort(cmpStr);
      if (droppedRoot.length > 0) {
        errs.push(`${cpath}: partition of '${pid}' dropped root catch-all glob ${JSON.stringify(droppedRoot)} (contract weakening forbidden)`);
      }
    }
  }

  for (const ol of oldValid) {
    const lid = String(ol.id);
    const nlMatch = newById.get(lid);
    if (!nlMatch) continue;
    const oldG = strGlobs(ol).map(normGlobKey).filter(Boolean);
    const newG = strGlobs(nlMatch).map(normGlobKey).filter(Boolean);
    const newGSet = new Set(newG);
    const oldGSet = new Set(oldG);
    const remG = [...oldGSet].filter((g) => !newGSet.has(g)).sort(cmpStr);
    if (remG.length > 0) errs.push(`${cpath}: layer '${lid}' removed globs ${JSON.stringify(remG)} (contract weakening forbidden)`);
    const addedG = [...newGSet].filter((g) => !oldGSet.has(g)).sort(cmpStr);
    if (addedG.length > 0) {
      const addedPrefs = addedG.filter((g) => !oldG.some((og) => globSubsumedBy(g, og))).map((g) => globStaticPrefix(g));
      for (const otherOl of oldValid) {
        const oid = String(otherOl.id);
        if (oldPos.get(oid)! > oldPos.get(lid)! && addedPrefs.some((ap) => (allOldPrefs.get(oid) ?? []).some((op) => prefixesOverlap(ap, op)))) {
          errs.push(`${cpath}: layer '${lid}' added glob overlapping later layer '${oid}' (contract weakening forbidden)`);
        }
      }
    }
    const oldPrefs = allOldPrefs.get(lid)!;
    for (const nl of newOnly) {
      const nid = String(nl.id);
      if (newPos.get(nid)! >= newPos.get(lid)!) continue;
      if (claimed.has(nid) && oldPos.get(lid)! >= oldPos.get(childToParent.get(nid)!)!) continue;
      const nPrefs = nonEmptyPrefixes(nl);
      if (nPrefs.some((np) => oldPrefs.some((op) => prefixesOverlap(np, op)))) {
        errs.push(`${cpath}: new layer '${nid}' prepended ahead of existing layer '${lid}' with overlapping glob (contract weakening forbidden)`);
      }
    }
  }

  for (const nl of newOnly) {
    const nid = String(nl.id);
    if (claimed.has(nid)) continue;
    const nPrefs = nonEmptyPrefixes(nl);
    for (const pid of [...validParts.keys()].sort(cmpStr)) {
      for (const cid of [...validParts.get(pid)!].sort(cmpStr)) {
        if (newPos.get(nid)! < newPos.get(cid)!) {
          const cPrefs = [...nonEmptyPrefixes(newById.get(cid)!), ...(allOldPrefs.get(pid) ?? [])];
          if (nPrefs.some((np) => cPrefs.some((cp) => prefixesOverlap(np, cp)))) {
            errs.push(`${cpath}: new layer '${nid}' prepended ahead of partitioned layer '${cid}' with overlapping glob (contract weakening forbidden)`);
            break;
          }
        }
      }
    }
  }
  return errs;
}

function countBaselineLayerMatches(oldData: JsonObject, currentFiles: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const rel of filterPathsByContractScan(currentFiles, oldData, { useDefaults: false })) {
    const lid = classifyLayer(rel, oldData);
    if (lid !== null) counts.set(lid, (counts.get(lid) ?? 0) + 1);
  }
  return counts;
}

function checkRetiredLayerOverlaps(
  oldValid: readonly JsonObject[],
  newById: ReadonlyMap<string, JsonObject>,
  newOnly: readonly JsonObject[],
  claimed: ReadonlySet<string>,
  retiredEmpty: ReadonlySet<string>,
  cpath: string,
): string[] {
  if (retiredEmpty.size === 0) return [];
  const errs: string[] = [];
  const oldPos = new Map<string, number>();
  const oldPrefs = new Map<string, string[]>();
  oldValid.forEach((ol, idx) => {
    const lid = String(ol.id);
    oldPos.set(lid, idx);
    oldPrefs.set(lid, nonEmptyPrefixes(ol));
  });
  const retiredIds = [...retiredEmpty].sort(cmpStr);
  for (const nl of newOnly) {
    const nid = String(nl.id);
    if (claimed.has(nid)) continue;
    const nPrefs = nonEmptyPrefixes(nl);
    for (const pid of retiredIds) {
      const pPrefs = oldPrefs.get(pid) ?? [];
      if (nPrefs.some((np) => pPrefs.some((pp) => prefixesOverlap(np, pp)))) {
        errs.push(`${cpath}: new layer '${nid}' overlaps retired empty layer '${pid}' (contract weakening forbidden)`);
      }
    }
  }
  for (const ol of oldValid) {
    const lid = String(ol.id);
    const nlMatch = newById.get(lid);
    if (!nlMatch) continue;
    const oldG = strGlobs(ol).map(normGlobKey).filter(Boolean);
    const oldGSet = new Set(oldG);
    const addedPrefs = strGlobs(nlMatch)
      .map(normGlobKey)
      .filter((g) => Boolean(g) && !oldGSet.has(g) && !oldG.some((og) => globSubsumedBy(g, og)))
      .map((g) => globStaticPrefix(g));
    if (addedPrefs.length === 0) continue;
    for (const pid of retiredIds) {
      if (oldPos.get(lid)! <= oldPos.get(pid)!) continue;
      const pPrefs = oldPrefs.get(pid) ?? [];
      if (addedPrefs.some((ap) => pPrefs.some((pp) => prefixesOverlap(ap, pp)))) {
        errs.push(`${cpath}: layer '${lid}' added glob overlapping retired empty layer '${pid}' (contract weakening forbidden)`);
      }
    }
  }
  return errs;
}

export function checkLayers(
  oldData: JsonObject,
  newData: JsonObject,
  cpath: string,
  currentFiles?: readonly string[],
): { readonly errs: string[]; readonly validParts: Map<string, Set<string>>; readonly retiredEmpty: Set<string> } {
  const oldLayers = oldData.layers ?? [];
  const newLayers = newData.layers ?? [];
  if (!Array.isArray(newLayers) || newLayers.length === 0) {
    return { errs: [`${cpath}: 'layers' must remain a non-empty list (contract weakening forbidden)`], validParts: new Map(), retiredEmpty: new Set() };
  }
  if (!Array.isArray(oldLayers)) return { errs: [], validParts: new Map(), retiredEmpty: new Set() };
  const errs: string[] = [];
  const newById = new Map<string, JsonObject>();
  const newPos = new Map<string, number>();

  newLayers.forEach((item, idxN) => {
    if (!isPlainObject(item) || typeof item.id !== "string" || !item.id.trim()) {
      errs.push(`${cpath}: malformed layer entry missing string 'id' (contract weakening forbidden)`);
    } else if (isForbiddenIdentifier(item.id)) {
      errs.push(`${cpath}: layer id '${item.id}' is a reserved prototype property name (contract weakening forbidden)`);
    } else if (newById.has(item.id)) {
      errs.push(`${cpath}: duplicate layer id '${item.id}' (contract weakening forbidden)`);
    } else {
      newById.set(item.id, item);
      newPos.set(item.id, idxN);
      const rg = item.globs;
      if (!Array.isArray(rg) || rg.length === 0 || rg.some((g) => !isValidLayerGlob(g))) {
        errs.push(`${cpath}: layer '${item.id}' has invalid/non-canonical/empty/path traversal glob (contract weakening forbidden)`);
      }
    }
  });

  const oldValid: JsonObject[] = [];
  const oldOrigIdx = new Map<string, number>();
  oldLayers.forEach((ol, idxO) => {
    if (isPlainObject(ol) && typeof ol.id === "string" && ol.id.trim().length > 0) {
      oldValid.push(ol);
      if (!oldOrigIdx.has(ol.id)) oldOrigIdx.set(ol.id, idxO);
    }
  });
  const oldIds = new Set(oldValid.map((ol) => String(ol.id)));
  const newOnly = [...newById.entries()].filter(([lid]) => !oldIds.has(lid)).map(([, nl]) => nl);
  const validParts = new Map<string, Set<string>>();
  const retiredEmpty = new Set<string>();
  const claimed = new Set<string>();
  const forbidEmptyActive =
    (isPlainObject(oldData.hygiene) && oldData.hygiene.forbid_empty_layers === true) ||
    (isPlainObject(newData.hygiene) && newData.hygiene.forbid_empty_layers === true);
  const baselineCounts = forbidEmptyActive && currentFiles !== undefined ? countBaselineLayerMatches(oldData, currentFiles) : null;

  for (const ol of oldValid) {
    const pid = String(ol.id);
    if (newById.has(pid)) continue;
    const pGlobs = strGlobs(ol).map(normGlobKey).filter(Boolean);
    const cands: string[] = [];
    const gsets = new Set<string>();
    let hasEscapingCand = false;
    for (const nl of newOnly) {
      const cid = String(nl.id);
      const rg = nl.globs;
      if (claimed.has(cid) || !Array.isArray(rg) || rg.length === 0 || rg.some((x) => typeof x !== "string" || !x.trim())) continue;
      const srg = rg as string[];
      if (pGlobs.length === 0 || !srg.some((g) => pGlobs.some((pg) => globInsideParent(g, pg)))) continue;
      if (srg.some((g) => !isValidLayerGlob(g) || !pGlobs.some((pg) => globInsideParent(g, pg)))) {
        hasEscapingCand = true;
        errs.push(`${cpath}: partition child '${cid}' of '${pid}' has escaping glob (contract weakening forbidden)`);
        continue;
      }
      cands.push(cid);
      gsets.add([...new Set(srg.map(normGlobKey))].sort(cmpStr).join("\0"));
    }
    if (cands.length < 2 || gsets.size < 2) {
      if (baselineCounts !== null && (baselineCounts.get(pid) ?? 0) === 0 && cands.length === 0 && !hasEscapingCand) {
        retiredEmpty.add(pid);
      } else {
        errs.push(`${cpath}: existing layer '${pid}' removed (contract weakening forbidden; partition requires >= 2 distinct sublayers)`);
      }
    } else {
      validParts.set(pid, new Set(cands));
      for (const c of cands) claimed.add(c);
    }
  }

  errs.push(...checkLayerOrderAndGlobs(oldValid, newById, newPos, newOnly, validParts, claimed, cpath));
  errs.push(...checkRetiredLayerOverlaps(oldValid, newById, newOnly, claimed, retiredEmpty, cpath));
  errs.push(...checkLayerRanks(oldValid, oldOrigIdx, newById, newPos, validParts, cpath));

  if (retiredEmpty.size > 0) {
    for (const [lid, nl] of newById) {
      if (!Array.isArray(nl.allow)) continue;
      for (const x of nl.allow) {
        if (typeof x === "string" && retiredEmpty.has(x)) {
          errs.push(`${cpath}: layer '${lid}' still references retired layer '${x}' in 'allow' (contract weakening forbidden)`);
        }
      }
    }
  }

  const expand = (raw: unknown): Set<string> => {
    const out = new Set<string>();
    if (!Array.isArray(raw)) return out;
    for (const x of raw) {
      if (typeof x !== "string" || retiredEmpty.has(x)) continue;
      const part = validParts.get(x);
      if (part) for (const c of part) out.add(c);
      else out.add(x);
    }
    return out;
  };
  const allowOk = (lbl: string, nl: JsonObject, pool: ReadonlySet<string>): void => {
    if ("allow" in nl && !Array.isArray(nl.allow)) {
      errs.push(`${cpath}: ${lbl} 'allow' must be a list (contract weakening forbidden)`);
      return;
    }
    const rawAllow = Array.isArray(nl.allow) ? nl.allow : [];
    if (rawAllow.some((x) => typeof x !== "string")) {
      errs.push(`${cpath}: ${lbl} 'allow' contains non-string entry (contract weakening forbidden)`);
      return;
    }
    const widened = [...new Set(rawAllow as string[])].filter((x) => !pool.has(x) && !retiredEmpty.has(x)).sort(cmpStr);
    if (widened.length > 0) {
      errs.push(`${cpath}: ${lbl} widened 'allow' with ${JSON.stringify(widened)} (contract weakening forbidden)`);
    }
  };
  for (const ol of oldValid) {
    const lid = String(ol.id);
    if (validParts.has(lid)) {
      const sibs = validParts.get(lid)!;
      const basePool = expand(ol.allow);
      for (const s of sibs) basePool.add(s);
      for (const cid of [...sibs].sort(cmpStr)) {
        const childPool = new Set(basePool);
        childPool.delete(cid);
        allowOk(`partition child '${cid}' of '${lid}'`, newById.get(cid)!, childPool);
      }
    } else if (newById.has(lid)) {
      allowOk(`layer '${lid}'`, newById.get(lid)!, expand(ol.allow));
    }
  }
  return { errs, validParts, retiredEmpty };
}
