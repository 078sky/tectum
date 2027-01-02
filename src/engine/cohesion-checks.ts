/** Language-agnostic module cohesion gate: detects high-fan-in grab-bag modules via bipartite consumer-symbol clusters. */

import { isTestFilePath } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { FileInfo, GraphIR } from "../core/ir.ts";

export const DEFAULT_MIN_COHESION_FAN_IN = 6;
export const DEFAULT_MAX_COHESION_COMPONENTS = 2;
const MAX_DOMINANT_CLUSTER_SHARE = 0.7;
const HEADER_EXT_RE = /\.(?:h|hh|hpp|hxx|inl|ipp|metalh)$/i;
const IDENT_RE = /\b[A-Za-z_][A-Za-z0-9_]*\b/g;

function normalizeOwnerOrSymbol(raw: string): string {
  const dot = raw.indexOf(".");
  const base = dot >= 0 ? raw.slice(0, dot) : raw;
  const noImpl = base.endsWith("::Impl") ? base.slice(0, -6) : base;
  const col = noImpl.lastIndexOf("::");
  return col >= 0 ? noImpl.slice(col + 2) : noImpl;
}

function collectConsumerSymbolUsage(
  graph: GraphIR,
  isExcluded: (rel: string) => boolean,
): Map<string, Map<string, Set<string>>> {
  const byTarget = new Map<string, Map<string, Set<string>>>();
  const addUse = (tgt: string, src: string, sym: string): void => {
    if (!tgt || !src || tgt === src || !sym || isExcluded(tgt) || isExcluded(src)) return;
    let consMap = byTarget.get(tgt);
    if (!consMap) {
      consMap = new Map();
      byTarget.set(tgt, consMap);
    }
    let syms = consMap.get(src);
    if (!syms) {
      syms = new Set();
      consMap.set(src, syms);
    }
    syms.add(sym);
  };

  for (const edge of graph.edges) {
    if (edge.from === edge.to) continue;
    for (const rawEntry of edge.symbols) {
      for (const part of rawEntry.split(",")) {
        const cleaned = part.trim().replace(/^type\s+/, "").replace(/\s+as\s+.*$/, "").trim();
        if (!cleaned || cleaned === "*" || cleaned.startsWith("* as ") || HEADER_EXT_RE.test(cleaned)) continue;
        addUse(edge.to, edge.from, normalizeOwnerOrSymbol(cleaned));
      }
    }
  }

  for (const ce of graph.callEdges) {
    if (!ce.toFile || !ce.fromFile || ce.toFile === ce.fromFile) continue;
    const sym = normalizeOwnerOrSymbol(ce.toFn);
    if (sym) addUse(ce.toFile, ce.fromFile, sym);
  }
  return byTarget;
}

function collectInternalSymbolLinks(info: FileInfo): Map<string, Set<string>> {
  const links = new Map<string, Set<string>>();
  const addLink = (a: string, b: string): void => {
    if (!a || !b || a === b) return;
    let sa = links.get(a);
    if (!sa) { sa = new Set(); links.set(a, sa); }
    let sb = links.get(b);
    if (!sb) { sb = new Set(); links.set(b, sb); }
    sa.add(b);
    sb.add(a);
  };

  const ownNames = new Set<string>();
  for (const fn of info.functions) {
    ownNames.add(fn.owner ? normalizeOwnerOrSymbol(fn.owner) : fn.name);
  }
  for (const t of info.types) {
    ownNames.add(normalizeOwnerOrSymbol(t.name));
    if (t.simpleName && t.simpleName !== "Impl") ownNames.add(t.simpleName);
  }
  for (const c of info.publicConstants) {
    if (c.name) ownNames.add(c.name);
  }

  for (const fn of info.functions) {
    const srcSym = fn.owner ? normalizeOwnerOrSymbol(fn.owner) : fn.name;
    for (const call of fn.calls) {
      const cn = normalizeOwnerOrSymbol(call);
      if (ownNames.has(cn)) addLink(srcSym, cn);
    }
    for (const ty of [...fn.paramTypes, fn.returnType]) {
      for (const m of ty.matchAll(IDENT_RE)) {
        if (ownNames.has(m[0])) addLink(srcSym, m[0]);
      }
    }
  }
  for (const p of info.typeStoredProps) {
    if (!p.ownerType) continue;
    const ownT = normalizeOwnerOrSymbol(p.ownerType);
    if (!ownNames.has(ownT)) continue;
    for (const m of p.type.matchAll(IDENT_RE)) {
      if (ownNames.has(m[0])) addLink(ownT, m[0]);
    }
  }
  for (const t of info.types) {
    const ownT = normalizeOwnerOrSymbol(t.name);
    for (const b of t.bases) {
      const bn = normalizeOwnerOrSymbol(b);
      if (ownNames.has(bn)) addLink(ownT, bn);
    }
  }
  return links;
}

interface ConsumerCluster {
  readonly consumerCount: number;
  readonly symbols: readonly string[];
}

function partitionConsumerClusters(
  consMap: ReadonlyMap<string, ReadonlySet<string>>,
  internalLinks: ReadonlyMap<string, ReadonlySet<string>>,
): ConsumerCluster[] {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    if (!parent.has(x)) parent.set(x, x);
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root)!;
    let cur = x;
    while (cur !== root) {
      const next = parent.get(cur)!;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };

  for (const [s1, nbrs] of internalLinks) {
    for (const s2 of nbrs) union(`S:${s1}`, `S:${s2}`);
  }
  for (const [consumer, syms] of consMap) {
    for (const sym of syms) union(`C:${consumer}`, `S:${sym}`);
  }

  const byRoot = new Map<string, { consumers: number; syms: Set<string> }>();
  for (const [consumer, syms] of consMap) {
    const r = find(`C:${consumer}`);
    let bucket = byRoot.get(r);
    if (!bucket) {
      bucket = { consumers: 0, syms: new Set() };
      byRoot.set(r, bucket);
    }
    bucket.consumers += 1;
    for (const s of syms) bucket.syms.add(s);
  }

  return [...byRoot.values()]
    .map((b) => ({ consumerCount: b.consumers, symbols: [...b.syms].sort(cmpStr) }))
    .sort((a, b) => b.consumerCount - a.consumerCount || cmpStr(a.symbols[0] ?? "", b.symbols[0] ?? ""));
}

export function checkLowCohesionModules(
  graph: GraphIR,
  minFanIn: number,
  maxComponents: number,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  const isExcluded = (rel: string): boolean => isTestFilePath(rel) || Boolean(isTestOnlyFile?.(rel));
  const byTarget = collectConsumerSymbolUsage(graph, isExcluded);

  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    if (isExcluded(rel)) continue;
    const info = graph.files[rel]!;
    // Skip pure re-export barrels/facades that declare no functions or types of their own.
    if (info.functions.length === 0 && info.types.length === 0) continue;
    const consMap = byTarget.get(rel);
    if (!consMap || consMap.size < minFanIn) continue;

    const clusters = partitionConsumerClusters(consMap, collectInternalSymbolLinks(info));
    const sigClusters = clusters.filter((c) => c.consumerCount >= 2);
    if (sigClusters.length <= maxComponents) continue;

    const dominantShare = (clusters[0]?.consumerCount ?? 0) / consMap.size;
    if (dominantShare > MAX_DOMINANT_CLUSTER_SHARE) continue;

    const domPct = Math.round(dominantShare * 100);
    const preview = sigClusters
      .slice(0, 5)
      .map((c) => {
        const s = c.symbols.slice(0, 3).join(", ") + (c.symbols.length > 3 ? ", ..." : "");
        return `${c.consumerCount} files: [${s}]`;
      })
      .join("; ");
    addV(
      "low_cohesion_module",
      `${rel} has low cohesion (${consMap.size} consumers split into ${sigClusters.length} disjoint clusters, largest ${domPct}%): ${preview} | FIX: Split '${rel}' into focused single-domain modules per consumer cluster.`,
    );
  }
}
