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
  const typeLookup = new Map<string, { readonly name: string }>();
  const bindingsByFile = new Map<string, PyImportBindings>();
  const stateMap = new Map<string, StateEntry>();
  const candidateMap = new Map<string, StateEntry>();

  for (const rel of Object.keys(files).sort(cmpStr)) {
    const info = files[rel]!;
    bindingsByFile.set(rel, buildPyImportBindings(rel, info, fileToMod, hasRootInit, resolveMod));
    for (const fn of info.functions) {
      const key = fn.owner ? `${rel}\0${fn.owner}.${fn.name}` : `${rel}\0${fn.name}`;
      if (!fnLookup.has(key)) fnLookup.set(key, fn);
    }
    for (const t of info.types) {
      const tkey = `${rel}\0${t.name}`;
      if (!typeLookup.has(tkey)) typeLookup.set(tkey, t);
    }
    if (isTestFilePath(rel)) continue;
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

  const callEdges: CallEdge[] = [];
  const seenCalls = new Set<string>();

  for (const src of Object.keys(files).sort(cmpStr)) {
    const binds = bindingsByFile.get(src)!;
    for (const rc of rawCallsByFile.get(src) ?? []) {
      let dstFile: string | null = null;
      let dstFnName = rc.target;
      if (rc.recv === "") {
        const impHit = binds.syms.get(rc.target);
        if (impHit) {
          const fin = followSym(impHit.file, impHit.name);
          dstFile = fin.file;
          dstFnName = fin.name;
        } else if (fnLookup.has(`${src}\0${rc.target}`) || typeLookup.has(`${src}\0${rc.target}`)) {
          dstFile = src;
        }
      } else if (rc.recv.startsWith("self:")) {
        const cls = rc.recv.slice(5);
        if (fnLookup.has(`${src}\0${cls}.${rc.target}`)) {
          dstFile = src;
          dstFnName = `${cls}.${rc.target}`;
        }
      } else {
        const mf = binds.mods.get(rc.recv);
        if (mf) {
          const fin = followSym(mf, rc.target);
          dstFile = fin.file;
          dstFnName = fin.name;
        }
      }
      if (!dstFile) continue;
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
