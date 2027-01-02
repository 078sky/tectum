/** Cross-TU assembler for libclang-extracted C++20/ObjC++/Metal files: USR call resolution, shaders, and state merging. */

import fs from "node:fs";
import path from "node:path";

import { classifyLayer } from "../../../core/contract.ts";
import { isTestFilePath, matchGlob } from "../../../core/glob.ts";
import { cmpStr } from "../../../core/graph.ts";
import type {
  CallEdge,
  CallSiteFact,
  DependencyEdge,
  DoorNode,
  EffectTag,
  FileInfo,
  FnSigFact,
  JsonObject,
  PrivateImportFact,
  StateAccess,
  StateNode,
} from "../../../core/ir.ts";
import type { BatchExtractionResult } from "../../protocol.ts";
import { closestByDirPrefix, type CompileDbContext, detectPrivateHeaderImport, resolveIncludeTarget } from "./compile-db.ts";
import { isHeaderExt, isImplExt } from "./dialect.ts";
import type { ClangParsedFile, ClangRawCall } from "./types.ts";

interface FnDef {
  readonly file: string;
  readonly name: string;
  readonly owner: string | null;
  readonly simpleName: string;
  readonly paramTypes: readonly string[];
  readonly returnType: string;
  readonly effects: readonly EffectTag[];
}

function buildHeaderToImpls(
  parsedByRel: ReadonlyMap<string, ClangParsedFile>,
  directDeps: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const headerToImpls = new Map<string, Set<string>>();
  const stemOf = (p: string): string => path.posix.basename(p, path.posix.extname(p));
  for (const [implRel, implParsed] of parsedByRel) {
    if (!isImplExt(implRel)) continue;
    const implStem = stemOf(implRel);
    const implDefs = new Set(implParsed.definedSymbols);
    const hdrClosure = new Set<string>();
    const q: string[] = [];
    for (const d of directDeps.get(implRel) ?? []) if (isHeaderExt(d)) { hdrClosure.add(d); q.push(d); }
    for (let h = 0; h < q.length; h++) {
      for (const n of directDeps.get(q[h]!) ?? []) if (isHeaderExt(n) && !hdrClosure.has(n)) { hdrClosure.add(n); q.push(n); }
    }
    for (const dep of hdrClosure) {
      const hdrParsed = parsedByRel.get(dep);
      if (!hdrParsed) continue;
      if (stemOf(dep) === implStem || hdrParsed.declaredSymbols.some((s) => implDefs.has(s))) {
        (headerToImpls.get(dep) ?? headerToImpls.set(dep, new Set()).get(dep)!).add(implRel);
      }
    }
  }
  return headerToImpls;
}

function propagateTransitiveEffects(
  files: Readonly<Record<string, FileInfo>>,
  parsedByRel: ReadonlyMap<string, ClangParsedFile>,
  callEdges: CallEdge[],
): void {
  const effByFn = new Map<string, Set<EffectTag>>();
  for (const [rel, info] of Object.entries(files)) {
    const fnQ = parsedByRel.get(rel)!.fnQualNames;
    for (const fn of info.functions) {
      if (fn.effects.length === 0) continue;
      const full = fn.owner ? `${fn.owner}.${fn.name}` : (fnQ[`${fn.name}@${fn.line}`] ?? fn.name);
      const s = new Set<EffectTag>(fn.effects.filter((e) => e !== "state_write"));
      if (s.size > 0) effByFn.set(`${rel}\0${full}`, s);
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const ce of callEdges) {
      const toEffs = effByFn.get(`${ce.toFile}\0${ce.toFn}`);
      if (!toEffs) continue;
      const fk = `${ce.fromFile}\0${ce.fromFn}`;
      const fromEffs = effByFn.get(fk) ?? effByFn.set(fk, new Set()).get(fk)!;
      for (const e of toEffs) if (!fromEffs.has(e)) { fromEffs.add(e); changed = true; }
    }
    if (!changed) break;
  }
  for (let i = 0; i < callEdges.length; i++) {
    const ce = callEdges[i]!;
    const toEffs = effByFn.get(`${ce.toFile}\0${ce.toFn}`);
    if (!toEffs) continue;
    const merged = [...new Set([...ce.effects, ...toEffs])].sort();
    if (merged.length !== ce.effects.length) callEdges[i] = { ...ce, effects: merged };
  }
}

function propagateHeaderFnSigs(
  files: Record<string, FileInfo>,
  headerToImpls: ReadonlyMap<string, ReadonlySet<string>>,
): void {
  for (const [hdrRel, impls] of headerToImpls) {
    const hdrSigs = files[hdrRel]?.fnSigs;
    if (!hdrSigs || Object.keys(hdrSigs).length === 0) continue;
    for (const implRel of impls) {
      const implInfo = files[implRel];
      if (!implInfo) continue;
      let merged: Record<string, FnSigFact> | null = null;
      for (const fn of implInfo.functions) {
        if (!fn.topLevel || fn.owner !== null || fn.access !== "public") continue;
        if (Object.hasOwn(implInfo.fnSigs, fn.name)) continue;
        const hSig = Object.hasOwn(hdrSigs, fn.name) ? hdrSigs[fn.name] : undefined;
        if (!hSig?.boolDefaultFalseParams?.length) continue;
        if (!merged) merged = { ...implInfo.fnSigs };
        merged[fn.name] = { ...hSig, line: fn.line };
      }
      if (merged) files[implRel] = { ...implInfo, fnSigs: merged };
    }
  }
}

function resolveAllCalls(
  relList: readonly string[],
  files: Record<string, FileInfo>,
  parsedByRel: ReadonlyMap<string, ClangParsedFile>,
  directDeps: ReadonlyMap<string, ReadonlySet<string>>,
  addSymUse: (targetFile: string, sym: string, callerFile: string) => void,
  callEdges: CallEdge[],
): Map<string, Set<string>> {
  const defByUsr = new Map<string, FnDef>();
  const methodsByOwner = new Map<string, Map<string, FnDef[]>>();
  const freeByQual = new Map<string, FnDef[]>();
  const freeBySimple = new Map<string, FnDef[]>();

  for (const rel of relList) {
    const info = files[rel]!;
    const parsed = parsedByRel.get(rel)!;
    const defByName = new Map<string, FnDef>();
    for (const fn of info.functions) {
      const full = fn.owner ? `${fn.owner}.${fn.name}` : (parsed.fnQualNames[`${fn.name}@${fn.line}`] ?? fn.name);
      const def: FnDef = {
        file: rel, name: full, owner: fn.owner, simpleName: fn.name,
        paramTypes: fn.paramTypes, returnType: fn.returnType, effects: fn.effects,
      };
      defByName.set(full, def);
      if (fn.owner) {
        for (const ok of new Set<string>([fn.owner, fn.owner.split("::").pop()!])) {
          const m = methodsByOwner.get(ok) ?? methodsByOwner.set(ok, new Map()).get(ok)!;
          (m.get(fn.name) ?? m.set(fn.name, []).get(fn.name)!).push(def);
          if (fn.name.includes(":")) {
            const firstSel = fn.name.split(":")[0]!;
            (m.get(firstSel) ?? m.set(firstSel, []).get(firstSel)!).push(def);
          }
        }
      } else {
        (freeByQual.get(full) ?? freeByQual.set(full, []).get(full)!).push(def);
        (freeBySimple.get(fn.name) ?? freeBySimple.set(fn.name, []).get(fn.name)!).push(def);
      }
    }
    for (const [usr, fnName] of Object.entries(parsed.fnUsrs)) {
      const hit = defByName.get(fnName);
      if (hit && !defByUsr.has(usr)) defByUsr.set(usr, hit);
    }
  }

  const headerToImpls = buildHeaderToImpls(parsedByRel, directDeps);
  propagateHeaderFnSigs(files, headerToImpls);
  const reachableByFile = new Map<string, Set<string>>();
  const pickReach = (cands: readonly FnDef[] | undefined, reach: ReadonlySet<string>): FnDef | null =>
    cands?.find((c) => reach.has(c.file)) ?? null;

  const resolveCall = (rc: ClangRawCall, reach: ReadonlySet<string>): FnDef | null => {
    if (rc.inSystemHeader) return null;
    if (rc.targetUsr) { const hit = defByUsr.get(rc.targetUsr); if (hit) return hit; }
    if (rc.targetOwner) { const hit = pickReach(methodsByOwner.get(rc.targetOwner)?.get(rc.leaf), reach); if (hit) return hit; }
    if (rc.targetName) { const hit = pickReach(freeByQual.get(rc.targetName), reach); if (hit) return hit; }
    if (rc.callKind === "objc") {
      const cleanRecv = (rc.receiverType || rc.receiver || "").replace(/\s*\*+$/, "").trim();
      const sel = rc.callee.includes(".") ? rc.callee.slice(rc.callee.indexOf(".") + 1) : rc.leaf;
      const hit = pickReach(methodsByOwner.get(cleanRecv)?.get(sel) ?? methodsByOwner.get(cleanRecv)?.get(rc.leaf), reach);
      if (hit) return hit;
    }
    if (rc.callKind === "member" && rc.receiverType) {
      const cleanRecv = rc.receiverType.replace(/^(?:const|volatile)\s+/, "").replace(/[\s*&]+$/, "").replace(/<.*$/, "").trim();
      const hit = pickReach(methodsByOwner.get(cleanRecv)?.get(rc.leaf), reach);
      if (hit) return hit;
    }
    if (rc.callKind === "free" || rc.callKind === "scoped") {
      if (rc.fromOwner) { const sib = pickReach(methodsByOwner.get(rc.fromOwner)?.get(rc.leaf), reach); if (sib) return sib; }
      if (rc.callKind === "scoped" && rc.callee.includes("::")) {
        const ownerPart = rc.callee.slice(0, rc.callee.lastIndexOf("::"));
        const ownerHit = pickReach(
          methodsByOwner.get(ownerPart)?.get(rc.leaf) ?? methodsByOwner.get(ownerPart.split("::").pop()!)?.get(rc.leaf),
          reach,
        );
        if (ownerHit) return ownerHit;
        // Qualified free-function call (`ns::fn`) must not fall back to an unrelated namespace's bare `fn`.
        return pickReach(freeByQual.get(rc.callee), reach);
      }
      return pickReach(freeByQual.get(rc.callee) ?? freeBySimple.get(rc.leaf), reach);
    }
    return null;
  };

  for (const rel of relList) {
    const reach = new Set<string>([rel]);
    const q = [rel];
    for (let h = 0; h < q.length; h++) {
      const cur = q[h]!;
      for (const im of headerToImpls.get(cur) ?? []) if (!reach.has(im)) { reach.add(im); q.push(im); }
      for (const nxt of directDeps.get(cur) ?? []) {
        if (!reach.has(nxt)) { reach.add(nxt); q.push(nxt); }
        for (const im of headerToImpls.get(nxt) ?? []) if (!reach.has(im)) { reach.add(im); q.push(im); }
      }
    }
    reachableByFile.set(rel, reach);

    const seenCall = new Set<string>();
    const resolvedCallSites: CallSiteFact[] = [];
    for (const rc of parsedByRel.get(rel)!.rawCalls) {
      const target = resolveCall(rc, reach);
      if (!target || (target.file === rel && target.name === rc.fromFn)) continue;
      const ck = `${rel}:${rc.fromFn}:${target.file}:${target.name}:${rc.line}`;
      if (seenCall.has(ck)) continue;
      seenCall.add(ck);
      if (target.file !== rel) addSymUse(target.file, target.name, rel);
      const argTypes = rc.argCount > 0 && target.paramTypes.length > 0 ? target.paramTypes.slice(0, Math.min(6, rc.argCount)) : [];
      callEdges.push({
        fromFile: rel, fromFn: rc.fromFn, toFile: target.file, toFn: target.name,
        line: rc.line, inLoop: rc.inLoop, isAsync: rc.isAsync, argTypes,
        returnType: target.returnType, effects: [...new Set([...rc.effects, ...target.effects])].sort(),
      });
      if (target.owner === null && !rc.isRef) {
        const targetSigs = files[target.file]?.fnSigs;
        const sigKey = targetSigs && Object.hasOwn(targetSigs, target.simpleName) ? target.simpleName : target.name;
        if (targetSigs && Object.hasOwn(targetSigs, sigKey) && targetSigs[sigKey]?.boolDefaultFalseParams?.length) {
          resolvedCallSites.push({
            line: rc.line,
            module: target.file,
            name: sigKey,
            kwArgs: [],
            unpackLen: null,
            inFn: true,
            scope: rc.fromFn,
            posArgCount: rc.argCount,
            ...(rc.falsePosIndices && rc.falsePosIndices.length > 0 ? { falsePosIndices: rc.falsePosIndices } : {}),
          });
        }
      }
    }
    if (resolvedCallSites.length > 0) {
      files[rel] = { ...files[rel]!, callSites: [...files[rel]!.callSites, ...resolvedCallSites] };
    }
  }

  propagateTransitiveEffects(files, parsedByRel, callEdges);
  return reachableByFile;
}

function mergeCppStates(
  relList: readonly string[],
  files: Readonly<Record<string, FileInfo>>,
  parsedByRel: ReadonlyMap<string, ClangParsedFile>,
  reachableByFile: ReadonlyMap<string, ReadonlySet<string>>,
): StateNode[] {
  type Bucket = {
    readonly node: StateNode;
    readonly internal: boolean;
    readonly readers: StateAccess[];
    readonly writers: StateAccess[];
    readonly seen: Set<string>;
  };
  const allBuckets: Bucket[] = [];
  const extByKey = new Map<string, Bucket>();
  const extByUsr = new Map<string, Bucket>();
  const extByName = new Map<string, Bucket[]>();
  const extByLeaf = new Map<string, Bucket[]>();
  const intByFileUsr = new Map<string, Map<string, Bucket>>();
  const intByFileName = new Map<string, Map<string, Bucket>>();

  for (const rel of relList) {
    const parsed = parsedByRel.get(rel)!;
    const localStates = files[rel]!.localStates;
    for (let idx = 0; idx < localStates.length; idx += 1) {
      const st = localStates[idx]!;
      const meta = parsed.stateMeta[idx];
      const usr = meta?.usr ?? "";
      const isInternal = Boolean(meta?.internal);
      if (isInternal) {
        const b: Bucket = { node: st, internal: true, readers: [], writers: [], seen: new Set() };
        allBuckets.push(b);
        const fNames = intByFileName.get(rel) ?? intByFileName.set(rel, new Map()).get(rel)!;
        if (!fNames.has(st.name)) fNames.set(st.name, b);
        if (usr) {
          const fUsrs = intByFileUsr.get(rel) ?? intByFileUsr.set(rel, new Map()).get(rel)!;
          fUsrs.set(usr, b);
        }
        continue;
      }
      // Deduplicate external-linkage states by USR (preserving distinct namespaces and avoiding cross-TU drops).
      const dedupKey = usr || st.id;
      if (extByKey.has(dedupKey)) continue;
      const b: Bucket = { node: st, internal: false, readers: [], writers: [], seen: new Set() };
      extByKey.set(dedupKey, b);
      allBuckets.push(b);
      if (usr) extByUsr.set(usr, b);
      (extByName.get(st.name) ?? extByName.set(st.name, []).get(st.name)!).push(b);
      const leaf = st.name.split("::").pop() ?? st.name;
      (extByLeaf.get(leaf) ?? extByLeaf.set(leaf, []).get(leaf)!).push(b);
    }
  }
  const externByFile = new Map<string, Set<string>>();
  for (const rel of relList) externByFile.set(rel, new Set(parsedByRel.get(rel)!.externStates));

  for (const rel of relList) {
    const parsed = parsedByRel.get(rel)!;
    const reach = reachableByFile.get(rel) ?? new Set([rel]);
    const visExtern = new Set<string>();
    for (const f of reach) for (const ex of externByFile.get(f) ?? []) visExtern.add(ex);
    const sameFileUsrs = intByFileUsr.get(rel);
    const sameFileNames = intByFileName.get(rel);

    const canAccess = (b: Bucket, refName: string, leafName: string): boolean => {
      if (b.internal) return b.node.file === rel;
      return b.node.file === rel || reach.has(b.node.file) || visExtern.has(refName) || visExtern.has(leafName);
    };

    for (const ref of parsed.stateRefs) {
      const leafName = ref.name.split("::").pop() ?? ref.name;
      // Trust exact Clang-resolved USR matches (same-file internal or cross-TU external like out-of-line class statics).
      let exactUsrMatch = false;
      let bucket = ref.usr ? sameFileUsrs?.get(ref.usr) : undefined;
      if (bucket) {
        exactUsrMatch = true;
      } else if (ref.usr) {
        bucket = extByUsr.get(ref.usr);
        if (bucket) exactUsrMatch = true;
      }
      if (!bucket) bucket = sameFileNames?.get(ref.name);
      if (!bucket) {
        const nameCands = extByName.get(ref.name);
        if (nameCands) bucket = nameCands.find((c) => canAccess(c, ref.name, leafName));
      }
      if (!bucket) {
        const cands = extByLeaf.get(leafName);
        if (cands) {
          bucket = cands.find((c) => {
            if (!canAccess(c, ref.name, leafName)) return false;
            const sep = c.node.name.lastIndexOf("::");
            const owner = sep !== -1 ? c.node.name.slice(0, sep) : "";
            return !owner || ref.fn === owner || ref.fn.includes(`${owner}.`) || ref.fn.includes(`${owner}::`);
          });
        }
      }
      if (!bucket || (!exactUsrMatch && !canAccess(bucket, ref.name, leafName))) continue;
      const ak = `${rel}:${ref.fn}:${ref.line}:${ref.mode}`;
      if (bucket.seen.has(ak)) continue;
      bucket.seen.add(ak);
      const acc: StateAccess = { file: rel, fn: ref.fn, line: ref.line, mode: ref.mode };
      if (ref.mode === "write") bucket.writers.push(acc);
      else bucket.readers.push(acc);
    }
  }
  return allBuckets.map((b) => ({ ...b.node, readers: b.readers, writers: b.writers })).sort((a, b) => cmpStr(a.id, b.id));
}

function resolveWrapperShaderRefs(
  relList: readonly string[],
  parsedByRel: ReadonlyMap<string, ClangParsedFile>,
  directDeps: ReadonlyMap<string, ReadonlySet<string>>,
  reachableByFile: ReadonlyMap<string, ReadonlySet<string>>,
  shaderIndex: ReadonlyMap<string, readonly { readonly file: string; readonly stage: string; readonly line: number }[]>,
  emitShaderLink: (fromRel: string, fromFn: string, shaderName: string, line: number, inLoop: boolean) => void,
): void {
  if (shaderIndex.size === 0) return;
  const loadersByFile = new Map<string, Map<string, Set<number>>>();
  const loaderExact = new Map<string, Set<string>>();

  const registerLoader = (rel: string, fnName: string, paramIdx: number): boolean => {
    const exact = loaderExact.get(rel) ?? loaderExact.set(rel, new Set()).get(rel)!;
    if (exact.has(`${fnName}#${paramIdx}`)) return false;
    exact.add(`${fnName}#${paramIdx}`);
    const aliases = loadersByFile.get(rel) ?? loadersByFile.set(rel, new Map()).get(rel)!;
    const add = (k: string): void => { (aliases.get(k) ?? aliases.set(k, new Set()).get(k)!).add(paramIdx); };
    add(fnName);
    const dot = fnName.lastIndexOf(".");
    if (dot !== -1) {
      const simpleOwner = fnName.slice(0, dot).split("::").pop()!;
      const leaf = fnName.slice(dot + 1);
      add(`${simpleOwner}.${leaf}`);
      add(`${simpleOwner}::${leaf}`);
      add(leaf);
    } else if (fnName.includes("::")) {
      add(fnName.slice(fnName.lastIndexOf("::") + 2));
    }
    return true;
  };

  for (const rel of relList) {
    for (const dl of parsedByRel.get(rel)!.directShaderLoaders) registerLoader(rel, dl.fn, dl.paramIdx);
  }
  const loaderSlots = (rel: string, callee: string, leaf: string): Set<number> | null => {
    const norm = callee.replaceAll("::", ".");
    let merged: Set<number> | null = null;
    for (const cf of reachableByFile.get(rel) ?? []) {
      const m = loadersByFile.get(cf);
      const hit = m?.get(callee) ?? m?.get(norm) ?? m?.get(leaf);
      if (hit) {
        if (!merged) merged = new Set();
        for (const i of hit) merged.add(i);
      }
    }
    return merged;
  };

  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const rel of relList) {
      for (const rc of parsedByRel.get(rel)!.rawCalls) {
        if (!rc.argParamMap || rc.argParamMap.length === 0) continue;
        const req = loaderSlots(rel, rc.callee, rc.leaf);
        if (!req) continue;
        for (const [argIdx, outerParamIdx] of rc.argParamMap) {
          if (req.has(argIdx) && registerLoader(rel, rc.fromFn, outerParamIdx)) changed = true;
        }
      }
    }
    if (!changed) break;
  }

  for (const rel of relList) {
    const parsed = parsedByRel.get(rel)!;
    if (parsed.dialect === "metal") continue;
    let dynSite = parsed.dynamicShaderCalls[0] ?? null;
    const exact = loaderExact.get(rel);
    const isLoaderFn = (fn: string): boolean => Boolean(exact && [...exact].some((k) => k.startsWith(`${fn}#`)));
    for (const rc of parsed.rawCalls) {
      const req = loaderSlots(rel, rc.callee, rc.leaf);
      if (!req) continue;
      let matched = false;
      for (const arg of rc.stringArgs ?? []) {
        if (shaderIndex.has(arg)) { emitShaderLink(rel, rc.fromFn, arg, rc.line, rc.inLoop); matched = true; }
      }
      if (!matched && !isLoaderFn(rc.fromFn) && !dynSite) dynSite = { fromFn: rc.fromFn, line: rc.line, inLoop: rc.inLoop };
    }
    if (dynSite) {
      let hits = 0;
      for (const lit of parsed.fileStringLiterals) {
        if (shaderIndex.has(lit.value)) { emitShaderLink(rel, dynSite.fromFn, lit.value, lit.line, dynSite.inLoop); hits += 1; }
      }
      if (hits === 0) {
        const relDir = path.posix.dirname(rel);
        for (const dep of directDeps.get(rel) ?? []) {
          if (!isHeaderExt(dep) || path.posix.dirname(dep) !== relDir) continue;
          for (const lit of parsedByRel.get(dep)?.fileStringLiterals ?? []) {
            if (shaderIndex.has(lit.value)) emitShaderLink(rel, dynSite.fromFn, lit.value, lit.line, dynSite.inLoop);
          }
        }
      }
    }
  }
}

export function assembleCppBatch(
  repoRoot: string,
  parsedByRel: ReadonlyMap<string, ClangParsedFile>,
  contract: JsonObject,
  compileCtx: CompileDbContext,
  keepStripped: boolean,
): BatchExtractionResult {
  const repoReal = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const relList = [...parsedByRel.keys()].sort(cmpStr);
  const relSet = new Set(relList);
  const byBasename = new Map<string, string[]>();
  const modExportToFile = new Map<string, string>();
  const shaderIndex = new Map<string, { readonly file: string; readonly stage: string; readonly line: number }[]>();
  const files: Record<string, FileInfo> = {};
  const layerByRel = new Map<string, string | null>();
  const doors: DoorNode[] = [];
  const entryGlobs = Array.isArray(contract.entry_doors)
    ? contract.entry_doors.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    : [];

  for (const rel of relList) {
    const parsed = parsedByRel.get(rel)!;
    const layer = classifyLayer(rel, contract);
    layerByRel.set(rel, layer);
    const base = path.posix.basename(rel);
    (byBasename.get(base) ?? byBasename.set(base, []).get(base)!).push(rel);
    for (const m of parsed.moduleExports) modExportToFile.set(m, rel);
    for (const sh of parsed.definedShaders) {
      (shaderIndex.get(sh.name) ?? shaderIndex.set(sh.name, []).get(sh.name)!).push({ file: rel, stage: sh.stage, line: sh.line });
    }
    const cleanInfo: FileInfo = { ...parsed.info, layer };
    if (!keepStripped || parsed.info.stripped === undefined) delete (cleanInfo as { stripped?: string }).stripped;
    files[rel] = cleanInfo;
    for (const d of parsed.info.doors) doors.push(d);
    if (!isTestFilePath(rel) && entryGlobs.some((g) => matchGlob(rel, g))) {
      doors.push({ id: `entrypoint:${rel}:module`, kind: "entrypoint", file: rel, symbol: "<module>", line: 1, routeOrCommand: rel });
    }
  }

  const edgeMap = new Map<string, { readonly from: string; readonly to: string; readonly symbols: Set<string>; value: boolean }>();
  const directDeps = new Map<string, Set<string>>();
  const usesSets = new Map<string, Set<string>>();
  const usedBySets = new Map<string, Set<string>>();
  const symbolUsedBySets = new Map<string, Set<string>>();

  const addEdge = (from: string, to: string, sym: string, value = true): void => {
    if (from === to) return;
    const key = `${from}\0${to}`;
    let rec = edgeMap.get(key);
    if (!rec) { rec = { from, to, symbols: new Set(), value }; edgeMap.set(key, rec); }
    if (sym) rec.symbols.add(sym);
    if (value) rec.value = true;
    (directDeps.get(from) ?? directDeps.set(from, new Set()).get(from)!).add(to);
    (usesSets.get(from) ?? usesSets.set(from, new Set()).get(from)!).add(to);
    (usedBySets.get(to) ?? usedBySets.set(to, new Set()).get(to)!).add(from);
  };
  const addSymUse = (targetFile: string, sym: string, callerFile: string): void => {
    const k = `${targetFile}::${sym}`;
    (symbolUsedBySets.get(k) ?? symbolUsedBySets.set(k, new Set()).get(k)!).add(callerFile);
  };

  const callEdges: CallEdge[] = [];
  const seenShader = new Set<string>();
  const emitShaderLink = (fromRel: string, fromFn: string, shaderName: string, line: number, inLoop: boolean): void => {
    const hits = shaderIndex.get(shaderName);
    if (!hits || hits.length === 0) return;
    const targetFile = closestByDirPrefix(fromRel, hits.map((h) => h.file));
    addEdge(fromRel, targetFile, shaderName, true);
    addSymUse(targetFile, shaderName, fromRel);
    const k = `${fromRel}:${fromFn}:${targetFile}:${shaderName}:${line}`;
    if (seenShader.has(k)) return;
    seenShader.add(k);
    callEdges.push({ fromFile: fromRel, fromFn, toFile: targetFile, toFn: shaderName, line, inLoop, isAsync: false, argTypes: [], returnType: "metal_shader", effects: [] });
  };

  for (const rel of relList) {
    const parsed = parsedByRel.get(rel)!;
    const privs: PrivateImportFact[] = [...parsed.info.privateImports];
    const internalSpecs = new Set<string>(parsed.info.internalImportSpecs ?? []);
    for (const inc of parsed.includes) {
      const dst = resolveIncludeTarget(repoReal, rel, inc.raw, inc.angled, inc.resolvedAbs, relSet, compileCtx.includeDirsRel, byBasename);
      if (!dst) continue;
      internalSpecs.add(inc.raw);
      addEdge(rel, dst, path.posix.basename(dst), true);
      const priv = detectPrivateHeaderImport(rel, dst, inc.line);
      if (priv) privs.push(priv);
    }
    const primaryMod = (parsed.info.module ?? "").split(":")[0] ?? "";
    for (const mi of parsed.moduleImports) {
      const dst = modExportToFile.get(mi.isPartition && primaryMod ? `${primaryMod}${mi.name}` : mi.name) ?? modExportToFile.get(mi.name);
      if (dst) {
        internalSpecs.add(mi.name);
        addEdge(rel, dst, mi.name, true);
      }
    }
    if (privs.length > parsed.info.privateImports.length || internalSpecs.size > 0) {
      files[rel] = {
        ...files[rel]!,
        ...(privs.length > parsed.info.privateImports.length ? { privateImports: privs } : {}),
        ...(internalSpecs.size > 0 ? { internalImportSpecs: [...internalSpecs].sort(cmpStr) } : {}),
      };
    }
    for (const shRef of parsed.shaderRefs) emitShaderLink(rel, shRef.fromFn, shRef.shaderFn, shRef.line, shRef.inLoop);
  }

  const reachableByFile = resolveAllCalls(relList, files, parsedByRel, directDeps, addSymUse, callEdges);
  resolveWrapperShaderRefs(relList, parsedByRel, directDeps, reachableByFile, shaderIndex, emitShaderLink);
  const states = mergeCppStates(relList, files, parsedByRel, reachableByFile);
  const edges: DependencyEdge[] = [...edgeMap.values()]
    .map((e) => ({ from: e.from, to: e.to, fromLayer: layerByRel.get(e.from) ?? null, toLayer: layerByRel.get(e.to) ?? null, symbols: [...e.symbols].sort(cmpStr), value: e.value }))
    .sort((a, b) => cmpStr(a.from, b.from) || cmpStr(a.to, b.to));

  const externalDepSet = new Set<string>();
  const scannedAbs = new Set<string>(relList.map((r) => path.join(repoReal, r)));
  for (const parsed of parsedByRel.values()) {
    for (const hdr of parsed.includedHeaders) {
      if (!scannedAbs.has(hdr)) externalDepSet.add(hdr);
    }
  }
  const externalDeps = [...externalDepSet].sort(cmpStr);
  const toSortedRec = (m: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string[]> => {
    const rec: Record<string, string[]> = {};
    for (const [k, s] of [...m.entries()].sort((a, b) => cmpStr(a[0], b[0]))) rec[k] = [...s].sort(cmpStr);
    return rec;
  };
  return {
    files,
    edges,
    uses: toSortedRec(usesSets),
    usedBy: toSortedRec(usedBySets),
    symbolUsedBy: toSortedRec(symbolUsedBySets),
    doors,
    callEdges,
    states,
    ...(externalDeps.length > 0 ? { externalDeps } : {}),
  };
}
