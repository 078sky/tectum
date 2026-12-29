// @capability: core.dedup
/** Structural deduplication: multiset shingle function clones, syntax-independent type duplicates, and duplicate constants. */

import { canonicalFieldType, isTestFilePath, splitIdentifierWords } from "./glob.ts";
import { cmpStr } from "./graph.ts";
import type { FileInfo, TypeFact } from "./ir.ts";

export interface ShingleCloneMatch {
  readonly jaccard: number;
  readonly sharedShingles: number;
  readonly fileA: string;
  readonly lineA: number;
  readonly nameA: string;
  readonly locA: number;
  readonly fileB: string;
  readonly lineB: number;
  readonly nameB: string;
  readonly locB: number;
}

export interface StructuralTypeDuplicate {
  readonly similarity: number;
  readonly matchKind: "fields" | "methods";
  readonly sharedFields: readonly string[];
  readonly fileA: string;
  readonly lineA: number;
  readonly typeA: string;
  readonly layerA: string;
  readonly capsA: readonly string[];
  readonly fieldsA: number;
  readonly fileB: string;
  readonly lineB: number;
  readonly typeB: string;
  readonly layerB: string;
  readonly capsB: readonly string[];
  readonly fieldsB: number;
}

export interface DuplicateConstantMatch {
  readonly name: string;
  readonly canonName: string;
  readonly canonFile: string;
  readonly canonLine: number;
  readonly canonValue: string;
  readonly dupFile: string;
  readonly dupLine: number;
  readonly dupValue: string;
  readonly valueDrift: boolean;
  readonly renamedValueDup: boolean;
}

interface FuncBag {
  readonly rel: string;
  readonly line: number;
  readonly endLine: number;
  readonly name: string;
  readonly loc: number;
  readonly bloc: number;
  readonly bstmts: number;
  readonly bag: Map<string, number>;
  readonly total: number;
  readonly exactKey: string;
}

function collectCloneCandidates(funcs: readonly FuncBag[]): [number, number][] {
  const inv = new Map<string, number[]>();
  const byExact = new Map<string, number[]>();
  for (let idx = 0; idx < funcs.length; idx++) {
    const f = funcs[idx]!;
    const ex = byExact.get(f.exactKey);
    if (ex) ex.push(idx);
    else byExact.set(f.exactKey, [idx]);
    for (const h of f.bag.keys()) {
      const arr = inv.get(h);
      if (arr) arr.push(idx);
      else inv.set(h, [idx]);
    }
  }
  const candKeys = new Set<string>();
  const candPairs: [number, number][] = [];
  const addPair = (a: number, b: number): void => {
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const k = `${lo}:${hi}`;
    if (!candKeys.has(k)) {
      candKeys.add(k);
      candPairs.push([lo, hi]);
    }
  };
  for (const idxs of byExact.values()) {
    if (idxs.length < 2) continue;
    // Choose the strongest candidate (highest loc/bstmts/bloc) as anchor so smaller bodies cannot poison exact-clone buckets.
    let anchorPos = 0;
    for (let j = 1; j < idxs.length; j++) {
      const cur = funcs[idxs[j]!]!;
      const best = funcs[idxs[anchorPos]!]!;
      if (cur.loc > best.loc || (cur.loc === best.loc && (cur.bstmts > best.bstmts || (cur.bstmts === best.bstmts && cur.bloc > best.bloc)))) {
        anchorPos = j;
      }
    }
    const anchor = idxs[anchorPos]!;
    for (let j = 0; j < idxs.length; j++) {
      if (j !== anchorPos) addPair(anchor, idxs[j]!);
    }
  }
  for (const idxs of inv.values()) {
    if (idxs.length >= 2 && idxs.length <= 32) {
      for (let i = 0; i < idxs.length; i++) {
        for (let j = i + 1; j < idxs.length; j++) addPair(idxs[i]!, idxs[j]!);
      }
    }
  }
  return candPairs.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

export function detectShingleClones(
  files: Readonly<Record<string, FileInfo>>,
  opts: { readonly minLoc?: number; readonly minShingles?: number; readonly minJaccard?: number } = {},
): ShingleCloneMatch[] {
  const minLoc = opts.minLoc ?? 15;
  const minShingles = opts.minShingles ?? 25;
  const minJaccard = opts.minJaccard ?? 0.45;
  const smallMinBloc = Math.min(8, minLoc);
  const smallMinShingles = Math.min(25, minShingles);

  const funcs: FuncBag[] = [];
  for (const rel of Object.keys(files).sort(cmpStr)) {
    if (isTestFilePath(rel)) continue;
    for (const fn of files[rel]!.functions) {
      const bloc = fn.bodyLoc ?? fn.loc;
      const bstmts = fn.bodyStmts ?? 4;
      const sh = fn.tokenShingles;
      if (bloc < smallMinBloc || bstmts < 3 || sh.length < smallMinShingles) continue;
      const bag = new Map<string, number>();
      for (const h of sh) bag.set(h, (bag.get(h) ?? 0) + 1);
      if (bag.size < smallMinShingles) continue;
      const exactKey = [...bag.entries()]
        .sort((a, b) => cmpStr(a[0], b[0]))
        .map(([h, c]) => `${h}:${c}`)
        .join("\0");
      funcs.push({
        rel, line: fn.line, endLine: fn.endLine, name: fn.name, loc: fn.loc, bloc,
        bstmts, bag, total: sh.length,
        exactKey,
      });
    }
  }

  const rawClones: { readonly sortNegJ: number; readonly match: ShingleCloneMatch }[] = [];
  for (const [ai, bi] of collectCloneCandidates(funcs)) {
    let f1 = funcs[ai]!;
    let f2 = funcs[bi]!;
    if (f1.rel === f2.rel && !(f1.endLine < f2.line || f2.endLine < f1.line)) continue;
    let kBag = 0;
    let kUniq = 0;
    for (const [h, c1] of f1.bag) {
      const c2 = f2.bag.get(h);
      if (c2 !== undefined) {
        kBag += Math.min(c1, c2);
        kUniq += 1;
      }
    }
    if (kUniq === 0) continue;
    const jacc = Math.min(kBag / (f1.total + f2.total - kBag), kUniq / (f1.bag.size + f2.bag.size - kUniq));
    const maxLoc = Math.max(f1.loc, f2.loc);
    const effJacc =
      f1.name === "render" && f2.name === "render"
        ? Math.max(0.85, minJaccard)
        : maxLoc < 25
          ? Math.max(0.8, minJaccard)
          : minJaccard;
    const isStd =
      maxLoc >= minLoc && Math.min(f1.bloc, f2.bloc) >= smallMinBloc &&
      Math.min(f1.bstmts, f2.bstmts) >= 3 && Math.min(f1.bag.size, f2.bag.size) >= minShingles &&
      kUniq >= smallMinShingles && jacc >= effJacc;
    const isSmallExact =
      Math.min(f1.bloc, f2.bloc) >= 12 && Math.min(f1.bstmts, f2.bstmts) >= 4 &&
      Math.min(f1.bag.size, f2.bag.size) >= Math.max(40, minShingles) && jacc >= Math.max(0.85, minJaccard);
    if (!isStd && !isSmallExact) continue;
    if (cmpStr(f1.rel, f2.rel) > 0 || (f1.rel === f2.rel && f1.line > f2.line)) [f1, f2] = [f2, f1];
    rawClones.push({
      sortNegJ: -jacc,
      match: {
        jaccard: Math.round(jacc * 100) / 100, sharedShingles: kBag,
        fileA: f1.rel, lineA: f1.line, nameA: f1.name, locA: f1.loc,
        fileB: f2.rel, lineB: f2.line, nameB: f2.name, locB: f2.loc,
      },
    });
  }
  rawClones.sort(
    (a, b) => a.sortNegJ - b.sortNegJ || cmpStr(a.match.fileA, b.match.fileA) || a.match.lineA - b.match.lineA ||
      cmpStr(a.match.fileB, b.match.fileB) || a.match.lineB - b.match.lineB,
  );
  const seenDups = new Set<string>();
  const clones: ShingleCloneMatch[] = [];
  for (const item of rawClones) {
    const dk = `${item.match.fileB}:${item.match.lineB}:${item.match.nameB}`;
    if (!seenDups.has(dk)) {
      seenDups.add(dk);
      clones.push(item.match);
    }
  }
  return clones.sort(
    (a, b) => b.jaccard - a.jaccard || b.sharedShingles - a.sharedShingles || cmpStr(a.fileA, b.fileA) ||
      a.lineA - b.lineA || cmpStr(a.fileB, b.fileB) || a.lineB - b.lineB,
  );
}

const TRIVIAL_BASES = new Set([
  "object", "Enum", "IntEnum", "StrEnum", "NamedTuple", "TypedDict",
  "BaseModel", "BaseSettings", "Structure", "Union", "BigEndianStructure", "LittleEndianStructure",
]);

const GENERIC_FIELD_NAMES = new Set([
  "id", "name", "title", "description", "type", "kind", "status", "state",
  "value", "label", "key", "data", "meta", "metadata", "enabled", "active",
  "created_at", "updated_at", "deleted_at", "timestamp",
  "left", "right", "op", "operator", "operand", "expr", "node", "body", "args", "target",
]);

interface TypeEntry {
  readonly file: string;
  readonly layer: string;
  readonly access: string;
  readonly kind: string;
  readonly type: string;
  readonly simpleName: string;
  readonly line: number;
  readonly bases: Set<string>;
  readonly fields: Map<string, string>;
  readonly literalTags: Map<string, string>;
  readonly optFields: Map<string, boolean>;
  readonly ownFields: Set<string>;
  readonly methods: Set<string>;
  readonly capabilities: readonly string[];
}

interface ProtoEntry {
  readonly name: string;
  readonly fields: Set<string>;
  readonly methods: Set<string>;
}

function normalizeBaseName(base: string): string {
  const noGen = base.replace(/[<[].*$/, "").trim();
  return noGen.slice(noGen.lastIndexOf(".") + 1);
}

function isInterfaceType(t: TypeFact, hasDataFields: boolean, hasMethods: boolean): boolean {
  if (t.kind === "protocol") return true;
  if (t.kind === "interface" && !hasDataFields && hasMethods) return true;
  return t.bases.some((b) => {
    const tail = normalizeBaseName(b);
    return tail === "Protocol" || tail === "ABC";
  });
}

function singleLiteralTag(rawTy: string): string | null {
  let s = rawTy.trim();
  if (!s || s.includes("|") || s.includes("&")) return null;
  for (const pfx of ["Literal[", "typing.Literal["]) {
    if (s.startsWith(pfx) && s.endsWith("]")) {
      const inner = s.slice(pfx.length, -1).trim();
      if (inner.includes(",")) return null;
      s = inner;
      break;
    }
  }
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === "'" || s[0] === '"')) return `str:${s.slice(1, -1)}`;
  if (s === "true" || s === "false" || s === "True" || s === "False") return `bool:${s.toLowerCase()}`;
  if (/^-?\d+$/.test(s)) return `num:${s}`;
  return null;
}

function isOptionalFieldType(rawTy: string, optFlag: boolean): boolean {
  if (optFlag) return true;
  const s = rawTy.trim();
  return s.startsWith("Optional[") || s.startsWith("typing.Optional[") ||
    s.includes("| None") || s.includes("None |") || s.includes("| undefined") || s.includes("undefined |");
}

function extractTypeEntries(files: Readonly<Record<string, FileInfo>>): {
  readonly protos: ProtoEntry[];
  readonly entries: TypeEntry[];
  readonly membersBySimpleName: ReadonlyMap<string, ReadonlySet<string>>;
} {
  const protos: ProtoEntry[] = [];
  const entries: TypeEntry[] = [];
  const membersBySimpleName = new Map<string, Set<string>>();

  for (const rel of Object.keys(files).sort(cmpStr)) {
    if (isTestFilePath(rel)) continue;
    const info = files[rel]!;
    const propsByOwner = new Map<string, Map<string, string>>();
    const tagsByOwner = new Map<string, Map<string, string>>();
    const optByOwner = new Map<string, Map<string, boolean>>();

    for (const p of info.typeStoredProps) {
      if (p.inLocalType || p.fileScope || !p.ownerType || p.ownerLine === null) continue;
      if (p.name.startsWith("__") && p.name.endsWith("__")) continue;
      const words = splitIdentifierWords(p.name).map((w) => w.toLowerCase());
      if (words.length === 0) continue;
      const wkey = words.join("_");
      const effTy = p.type === "<inferred>" && p.inferredNumeric ? p.inferredNumeric : p.type;
      const okey = `${p.ownerType}:${p.ownerLine}`;
      if (!propsByOwner.has(okey)) propsByOwner.set(okey, new Map());
      if (!tagsByOwner.has(okey)) tagsByOwner.set(okey, new Map());
      if (!optByOwner.has(okey)) optByOwner.set(okey, new Map());
      propsByOwner.get(okey)!.set(wkey, canonicalFieldType(effTy));
      optByOwner.get(okey)!.set(wkey, isOptionalFieldType(p.type, p.optional));
      const tag = singleLiteralTag(p.type);
      if (tag !== null) tagsByOwner.get(okey)!.set(wkey, tag);
    }

    const methodsByOwner = new Map<string, Set<string>>();
    for (const fn of info.functions) {
      if (!fn.owner) continue;
      const ms = methodsByOwner.get(fn.owner) ?? new Set<string>();
      ms.add(fn.name);
      methodsByOwner.set(fn.owner, ms);
    }

    const bySimpleProps = new Map<string, Map<string, string>>();
    const bySimpleTags = new Map<string, Map<string, string>>();
    const bySimpleOpt = new Map<string, Map<string, boolean>>();
    for (const t of info.types) {
      if (t.local) continue;
      const sn = t.simpleName || t.name.slice(t.name.lastIndexOf(".") + 1);
      const okey = `${t.name}:${t.line}`;
      const fp = propsByOwner.get(okey);
      if (fp && fp.size > 0 && !bySimpleProps.has(sn)) bySimpleProps.set(sn, fp);
      const ft = tagsByOwner.get(okey);
      if (ft && ft.size > 0 && !bySimpleTags.has(sn)) bySimpleTags.set(sn, ft);
      const fo = optByOwner.get(okey);
      if (fo && fo.size > 0 && !bySimpleOpt.has(sn)) bySimpleOpt.set(sn, fo);
    }

    const caps = [...new Set(info.capabilities.map((c) => c.id).filter(Boolean))].sort(cmpStr);
    for (const t of info.types) {
      if (t.local) continue;
      const okey = `${t.name}:${t.line}`;
      const dataFmap = new Map(propsByOwner.get(okey) ?? []);
      const ownFmap = new Map(dataFmap);
      if (dataFmap.size > 0) {
        for (const mnm of t.methodNames) {
          if (!mnm.startsWith("_")) ownFmap.set(`__method__:${mnm.toLowerCase()}`, "method");
        }
      }
      const fmap = new Map(ownFmap);
      const tmap = new Map(tagsByOwner.get(okey) ?? []);
      const omap = new Map(optByOwner.get(okey) ?? []);
      const tbases = new Set(t.bases.map(normalizeBaseName).filter(Boolean));
      for (const bname of tbases) {
        if (bname === t.name) continue;
        const pfields = bySimpleProps.get(bname);
        if (!pfields) continue;
        for (const [fk, fv] of pfields) if (!fmap.has(fk)) fmap.set(fk, fv);
        for (const [fk, tv] of bySimpleTags.get(bname) ?? []) if (!tmap.has(fk)) tmap.set(fk, tv);
        for (const [fk, ov] of bySimpleOpt.get(bname) ?? []) if (!omap.has(fk)) omap.set(fk, ov);
      }
      const methods = new Set([...(methodsByOwner.get(t.name) ?? []), ...t.methodNames]);
      const simpleNm = t.simpleName || t.name.slice(t.name.lastIndexOf(".") + 1);
      const memSet = membersBySimpleName.get(simpleNm) ?? new Set<string>();
      for (const fk of ownFmap.keys()) memSet.add(fk);
      for (const mn of methods) memSet.add(`__method__:${mn.toLowerCase()}`);
      if (memSet.size > 0) membersBySimpleName.set(simpleNm, memSet);
      if (isInterfaceType(t, fmap.size > 0, methods.size > 0)) {
        protos.push({ name: simpleNm, fields: new Set(fmap.keys()), methods });
        continue;
      }
      if (t.kind === "interface" && methods.size >= 2) {
        protos.push({ name: simpleNm, fields: new Set(fmap.keys()), methods });
      }
      if (fmap.size === 0 && [...methods].filter((m) => m !== "__init__").length < 5) continue;
      entries.push({
        file: rel, layer: info.layer ?? "UNASSIGNED", access: t.access || "public", kind: t.kind, type: t.name,
        simpleName: simpleNm, line: t.line,
        bases: tbases, fields: fmap, literalTags: tmap, optFields: omap, ownFields: new Set(ownFmap.keys()),
        methods, capabilities: caps,
      });
    }
  }
  return { protos, entries, membersBySimpleName };
}

function isSubset<T>(sub: ReadonlySet<T>, sup: ReadonlySet<T>): boolean {
  for (const x of sub) if (!sup.has(x)) return false;
  return true;
}

function setsIntersect<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  for (const x of a) if (b.has(x)) return true;
  return false;
}

function expandTransitiveBases(
  directBases: ReadonlySet<string>,
  basesBySimpleName: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const out = new Set<string>(directBases);
  let frontier = [...directBases];
  for (let depth = 0; depth < 6 && frontier.length > 0; depth++) {
    const next: string[] = [];
    for (const b of frontier) {
      for (const parent of basesBySimpleName.get(b) ?? []) {
        if (!out.has(parent)) {
          out.add(parent);
          next.push(parent);
        }
      }
    }
    frontier = next;
  }
  return out;
}

function compareTypePair(
  ea: TypeEntry,
  eb: TypeEntry,
  ancA: ReadonlySet<string>,
  ancB: ReadonlySet<string>,
  ma: ReadonlySet<string>,
  mb: ReadonlySet<string>,
  dataCountA: number,
  dataCountB: number,
  minFields: number,
  minSimilarity: number,
  minTypeCompat: number,
  shareMethodProto: boolean,
  membersBySimpleName: ReadonlyMap<string, ReadonlySet<string>>,
): { readonly similarity: number; readonly matchKind: "fields" | "methods"; readonly sharedFields: string[] } | null {
  if (ancA.has(eb.simpleName) || ancB.has(ea.simpleName)) return null;
  const sharedBases = [...ancA].filter((b) => ancB.has(b) && !TRIVIAL_BASES.has(b));
  const fa = ea.fields;
  const fb = eb.fields;
  let sim = 0;
  let matchKind: "fields" | "methods" = "fields";
  let sharedList: string[] = [];

  if (dataCountA >= minFields && dataCountB >= minFields && fa.size >= minFields && fb.size >= minFields) {
    const shared = [...fa.keys()].filter((k) => fb.has(k));
    const disjointTag = shared.some(
      (k) => ea.literalTags.has(k) && eb.literalTags.has(k) && ea.literalTags.get(k) !== eb.literalTags.get(k),
    );
    const dataShared = shared.filter((k) => !k.startsWith("__method__:"));
    let partialVsReq = false;
    if (dataShared.length > 0) {
      const optA = dataShared.filter((k) => ea.optFields.get(k) === true).length / dataShared.length;
      const optB = dataShared.filter((k) => eb.optFields.get(k) === true).length / dataShared.length;
      partialVsReq = (optA >= 0.6 && optB <= 0.25) || (optB >= 0.6 && optA <= 0.25);
    }
    const generic3 = shared.length <= 3 && shared.every((k) => GENERIC_FIELD_NAMES.has(k));
    const localProps3 =
      shared.length <= 3 && ea.access !== "public" && eb.access !== "public" &&
      /(?:^|[A-Z_])Props$/.test(ea.simpleName) && /(?:^|[A-Z_])Props$/.test(eb.simpleName);
    const sameFileSmallProj =
      ea.file === eb.file && fa.size !== fb.size &&
      (shared.length === fa.size || shared.length === fb.size) && Math.min(fa.size, fb.size) < 6;
    const inheritedOnly =
      (ea.ownFields.size < fa.size && !shared.some((k) => ea.ownFields.has(k))) ||
      (eb.ownFields.size < fb.size && !shared.some((k) => eb.ownFields.has(k)));
    let siblingOk = true;
    if (sharedBases.length > 0) {
      const inheritedKeys = new Set<string>();
      for (const b of sharedBases) {
        for (const k of membersBySimpleName.get(b) ?? []) inheritedKeys.add(k);
      }
      const extraA = [...ea.ownFields].filter((k) => !inheritedKeys.has(k));
      const extraB = [...eb.ownFields].filter((k) => !inheritedKeys.has(k));
      const extraBSet = new Set(extraB);
      const ownSh = extraA.filter((k) => extraBSet.has(k));
      siblingOk =
        extraA.length >= minFields && extraB.length >= minFields &&
        ownSh.length > 0 && ownSh.length / (extraA.length + extraB.length - ownSh.length) >= minSimilarity;
    }
    if (shared.length > 0 && !disjointTag && !partialVsReq && !generic3 && !localProps3 && !sameFileSmallProj && !inheritedOnly && siblingOk) {
      const nameJacc = shared.length / (fa.size + fb.size - shared.length);
      if (nameJacc >= minSimilarity) {
        const compat = shared.filter((k) => !(fa.get(k) && fb.get(k) && fa.get(k) !== fb.get(k))).length / shared.length;
        if (compat >= minTypeCompat) {
          sim = Math.round(nameJacc * compat * 100) / 100;
          sharedList = shared.map((k) => (k.startsWith("__method__:") ? k.slice(11) : k)).sort(cmpStr);
        }
      }
    }
  }

  const isPortVsImpl = (ea.kind === "interface" && eb.kind === "class") || (ea.kind === "class" && eb.kind === "interface");
  if (sim < minSimilarity && ma.size >= 5 && mb.size >= 5 && sharedBases.length === 0 && !shareMethodProto && !isPortVsImpl) {
    const mshared = [...ma].filter((m) => mb.has(m));
    const mjacc = mshared.length / (ma.size + mb.size - mshared.length);
    if (mjacc >= 0.65) {
      sim = Math.round(mjacc * 100) / 100;
      matchKind = "methods";
      sharedList = mshared.sort(cmpStr);
    }
  }
  return sim >= (matchKind === "methods" ? 0.65 : minSimilarity) ? { similarity: sim, matchKind, sharedFields: sharedList } : null;
}

function addPrefixCandidatePairs(keyLists: readonly (readonly string[])[], minSim: number, n: number, out: Set<number>): void {
  const freq = new Map<string, number>();
  for (const ks of keyLists) for (const k of ks) freq.set(k, (freq.get(k) ?? 0) + 1);
  const postings = new Map<string, number[]>();
  for (let i = 0; i < keyLists.length; i++) {
    const ks = keyLists[i]!;
    if (ks.length === 0) continue;
    const ordered = [...ks].sort((a, b) => (freq.get(a) ?? 0) - (freq.get(b) ?? 0) || cmpStr(a, b));
    const pLen = minSim <= 0 ? ordered.length : Math.min(ordered.length, Math.max(1, ordered.length - Math.ceil(minSim * ordered.length) + 1));
    for (let k = 0; k < pLen; k++) { const b = postings.get(ordered[k]!) ?? []; b.push(i); postings.set(ordered[k]!, b); }
  }
  for (const b of postings.values()) {
    for (let a = 0; a < b.length; a++) for (let c = a + 1; c < b.length; c++) out.add(b[a]! * n + b[c]!);
  }
}

export function detectStructuralTypeDuplicates(
  files: Readonly<Record<string, FileInfo>>,
  opts: { readonly minFields?: number; readonly minSimilarity?: number; readonly minTypeCompat?: number; readonly layerRank?: Readonly<Record<string, number>> } = {},
): StructuralTypeDuplicate[] {
  const minFields = opts.minFields ?? 3;
  const minSimilarity = opts.minSimilarity ?? 0.7;
  const minTypeCompat = opts.minTypeCompat ?? 0.75;
  const layerRank = opts.layerRank ?? {};
  const { protos, entries: rawEntries, membersBySimpleName } = extractTypeEntries(files);
  const basesBySimpleName = new Map<string, Set<string>>();
  for (const info of Object.values(files)) {
    for (const t of info.types) {
      if (t.local) continue;
      const sn = t.simpleName || t.name.slice(t.name.lastIndexOf(".") + 1);
      const bs = basesBySimpleName.get(sn) ?? new Set<string>();
      for (const b of t.bases) { const nb = normalizeBaseName(b); if (nb) bs.add(nb); }
      basesBySimpleName.set(sn, bs);
    }
  }
  const entries = rawEntries.filter((e) => e.fields.size >= minFields || [...e.methods].filter((m) => !m.startsWith("_")).length >= 5);
  const protoSets: Set<number>[] = [];
  const methodProtoSets: Set<number>[] = [];
  for (const e of entries) {
    const fieldKeys = new Set(e.fields.keys());
    const nonInitLen = Math.max(1, [...e.methods].filter((m) => m !== "__init__").length);
    const ps = new Set<number>();
    const mps = new Set<number>();
    protos.forEach((p, idx) => {
      if (p.methods.size >= 2 && isSubset(p.methods, e.methods) && p.methods.size / nonInitLen >= 0.5) mps.add(idx);
      if (!isSubset(p.fields, fieldKeys) || (p.methods.size > 0 && !isSubset(p.methods, e.methods))) return;
      if (p.fields.size === 0 && e.fields.size > 0) return;
      const fieldCov = p.fields.size / Math.max(1, e.fields.size);
      const explicitOk = e.bases.has(p.name) && (e.fields.size === 0 || fieldCov >= 0.5);
      const sharedM = [...e.methods].filter((m) => p.methods.has(m)).length;
      if (explicitOk || (sharedM >= 2 && (p.fields.size === 0 || fieldCov >= 0.5) && p.methods.size / nonInitLen >= 0.5)) ps.add(idx);
    });
    protoSets.push(ps);
    methodProtoSets.push(mps);
  }

  const rankOf = (layer: string): number => (Object.hasOwn(layerRank, layer) ? (layerRank[layer] ?? 999) : 999);
  type RankTuple = readonly [number, number, number, string, number];
  const ranks: RankTuple[] = entries.map((e) => [
    rankOf(e.layer), e.access === "public" ? 0 : 1, e.capabilities.length > 0 ? 0 : 1, e.file, e.line,
  ]);
  const cmpRank = (a: RankTuple, b: RankTuple): number =>
    a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || cmpStr(a[3], b[3]) || a[4] - b[4];

  const n = entries.length;
  const ancSets = entries.map((e) => expandTransitiveBases(e.bases, basesBySimpleName));
  const pubMethodSets = entries.map((e) => new Set([...e.methods].filter((m) => !m.startsWith("_"))));
  const dataCounts = entries.map((e) => [...e.fields.keys()].filter((k) => !k.startsWith("__method__:")).length);
  const candPairs = new Set<number>();
  addPrefixCandidatePairs(entries.map((e, i) => (dataCounts[i]! >= minFields && e.fields.size >= minFields ? [...e.fields.keys()] : [])), minSimilarity, n, candPairs);
  addPrefixCandidatePairs(pubMethodSets.map((ms) => (ms.size >= 5 ? [...ms] : [])), 0.65, n, candPairs);

  const rawPairs: { readonly cr: RankTuple; readonly negSim: number; readonly dr: RankTuple; readonly dup: StructuralTypeDuplicate }[] = [];
  for (const pairKey of candPairs) {
    const i = Math.floor(pairKey / n);
    const j = pairKey - i * n;
    const ea = entries[i]!;
    const eb = entries[j]!;
    if (ea.file === eb.file && ea.line === eb.line) continue;
    if (setsIntersect(protoSets[i]!, protoSets[j]!) || eb.bases.has(ea.simpleName) || ea.bases.has(eb.simpleName)) continue;
    const hit = compareTypePair(ea, eb, ancSets[i]!, ancSets[j]!, pubMethodSets[i]!, pubMethodSets[j]!, dataCounts[i]!, dataCounts[j]!, minFields, minSimilarity, minTypeCompat, setsIntersect(methodProtoSets[i]!, methodProtoSets[j]!), membersBySimpleName);
    if (!hit) continue;
    const [ce, cr, de, dr] = cmpRank(ranks[i]!, ranks[j]!) <= 0
      ? [ea, ranks[i]!, eb, ranks[j]!]
      : [eb, ranks[j]!, ea, ranks[i]!];
    rawPairs.push({
      cr, negSim: -hit.similarity, dr,
      dup: {
        similarity: hit.similarity, matchKind: hit.matchKind, sharedFields: hit.sharedFields,
        fileA: ce.file, lineA: ce.line, typeA: ce.type, layerA: ce.layer, capsA: ce.capabilities, fieldsA: ce.fields.size,
        fileB: de.file, lineB: de.line, typeB: de.type, layerB: de.layer, capsB: de.capabilities, fieldsB: de.fields.size,
      },
    });
  }
  rawPairs.sort((a, b) => cmpRank(a.cr, b.cr) || a.negSim - b.negSim || cmpRank(a.dr, b.dr));
  const seenDups = new Set<string>();
  const dups: StructuralTypeDuplicate[] = [];
  for (const item of rawPairs) {
    const dk = `${item.dup.fileB}:${item.dup.lineB}:${item.dup.typeB}`;
    if (!seenDups.has(dk)) {
      seenDups.add(dk);
      dups.push(item.dup);
    }
  }
  return dups.sort(
    (a, b) => b.similarity - a.similarity || b.sharedFields.length - a.sharedFields.length ||
      cmpStr(a.fileA, b.fileA) || a.lineA - b.lineA || cmpStr(a.fileB, b.fileB) || a.lineB - b.lineB,
  );
}

export function detectDuplicateConstants(
  files: Readonly<Record<string, FileInfo>>,
  opts: { readonly layerRank?: Readonly<Record<string, number>>; readonly allowNames?: ReadonlySet<string> } = {},
): DuplicateConstantMatch[] {
  const layerRank = opts.layerRank ?? {};
  const allowed = opts.allowNames ?? new Set<string>();
  interface ConstOcc {
    readonly name: string;
    readonly file: string;
    readonly line: number;
    readonly value: string;
    readonly valueHash: string;
    readonly layer: string;
    readonly caps: readonly string[];
  }
  const byName = new Map<string, ConstOcc[]>();
  const byVal = new Map<string, ConstOcc[]>();

  for (const rel of Object.keys(files).sort(cmpStr)) {
    if (isTestFilePath(rel)) continue;
    const info = files[rel]!;
    const layer = info.layer ?? "UNASSIGNED";
    const caps = [...new Set(info.capabilities.map((c) => c.id).filter(Boolean))].sort(cmpStr);
    const seenInFile = new Set<string>();
    for (const c of info.publicConstants) {
      if (!c.name || allowed.has(c.name) || seenInFile.has(c.name)) continue;
      seenInFile.add(c.name);
      const arr = byName.get(c.name) ?? [];
      arr.push({ name: c.name, file: rel, line: c.line, value: c.value, valueHash: c.valueHash || c.value, layer, caps });
      byName.set(c.name, arr);
    }
    const seenValInFile = new Set<string>();
    for (const hc of info.highEntropyConstants) {
      if (!hc.name || !hc.valueKey || allowed.has(hc.name) || seenValInFile.has(hc.valueKey)) continue;
      seenValInFile.add(hc.valueKey);
      const arr = byVal.get(hc.valueKey) ?? [];
      arr.push({ name: hc.name, file: rel, line: hc.line, value: hc.value, valueHash: hc.valueKey, layer, caps });
      byVal.set(hc.valueKey, arr);
    }
  }

  const rankOf = (layer: string): number => (Object.hasOwn(layerRank, layer) ? (layerRank[layer] ?? 999) : 999);
  const cmpOcc = (a: ConstOcc, b: ConstOcc): number =>
    rankOf(a.layer) - rankOf(b.layer) ||
    (a.caps.length > 0 ? 0 : 1) - (b.caps.length > 0 ? 0 : 1) ||
    cmpStr(a.file, b.file) || a.line - b.line;

  const out: DuplicateConstantMatch[] = [];
  const reported = new Set<string>();
  for (const nm of [...byName.keys()].sort(cmpStr)) {
    const occs = byName.get(nm)!;
    if (occs.length < 2) continue;
    occs.sort(cmpOcc);
    const canon = occs[0]!;
    for (const dup of occs.slice(1)) {
      reported.add(`${dup.name}\0${dup.file}`);
      out.push({
        name: nm, canonName: nm, canonFile: canon.file, canonLine: canon.line, canonValue: canon.value,
        dupFile: dup.file, dupLine: dup.line, dupValue: dup.value,
        valueDrift: dup.valueHash !== canon.valueHash, renamedValueDup: false,
      });
    }
  }
  for (const vk of [...byVal.keys()].sort(cmpStr)) {
    const occs = byVal.get(vk)!;
    if (new Set(occs.map((o) => o.file)).size < 2) continue;
    occs.sort(cmpOcc);
    const canon = occs[0]!;
    for (const dup of occs.slice(1)) {
      if (dup.file === canon.file || reported.has(`${dup.name}\0${dup.file}`)) continue;
      reported.add(`${dup.name}\0${dup.file}`);
      out.push({
        name: dup.name, canonName: canon.name, canonFile: canon.file, canonLine: canon.line, canonValue: canon.value,
        dupFile: dup.file, dupLine: dup.line, dupValue: dup.value,
        valueDrift: false, renamedValueDup: dup.name !== canon.name,
      });
    }
  }
  return out.sort((a, b) => Number(b.valueDrift) - Number(a.valueDrift) || cmpStr(a.name, b.name) || cmpStr(a.dupFile, b.dupFile) || a.dupLine - b.dupLine);
}
