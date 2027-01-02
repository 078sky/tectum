/** Focused `area` card projection and symbol-importer rendering over GraphIR. */

import path from "node:path";

import { cmpStr } from "../core/graph.ts";
import type { FileInfo, GraphIR } from "../core/ir.ts";
import {
  collectSubtypesMap,
  fileMatchesPart,
  filterSubtypesForType,
  formatListPreview,
  identHasToken,
  isEmptyPackageMarker,
  isExactSymPath,
  isReexportOrLazyBarrel,
  isTestFile,
  matchesQueryOrTokens,
  normQuery,
  normSymPath,
  ownGet,
  parseTargetQuery,
  queryBigrams,
  renderAreaFallbackImporters,
  renderSymbolImportersLines,
  shortQueryTokens,
  sortProdFirst,
  splitFileSymKey,
  splitQueryTokens,
  type SubtypeRef,
} from "./views-query.ts";

const AREA_CARDS_BUDGET = 2500;

function fileMatchesQuery(f: FileInfo, nq: string): { readonly hit: boolean; readonly rank: 0 | 1 | 2 | 3 } {
  const base = normQuery(path.posix.basename(f.path));
  const stem = normQuery(path.posix.basename(f.path, path.posix.extname(f.path)));
  const mod = normQuery(f.module ?? "");
  const nqSym = normSymPath(nq);
  const dotIdx = nqSym.indexOf(".");
  const dotLhs = dotIdx > 0 ? nqSym.slice(0, nqSym.lastIndexOf(".")) : "";
  const dotRhs = dotIdx > 0 ? nqSym.slice(nqSym.lastIndexOf(".") + 1) : "";
  const dotModMatch = Boolean(dotLhs && dotRhs) && (stem === dotLhs || (mod.length > 0 && (mod === dotLhs || mod.endsWith(`.${dotLhs}`))));
  const exactDef =
    stem === nq ||
    base === nq ||
    normQuery(f.path) === nq ||
    (mod.length > 0 && (mod === nq || mod.endsWith(`.${nq}`))) ||
    f.types.some((t) => isExactSymPath(t.name, nqSym) || normQuery(t.simpleName) === nqSym) ||
    f.functions.some((fn) => normQuery(fn.name) === nqSym || (fn.owner !== null && isExactSymPath(`${fn.owner}.${fn.name}`, nqSym))) ||
    f.publicConstants.some((c) => normQuery(c.name) === nqSym) ||
    f.highEntropyConstants.some((c) => normQuery(c.name) === nqSym) ||
    f.localStates.some((s) => isExactSymPath(s.name, nqSym)) ||
    f.publicDecls.some(
      (d) =>
        d.kind !== "property" &&
        d.kind !== "reexport" &&
        (isExactSymPath(d.name, nqSym) || (d.kind === "method" && normSymPath(d.name).endsWith(`.${nqSym}`))),
    ) ||
    (dotModMatch &&
      (f.functions.some((fn) => normQuery(fn.name) === dotRhs) ||
        f.types.some((t) => normQuery(t.simpleName) === dotRhs || isExactSymPath(t.name, dotRhs)) ||
        f.publicConstants.some((c) => normQuery(c.name) === dotRhs) ||
        f.publicDecls.some((d) => d.kind !== "property" && isExactSymPath(d.name, dotRhs))));
  if (exactDef) return { hit: true, rank: isEmptyPackageMarker(f) ? 3 : isReexportOrLazyBarrel(f) ? 1 : 0 };
  const defSub =
    stem.includes(nq) ||
    f.types.some((t) => normSymPath(t.name).includes(nqSym)) ||
    f.functions.some((fn) => normQuery(fn.name).includes(nqSym) || (fn.owner !== null && normSymPath(`${fn.owner}.${fn.name}`).includes(nqSym))) ||
    f.publicConstants.some((c) => normQuery(c.name).includes(nqSym)) ||
    f.localStates.some((s) => normSymPath(s.name).includes(nqSym)) ||
    f.publicDecls.some((d) => d.kind === "method" && normSymPath(d.name).includes(nqSym));
  if (defSub) return { hit: true, rank: 1 };
  const exactField =
    f.publicDecls.some((d) => d.kind === "property" && (isExactSymPath(d.name, nqSym) || normSymPath(d.name).endsWith(`.${nqSym}`))) ||
    f.typeStoredProps.some((p) => !p.inLocalType && (normQuery(p.name) === nqSym || (p.ownerType !== null && isExactSymPath(`${p.ownerType}.${p.name}`, nqSym))));
  if (exactField) return { hit: true, rank: 2 };
  const sub =
    normQuery(f.path).includes(nq) ||
    (mod.length > 0 && mod.includes(nq)) ||
    normQuery(f.layer ?? "").includes(nq) ||
    f.capabilities.some((c) => normQuery(c.id).includes(nq)) ||
    f.highEntropyConstants.some((c) => normQuery(c.name).includes(nqSym)) ||
    f.publicDecls.some((d) => normSymPath(d.name).includes(nqSym)) ||
    f.typeStoredProps.some((p) => !p.inLocalType && (normQuery(p.name).includes(nqSym) || (p.ownerType !== null && normSymPath(`${p.ownerType}.${p.name}`).includes(nqSym))));
  return { hit: sub, rank: 3 };
}

function fileDefNames(info: FileInfo): string[] {
  const stem = path.posix.basename(info.path, path.posix.extname(info.path));
  const out: string[] = [stem];
  for (const t of info.types) out.push(t.name);
  for (const fn of info.functions) out.push(fn.owner ? `${fn.owner}.${fn.name}` : fn.name);
  for (const c of info.publicConstants) out.push(c.name);
  for (const s of info.localStates) out.push(s.name);
  for (const d of info.publicDecls) if (d.kind !== "property") out.push(d.name);
  return out;
}

function fileHasTokenWord(info: FileInfo, tok: string): boolean {
  if (identHasToken(info.path, tok) || (info.module ? identHasToken(info.module, tok) : false)) return true;
  if (fileDefNames(info).some((nm) => identHasToken(nm, tok))) return true;
  if (info.highEntropyConstants.some((c) => identHasToken(c.name, tok))) return true;
  if (info.publicDecls.some((d) => identHasToken(d.name, tok))) return true;
  return info.typeStoredProps.some((p) => !p.inLocalType && identHasToken(p.name, tok));
}

interface MultiTokenScore {
  readonly joinedDef: boolean;
  readonly bigramDefHits: number;
  readonly maxSymTokenHits: number;
  readonly exactDefHits: number;
  readonly pathHits: number;
  readonly defHits: number;
  readonly hits: number;
  readonly bestRank: number;
}

function scoreMultiTokenFile(info: FileInfo, tokens: readonly string[], joined: string, bigrams: readonly string[], shortToks: readonly string[] = []): MultiTokenScore {
  const stemRaw = path.posix.basename(info.path, path.posix.extname(info.path));
  const stem = normQuery(stemRaw);
  const dirSegs = path.posix.dirname(info.path).toLowerCase().split("/");
  const defNames = fileDefNames(info);
  const joinedDef = defNames.some((nm) => normQuery(nm).includes(joined));
  let bigramDefHits = 0;
  for (const bg of bigrams) if (defNames.some((nm) => normQuery(nm).includes(bg))) bigramDefHits += 1;
  let maxSymTokenHits = 0;
  for (const nm of defNames) {
    let cnt = 0;
    for (const tok of tokens) if (identHasToken(nm, tok)) cnt += 1;
    if (cnt > maxSymTokenHits) maxSymTokenHits = cnt;
  }
  let pathHits = 0, defHits = 0, exactDefHits = 0, hits = 0, bestRank = 4;
  for (const st of shortToks) {
    if (stem === st || dirSegs.includes(st)) { pathHits += 1; defHits += 1; hits += 1; }
  }
  for (const tok of tokens) {
    if (identHasToken(stemRaw, tok) || dirSegs.includes(tok)) pathHits += 1;
    if (defNames.some((nm) => identHasToken(nm, tok))) defHits += 1;
    if (!fileHasTokenWord(info, tok)) continue;
    hits += 1;
    const m = fileMatchesQuery(info, tok);
    if (m.hit) {
      if (m.rank === 0) exactDefHits += 1;
      if (m.rank < bestRank) bestRank = m.rank;
    }
  }
  return { joinedDef, bigramDefHits, maxSymTokenHits, exactDefHits, pathHits, defHits, hits, bestRank };
}

function matchesOwnerField(p: { readonly ownerType: string | null; readonly name: string }, symQ: string): boolean {
  const dot = symQ.lastIndexOf(".");
  return p.ownerType !== null && dot > 0 && dot < symQ.length - 1 && normSymPath(p.ownerType).includes(symQ.slice(0, dot)) && normQuery(p.name).includes(symQ.slice(dot + 1));
}

function fileHasSymQuery(f: FileInfo, symQ: string): boolean {
  return (
    fileDefNames(f).slice(1).some((nm) => normSymPath(nm).includes(symQ)) ||
    f.highEntropyConstants.some((c) => normQuery(c.name).includes(symQ)) ||
    f.typeStoredProps.some((p) => !p.inLocalType && (normQuery(p.name).includes(symQ) || matchesOwnerField(p, symQ)))
  );
}

export function matchAreaFiles(graph: GraphIR, topic: string): FileInfo[] {
  const { q, filePart, symPart } = parseTargetQuery(topic);
  const nq = filePart || q;
  const symMatchByFile = new Map<string, boolean>();
  if (q) {
    const symTarget = normSymPath(symPart || q);
    for (const k of Object.keys(graph.symbolUsedBy)) {
      if (!k.includes("::")) continue;
      const [file, rawSym] = splitFileSymKey(k);
      if (filePart && !fileMatchesPart(graph, file, filePart)) continue;
      if (isExactSymPath(rawSym, symTarget)) symMatchByFile.set(file, true);
      else if (normSymPath(rawSym).includes(symTarget) && !symMatchByFile.has(file)) symMatchByFile.set(file, false);
    }
  }
  const isIndexBarrel = (rel: string): boolean => {
    const base = path.posix.basename(rel, path.posix.extname(rel));
    return base === "index" || base === "__init__";
  };
  const scored: { readonly info: FileInfo; readonly tier: number; readonly fanIn: number }[] = [];
  const scopedSymTarget = filePart && symPart ? normSymPath(symPart) : "";
  for (const info of Object.values(graph.files)) {
    const symExact = symMatchByFile.get(info.path);
    if (scopedSymTarget && (!fileMatchesPart(graph, info.path, filePart) || (symExact === undefined && !fileHasSymQuery(info, scopedSymTarget)))) continue;
    const m = nq ? fileMatchesQuery(info, nq) : { hit: true, rank: 3 as const };
    const hit = m.hit || symExact !== undefined;
    if (!hit) continue;
    const barrel = isReexportOrLazyBarrel(info) || isIndexBarrel(info.path);
    const symRank = symExact === true ? (barrel ? 1 : 0) : 3;
    let matchRank = m.hit ? (symExact === true ? Math.min(m.rank, symRank) : m.rank) : symRank;
    if (barrel && matchRank === 0 && nq && normQuery(path.posix.basename(info.path, path.posix.extname(info.path))) !== nq) {
      matchRank = 1;
    }
    const isTest = isTestFile(graph, info.path);
    const tier = (isTest ? 8 : 0) + matchRank;
    scored.push({ info, tier, fanIn: (ownGet(graph.usedBy, info.path) ?? []).length });
  }
  scored.sort((a, b) => a.tier - b.tier || b.fanIn - a.fanIn || cmpStr(a.info.path, b.info.path));
  const hasProdHit = scored.some((s) => s.tier < 8);
  if (hasProdHit || filePart || topic.includes("/") || topic.includes("\\") || topic.includes(":")) {
    return scored.map((s) => s.info);
  }
  // Multi-token fallback runs on 0 hits OR test-only hits (`#88`, e.g. `topicEvents` matching test helper only).
  const tokens = splitQueryTokens(topic);
  const shortToks = shortQueryTokens(topic);
  if (tokens.length + shortToks.length < 2) return scored.map((s) => s.info);
  const joined = tokens.join("");
  const bigrams = queryBigrams(topic);
  const hasSpaces = /\s/.test(topic.trim());
  const spacedChunks = hasSpaces
    ? [...new Set(topic.trim().split(/\s+/).map(normQuery).filter((w) => w.length >= 5))]
    : [];
  const totalToks = tokens.length + shortToks.length;
  const minHits = hasSpaces ? 2 : Math.max(2, Math.ceil(totalToks * 0.5));
  const multi: (MultiTokenScore & { readonly info: FileInfo; readonly isTest: boolean; readonly fanIn: number })[] = [];
  for (const info of Object.values(graph.files)) {
    const sc = scoreMultiTokenFile(info, tokens, joined, bigrams, shortToks);
    const hasSpacedExactDef = spacedChunks.some((ch) => fileMatchesQuery(info, ch).rank === 0);
    // Single 3+-token identifiers (e.g. `rebuild_model_fields`) must co-occur in a symbol/path or match all tokens (#115).
    const coOccurs = hasSpaces || totalToks < 3 || sc.hits >= totalToks || sc.joinedDef || sc.bigramDefHits >= 1 || sc.maxSymTokenHits >= 2 || sc.pathHits >= 2;
    if ((sc.hits >= minHits && coOccurs) || hasSpacedExactDef) {
      multi.push({ info, isTest: isTestFile(graph, info.path), ...sc, fanIn: (ownGet(graph.usedBy, info.path) ?? []).length });
    }
  }
  multi.sort(
    (a, b) =>
      Number(a.isTest) - Number(b.isTest) ||
      Number(!a.joinedDef) - Number(!a.joinedDef) ||
      b.bigramDefHits - a.bigramDefHits ||
      b.maxSymTokenHits - a.maxSymTokenHits ||
      b.exactDefHits - a.exactDefHits ||
      b.defHits - a.defHits ||
      b.hits - a.hits ||
      b.pathHits - a.pathHits ||
      a.bestRank - b.bestRank ||
      b.fanIn - a.fanIn ||
      cmpStr(a.info.path, b.info.path),
  );
  if (scored.length === 0) return multi.map((s) => s.info);
  const merged: FileInfo[] = [];
  const seen = new Set<string>();
  const pushUnique = (info: FileInfo): void => { if (!seen.has(info.path)) { seen.add(info.path); merged.push(info); } };
  for (const m of multi) if (!m.isTest) pushUnique(m.info);
  for (const s of scored) pushUnique(s.info);
  for (const m of multi) pushUnique(m.info);
  return merged;
}

function renderCompactAreaCard(graph: GraphIR, info: FileInfo, nq: string, tokens: readonly string[]): string[] {
  const usesLen = (ownGet(graph.uses, info.path) ?? []).length;
  const usedByLen = (ownGet(graph.usedBy, info.path) ?? []).length;
  const out: string[] = [`## ${info.path} [${info.layer ?? "UNASSIGNED"}, ${info.loc}L] (uses=${usesLen}, used_by=${usedByLen})`];
  const symLines: string[] = [];
  const seen = new Set<string>();
  const addSym = (key: string, line: string): void => {
    if (symLines.length >= 3 || seen.has(key)) return;
    seen.add(key);
    symLines.push(line);
  };
  if (nq || tokens.length >= 2) {
    for (const t of info.types) {
      if (!matchesQueryOrTokens(t.name, nq, tokens)) continue;
      const fields = t.isDataModel
        ? info.typeStoredProps.filter((p) => p.ownerType === t.name && p.ownerLine === t.line).slice(0, 4).map((p) => p.name)
        : [];
      const fStr = fields.length > 0 ? ` (${fields.join(", ")})` : "";
      addSym(`t:${t.name}`, `  L${t.line} ${t.kind} ${t.name}${fStr}`);
    }
    // Include matched public/top-level functions first, then matched private methods & localStates (#69).
    const orderedFns = [...info.functions].sort((a, b) => Number(!(a.topLevel || a.access === "public")) - Number(!(b.topLevel || b.access === "public")) || a.line - b.line);
    for (const fn of orderedFns) {
      const full = fn.owner ? `${fn.owner}.${fn.name}` : fn.name;
      if (matchesQueryOrTokens(fn.name, nq, tokens) || matchesQueryOrTokens(full, nq, tokens)) addSym(`f:${full}`, `  L${fn.line} fn ${full}`);
    }
    for (const s of info.localStates) {
      if (matchesQueryOrTokens(s.name, nq, tokens)) addSym(`s:${s.name}`, `  L${s.line} state ${s.name}`);
    }
    for (const c of [...info.publicConstants, ...info.highEntropyConstants]) {
      if (matchesQueryOrTokens(c.name, nq, tokens)) addSym(`v:${c.name}`, `  L${c.line} const ${c.name}`);
    }
    for (const d of info.publicDecls) {
      if ((d.kind === "var" || d.kind === "const" || d.kind === "reexport" || d.kind === "export" || d.kind === "method") && matchesQueryOrTokens(d.name, nq, tokens)) {
        if (d.kind === "method" && seen.has(`f:${d.name}`)) continue;
        addSym(d.kind === "method" ? `f:${d.name}` : `v:${d.name}`, `  L${d.line} ${d.kind} ${d.name}`);
      }
    }
    for (const p of info.typeStoredProps) {
      if (p.inLocalType) continue;
      const full = p.ownerType ? `${p.ownerType}.${p.name}` : p.name;
      if (!matchesQueryOrTokens(p.name, nq, tokens) && !matchesQueryOrTokens(full, nq, tokens)) continue;
      addSym(p.ownerType ? `p:${full}` : `v:${p.name}`, `  L${p.line} field ${full}`);
    }
  }
  if (symLines.length > 0) {
    out.push(...symLines);
  } else {
    const names = [
      ...info.types.map((t) => t.name),
      ...info.functions.filter((f) => f.access === "public" || f.topLevel).map((f) => (f.owner ? `${f.owner}.${f.name}` : f.name)),
    ];
    if (names.length > 0) out.push(`  symbols: ${formatListPreview(names, 5)}`);
  }
  return out;
}

function renderAreaFileCard(
  graph: GraphIR,
  info: FileInfo,
  nq: string,
  tokens: readonly string[],
  compact: boolean,
  subtypesMap: ReadonlyMap<string, readonly SubtypeRef[]>,
  condensed = false,
  singleMatch = false,
): { readonly lines: string[]; readonly fullUnfiltered: boolean } {
  if (compact || isReexportOrLazyBarrel(info)) return { lines: renderCompactAreaCard(graph, info, nq, tokens), fullUnfiltered: false };
  const out: string[] = ["", `## ${info.path} [${info.layer ?? "UNASSIGNED"}, ${info.loc}L]`];
  if (info.capabilities.length > 0) out.push(`  capabilities: ${info.capabilities.map((c) => c.id).join(", ")}`);
  const usesList = ownGet(graph.uses, info.path) ?? [];
  const usedByList = sortProdFirst(graph, ownGet(graph.usedBy, info.path) ?? []);
  out.push(`  uses: ${formatListPreview(usesList, condensed ? 4 : 12)}`);
  out.push(`  used_by: ${formatListPreview(usedByList, condensed ? 5 : 15)}`);

  const stem = normQuery(path.posix.basename(info.path, path.posix.extname(info.path)));
  const mod = normQuery(info.module ?? "");
  const keepSiblings = isKeepSiblingsQuery(info, nq, singleMatch, stem, mod);

  const joined = tokens.length >= 2 ? tokens.join("") : "";
  const symRank = (nm: string, pub: boolean): number => {
    const nn = normSymPath(nm);
    if ((nq && isExactSymPath(nm, nq)) || (joined && nn === joined)) return 0;
    if (matchesQueryOrTokens(nm, nq, tokens)) return 1;
    return pub ? 2 : 3;
  };
  const sortedTypes = [...info.types].sort((a, b) => symRank(a.name, a.access === "public") - symRank(b.name, b.access === "public") || a.line - b.line);
  const pubFns = info.functions
    .filter((f) => f.access === "public" || f.topLevel)
    .sort((a, b) => {
      const af = a.owner ? `${a.owner}.${a.name}` : a.name;
      const bf = b.owner ? `${b.owner}.${b.name}` : b.name;
      return Math.min(symRank(a.name, a.access === "public"), symRank(af, a.access === "public")) - Math.min(symRank(b.name, b.access === "public"), symRank(bf, b.access === "public")) || a.line - b.line;
    });
  const allConsts = [
    ...info.publicConstants.map((c) => ({ name: c.name, line: c.line })),
    ...info.highEntropyConstants.map((c) => ({ name: c.name, line: c.line })),
  ];
  const hasFilter = Boolean(nq || tokens.length >= 2);
  const matchConsts = hasFilter ? allConsts.filter((c) => matchesQueryOrTokens(c.name, nq, tokens)) : [];
  const seenFnKeys = new Set(info.functions.map((f) => (f.owner ? `${f.owner}.${f.name}` : f.name)));
  const matchDecls = hasFilter
    ? info.publicDecls.filter(
        (d) =>
          (d.kind === "var" || d.kind === "const" || d.kind === "reexport" || d.kind === "export" || (d.kind === "method" && !seenFnKeys.has(d.name))) &&
          matchesQueryOrTokens(d.name, nq, tokens),
      )
    : [];
  const nqSym = normSymPath(nq);
  const matchProps = hasFilter
    ? info.typeStoredProps.filter((p) => !p.inLocalType && (matchesQueryOrTokens(p.name, nq, tokens) || matchesOwnerField(p, nqSym)))
    : [];

  const fnRank = (f: (typeof info.functions)[number]): number =>
    Math.min(symRank(f.name, f.access === "public"), symRank(f.owner ? `${f.owner}.${f.name}` : f.name, f.access === "public"));
  const hasTypeHit = hasFilter && sortedTypes.some((t) => symRank(t.name, t.access === "public") <= 1);
  const hasFnHit = hasFilter && pubFns.some((f) => fnRank(f) <= 1);
  const hasValHit = hasFilter && !keepSiblings && (matchConsts.length > 0 || matchDecls.length > 0 || matchProps.length > 0);
  const valOnly = hasValHit && !hasTypeHit && !hasFnHit;
  const fnFirst = hasFnHit && !hasTypeHit;
  const maxTypes = fnFirst ? (condensed ? 0 : 2) : (condensed ? 4 : 10);
  const maxFns = condensed ? 6 : 12;
  const typesToShow = valOnly
    ? []
    : keepSiblings || !hasTypeHit
      ? sortedTypes.slice(0, maxTypes)
      : sortedTypes.filter((t) => symRank(t.name, t.access === "public") <= 1).slice(0, maxTypes);
  const fnsToShow = valOnly
    ? []
    : keepSiblings || !hasFnHit
      ? pubFns.slice(0, !keepSiblings && hasTypeHit && condensed ? 3 : maxFns)
      : pubFns.filter((f) => fnRank(f) <= 1).slice(0, maxFns);

  const renderedInlineProps = new Set<string>();
  const appendTypes = (): void => {
    for (const t of typesToShow) {
      const rawFields = info.typeStoredProps.filter((p) => p.ownerType === t.name && p.ownerLine === t.line).slice(0, condensed ? 4 : 8);
      for (const p of rawFields) renderedInlineProps.add(`${t.name}@${t.line}:${p.name}`);
      const fields = rawFields.map((p) => (p.type === "<inferred>" ? p.name : `${p.name}: ${p.type}`));
      const tag = t.isDataModel ? (t.isFrozenModel ? " [frozen model]" : " [model]") : "";
      out.push(`    L${t.line} ${t.access} ${t.kind} ${t.name}${tag}${fields.length ? ` (${fields.join(", ")})` : ""}`);
      const subs = filterSubtypesForType(graph, info, t, subtypesMap);
      if (subs.length > 0) out.push(`      subtypes: ${formatListPreview(subs.map((s) => `${s.name} (${s.file}:${s.line})`), 8)}`);
    }
    if (sortedTypes.length > typesToShow.length) out.push(`    ... +${sortedTypes.length - typesToShow.length} more types`);
  };
  const appendFns = (): void => {
    for (const fn of fnsToShow) {
      const eff = fn.effects.length > 0 ? ` [${fn.effects.join(",")}]` : "";
      const ownerPfx = fn.owner ? `${fn.owner}.` : "";
      const cleanSig = fn.sig.replace(/ -> unknown$/, "");
      const sigPart = cleanSig.startsWith("(") || cleanSig.startsWith("<") || cleanSig.startsWith("[") ? `${fn.name}${cleanSig}` : cleanSig;
      out.push(`    L${fn.line} ${fn.access} ${ownerPfx}${sigPart}${eff}`);
    }
    if (pubFns.length > fnsToShow.length) out.push(`    ... +${pubFns.length - fnsToShow.length} more functions`);
  };
  if (fnFirst) { appendFns(); appendTypes(); } else { appendTypes(); appendFns(); }
  const seenVal = new Set<string>();
  for (const c of matchConsts) {
    if (seenVal.has(c.name)) continue;
    seenVal.add(c.name);
    out.push(`    L${c.line} const ${c.name}`);
    if (seenVal.size >= 6) break;
  }
  if (hasFilter) {
    for (const d of matchDecls) {
      if (seenVal.has(d.name)) continue;
      seenVal.add(d.name);
      const showSig = d.sig && d.sig !== d.name && d.sig !== `exports.${d.name}` && d.sig.length <= 160;
      const lbl = showSig ? (d.sig.includes(d.name) ? d.sig : `${d.name}: ${d.sig}`) : d.name;
      const hasDeclKw = /^(?:const|let|var|export|namespace|enum|class|interface|type|function)\s/.test(lbl);
      out.push(hasDeclKw ? `    L${d.line} ${lbl}` : `    L${d.line} ${d.kind} ${lbl}`);
      if (seenVal.size >= 8) break;
    }
    let propShown = 0;
    for (const p of matchProps) {
      if (!p.ownerType && seenVal.has(p.name)) continue;
      if (p.ownerType && p.ownerLine !== null && renderedInlineProps.has(`${p.ownerType}@${p.ownerLine}:${p.name}`)) continue;
      const full = p.ownerType ? `${p.ownerType}.${p.name}` : p.name;
      out.push(p.type === "<inferred>" ? `    L${p.line} field ${full}` : `    L${p.line} field ${full}: ${p.type}`);
      propShown += 1;
      if (propShown >= 6) break;
    }
  }
  const symbolFiltered = !keepSiblings && (valOnly || hasTypeHit || hasFnHit);
  return { lines: out, fullUnfiltered: !symbolFiltered };
}

function isKeepSiblingsQuery(info: FileInfo, nq: string, singleMatch: boolean, stem?: string, mod?: string): boolean {
  if (!nq) return false;
  const st = stem ?? normQuery(path.posix.basename(info.path, path.posix.extname(info.path)));
  const md = mod ?? normQuery(info.module ?? "");
  return (
    st === nq ||
    normQuery(path.posix.basename(info.path)) === nq ||
    normQuery(info.path) === nq ||
    (md.length > 0 && (md === nq || md.endsWith(`.${nq}`))) ||
    (singleMatch && st.includes(nq))
  );
}

export function renderArea(
  graph: GraphIR,
  topic: string,
  opts: { readonly cardsBudget?: number; readonly importersBudget?: number; readonly seenFullFiles?: Set<string> } = {},
): string {
  const cardsBudget = opts.cardsBudget ?? AREA_CARDS_BUDGET;
  const importersBudget = opts.importersBudget ?? 950;
  const { q, filePart, symPart } = parseTargetQuery(topic);
  const nq = symPart || q;
  const tokens = filePart ? [] : splitQueryTokens(topic);
  const hasSpaces = /\s/.test(topic.trim());
  const joined = tokens.length >= 2 ? tokens.join("") : "";
  const matched = matchAreaFiles(graph, topic);
  const compact = matched.length > 5;
  const limit = compact ? 16 : 25;
  const subtypesMap = collectSubtypesMap(graph);
  const hasProdExact = Boolean(nq) && matched.some((m) => !isTestFile(graph, m.path) && fileMatchesQuery(m, nq).rank === 0);

  const lines: string[] = [`# Area Card: '${topic}' (${matched.length} file(s))`];
  let shown = 0;
  let cardChars = lines[0]!.length + 1;
  const condensed = compact || cardsBudget < AREA_CARDS_BUDGET;
  const prodCount = matched.filter((m) => !isTestFile(graph, m.path)).length;
  const topCap = Math.min(950, Math.floor(cardsBudget * 0.6));
  const effTopCap = prodCount <= 1 ? Math.min(cardsBudget, Math.floor(cardsBudget * 0.85)) : topCap;
  for (const info of matched.slice(0, limit)) {
    const fm = nq ? fileMatchesQuery(info, nq) : { hit: true, rank: 0 as const };
    const rank = fm.rank;
    const cardTokens = hasSpaces || !fm.hit ? tokens : [];
    const multiExact =
      tokens.length >= 2 &&
      (() => {
        const sc = scoreMultiTokenFile(info, tokens, joined, queryBigrams(topic));
        return sc.hits >= 2 && (sc.joinedDef || sc.bigramDefHits >= 1 || sc.maxSymTokenHits >= 2 || sc.pathHits >= 2);
      })();
    const isTopExact = shown === 0 && !isTestFile(graph, info.path) && Boolean((nq && rank === 0) || multiExact);
    const keepSibs = isKeepSiblingsQuery(info, nq, matched.length === 1);
    // Exact file-stem queries still render FULL if prior topic only showed a symbol-filtered view (#70),
    // while repeat symbol queries on the same file stay compact (#54).
    const alreadyFull = Boolean(
      opts.seenFullFiles?.has(info.path) || (!keepSibs && opts.seenFullFiles?.has(`\0sym:${info.path}`)),
    );
    // Compact non-top rank>=2 hits unconditionally when >1 file matched (#101); keep rank=1 companions FULL on 2-5 file queries (#80).
    const useCompact =
      alreadyFull ||
      (isTopExact
        ? false
        : compact || (matched.length > 1 && rank >= 2) || (hasProdExact && matched.length > 5) || (matched.length > 1 && isTestFile(graph, info.path)));
    const rendered = renderAreaFileCard(graph, info, nq, cardTokens, useCompact, subtypesMap, condensed, matched.length === 1);
    let card = rendered.lines;
    let cardLen = card.reduce((acc, l) => acc + l.length + 1, 0);
    let fullUnfiltered = rendered.fullUnfiltered;
    let renderedFull = !useCompact;
    if (!useCompact && matched.length > 1 && cardLen > effTopCap && !condensed) {
      const retry = renderAreaFileCard(graph, info, nq, cardTokens, false, subtypesMap, true, matched.length === 1);
      card = retry.lines;
      cardLen = card.reduce((acc, l) => acc + l.length + 1, 0);
      fullUnfiltered = retry.fullUnfiltered;
    }
    if (!useCompact && matched.length > 1 && cardLen > effTopCap) {
      card = renderCompactAreaCard(graph, info, nq, cardTokens);
      cardLen = card.reduce((acc, l) => acc + l.length + 1, 0);
      fullUnfiltered = false;
      renderedFull = false;
    }
    if (!useCompact && shown > 0 && cardChars + cardLen > cardsBudget) {
      card = renderCompactAreaCard(graph, info, nq, cardTokens);
      cardLen = card.reduce((acc, l) => acc + l.length + 1, 0);
      fullUnfiltered = false;
      renderedFull = false;
    }
    if (shown > 0 && cardChars + cardLen > cardsBudget) break;
    if (renderedFull && opts.seenFullFiles) {
      if (fullUnfiltered) {
        opts.seenFullFiles.add(info.path);
        opts.seenFullFiles.delete(`\0sym:${info.path}`);
      } else {
        opts.seenFullFiles.add(`\0sym:${info.path}`);
      }
    }
    lines.push(...card);
    cardChars += cardLen;
    shown += 1;
  }
  if (matched.length > shown) lines.push("", `... +${matched.length - shown} more files`);
  const impOpts = { maxSymbols: compact ? 10 : 12, maxImporters: importersBudget <= 500 ? 4 : (compact ? 8 : 10), charBudget: importersBudget };
  const symImps = renderSymbolImportersLines(graph, q, filePart, symPart, impOpts);
  lines.push(...(symImps.length > 0 || filePart ? symImps : renderAreaFallbackImporters(graph, matched, nq, hasSpaces ? tokens : [], impOpts)));
  return `${lines.join("\n")}\n`;
}
