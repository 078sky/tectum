/** Receiver-aware C++20/ObjC++/Metal call-graph resolution, argument-type propagation, and bounded transitive I/O effects. */

import path from "node:path";

import type { CallEdge, EffectTag, FileInfo } from "../../../core/ir.ts";
import type { CppRawCall } from "./body-analysis.ts";
import { isExternalCppType, isHeaderExt, isImplExt, unwrapCppTypeName } from "./dialect.ts";
import type { CppParsedFile } from "./parser-types.ts";

const GENERIC_NESTED_OWNERS = new Set(["Impl", "Detail", "Internal", "Private", "State"]);
const SMART_PTR_METHODS = new Set([
  "get", "reset", "release", "swap", "use_count", "unique", "owner_before",
  "has_value", "value", "value_or", "emplace", "and_then", "transform", "or_else",
]);
const EXTERNAL_SCOPES = new Set([
  "std", "simd", "posix", "boost", "fmt", "absl", "llvm", "eigen", "torch", "mlx", "cv", "NS", "MTL", "CF", "CG",
]);
const GENERIC_METHOD_NAMES = new Set([
  "size", "empty", "data", "clear", "reset", "begin", "end", "cbegin", "cend", "rbegin", "rend",
  "front", "back", "push_back", "emplace_back", "pop_back", "push_front", "pop_front", "push", "pop", "top",
  "reserve", "resize", "shrink_to_fit", "capacity", "max_size", "at", "find", "contains", "count",
  "insert", "insert_or_assign", "emplace", "try_emplace", "erase", "swap", "assign",
  "get", "release", "value", "value_or", "has_value", "load", "store", "exchange",
  "compare_exchange_weak", "compare_exchange_strong", "fetch_add", "fetch_sub", "fetch_or", "fetch_and",
  "lock", "unlock", "try_lock", "c_str", "substr", "append", "compare", "starts_with", "ends_with",
  "find_first_of", "find_last_of", "subspan", "first", "last", "size_bytes",
  "open", "close", "is_open", "read", "write", "flush", "eof", "fail", "good", "bad", "str",
  "seekg", "seekp", "tellg", "tellp", "wait", "notify_one", "notify_all", "join", "detach", "joinable",
  "valid", "ok", "status", "create", "init", "initialize", "stats", "next", "check", "expect",
]);

interface FnDef {
  readonly file: string;
  readonly name: string;
  readonly owner: string | null;
  readonly simpleName: string;
  readonly paramTypes: readonly string[];
  readonly returnType: string;
  readonly effects: readonly EffectTag[];
}

interface FieldTypeHint {
  readonly type: string;
  readonly isSmartWrapper: boolean;
}

interface CallResolverIndex {
  readonly freeFnsByFile: ReadonlyMap<string, ReadonlyMap<string, readonly FnDef[]>>;
  readonly methodsByFile: ReadonlyMap<string, ReadonlyMap<string, ReadonlyMap<string, FnDef>>>;
  readonly methodsByLeafInFile: ReadonlyMap<string, ReadonlyMap<string, readonly FnDef[]>>;
  readonly publicDeclNamesByFile: ReadonlyMap<string, ReadonlySet<string>>;
  readonly basesByOwner: ReadonlyMap<string, ReadonlySet<string>>;
  readonly fieldTypesByOwner: ReadonlyMap<string, ReadonlyMap<string, FieldTypeHint>>;
}

function buildHeaderToImplMap(
  parsedByRel: ReadonlyMap<string, CppParsedFile>,
  directDeps: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const stemOf = (p: string): string => path.posix.basename(p, path.posix.extname(p));
  for (const [implRel, implParsed] of parsedByRel) {
    if (!isImplExt(implRel)) continue;
    const implStem = stemOf(implRel);
    const implDefs = new Set(implParsed.definedSymbols);
    const hdrClosure = new Set<string>();
    const q: string[] = [];
    for (const dep of directDeps.get(implRel) ?? []) {
      if (isHeaderExt(dep) && !hdrClosure.has(dep)) {
        hdrClosure.add(dep);
        q.push(dep);
      }
    }
    for (let head = 0; head < q.length; head += 1) {
      for (const nxt of directDeps.get(q[head]!) ?? []) {
        if (isHeaderExt(nxt) && !hdrClosure.has(nxt)) {
          hdrClosure.add(nxt);
          q.push(nxt);
        }
      }
    }
    for (const dep of hdrClosure) {
      const hdrParsed = parsedByRel.get(dep);
      if (!hdrParsed) continue;
      const stemMatch = stemOf(dep) === implStem;
      const symMatch = hdrParsed.declaredSymbols.some((s) => implDefs.has(s));
      if (stemMatch || symMatch) {
        const s = out.get(dep) ?? new Set<string>();
        s.add(implRel);
        out.set(dep, s);
      }
    }
  }
  return out;
}

function collectTransitiveReachable(
  start: string,
  directDeps: ReadonlyMap<string, ReadonlySet<string>>,
  headerToImpls: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const visited = new Set<string>([start]);
  const q = [start];
  for (let head = 0; head < q.length; head += 1) {
    const cur = q[head]!;
    for (const impl of headerToImpls.get(cur) ?? []) {
      if (!visited.has(impl)) { visited.add(impl); q.push(impl); }
    }
    for (const nxt of directDeps.get(cur) ?? []) {
      if (!visited.has(nxt)) { visited.add(nxt); q.push(nxt); }
      for (const impl of headerToImpls.get(nxt) ?? []) {
        if (!visited.has(impl)) { visited.add(impl); q.push(impl); }
      }
    }
  }
  return visited;
}

function ownerLookupKeys(owner: string, enclosingOwner: string | null): string[] {
  const out: string[] = [];
  const push = (k: string): void => { if (k && !out.includes(k)) out.push(k); };
  const parts = owner.split("::").filter(Boolean);
  const last = parts[parts.length - 1] ?? "";
  if (parts.length === 1 && GENERIC_NESTED_OWNERS.has(last) && enclosingOwner) {
    const encParts = enclosingOwner.split("::").filter(Boolean);
    const encBase = GENERIC_NESTED_OWNERS.has(encParts[encParts.length - 1] ?? "") ? encParts.slice(0, -1) : encParts;
    if (encBase.length > 0) {
      push(`${encBase.join("::")}::${last}`);
      push(`${encBase[encBase.length - 1]!}::${last}`);
    }
  }
  push(owner);
  if (parts.length >= 2) push(`${parts[parts.length - 2]!}::${last}`);
  if (last && !GENERIC_NESTED_OWNERS.has(last)) push(last);
  return out;
}

function indexOwnerKeysForDef(owner: string): string[] {
  const out = new Set<string>([owner]);
  const parts = owner.split("::").filter(Boolean);
  const last = parts[parts.length - 1] ?? "";
  if (parts.length >= 2) out.add(`${parts[parts.length - 2]!}::${last}`);
  if (last && !GENERIC_NESTED_OWNERS.has(last)) out.add(last);
  return [...out];
}

function buildCallResolverIndex(
  relList: readonly string[],
  files: Readonly<Record<string, FileInfo>>,
  parsedByRel: ReadonlyMap<string, CppParsedFile>,
): CallResolverIndex {
  const freeFnsByFile = new Map<string, Map<string, FnDef[]>>();
  const methodsByFile = new Map<string, Map<string, Map<string, FnDef>>>();
  const methodsByLeafInFile = new Map<string, Map<string, FnDef[]>>();
  const publicDeclNamesByFile = new Map<string, Set<string>>();
  const basesByOwner = new Map<string, Set<string>>();
  const fieldTypesByOwner = new Map<string, Map<string, FieldTypeHint>>();

  for (const rel of relList) {
    const info = files[rel]!;
    const fnQualNames = parsedByRel.get(rel)?.fnQualNames;
    const freeMap = new Map<string, FnDef[]>();
    const ownerMap = new Map<string, Map<string, FnDef>>();
    const leafMap = new Map<string, FnDef[]>();
    const pubNames = new Set<string>();

    for (const d of info.publicDecls) pubNames.add(d.name);
    publicDeclNamesByFile.set(rel, pubNames);

    for (const t of info.types) {
      if (t.bases.length > 0) {
        for (const ok of indexOwnerKeysForDef(t.name)) {
          const bset = basesByOwner.get(ok) ?? basesByOwner.set(ok, new Set()).get(ok)!;
          for (const rawBase of t.bases) {
            const clean = rawBase.replace(/<.*$/, "").trim().replace(/^::/, "");
            if (!clean) continue;
            bset.add(clean);
            const simple = clean.split("::").pop();
            if (simple && !GENERIC_NESTED_OWNERS.has(simple)) bset.add(simple);
          }
        }
      }
    }

    for (const p of info.typeStoredProps) {
      if (!p.ownerType || p.inLocalType || p.fileScope) continue;
      const unw = unwrapCppTypeName(p.type);
      if (!unw.type) continue;
      for (const ok of indexOwnerKeysForDef(p.ownerType)) {
        const fmap = fieldTypesByOwner.get(ok) ?? fieldTypesByOwner.set(ok, new Map()).get(ok)!;
        if (!fmap.has(p.name)) fmap.set(p.name, unw);
      }
    }

    for (const fn of info.functions) {
      const full = fn.owner ? `${fn.owner}.${fn.name}` : (fnQualNames?.[`${fn.name}@${fn.line}`] ?? fn.name);
      const def: FnDef = {
        file: rel,
        name: full,
        owner: fn.owner,
        simpleName: fn.name,
        paramTypes: fn.paramTypes,
        returnType: fn.returnType,
        effects: fn.effects,
      };
      if (!fn.owner) {
        const arr = freeMap.get(fn.name) ?? freeMap.set(fn.name, []).get(fn.name)!;
        arr.push(def);
      } else {
        for (const ok of indexOwnerKeysForDef(fn.owner)) {
          const m = ownerMap.get(ok) ?? ownerMap.set(ok, new Map()).get(ok)!;
          if (!m.has(fn.name)) m.set(fn.name, def);
        }
        const larr = leafMap.get(fn.name) ?? leafMap.set(fn.name, []).get(fn.name)!;
        larr.push(def);
      }
    }

    freeFnsByFile.set(rel, freeMap);
    methodsByFile.set(rel, ownerMap);
    methodsByLeafInFile.set(rel, leafMap);
  }

  return { freeFnsByFile, methodsByFile, methodsByLeafInFile, publicDeclNamesByFile, basesByOwner, fieldTypesByOwner };
}

function walkOwnerHierarchy<T>(
  idx: CallResolverIndex,
  typeName: string,
  enclosingOwner: string | null,
  maxNodes: number,
  probe: (candKey: string) => T | null,
): T | null {
  const queue = ownerLookupKeys(typeName, enclosingOwner);
  const visited = new Set<string>(queue);
  for (let head = 0; head < queue.length && visited.size <= maxNodes; head += 1) {
    const candKey = queue[head]!;
    const hit = probe(candKey);
    if (hit !== null) return hit;
    for (const base of idx.basesByOwner.get(candKey) ?? []) {
      for (const bk of ownerLookupKeys(base, null)) {
        if (!visited.has(bk)) { visited.add(bk); queue.push(bk); }
      }
    }
  }
  return null;
}

function lookupMethodOnType(
  idx: CallResolverIndex,
  typeName: string,
  methodName: string,
  enclosingOwner: string | null,
  reachable: ReadonlySet<string>,
): FnDef | null {
  return walkOwnerHierarchy(idx, typeName, enclosingOwner, 32, (candKey) => {
    for (const candFile of reachable) {
      const hit = idx.methodsByFile.get(candFile)?.get(candKey)?.get(methodName);
      if (hit) return hit;
    }
    return null;
  });
}

function lookupFieldType(
  idx: CallResolverIndex,
  ownerType: string,
  fieldName: string,
  enclosingOwner: string | null,
): FieldTypeHint | null {
  return walkOwnerHierarchy(idx, ownerType, enclosingOwner, 16, (candKey) => idx.fieldTypesByOwner.get(candKey)?.get(fieldName) ?? null);
}

function lookupFreeFn(
  idx: CallResolverIndex,
  fnName: string,
  reachable: ReadonlySet<string>,
  scopeHint?: string,
): FnDef | null {
  let fallback: FnDef | null = null;
  for (const candFile of reachable) {
    const defs = idx.freeFnsByFile.get(candFile)?.get(fnName);
    if (!defs || defs.length === 0) continue;
    if (!scopeHint) return defs[0]!;
    const suffix = `${scopeHint}::${fnName}`;
    const direct = defs.find((d) => d.name === suffix || d.name.endsWith(`::${suffix}`));
    if (direct) return direct;
    const pubNames = idx.publicDeclNamesByFile.get(candFile);
    if (pubNames && [...pubNames].some((pn) => pn === suffix || pn.endsWith(`::${suffix}`))) {
      return defs[0]!;
    }
    if (!fallback) fallback = defs[0]!;
  }
  return fallback;
}

function resolveAutoReturnType(
  idx: CallResolverIndex,
  calleeChain: string,
  enclosingOwner: string | null,
  reachable: ReadonlySet<string>,
): FieldTypeHint | null {
  const sep = calleeChain.lastIndexOf("::");
  let def: FnDef | null = null;
  if (sep !== -1) {
    const scope = calleeChain.slice(0, sep);
    const leaf = calleeChain.slice(sep + 2);
    if (EXTERNAL_SCOPES.has(scope.split("::")[0] ?? "")) return null;
    def = lookupMethodOnType(idx, scope, leaf, enclosingOwner, reachable) ?? lookupFreeFn(idx, leaf, reachable, scope);
  } else {
    def = (enclosingOwner ? lookupMethodOnType(idx, enclosingOwner, calleeChain, enclosingOwner, reachable) : null)
      ?? lookupFreeFn(idx, calleeChain, reachable);
  }
  if (!def?.returnType || def.returnType === "void" || def.returnType === "auto") return null;
  const unw = unwrapCppTypeName(def.returnType);
  return unw.type ? unw : null;
}

function resolveSingleRawCall(
  idx: CallResolverIndex,
  rel: string,
  rc: CppRawCall,
  reachable: ReadonlySet<string>,
  directAndSelf: ReadonlySet<string>,
): FnDef | null {
  const enclosingOwner = rc.fromOwner ?? null;
  if (rc.callKind === "scoped") {
    if (!rc.receiver || rc.callee.startsWith("::")) return null;
    const firstScope = rc.receiver.split("::")[0] ?? "";
    if (EXTERNAL_SCOPES.has(firstScope)) return null;
    const methodHit = lookupMethodOnType(idx, rc.receiver, rc.leaf, enclosingOwner, reachable);
    if (methodHit) return methodHit;
    return lookupFreeFn(idx, rc.leaf, reachable, rc.receiver);
  }

  if (rc.callKind === "free") {
    if (enclosingOwner) {
      const sib = lookupMethodOnType(idx, enclosingOwner, rc.leaf, enclosingOwner, reachable);
      if (sib) return sib;
    }
    return lookupFreeFn(idx, rc.leaf, reachable);
  }

  if (rc.callKind === "objc") {
    if (rc.receiver && rc.receiver !== "<expr>") {
      const tName = rc.receiverType ?? rc.receiver;
      if (!isExternalCppType(tName)) {
        const hit = lookupMethodOnType(idx, tName, rc.leaf, enclosingOwner, reachable);
        if (hit) return hit;
      }
    }
    return null;
  }

  // `callKind === "member"`: resolve receiver type first, never guess generic/STL method names.
  if (rc.receiver === "this" || rc.receiver === "self") {
    return enclosingOwner ? lookupMethodOnType(idx, enclosingOwner, rc.leaf, enclosingOwner, reachable) : null;
  }

  let typeHint: FieldTypeHint | null = null;
  if (rc.receiverType) {
    typeHint = rc.receiverType.startsWith("@ret:")
      ? resolveAutoReturnType(idx, rc.receiverType.slice(5), enclosingOwner, reachable)
      : { type: rc.receiverType, isSmartWrapper: Boolean(rc.receiverIsSmartWrapper) };
  } else if (rc.parentReceiver && rc.receiver) {
    let parentType: string | null = null;
    if (rc.parentReceiver === "this" || rc.parentReceiver === "self") {
      parentType = enclosingOwner;
    } else if (rc.parentReceiverType) {
      const resolvedParent = rc.parentReceiverType.startsWith("@ret:")
        ? resolveAutoReturnType(idx, rc.parentReceiverType.slice(5), enclosingOwner, reachable)?.type ?? null
        : rc.parentReceiverType;
      parentType = resolvedParent;
    } else if (enclosingOwner) {
      parentType = lookupFieldType(idx, enclosingOwner, rc.parentReceiver, enclosingOwner)?.type ?? null;
    }
    if (parentType && !isExternalCppType(parentType)) {
      const fieldHint = lookupFieldType(idx, parentType, rc.receiver, parentType);
      if (fieldHint) {
        const scopedType =
          GENERIC_NESTED_OWNERS.has(fieldHint.type)
            ? `${parentType}::${fieldHint.type}`
            : fieldHint.type;
        typeHint = { type: scopedType, isSmartWrapper: fieldHint.isSmartWrapper };
      }
    }
  } else if (rc.receiver && enclosingOwner) {
    typeHint = lookupFieldType(idx, enclosingOwner, rc.receiver, enclosingOwner);
  }

  if (typeHint) {
    if (typeHint.isSmartWrapper && rc.accessOp === "." && SMART_PTR_METHODS.has(rc.leaf)) return null;
    if (isExternalCppType(typeHint.type)) return null;
    return lookupMethodOnType(idx, typeHint.type, rc.leaf, enclosingOwner, reachable);
  }

  if (GENERIC_METHOD_NAMES.has(rc.leaf)) return null;
  const uniq = new Map<string, FnDef>();
  for (const candFile of reachable) {
    for (const def of idx.methodsByLeafInFile.get(candFile)?.get(rc.leaf) ?? []) {
      const k = `${def.file}\0${def.name}`;
      if (!uniq.has(k)) uniq.set(k, def);
    }
  }
  if (uniq.size === 1) return [...uniq.values()][0]!;
  const localHits = [...uniq.values()].filter((d) => d.file === rel || directAndSelf.has(d.file));
  if (localHits.length === 1) return localHits[0]!;
  return null;
}

function propagateTransitiveCallEffects(
  files: Readonly<Record<string, FileInfo>>,
  parsedByRel: ReadonlyMap<string, CppParsedFile>,
  callEdges: CallEdge[],
): void {
  const effByFn = new Map<string, Set<EffectTag>>();
  for (const [rel, info] of Object.entries(files)) {
    const fnQualNames = parsedByRel.get(rel)?.fnQualNames;
    for (const fn of info.functions) {
      if (fn.effects.length === 0) continue;
      const full = fn.owner ? `${fn.owner}.${fn.name}` : (fnQualNames?.[`${fn.name}@${fn.line}`] ?? fn.name);
      const set = new Set<EffectTag>();
      for (const e of fn.effects) if (e !== "state_write") set.add(e);
      if (set.size > 0) effByFn.set(`${rel}\0${full}`, set);
    }
  }
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const ce of callEdges) {
      const toEffs = effByFn.get(`${ce.toFile}\0${ce.toFn}`);
      if (!toEffs || toEffs.size === 0) continue;
      const fromKey = `${ce.fromFile}\0${ce.fromFn}`;
      let fromEffs = effByFn.get(fromKey);
      for (const e of toEffs) {
        if (!fromEffs) { fromEffs = new Set(); effByFn.set(fromKey, fromEffs); }
        if (!fromEffs.has(e)) { fromEffs.add(e); changed = true; }
      }
    }
    if (!changed) break;
  }
  for (let i = 0; i < callEdges.length; i++) {
    const ce = callEdges[i]!;
    const toEffs = effByFn.get(`${ce.toFile}\0${ce.toFn}`);
    if (!toEffs || toEffs.size === 0) continue;
    const merged = [...new Set([...ce.effects, ...toEffs])].sort();
    if (merged.length !== ce.effects.length) {
      callEdges[i] = { ...ce, effects: merged };
    }
  }
}

export function resolveCppCalls(
  relList: readonly string[],
  files: Readonly<Record<string, FileInfo>>,
  parsedByRel: ReadonlyMap<string, CppParsedFile>,
  directDeps: ReadonlyMap<string, ReadonlySet<string>>,
  addSymUse: (targetFile: string, sym: string, callerFile: string) => void,
  callEdges: CallEdge[],
): Map<string, Set<string>> {
  const headerToImpls = buildHeaderToImplMap(parsedByRel, directDeps);
  const idx = buildCallResolverIndex(relList, files, parsedByRel);
  const reachableByFile = new Map<string, Set<string>>();

  for (const rel of relList) {
    const reachable = collectTransitiveReachable(rel, directDeps, headerToImpls);
    reachableByFile.set(rel, reachable);
    const directAndSelf = new Set<string>([rel]);
    for (const impl of headerToImpls.get(rel) ?? []) directAndSelf.add(impl);
    for (const d of directDeps.get(rel) ?? []) {
      directAndSelf.add(d);
      for (const impl of headerToImpls.get(d) ?? []) directAndSelf.add(impl);
    }
    const parsed = parsedByRel.get(rel)!;
    const seenCall = new Set<string>();
    for (const rc of parsed.rawCalls) {
      const target = resolveSingleRawCall(idx, rel, rc, reachable, directAndSelf);
      if (!target || (target.file === rel && target.name === rc.fromFn)) continue;
      const cKey = `${rel}:${rc.fromFn}:${target.file}:${target.name}:${rc.line}`;
      if (seenCall.has(cKey)) continue;
      seenCall.add(cKey);
      if (target.file !== rel) addSymUse(target.file, target.name, rel);
      const argTypes = rc.argCount > 0 && target.paramTypes.length > 0
        ? target.paramTypes.slice(0, Math.min(6, rc.argCount))
        : [];
      callEdges.push({
        fromFile: rel,
        fromFn: rc.fromFn,
        toFile: target.file,
        toFn: target.name,
        line: rc.line,
        inLoop: rc.inLoop,
        isAsync: rc.isAsync,
        argTypes,
        returnType: target.returnType,
        effects: [...new Set([...rc.effects, ...target.effects])].sort(),
      });
    }
  }

  propagateTransitiveCallEffects(files, parsedByRel, callEdges);
  return reachableByFile;
}
