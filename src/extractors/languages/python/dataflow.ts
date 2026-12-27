/** Python cross-file call-graph and shared-state dataflow builder over AST bridge facts. */

import { isTestFilePath } from "../../../core/glob.ts";
import { cmpStr } from "../../../core/graph.ts";
import {
  expectedImportModule,
  type CallEdge,
  type FileInfo,
  type FunctionFact,
  type StateAccess,
  type StateNode,
} from "../../../core/ir.ts";

export interface PyRawCall {
  readonly fromFn: string;
  readonly recv: string;
  readonly target: string;
  readonly line: number;
  readonly inLoop: boolean;
  readonly isAsync: boolean;
}

export interface PyRawStateRef {
  readonly recv: string;
  readonly name: string;
  readonly fn: string;
  readonly line: number;
  readonly mode: "read" | "write";
}

interface PyImportBindings {
  readonly syms: ReadonlyMap<string, { readonly file: string; readonly name: string }>;
  readonly mods: ReadonlyMap<string, string>;
}

interface StateEntry {
  readonly base: StateNode;
  readonly readers: StateAccess[];
  readonly writers: StateAccess[];
  readonly seen: Set<string>;
}

/** Resolve Python import base module, returning null for invalid over-dotted relative imports. */
export function resolveImportBase(
  rel: string,
  curMod: string,
  imp: { readonly module: string; readonly level: number },
  hasRootInit: boolean,
): string | null {
  if (imp.level <= 0) return imp.module;
  const isPkgInit = rel.endsWith("/__init__.py") || rel === "__init__.py";
  const parts = curMod ? curMod.split(".") : [];
  const pkgParts = isPkgInit ? parts : parts.slice(0, -1);
  if (imp.level > pkgParts.length) {
    if (imp.level === 1 && pkgParts.length === 0 && hasRootInit && !rel.includes("/")) {
      return imp.module;
    }
    return null;
  }
  return expectedImportModule(rel, curMod, imp);
}

function initStateEntry(st: StateNode): StateEntry {
  const seen = new Set<string>();
  const readers: StateAccess[] = [];
  const writers: StateAccess[] = [];
  for (const r of st.readers) {
    const k = `r:${r.file}:${r.fn}:${r.line}`;
    if (!seen.has(k)) {
      seen.add(k);
      readers.push(r);
    }
  }
  for (const w of st.writers) {
    const k = `w:${w.file}:${w.fn}:${w.line}`;
    if (!seen.has(k)) {
      seen.add(k);
      writers.push(w);
    }
  }
  return { base: st, readers, writers, seen };
}

function buildPyImportBindings(
  src: string,
  info: FileInfo,
  fileToMod: ReadonlyMap<string, string>,
  hasRootInit: boolean,
  resolveMod: (srcF: string, modKey: string) => string | null,
): PyImportBindings {
  const syms = new Map<string, { readonly file: string; readonly name: string }>();
  const mods = new Map<string, string>();
  const curMod = fileToMod.get(src) ?? "";
  for (const imp of info.imports) {
    if (imp.typeOnly) continue;
    const baseMod = resolveImportBase(src, curMod, imp, hasRootInit);
    if (baseMod === null) continue;
    if (imp.names.length > 0) {
      imp.names.forEach((nm, idx) => {
        if (nm === "*") return;
        const al = imp.aliases[idx] ?? nm;
        const subDst = baseMod ? resolveMod(src, `${baseMod}.${nm}`) : resolveMod(src, nm);
        if (subDst) {
          mods.set(al, subDst);
        } else if (baseMod) {
          const modDst = resolveMod(src, baseMod);
          if (modDst) syms.set(al, { file: modDst, name: nm });
        }
      });
    } else if (baseMod) {
      if (imp.asname) {
        const modDst = resolveMod(src, baseMod);
        if (modDst) mods.set(imp.asname, modDst);
      } else if (!baseMod.includes(".")) {
        const modDst = resolveMod(src, baseMod);
        if (modDst) mods.set(baseMod, modDst);
      } else {
        const top = baseMod.split(".")[0]!;
        if (!mods.has(top)) {
          const topDst = resolveMod(src, top);
          if (topDst) mods.set(top, topDst);
        }
        const fullDst = resolveMod(src, baseMod);
        if (fullDst) mods.set(baseMod, fullDst);
      }
    }
  }
  return { syms, mods };
}

interface PyCallContext {
  readonly fnLookup: ReadonlyMap<string, FunctionFact>;
  readonly typeLookup: ReadonlyMap<string, { readonly name: string; readonly bases: readonly string[] }>;
  readonly prodTypesByName: ReadonlyMap<string, readonly { readonly file: string; readonly name: string }[]>;
  readonly prodMethodsByName: ReadonlyMap<string, readonly { readonly file: string; readonly owner: string }[]>;
  readonly bindingsByFile: ReadonlyMap<string, PyImportBindings>;
  readonly followSym: (file: string, name: string, depth?: number) => { readonly file: string; readonly name: string };
}

function resolvePyClassRef(
  ctx: PyCallContext,
  src: string,
  binds: PyImportBindings,
  clsName: string,
): { readonly file: string; readonly name: string } | null {
  if (ctx.typeLookup.has(`${src}\0${clsName}`)) return { file: src, name: clsName };
  const imp = binds.syms.get(clsName);
  if (imp) {
    const fin = ctx.followSym(imp.file, imp.name);
    if (ctx.typeLookup.has(`${fin.file}\0${fin.name}`)) return fin;
  }
  const hits = ctx.prodTypesByName.get(clsName);
  return hits && hits.length === 1 ? hits[0]! : null;
}

function resolvePyClassMethod(
  ctx: PyCallContext,
  file: string,
  clsName: string,
  method: string,
  depth = 0,
): { readonly file: string; readonly fn: string } | null {
  if (depth > 4) return null;
  if (ctx.fnLookup.has(`${file}\0${clsName}.${method}`)) return { file, fn: `${clsName}.${method}` };
  const t = ctx.typeLookup.get(`${file}\0${clsName}`);
  const binds = ctx.bindingsByFile.get(file);
  if (!t || !binds || t.bases.length === 0) return null;
  for (const rawBase of t.bases) {
    const tail = (rawBase.split("[")[0] ?? "").split(".").pop()?.trim() ?? "";
    const baseRef = tail ? resolvePyClassRef(ctx, file, binds, tail) : null;
    if (!baseRef || (baseRef.file === file && baseRef.name === clsName)) continue;
    const hit = resolvePyClassMethod(ctx, baseRef.file, baseRef.name, method, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function resolvePyCallTarget(
  ctx: PyCallContext,
  src: string,
  binds: PyImportBindings,
  importedFiles: ReadonlySet<string>,
  rc: PyRawCall,
): { readonly dstFile: string; readonly dstFnName: string } | null {
  if (rc.recv === "") {
    const impHit = binds.syms.get(rc.target);
    if (impHit) {
      const fin = ctx.followSym(impHit.file, impHit.name);
      return { dstFile: fin.file, dstFnName: fin.name };
    }
    return ctx.fnLookup.has(`${src}\0${rc.target}`) || ctx.typeLookup.has(`${src}\0${rc.target}`)
      ? { dstFile: src, dstFnName: rc.target }
      : null;
  }
  if (rc.recv.startsWith("self:")) {
    const hit = resolvePyClassMethod(ctx, src, rc.recv.slice(5), rc.target);
    return hit ? { dstFile: hit.file, dstFnName: hit.fn } : null;
  }
  if (rc.recv.startsWith("super:")) {
    const t = ctx.typeLookup.get(`${src}\0${rc.recv.slice(6)}`);
    for (const rawBase of t?.bases ?? []) {
      const tail = (rawBase.split("[")[0] ?? "").split(".").pop()?.trim() ?? "";
      const baseRef = tail ? resolvePyClassRef(ctx, src, binds, tail) : null;
      const hit = baseRef ? resolvePyClassMethod(ctx, baseRef.file, baseRef.name, rc.target) : null;
      if (hit) return { dstFile: hit.file, dstFnName: hit.fn };
    }
    return null;
  }
  if (rc.recv.startsWith("type:")) {
    const clsRef = resolvePyClassRef(ctx, src, binds, rc.recv.slice(5));
    const hit = clsRef ? resolvePyClassMethod(ctx, clsRef.file, clsRef.name, rc.target) : null;
    return hit ? { dstFile: hit.file, dstFnName: hit.fn } : null;
  }
  if (rc.recv === "attr") {
    const cands = ctx.prodMethodsByName.get(rc.target);
    if (!cands || cands.length === 0) return null;
    const impCands = cands.filter((c) => importedFiles.has(c.file));
    const pick = impCands.length === 1 ? impCands[0]! : cands.length === 1 ? cands[0]! : null;
    return pick ? { dstFile: pick.file, dstFnName: `${pick.owner}.${rc.target}` } : null;
  }
  const mf = binds.mods.get(rc.recv);
  if (!mf) return null;
  const fin = ctx.followSym(mf, rc.target);
  return { dstFile: fin.file, dstFnName: fin.name };
}

export function buildPythonDataflow(
  files: Record<string, FileInfo>,
  rawCallsByFile: ReadonlyMap<string, readonly PyRawCall[]>,
  rawStateRefsByFile: ReadonlyMap<string, readonly PyRawStateRef[]>,
  rawStateCandidatesByFile: ReadonlyMap<string, readonly StateNode[]>,
  fileToMod: ReadonlyMap<string, string>,
  resolveMod: (srcF: string, modKey: string) => string | null,
): { readonly callEdges: CallEdge[]; readonly states: StateNode[] } {
  const hasRootInit = Object.hasOwn(files, "__init__.py");
  const fnLookup = new Map<string, FunctionFact>();
  const typeLookup = new Map<string, { readonly name: string; readonly bases: readonly string[] }>();
  const prodTypesByName = new Map<string, { readonly file: string; readonly name: string }[]>();
  const prodMethodsByName = new Map<string, { readonly file: string; readonly owner: string }[]>();
  const bindingsByFile = new Map<string, PyImportBindings>();
  const stateMap = new Map<string, StateEntry>();
  const candidateMap = new Map<string, StateEntry>();

  for (const rel of Object.keys(files).sort(cmpStr)) {
    const info = files[rel]!;
    const isTest = isTestFilePath(rel);
    bindingsByFile.set(rel, buildPyImportBindings(rel, info, fileToMod, hasRootInit, resolveMod));
    for (const fn of info.functions) {
      const key = fn.owner ? `${rel}\0${fn.owner}.${fn.name}` : `${rel}\0${fn.name}`;
      if (!fnLookup.has(key)) fnLookup.set(key, fn);
      if (!isTest && fn.owner && !fn.name.startsWith("_")) {
        const mb = prodMethodsByName.get(fn.name) ?? [];
        if (!mb.some((m) => m.file === rel && m.owner === fn.owner)) mb.push({ file: rel, owner: fn.owner });
        prodMethodsByName.set(fn.name, mb);
      }
    }
    for (const t of info.types) {
      const tkey = `${rel}\0${t.name}`;
      if (!typeLookup.has(tkey)) typeLookup.set(tkey, t);
      if (!isTest) {
        const tb = prodTypesByName.get(t.name) ?? [];
        if (!tb.some((x) => x.file === rel)) tb.push({ file: rel, name: t.name });
        prodTypesByName.set(t.name, tb);
      }
    }
    if (isTest) continue;
    for (const st of info.localStates) stateMap.set(`${rel}\0${st.name}`, initStateEntry(st));
    for (const cand of rawStateCandidatesByFile.get(rel) ?? []) {
      const k = `${rel}\0${cand.name}`;
      if (!stateMap.has(k)) candidateMap.set(k, initStateEntry(cand));
    }
  }

  const followSym = (file: string, name: string, depth = 0): { readonly file: string; readonly name: string } => {
    const k = `${file}\0${name}`;
    if (depth > 3 || fnLookup.has(k) || typeLookup.has(k) || stateMap.has(k) || candidateMap.has(k)) return { file, name };
    const next = bindingsByFile.get(file)?.syms.get(name);
    return next ? followSym(next.file, next.name, depth + 1) : { file, name };
  };

  const callCtx: PyCallContext = { fnLookup, typeLookup, prodTypesByName, prodMethodsByName, bindingsByFile, followSym };
  const callEdges: CallEdge[] = [];
  const seenCalls = new Set<string>();

  for (const src of Object.keys(files).sort(cmpStr)) {
    const binds = bindingsByFile.get(src)!;
    const importedFiles = new Set<string>([
      ...binds.mods.values(),
      ...[...binds.syms.values()].map((s) => followSym(s.file, s.name).file),
    ]);
    for (const rc of rawCallsByFile.get(src) ?? []) {
      const resolved = resolvePyCallTarget(callCtx, src, binds, importedFiles, rc);
      if (!resolved) continue;
      const { dstFile, dstFnName } = resolved;
      const targetFn = fnLookup.get(`${dstFile}\0${dstFnName}`);
      const targetType = targetFn ? undefined : typeLookup.get(`${dstFile}\0${dstFnName}`);
      if (!targetFn && !targetType) continue;
      const ck = `${src}\0${rc.fromFn}\0${dstFile}\0${dstFnName}\0${rc.line}`;
      if (seenCalls.has(ck)) continue;
      seenCalls.add(ck);
      const initFn = targetType ? fnLookup.get(`${dstFile}\0${dstFnName}.__init__`) : undefined;
      const resolvedFn = targetFn ?? initFn;
      callEdges.push({
        fromFile: src, fromFn: rc.fromFn, toFile: dstFile, toFn: dstFnName, line: rc.line,
        inLoop: rc.inLoop, isAsync: rc.isAsync,
        argTypes: resolvedFn ? resolvedFn.paramTypes.slice(0, 6) : [],
        returnType: targetFn ? targetFn.returnType : (targetType?.name ?? "unknown"),
        effects: resolvedFn ? resolvedFn.effects : [],
      });
    }

    if (isTestFilePath(src)) continue;
    for (const ref of rawStateRefsByFile.get(src) ?? []) {
      let target: { readonly file: string; readonly name: string } | null = null;
      if (ref.recv === "") {
        const impHit = binds.syms.get(ref.name);
        if (impHit) target = followSym(impHit.file, impHit.name);
      } else {
        const mf = binds.mods.get(ref.recv);
        if (mf) {
          target = followSym(mf, ref.name);
        } else if (ref.mode === "write") {
          const symHit = binds.syms.get(ref.recv);
          if (symHit) target = followSym(symHit.file, symHit.name);
        }
      }
      if (!target) continue;
      const tkey = `${target.file}\0${target.name}`;
      const entry = stateMap.get(tkey) ?? candidateMap.get(tkey);
      if (!entry) continue;
      const ak = `${ref.mode[0]}:${src}:${ref.fn}:${ref.line}`;
      if (entry.seen.has(ak)) continue;
      entry.seen.add(ak);
      const acc: StateAccess = { file: src, fn: ref.fn, line: ref.line, mode: ref.mode };
      if (ref.mode === "write") entry.writers.push(acc);
      else entry.readers.push(acc);
    }
  }

  for (const [k, entry] of candidateMap) {
    if (entry.writers.length === 0) continue;
    stateMap.set(k, entry);
    const ownerInfo = files[entry.base.file];
    if (ownerInfo && !ownerInfo.localStates.some((s) => s.id === entry.base.id)) {
      (ownerInfo.localStates as StateNode[]).push(entry.base);
    }
  }

  const states: StateNode[] = [...stateMap.values()]
    .map((e) => ({ ...e.base, readers: e.readers, writers: e.writers }))
    .sort((a, b) => cmpStr(a.id, b.id));
  callEdges.sort((a, b) => cmpStr(a.fromFile, b.fromFile) || a.line - b.line || cmpStr(a.toFile, b.toFile) || cmpStr(a.toFn, b.toFn));
  return { callEdges, states };
}
