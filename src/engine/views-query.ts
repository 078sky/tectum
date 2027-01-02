/** Shared query parsing, tokenization, formatting, and subtype-filtering helpers for Tectum views. */

import path from "node:path";

import { isTestFilePath, splitIdentifierWords } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { CallEdge, EffectTag, FileInfo, GraphIR, JsonObject } from "../core/ir.ts";

const IO_EFFECTS: ReadonlySet<EffectTag> = new Set(["db_read", "db_write", "http", "fs_read", "fs_write", "exec"]);
const IDENT_SYM_RE = /^[\p{ID_Start}_$][\p{ID_Continue}$.]*$/u;
const TEST_LAYER_RE = /(?:^|_)tests?$/i;
const EXT_STRIP_RE = /\.(?:[cm]?[jt]sx?|py|c|cpp|cc|cxx|hpp|hh|hxx|h|inl|ipp|ixx|cppm|ccm|mm|m|metal|metalh)$/i;

export interface SubtypeRef {
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly kind: string;
}

export function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}
export function isTestFile(graph: GraphIR, filePath: string): boolean {
  return isTestFilePath(filePath) || TEST_LAYER_RE.test(ownGet(graph.files, filePath)?.layer ?? "");
}
export function normQuery(s: string): string { return s.trim().toLowerCase().replaceAll("-", "_"); }
export function normSymPath(s: string): string { return normQuery(s).replaceAll("::", "."); }
export function isExactSymPath(qualified: string, symQ: string): boolean {
  const n = normSymPath(qualified), q = normSymPath(symQ);
  return Boolean(q) && (n === q || n.endsWith(`.${q}`));
}
export function splitFileSymKey(k: string): readonly [string, string] {
  const sep = k.indexOf("::");
  return sep >= 0 ? [k.slice(0, sep), k.slice(sep + 2)] : [k, k];
}

const QUERY_STOPWORDS: ReadonlySet<string> = new Set([
  "of", "in", "to", "by", "on", "at", "as", "or", "if", "an", "be", "do", "is", "it", "no", "so", "up",
  "from", "for", "the", "and", "with", "into", "onto", "over", "per", "via", "not", "but", "all", "any", "has", "was", "are", "its", "can", "may",
]);

/** Tokenize whitespace, dotted/snake/kebab separators, and camelCase words (`topicEvents -> topic, events`, #88), filtering stopwords (`#92`). */
export function splitQueryTokens(raw: string): string[] {
  const all: string[] = [];
  for (const chunk of raw.trim().split(/[\s./\\_-]+/)) {
    if (!chunk) continue;
    const words = splitIdentifierWords(chunk);
    if (words.length >= 2) {
      for (const w of words) {
        const nw = normQuery(w);
        if (nw.length >= 2) all.push(nw);
      }
    } else {
      const nc = normQuery(chunk);
      if (nc.length >= 2) all.push(nc);
    }
  }
  const uniq = [...new Set(all)];
  const content = uniq.filter((t) => !QUERY_STOPWORDS.has(t));
  return content.length >= 2 ? content : uniq;
}

export function shortQueryTokens(raw: string): string[] {
  return [...new Set(raw.trim().split(/\s+/).map(normQuery).filter((t) => t.length === 1 && /^[a-z0-9]$/.test(t)))];
}

export function queryBigrams(raw: string): string[] {
  const ordered = splitQueryTokens(raw);
  const out: string[] = [];
  for (let i = 0; i + 1 < ordered.length; i++) out.push(`${ordered[i]!}${ordered[i + 1]!}`);
  return [...new Set(out)];
}

/** Word-boundary identifier token match (`#97`: prevents `"local"` matching `"locales"`, allows simple `-s` plurals). */
export function identHasToken(ident: string, tok: string): boolean {
  if (!ident || !tok) return false;
  for (const chunk of ident.split(/[\s./\\_-]+/)) {
    if (!chunk) continue;
    const words = splitIdentifierWords(chunk);
    const list = words.length > 0 ? words : [chunk];
    for (const w of list) {
      const nw = normQuery(w);
      if (nw === tok) return true;
      if (tok.length >= 3 && (nw === `${tok}s` || tok === `${nw}s`)) return true;
    }
  }
  return false;
}

export function matchesQueryOrTokens(name: string, nq: string, tokens: readonly string[]): boolean {
  const nn = normSymPath(name);
  const nsQ = normSymPath(nq);
  if (nsQ && nn.includes(nsQ)) return true;
  if (nsQ.includes(".")) {
    const rhs = nsQ.slice(nsQ.lastIndexOf(".") + 1);
    if (rhs.length >= 2 && (nn === rhs || nn.endsWith(`.${rhs}`))) return true;
  }
  if (tokens.length < 2) return false;
  const joined = tokens.join("");
  return nn.includes(joined) || tokens.some((t) => identHasToken(name, t));
}

function looksLikeFilePrefix(normLeft: string, disallowTrailingSpace: boolean): boolean {
  return (
    (normLeft.includes("/") || normLeft.includes(".")) &&
    !normLeft.endsWith("/") &&
    (!disallowTrailingSpace || !/\s$/.test(normLeft)) &&
    !/[\r\n\t]/.test(normLeft) &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(normLeft)
  );
}

export function parseTargetQuery(raw?: string): { readonly q: string; readonly filePart: string; readonly symPart: string } {
  const trimmed = (raw ?? "").trim();
  const sep = trimmed.indexOf("::");
  if (sep > 0) {
    const normLeft = trimmed.slice(0, sep).replaceAll("\\", "/");
    const right = trimmed.slice(sep + 2);
    if (looksLikeFilePrefix(normLeft, false) && right.trim().length > 0) {
      return { q: normQuery(trimmed), filePart: normQuery(normLeft), symPart: normQuery(right) };
    }
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon > 0 && colon < trimmed.length - 1) {
    const normLeft = trimmed.slice(0, colon).replaceAll("\\", "/");
    const right = trimmed.slice(colon + 1);
    if (looksLikeFilePrefix(normLeft, true) && IDENT_SYM_RE.test(right)) {
      return { q: normQuery(trimmed), filePart: normQuery(normLeft), symPart: normQuery(right) };
    }
  }
  return { q: normQuery(trimmed), filePart: "", symPart: "" };
}

export function appendBudgetedSection(
  out: string[],
  header: string,
  items: readonly string[],
  maxItems: number,
  charBudget: number,
  moreSuffix: string,
  rawWeights?: readonly number[],
): void {
  if (items.length === 0) return;
  out.push("", header);
  let used = header.length + 2;
  let shown = 0;
  let shownRaw = 0;
  for (let i = 0; i < items.length; i++) {
    const line = items[i]!;
    if (shown >= maxItems || (shown > 0 && used + line.length + 1 > charBudget)) break;
    out.push(line);
    used += line.length + 1;
    shown += 1;
    shownRaw += rawWeights?.[i] ?? 1;
  }
  if (shown < items.length) {
    const totalRaw = rawWeights ? rawWeights.reduce((a, b) => a + b, 0) : items.length;
    out.push(`  ... +${Math.max(1, totalRaw - shownRaw)} more ${moreSuffix}`);
  }
}

export function isProdLoopIoEdge(graph: GraphIR, edge: CallEdge): boolean {
  return !isTestFile(graph, edge.fromFile) && edge.inLoop && edge.effects.some((e) => IO_EFFECTS.has(e));
}

export function formatListPreview(items: readonly string[], limit: number): string {
  if (items.length === 0) return "none";
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")} (+${items.length - limit} more)`;
}

function importMatchesTargetFile(importerPath: string, impModule: string, targetFile: string): boolean {
  const stripStem = (p: string): string => p.replaceAll("\\", "/").replace(EXT_STRIP_RE, "").replace(/\/(?:index|__init__)$/, "");
  const normTarget = stripStem(targetFile);
  if (impModule.startsWith(".")) {
    const baseDir = path.posix.dirname(importerPath);
    const joined = path.posix.normalize(baseDir === "." ? impModule : `${baseDir}/${impModule}`);
    return stripStem(joined) === normTarget;
  }
  const modPath = impModule.includes("/") ? stripStem(impModule) : impModule.replaceAll(".", "/");
  return normTarget === modPath || normTarget.endsWith(`/${modPath}`);
}

interface CallLineIndex {
  readonly byFn: ReadonlyMap<string, number>;
  readonly byFile: ReadonlyMap<string, number>;
}

function buildCallLineIndex(graph: GraphIR): CallLineIndex {
  const byFn = new Map<string, number>();
  const byFile = new Map<string, number>();
  for (const c of graph.callEdges) {
    if (c.fromFile === c.toFile) continue;
    const fk = `${c.fromFile}\0${c.toFile}`;
    const prevF = byFile.get(fk);
    if (prevF === undefined || c.line < prevF) byFile.set(fk, c.line);
    const fnNames = [c.toFn];
    const dot = c.toFn.lastIndexOf(".");
    if (dot >= 0) fnNames.push(c.toFn.slice(dot + 1));
    const col = c.toFn.lastIndexOf("::");
    if (col >= 0) fnNames.push(c.toFn.slice(col + 2));
    for (const fn of fnNames) {
      const k = `${fk}\0${fn}`;
      const prev = byFn.get(k);
      if (prev === undefined || c.line < prev) byFn.set(k, c.line);
    }
  }
  return { byFn, byFile };
}

function formatImporterWithLine(
  graph: GraphIR,
  importerPath: string,
  symName: string,
  targetFile?: string,
  callLines?: CallLineIndex,
): string {
  const info = ownGet(graph.files, importerPath);
  if (info) {
    if (targetFile) {
      // 1. Exact symbol + target module match (prevents wrong `:line` from unrelated `default` require, #82).
      for (const imp of info.imports) {
        if (!importMatchesTargetFile(importerPath, imp.module, targetFile)) continue;
        if (imp.names.includes(symName) || imp.aliases.includes(symName) || imp.asname === symName) {
          return `${importerPath}:${imp.line}`;
        }
      }
      // 2. Namespace (`import * as NS`, #78) or CJS default (`const mod = require('./target')`, #82) match on target module.
      for (const imp of info.imports) {
        if (importMatchesTargetFile(importerPath, imp.module, targetFile)) return `${importerPath}:${imp.line}`;
      }
      // 3. Call-site fallback for CJS facade & barrel callers (`#106`).
      if (callLines) {
        const ln = (symName && symName !== "default" ? callLines.byFn.get(`${importerPath}\0${targetFile}\0${symName}`) : undefined)
          ?? callLines.byFile.get(`${importerPath}\0${targetFile}`);
        if (ln !== undefined) return `${importerPath}:${ln}`;
      }
    }
    if (symName && symName !== "default") {
      for (const imp of info.imports) {
        if (imp.names.includes(symName) || imp.aliases.includes(symName) || imp.asname === symName) {
          return `${importerPath}:${imp.line}`;
        }
      }
    }
  }
  return importerPath;
}

export function sortProdFirst(graph: GraphIR, paths: readonly string[]): string[] {
  return [...new Set(paths)].sort((a, b) => Number(isTestFile(graph, a)) - Number(isTestFile(graph, b)) || cmpStr(a, b));
}

export function collectSubtypesMap(graph: GraphIR): Map<string, SubtypeRef[]> {
  const byBase = new Map<string, SubtypeRef[]>();
  for (const info of Object.values(graph.files)) {
    for (const t of info.types) {
      for (const rawBase of t.bases) {
        const clean = rawBase.replace(/[<[].*$/, "").trim();
        const simple = clean.split(/\.|::/).pop()?.trim() ?? "";
        const key = normQuery(simple);
        if (!key) continue;
        const arr = byBase.get(key) ?? [];
        arr.push({ name: t.name, file: info.path, line: t.line, kind: t.kind });
        byBase.set(key, arr);
      }
    }
  }
  for (const arr of byBase.values()) {
    arr.sort((a, b) => Number(isTestFile(graph, a.file)) - Number(isTestFile(graph, b.file)) || cmpStr(a.file, b.file) || a.line - b.line);
  }
  return byBase;
}

/** Scope subtypes to same-file for private types and import-graph-reachable files (<=2 hops) for public types (#49). */
export function filterSubtypesForType(
  graph: GraphIR,
  info: FileInfo,
  t: { readonly name: string; readonly simpleName: string; readonly access: string },
  subtypesMap: ReadonlyMap<string, readonly SubtypeRef[]>,
): SubtypeRef[] {
  const raw = (subtypesMap.get(normQuery(t.simpleName || t.name)) ?? []).filter((s) => !(s.file === info.path && s.name === t.name));
  if (raw.length === 0) return [];
  if (t.access !== "public") return raw.filter((s) => s.file === info.path);
  const reachable = new Set<string>([info.path]);
  for (const imp of ownGet(graph.usedBy, info.path) ?? []) {
    reachable.add(imp);
    for (const hop2 of ownGet(graph.usedBy, imp) ?? []) reachable.add(hop2);
  }
  return raw.filter((s) => reachable.has(s.file));
}

export function isEmptyPackageMarker(f: FileInfo): boolean {
  const b = path.posix.basename(f.path).toLowerCase();
  return (
    (b === "__init__.py" || b === "index.ts" || b === "index.js" || b === "index.mts" || b === "index.mjs") &&
    f.types.length === 0 && f.functions.length === 0 && f.publicDecls.length === 0 && f.publicConstants.length === 0 && f.localStates.length === 0
  );
}

export function isReexportOrLazyBarrel(f: FileInfo): boolean {
  const b = path.posix.basename(f.path).toLowerCase();
  const isBarrelName = b === "__init__.py" || b === "index.ts" || b === "index.js" || b === "index.mts" || b === "index.mjs";
  const onlyBarrelFns = f.functions.every((fn) => fn.name === "__getattr__" || fn.name === "__dir__");
  if (f.types.length === 0 && onlyBarrelFns && f.publicDecls.length > 0 && f.publicDecls.every((d) => d.kind === "reexport")) return true;
  return isBarrelName && f.types.length === 0 && onlyBarrelFns;
}

export function fileMatchesPart(graph: GraphIR, filePath: string, filePart: string): boolean {
  if (!filePart) return true;
  if (normQuery(filePath).includes(filePart)) return true;
  const mod = ownGet(graph.files, filePath)?.module;
  return Boolean(mod && normQuery(mod).includes(filePart));
}

function formatSymbolImporterEntries(
  graph: GraphIR,
  symHits: [string, readonly string[]][],
  target: string,
  opts: { readonly maxSymbols: number; readonly maxImporters: number; readonly charBudget: number },
): string[] {
  const prodImporters = (imps: readonly string[]): number => imps.reduce((n, p) => n + (isTestFile(graph, p) ? 0 : 1), 0);
  const isBarrelKey = (k: string): boolean => {
    const [file] = splitFileSymKey(k);
    const fi = ownGet(graph.files, file);
    return Boolean(fi && isReexportOrLazyBarrel(fi));
  };
  symHits.sort((a, b) => {
    const [, aSym] = splitFileSymKey(a[0]);
    const [, bSym] = splitFileSymKey(b[0]);
    const ap = prodImporters(a[1]), bp = prodImporters(b[1]);
    return (
      Number(Boolean(target) && !isExactSymPath(aSym, target)) - Number(Boolean(target) && !isExactSymPath(bSym, target)) ||
      Number(isBarrelKey(a[0])) - Number(isBarrelKey(b[0])) ||
      Number(ap === 0) - Number(bp === 0) ||
      bp - ap ||
      b[1].length - a[1].length ||
      cmpStr(a[0], b[0])
    );
  });
  if (symHits.length === 0) return [];
  // Deduplicate redundant barrel lines whose importers are already covered by the defining file (#79).
  const coveredBySym = new Map<string, Set<string>>();
  const deduped: [string, readonly string[]][] = [];
  for (const [k, importers] of symHits) {
    const [, rawSym] = splitFileSymKey(k);
    const symNorm = normSymPath(rawSym);
    if (isBarrelKey(k)) {
      const cov = coveredBySym.get(symNorm);
      const uniq = cov ? importers.filter((imp) => !cov.has(imp)) : importers;
      if (uniq.length === 0) continue;
      deduped.push([k, uniq]);
    } else {
      let cov = coveredBySym.get(symNorm);
      if (!cov) { cov = new Set(); coveredBySym.set(symNorm, cov); }
      for (const imp of importers) cov.add(imp);
      deduped.push([k, importers]);
    }
  }
  const callLines = buildCallLineIndex(graph);
  const items = deduped.map(([k, importers]) => {
    const [targetFile, symName] = k.includes("::") ? splitFileSymKey(k) : ["", ""];
    const formatted = sortProdFirst(graph, importers).map((imp) => formatImporterWithLine(graph, imp, symName, targetFile, callLines));
    return `  - ${k} <- ${formatListPreview(formatted, opts.maxImporters)}`;
  });
  const out: string[] = [];
  appendBudgetedSection(out, `## Symbol Importers (${deduped.length} symbol(s))`, items, opts.maxSymbols, opts.charBudget, "symbols");
  return out;
}

export function renderSymbolImportersLines(
  graph: GraphIR,
  q: string,
  filePart: string,
  symPart: string,
  opts: { readonly maxSymbols?: number; readonly maxImporters?: number; readonly charBudget?: number } = {},
): string[] {
  if (!q) return [];
  const maxSymbols = opts.maxSymbols ?? 20;
  const maxImporters = opts.maxImporters ?? 30;
  const charBudget = opts.charBudget ?? Number.POSITIVE_INFINITY;
  const qSym = normSymPath(q);
  const symPartNorm = normSymPath(symPart);
  let symHits = Object.entries(graph.symbolUsedBy).filter(([k]) => {
    const [file, sym] = splitFileSymKey(k);
    if (filePart) return fileMatchesPart(graph, file, filePart) && (!symPart || normSymPath(sym).includes(symPartNorm));
    return normSymPath(sym).includes(qSym) || normQuery(file).includes(q) || normQuery(k).includes(q);
  });
  if (symHits.length === 0 && !filePart) {
    const toks = splitQueryTokens(q);
    if (toks.length >= 2) {
      const hasSpaces = /\s/.test(q);
      const joined = toks.join("");
      symHits = Object.entries(graph.symbolUsedBy).filter(([k]) => {
        const nk = normQuery(k);
        const [, rawSym] = splitFileSymKey(k);
        const sym = normSymPath(rawSym);
        return sym.includes(joined) || (hasSpaces && toks.filter((t) => nk.includes(t)).length >= 2);
      });
    }
  }
  return formatSymbolImporterEntries(graph, symHits, symPart || q, { maxSymbols, maxImporters, charBudget });
}

export function renderAreaFallbackImporters(
  graph: GraphIR,
  matched: readonly FileInfo[],
  nq: string,
  tokens: readonly string[],
  opts: { readonly maxSymbols: number; readonly maxImporters: number; readonly charBudget: number },
): string[] {
  if (!nq) return [];
  const nqSym = normSymPath(nq);
  // 1. Method/function match -> fall back to incoming `callEdges` callers with exact `:line` (#83, #94, #100).
  const byTarget = new Map<string, Map<string, number>>();
  for (const c of graph.callEdges) {
    if (c.fromFile === c.toFile) continue;
    const fnNorm = normSymPath(c.toFn);
    if (fnNorm !== nqSym && !fnNorm.endsWith(`.${nqSym}`) && !fnNorm.includes(nqSym)) continue;
    const tk = `${c.toFile}::${c.toFn}`;
    let callers = byTarget.get(tk);
    if (!callers) { callers = new Map(); byTarget.set(tk, callers); }
    const prev = callers.get(c.fromFile);
    if (prev === undefined || c.line < prev) callers.set(c.fromFile, c.line);
  }
  if (byTarget.size > 0) {
    const isExactTk = (tk: string): boolean => {
      const [, sym] = splitFileSymKey(tk);
      return isExactSymPath(sym, nqSym);
    };
    const prodCount = (m: ReadonlyMap<string, number>): number => {
      let n = 0;
      for (const f of m.keys()) if (!isTestFile(graph, f)) n += 1;
      return n;
    };
    const sorted = [...byTarget.entries()].sort(
      (a, b) =>
        Number(!isExactTk(a[0])) - Number(!isExactTk(b[0])) ||
        prodCount(b[1]) - prodCount(a[1]) ||
        b[1].size - a[1].size ||
        cmpStr(a[0], b[0]),
    );
    const items = sorted.map(([tk, callers]) => {
      const formatted = sortProdFirst(graph, [...callers.keys()]).map((f) => `${f}:${callers.get(f)!}`);
      return `  - ${tk} <- ${formatListPreview(formatted, opts.maxImporters)}`;
    });
    const out: string[] = [];
    appendBudgetedSection(out, `## Callers (${sorted.length} symbol(s))`, items, opts.maxSymbols, opts.charBudget, "symbols");
    return out;
  }
  // 2. Field match -> aggregate ALL enclosing `(file, ownerType)` Symbol Importers scoped to defining files (#74, #94, #104).
  const ownerKeys = new Set<string>();
  for (const info of matched) {
    for (const p of info.typeStoredProps) {
      if (!p.inLocalType && p.ownerType && matchesQueryOrTokens(p.name, nq, tokens)) {
        ownerKeys.add(`${info.path}::${normSymPath(p.ownerType)}`);
      }
    }
  }
  if (ownerKeys.size === 0) return [];
  const scopedHits = Object.entries(graph.symbolUsedBy).filter(([k]) => {
    if (!k.includes("::")) return false;
    const [file, sym] = splitFileSymKey(k);
    return ownerKeys.has(`${file}::${normSymPath(sym)}`);
  });
  return formatSymbolImporterEntries(graph, scopedHits, "", opts);
}

/** Compact per-layer summary with file-tree previews on small/medium modular repos (`prodFiles <= 45`). */
export function renderCompactLayerSummary(graph: GraphIR): string[] {
  const byLayer = new Map<string, FileInfo[]>();
  let prodTotal = 0;
  for (const info of Object.values(graph.files)) {
    const lid = info.layer ?? "UNASSIGNED";
    const list = byLayer.get(lid) ?? [];
    list.push(info);
    byLayer.set(lid, list);
    if (!isTestFile(graph, info.path)) prodTotal += 1;
  }
  const showFiles = prodTotal > 0 && prodTotal <= 45;
  return [...byLayer.entries()]
    .sort((a, b) => cmpStr(a[0], b[0]))
    .map(([lid, list]) => {
      const loc = list.reduce((acc, f) => acc + f.loc, 0);
      if (!showFiles || lid === "L_Tests") return `  - ${lid}: ${list.length} file(s), ${loc} LOC`;
      const ordered = [...list].sort((a, b) => b.loc - a.loc || cmpStr(a.path, b.path));
      const preview = ordered.slice(0, 6).map((f) => `${f.path} (${f.loc}L)`).join(", ");
      const more = ordered.length > 6 ? `, +${ordered.length - 6} more` : "";
      return `  - ${lid}: ${list.length} file(s), ${loc} LOC [${preview}${more}]`;
    });
}

/** One-line active contract rules summary for `tectum compact` so agents know layer/model/LOC rules on Turn 1. */
export function renderCompactRulesSummary(contract: JsonObject): string[] {
  const parts: string[] = [];
  if (Array.isArray(contract.layers)) {
    const prodLayers = contract.layers
      .filter((l): l is JsonObject => Boolean(l && typeof l === "object" && !Array.isArray(l) && typeof (l as JsonObject).id === "string" && (l as JsonObject).id !== "L_Tests"))
      .sort((a, b) => Number(a.rank ?? 0) - Number(b.rank ?? 0) || cmpStr(String(a.id), String(b.id)))
      .map((l) => String(l.id));
    if (prodLayers.length > 0) parts.push(`layers: ${prodLayers.join(" -> ")}`);
  }
  const db = contract.data_boundaries;
  if (db && typeof db === "object" && !Array.isArray(db)) {
    const ml = Array.isArray((db as JsonObject).model_layers) ? ((db as JsonObject).model_layers as unknown[]).filter((x): x is string => typeof x === "string") : [];
    if (ml.length > 0) parts.push(`models: [${ml.join(",")}]${(db as JsonObject).require_frozen_models === true ? " (frozen)" : ""}`);
  }
  const hh = contract.hygiene;
  if (hh && typeof hh === "object" && !Array.isArray(hh)) {
    const caps: string[] = [];
    if (typeof (hh as JsonObject).max_file_loc === "number") caps.push(`file<=${(hh as JsonObject).max_file_loc}L`);
    if (typeof (hh as JsonObject).max_function_loc === "number") caps.push(`fn<=${(hh as JsonObject).max_function_loc}L`);
    if (typeof (hh as JsonObject).max_dir_files === "number") caps.push(`dir<=${(hh as JsonObject).max_dir_files}f`);
    if (caps.length > 0) parts.push(`limits: ${caps.join(", ")}`);
  }
  return parts.length > 0 ? ["", "## Active Rules", `  - ${parts.join(" | ")}`] : [];
}

/** Budgeted one-line field schema summary of key domain models in `tectum compact` to avoid redundant model-file reads. */
export function renderCompactDomainModels(graph: GraphIR, contract: JsonObject, charBudget = 750): string[] {
  const db = contract.data_boundaries;
  const ml = db && typeof db === "object" && !Array.isArray(db) && Array.isArray((db as JsonObject).model_layers)
    ? new Set(((db as JsonObject).model_layers as unknown[]).filter((x): x is string => typeof x === "string"))
    : new Set<string>();
  const prodFiles = Object.values(graph.files).filter((f) => !isTestFile(graph, f.path));
  if (prodFiles.length === 0 || prodFiles.length > 60) return [];
  const items: { readonly prio: number; readonly file: string; readonly line: number; readonly text: string }[] = [];
  for (const info of prodFiles) {
    const inMl = Boolean(info.layer && ml.has(info.layer));
    for (const t of info.types) {
      if (!t.topLevel || t.local || t.access !== "public" || (!t.isDataModel && !inMl)) continue;
      const fields = info.typeStoredProps
        .filter((p) => p.ownerType === t.name && p.ownerLine === t.line)
        .slice(0, 6)
        .map((p) => (p.type === "<inferred>" ? p.name : `${p.name}: ${p.type}`));
      const fStr = fields.length > 0 ? ` (${fields.join(", ")})` : "";
      items.push({ prio: inMl ? 0 : 1, file: info.path, line: t.line, text: `  - ${info.path}:${t.line} ${t.name}${fStr}` });
    }
  }
  if (items.length === 0) return [];
  items.sort((a, b) => a.prio - b.prio || cmpStr(a.file, b.file) || a.line - b.line);
  const out: string[] = [];
  appendBudgetedSection(out, `## Domain Models (${items.length})`, items.map((x) => x.text), 12, charBudget, "models");
  return out;
}
