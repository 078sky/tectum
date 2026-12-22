/** Shared query/formatting helpers and focused `area` card projection over GraphIR. */

import path from "node:path";

import { isTestFilePath } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { CallEdge, EffectTag, FileInfo, GraphIR } from "../core/ir.ts";

const IO_EFFECTS: ReadonlySet<EffectTag> = new Set(["db_read", "db_write", "http", "fs_read", "fs_write", "exec"]);
const IDENT_SYM_RE = /^[\p{ID_Start}_$][\p{ID_Continue}$.]*$/u;
const TEST_LAYER_RE = /(?:^|_)tests?$/i;
const AREA_CARDS_BUDGET = 2500;

export function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

export function isTestFile(graph: GraphIR, filePath: string): boolean {
  return isTestFilePath(filePath) || TEST_LAYER_RE.test(ownGet(graph.files, filePath)?.layer ?? "");
}

export function normQuery(s: string): string {
  return s.trim().toLowerCase().replaceAll("-", "_");
}

export function parseTargetQuery(raw?: string): { readonly q: string; readonly filePart: string; readonly symPart: string } {
  const trimmed = (raw ?? "").trim();
  const sep = trimmed.indexOf("::");
  if (sep >= 0) {
    return {
      q: normQuery(trimmed),
      filePart: normQuery(trimmed.slice(0, sep)),
      symPart: normQuery(trimmed.slice(sep + 2)),
    };
  }
  const colon = trimmed.lastIndexOf(":");
  if (colon > 0 && colon < trimmed.length - 1) {
    const left = trimmed.slice(0, colon);
    const right = trimmed.slice(colon + 1);
    const normLeft = left.replaceAll("\\", "/");
    const looksLikeFile =
      (normLeft.includes("/") || normLeft.includes(".")) &&
      !normLeft.endsWith("/") &&
      !/\s$/.test(normLeft) &&
      !/[\r\n\t]/.test(normLeft) &&
      !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(normLeft);
    if (looksLikeFile && IDENT_SYM_RE.test(right)) {
      return {
        q: normQuery(trimmed),
        filePart: normQuery(normLeft),
        symPart: normQuery(right),
      };
    }
  }
  const nq = normQuery(trimmed);
  return { q: nq, filePart: "", symPart: "" };
}

export function appendBudgetedSection(
  out: string[],
  header: string,
  items: readonly string[],
  maxItems: number,
  charBudget: number,
  moreSuffix: string,
): void {
  if (items.length === 0) return;
  out.push("", header);
  let used = header.length + 2;
  let shown = 0;
  for (const line of items) {
    if (shown >= maxItems || (shown > 0 && used + line.length + 1 > charBudget)) break;
    out.push(line);
    used += line.length + 1;
    shown += 1;
  }
  if (shown < items.length) out.push(`  ... +${items.length - shown} more ${moreSuffix}`);
}

export function isProdLoopIoEdge(graph: GraphIR, edge: CallEdge): boolean {
  return !isTestFile(graph, edge.fromFile) && edge.inLoop && edge.effects.some((e) => IO_EFFECTS.has(e));
}

function formatListPreview(items: readonly string[], limit: number): string {
  if (items.length === 0) return "none";
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")} (+${items.length - limit} more)`;
}

function formatImporterWithLine(graph: GraphIR, importerPath: string, symName: string): string {
  const info = ownGet(graph.files, importerPath);
  if (info) {
    for (const imp of info.imports) {
      if (imp.names.includes(symName) || imp.aliases.includes(symName) || imp.asname === symName) {
        return `${importerPath}:${imp.line}`;
      }
    }
  }
  return importerPath;
}

function sortProdFirst(graph: GraphIR, paths: readonly string[]): string[] {
  return [...new Set(paths)].sort((a, b) => Number(isTestFile(graph, a)) - Number(isTestFile(graph, b)) || cmpStr(a, b));
}

function fileMatchesQuery(f: FileInfo, nq: string): { readonly hit: boolean; readonly exact: boolean } {
  const base = normQuery(path.posix.basename(f.path));
  const stem = normQuery(path.posix.basename(f.path, path.posix.extname(f.path)));
  const mod = normQuery(f.module ?? "");
  const exactSym =
    stem === nq ||
    base === nq ||
    normQuery(f.path) === nq ||
    (mod.length > 0 && (mod === nq || mod.endsWith(`.${nq}`))) ||
    f.types.some((t) => normQuery(t.name) === nq) ||
    f.functions.some((fn) => normQuery(fn.name) === nq) ||
    f.publicConstants.some((c) => normQuery(c.name) === nq) ||
    f.highEntropyConstants.some((c) => normQuery(c.name) === nq) ||
    f.localStates.some((s) => normQuery(s.name) === nq) ||
    f.publicDecls.some((d) => normQuery(d.name) === nq) ||
    f.typeStoredProps.some((p) => !p.inLocalType && normQuery(p.name) === nq);
  if (exactSym) return { hit: true, exact: true };
  const sub =
    normQuery(f.path).includes(nq) ||
    (mod.length > 0 && mod.includes(nq)) ||
    normQuery(f.layer ?? "").includes(nq) ||
    f.capabilities.some((c) => normQuery(c.id).includes(nq)) ||
    f.types.some((t) => normQuery(t.name).includes(nq)) ||
    f.functions.some((fn) => normQuery(fn.name).includes(nq)) ||
    f.publicConstants.some((c) => normQuery(c.name).includes(nq)) ||
    f.highEntropyConstants.some((c) => normQuery(c.name).includes(nq)) ||
    f.localStates.some((s) => normQuery(s.name).includes(nq)) ||
    f.publicDecls.some((d) => normQuery(d.name).includes(nq)) ||
    f.typeStoredProps.some((p) => !p.inLocalType && normQuery(p.name).includes(nq));
  return { hit: sub, exact: false };
}

export function fileMatchesPart(graph: GraphIR, filePath: string, filePart: string): boolean {
  if (!filePart) return true;
  if (normQuery(filePath).includes(filePart)) return true;
  const mod = ownGet(graph.files, filePath)?.module;
  return Boolean(mod && normQuery(mod).includes(filePart));
}

export function matchAreaFiles(graph: GraphIR, topic: string): FileInfo[] {
  const { q, filePart, symPart } = parseTargetQuery(topic);
  const nq = filePart || q;
  const symMatchByFile = new Map<string, boolean>();
  if (q) {
    const symTarget = symPart || q;
    for (const k of Object.keys(graph.symbolUsedBy)) {
      const sep = k.indexOf("::");
      if (sep < 0) continue;
      const file = k.slice(0, sep);
      const sym = normQuery(k.slice(sep + 2));
      if (filePart && !fileMatchesPart(graph, file, filePart)) continue;
      if (sym === symTarget) symMatchByFile.set(file, true);
      else if (sym.includes(symTarget) && !symMatchByFile.has(file)) symMatchByFile.set(file, false);
    }
  }
  const scored: { readonly info: FileInfo; readonly tier: number; readonly fanIn: number }[] = [];
  for (const info of Object.values(graph.files)) {
    const m = nq ? fileMatchesQuery(info, nq) : { hit: true, exact: false };
    const symExact = symMatchByFile.get(info.path);
    const hit = m.hit || symExact !== undefined;
    if (!hit) continue;
    const exact = m.exact || symExact === true;
    const isTest = isTestFile(graph, info.path);
    const tier = (isTest ? 2 : 0) + (exact ? 0 : 1);
    scored.push({ info, tier, fanIn: (ownGet(graph.usedBy, info.path) ?? []).length });
  }
  scored.sort((a, b) => a.tier - b.tier || b.fanIn - a.fanIn || cmpStr(a.info.path, b.info.path));
  return scored.map((s) => s.info);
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
  const symHits = Object.entries(graph.symbolUsedBy)
    .filter(([k]) => {
      const sep = k.indexOf("::");
      const file = sep >= 0 ? k.slice(0, sep) : k;
      const sym = sep >= 0 ? k.slice(sep + 2) : k;
      if (filePart && symPart) return fileMatchesPart(graph, file, filePart) && normQuery(sym).includes(symPart);
      return normQuery(sym).includes(q) || normQuery(k).includes(q);
    })
    .sort((a, b) => {
      const aSym = normQuery(a[0].split("::")[1] ?? a[0]);
      const bSym = normQuery(b[0].split("::")[1] ?? b[0]);
      const target = symPart || q;
      return Number(aSym !== target) - Number(bSym !== target) || cmpStr(a[0], b[0]);
    });
  if (symHits.length === 0) return [];
  const items = symHits.map(([k, importers]) => {
    const symName = k.split("::")[1] ?? "";
    const formatted = sortProdFirst(graph, importers).map((imp) => formatImporterWithLine(graph, imp, symName));
    return `  - ${k} <- ${formatListPreview(formatted, maxImporters)}`;
  });
  const out: string[] = [];
  appendBudgetedSection(out, `## Symbol Importers (${symHits.length} symbol(s))`, items, maxSymbols, charBudget, "symbols");
  return out;
}

function renderCompactAreaCard(graph: GraphIR, info: FileInfo, nq: string): string[] {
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
  if (nq) {
    for (const t of info.types) {
      if (normQuery(t.name).includes(nq)) addSym(`t:${t.name}`, `  L${t.line} ${t.kind} ${t.name}`);
    }
    for (const fn of info.functions) {
      if (!fn.topLevel && fn.access !== "public") continue;
      const full = fn.owner ? `${fn.owner}.${fn.name}` : fn.name;
      if (normQuery(fn.name).includes(nq) || normQuery(full).includes(nq)) addSym(`f:${full}`, `  L${fn.line} fn ${full}`);
    }
    for (const c of [...info.publicConstants, ...info.highEntropyConstants]) {
      if (normQuery(c.name).includes(nq)) addSym(`v:${c.name}`, `  L${c.line} const ${c.name}`);
    }
    for (const d of info.publicDecls) {
      if ((d.kind === "var" || d.kind === "const" || d.kind === "reexport") && normQuery(d.name).includes(nq)) {
        addSym(`v:${d.name}`, `  L${d.line} ${d.kind} ${d.name}`);
      }
    }
    for (const p of info.typeStoredProps) {
      if (p.inLocalType || !normQuery(p.name).includes(nq)) continue;
      const full = p.ownerType ? `${p.ownerType}.${p.name}` : p.name;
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

function renderAreaFileCard(graph: GraphIR, info: FileInfo, nq: string, compact: boolean): string[] {
  if (compact) return renderCompactAreaCard(graph, info, nq);
  const out: string[] = ["", `## ${info.path} [${info.layer ?? "UNASSIGNED"}, ${info.loc}L]`];
  if (info.capabilities.length > 0) out.push(`  capabilities: ${info.capabilities.map((c) => c.id).join(", ")}`);
  const usesList = ownGet(graph.uses, info.path) ?? [];
  const usedByList = sortProdFirst(graph, ownGet(graph.usedBy, info.path) ?? []);
  out.push(`  uses: ${formatListPreview(usesList, 12)}`);
  out.push(`  used_by: ${formatListPreview(usedByList, 15)}`);

  const symRank = (nm: string, pub: boolean): number => {
    const nn = normQuery(nm);
    if (nq && nn === nq) return 0;
    if (nq && nn.includes(nq)) return 1;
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
  const matchConsts = nq ? allConsts.filter((c) => normQuery(c.name).includes(nq)) : [];

  for (const t of sortedTypes.slice(0, 10)) {
    const fields = info.typeStoredProps
      .filter((p) => p.ownerType === t.name && p.ownerLine === t.line)
      .map((p) => (p.type === "<inferred>" ? p.name : `${p.name}: ${p.type}`))
      .slice(0, 8);
    const tag = t.isDataModel ? (t.isFrozenModel ? " [frozen model]" : " [model]") : "";
    out.push(`    L${t.line} ${t.access} ${t.kind} ${t.name}${tag}${fields.length ? ` (${fields.join(", ")})` : ""}`);
  }
  if (sortedTypes.length > 10) out.push(`    ... +${sortedTypes.length - 10} more types`);
  for (const fn of pubFns.slice(0, 12)) {
    const eff = fn.effects.length > 0 ? ` [${fn.effects.join(",")}]` : "";
    const ownerPfx = fn.owner ? `${fn.owner}.` : "";
    const cleanSig = fn.sig.replace(/ -> unknown$/, "");
    const sigPart = cleanSig.startsWith("(") || cleanSig.startsWith("<") ? `${fn.name}${cleanSig}` : cleanSig;
    out.push(`    L${fn.line} ${fn.access} ${ownerPfx}${sigPart}${eff}`);
  }
  if (pubFns.length > 12) out.push(`    ... +${pubFns.length - 12} more functions`);
  const seenVal = new Set<string>();
  for (const c of matchConsts) {
    if (seenVal.has(c.name)) continue;
    seenVal.add(c.name);
    out.push(`    L${c.line} const ${c.name}`);
    if (seenVal.size >= 6) break;
  }
  if (nq) {
    for (const d of info.publicDecls) {
      if ((d.kind !== "var" && d.kind !== "const" && d.kind !== "reexport") || !normQuery(d.name).includes(nq)) continue;
      if (seenVal.has(d.name)) continue;
      seenVal.add(d.name);
      out.push(`    L${d.line} ${d.kind} ${d.name}`);
      if (seenVal.size >= 8) break;
    }
    let propShown = 0;
    for (const p of info.typeStoredProps) {
      if (p.inLocalType || !normQuery(p.name).includes(nq)) continue;
      if (!p.ownerType && seenVal.has(p.name)) continue;
      const full = p.ownerType ? `${p.ownerType}.${p.name}` : p.name;
      out.push(p.type === "<inferred>" ? `    L${p.line} field ${full}` : `    L${p.line} field ${full}: ${p.type}`);
      propShown += 1;
      if (propShown >= 6) break;
    }
  }
  return out;
}

export function renderArea(graph: GraphIR, topic: string): string {
  const { q, filePart, symPart } = parseTargetQuery(topic);
  const nq = symPart || q;
  const matched = matchAreaFiles(graph, topic);
  const compact = matched.length > 5;
  const limit = compact ? 16 : 25;

  const lines: string[] = [`# Area Card: '${topic}' (${matched.length} file(s))`];
  let shown = 0;
  let cardChars = lines[0]!.length + 1;
  for (const info of matched.slice(0, limit)) {
    const useCompact = compact || (matched.length > 1 && isTestFile(graph, info.path));
    let card = renderAreaFileCard(graph, info, nq, useCompact);
    let cardLen = card.reduce((acc, l) => acc + l.length + 1, 0);
    if (!useCompact && shown > 0 && cardChars + cardLen > AREA_CARDS_BUDGET) {
      card = renderCompactAreaCard(graph, info, nq);
      cardLen = card.reduce((acc, l) => acc + l.length + 1, 0);
    }
    if (shown > 0 && cardChars + cardLen > AREA_CARDS_BUDGET) break;
    lines.push(...card);
    cardChars += cardLen;
    shown += 1;
  }
  if (matched.length > shown) lines.push("", `... +${matched.length - shown} more files`);
  lines.push(
    ...renderSymbolImportersLines(graph, q, filePart, symPart, {
      maxSymbols: compact ? 10 : 12,
      maxImporters: compact ? 8 : 10,
      charBudget: 950,
    }),
  );
  return `${lines.join("\n")}\n`;
}
