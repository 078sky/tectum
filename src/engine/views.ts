// @capability: engine.views
/** Compact agent-oriented projections over ONE GraphIR: `compact`, `area`, and `flow` (Dataflow + State R/W + Loop-I/O). */

import { cmpStr } from "../core/graph.ts";
import type { CallEdge, DoorNode, FileInfo, GraphIR, JsonObject, StateNode } from "../core/ir.ts";
import { matchAreaFiles, renderArea } from "./views-area.ts";
import {
  appendBudgetedSection,
  collectSubtypesMap,
  fileMatchesPart,
  filterSubtypesForType,
  isExactSymPath,
  isProdLoopIoEdge,
  isTestFile,
  normQuery,
  normSymPath,
  ownGet,
  parseTargetQuery,
  renderCompactDomainModels,
  renderCompactLayerSummary,
  renderCompactRulesSummary,
  renderSymbolImportersLines,
} from "./views-query.ts";

export { matchAreaFiles, renderArea };

const FLOW_INCOMING_BUDGET = 1550;
const FLOW_DIRECT_BUDGET = 800;
const FLOW_DEFS_BUDGET = 700;
const FLOW_SUBTYPES_BUDGET = 600;
const FLOW_IMPORTERS_BUDGET = 700;

function isExactSymName(qualified: string, symQ: string): boolean {
  return isExactSymPath(qualified, symQ);
}

function formatCallArgs(argTypes: readonly string[]): string {
  if (argTypes.length === 0) return "()";
  if (argTypes.every((t) => t === "unknown")) return `(${argTypes.length} arg${argTypes.length === 1 ? "" : "s"})`;
  const joined = argTypes.join(", ");
  if (joined.length > 48) return `(${argTypes.length} arg${argTypes.length === 1 ? "" : "s"})`;
  return `(${joined})`;
}

function formatReturnSuffix(returnType: string): string {
  return returnType === "unknown" ? "" : ` -> ${returnType}`;
}

export function renderCompact(graph: GraphIR, contract: JsonObject): string {
  const prodFiles = Object.values(graph.files).filter((f) => !isTestFile(graph, f.path));
  const multiWriters = graph.states.filter((s) => new Set(s.writers.map((w) => w.file)).size > 1);
  const loopIo = graph.callEdges.filter((e) => isProdLoopIoEdge(graph, e));
  const lines: string[] = [
    `# Tectum Map (${Object.keys(graph.files).length} files, ${graph.edges.length} edges, ${graph.doors.length} doors, ${graph.states.length} states)`,
    ...renderCompactRulesSummary(contract),
    "",
    "## Layers",
    ...renderCompactLayerSummary(graph),
    ...renderCompactDomainModels(graph, contract),
  ];

  const caps = contract.capabilities;
  if (caps && typeof caps === "object" && !Array.isArray(caps)) {
    const capEntries = Object.entries(caps as Record<string, unknown>).sort((a, b) => cmpStr(a[0], b[0]));
    if (capEntries.length > 0) {
      lines.push("", "## Capabilities");
      for (const [cid, spec] of capEntries) {
        const owner = spec && typeof spec === "object" && "owner_layer" in spec ? String((spec as JsonObject).owner_layer) : "?";
        const scope = spec && typeof spec === "object" && "scope" in spec ? String((spec as JsonObject).scope) : "";
        lines.push(`  - ${cid} [${owner}]${scope ? ` — ${scope}` : ""}`);
      }
    }
  }

  if (graph.doors.length > 0) {
    lines.push("", `## Entry Doors (${graph.doors.length})`);
    for (const d of graph.doors.slice(0, 20)) {
      const route = d.routeOrCommand ? ` (${d.routeOrCommand})` : "";
      lines.push(`  - [${d.kind}] ${d.file}:${d.line} ${d.symbol}${route}`);
    }
    if (graph.doors.length > 20) lines.push(`  ... +${graph.doors.length - 20} more (run 'tectum flow' to inspect)`);
  }

  const hubs = prodFiles
    .map((f) => ({ path: f.path, inDeg: (ownGet(graph.usedBy, f.path) ?? []).length, outDeg: (ownGet(graph.uses, f.path) ?? []).length }))
    .filter((h) => h.inDeg >= 2)
    .sort((a, b) => b.inDeg - a.inDeg || cmpStr(a.path, b.path))
    .slice(0, 10);
  if (hubs.length > 0) {
    lines.push("", "## Top Hubs (fan-in)");
    for (const h of hubs) lines.push(`  - ${h.path} (in=${h.inDeg}, out=${h.outDeg})`);
  }

  lines.push(
    "",
    "## Dataflow Signals",
    `  - Multi-writer states: ${multiWriters.length}`,
    `  - Loop-I/O hot-spots: ${loopIo.length}`,
    `  - Call edges tracked: ${graph.callEdges.length}`,
  );
  return `${lines.join("\n")}\n`;
}

function buildCallIndex(callEdges: readonly CallEdge[]): Map<string, CallEdge[]> {
  const byFrom = new Map<string, CallEdge[]>();
  for (const e of callEdges) {
    const k = `${e.fromFile}\0${e.fromFn}`;
    const arr = byFrom.get(k) ?? [];
    arr.push(e);
    byFrom.set(k, arr);
  }
  return byFrom;
}

function traceDoorLines(
  door: DoorNode,
  graph: GraphIR,
  byFrom: ReadonlyMap<string, CallEdge[]>,
  maxDepth = 4,
): string[] {
  const out: string[] = [];
  const fCalls = graph.callEdges.filter((c) => c.fromFile === door.file);
  const startEdges =
    door.endLine !== undefined && door.endLine >= door.line
      ? fCalls.filter((c) => c.line >= door.line && c.line <= door.endLine!)
      : door.symbol !== "<module>" && door.symbol !== "<cli>"
        ? fCalls.filter((c) => c.fromFn === door.symbol)
        : fCalls.filter((c) => c.fromFn === "<module>" || (c.line >= door.line && c.line <= door.line + 25));
  const visited = new Set<string>();

  const dedupTargets = (edges: readonly CallEdge[]): CallEdge[] => {
    const seen = new Set<string>();
    const res: CallEdge[] = [];
    for (const e of edges) {
      const k = `${e.toFile}\0${e.toFn}`;
      if (seen.has(k)) continue;
      seen.add(k);
      res.push(e);
    }
    return res;
  };

  const walk = (edge: CallEdge, depth: number): void => {
    const indent = "  ".repeat(depth + 1);
    const flags: string[] = [];
    if (isProdLoopIoEdge(graph, edge)) flags.push("LOOP-IO!");
    else if (edge.inLoop) flags.push("loop");
    if (edge.effects.length > 0) flags.push(`effects:${edge.effects.join(",")}`);
    if (isBoundaryTypeHoleEdge(graph, edge)) flags.push("TYPE-HOLE:any");
    const layer = ownGet(graph.files, edge.toFile)?.layer ?? "?";
    const flagStr = flags.length > 0 ? ` [${flags.join(" | ")}]` : "";
    out.push(`${indent}-> ${edge.toFile}:${edge.toFn}${formatCallArgs(edge.argTypes)}${formatReturnSuffix(edge.returnType)} (${layer})${flagStr}`);
    const key = `${edge.toFile}\0${edge.toFn}`;
    if (depth >= maxDepth || visited.has(key)) return;
    visited.add(key);
    for (const next of dedupTargets(byFrom.get(key) ?? []).slice(0, 5)) walk(next, depth + 1);
  };

  for (const edge of dedupTargets(startEdges).slice(0, 5)) walk(edge, 1);
  return out;
}

const UNTYPED_JS_EXT_RE = /\.[cm]?jsx?$/i;
function isBoundaryTypeHoleEdge(graph: GraphIR, c: CallEdge): boolean {
  if (c.fromFile === c.toFile || isTestFile(graph, c.fromFile)) return false;
  if (UNTYPED_JS_EXT_RE.test(c.fromFile) && UNTYPED_JS_EXT_RE.test(c.toFile)) return false;
  return c.returnType === "any" || c.argTypes.includes("any");
}

function formatStateLine(s: StateNode): string {
  const wFiles = [...new Set(s.writers.map((w) => `${w.file}:${w.fn}`))].sort(cmpStr);
  const rFiles = [...new Set(s.readers.map((r) => `${r.file}:${r.fn}`))].sort(cmpStr);
  const distinctWriterFiles = new Set(s.writers.map((w) => w.file)).size;
  const badge = distinctWriterFiles > 1 ? " [MULTI-WRITER!]" : "";
  return `  - ${s.name} (${s.file}:${s.line}, ${s.kind}: ${s.type})${badge}\n      WRITE[${wFiles.length}]: ${wFiles.slice(0, 6).join(", ") || "none"}\n      READ[${rFiles.length}]:  ${rFiles.slice(0, 6).join(", ") || "none"}`;
}

const SOURCE_FILE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|pyi?|jsonc?|ya?ml|toml|md|html?|css|scss|sql|sh|rs|go|java|kt|swift|rb|php|c|cc|cpp|cxx|h|hh|hpp|hxx|inl|ipp|ixx|cppm|ccm|mm|m|metal|metalh)$/i;

function isLikelyFileQuery(graph: GraphIR, q: string, filePart: string, symPart: string): boolean {
  if (symPart || filePart || !q) return false;
  if (q.includes("/")) return true;
  if (!SOURCE_FILE_EXT_RE.test(q)) return false;
  return Object.keys(graph.files).some((p) => fileMatchesPart(graph, p, q));
}

function collectMatchingDefinitions(
  graph: GraphIR,
  q: string,
  filePart: string,
  symPart: string,
): { readonly lines: string[]; readonly hasProdDef: boolean } {
  const defs: { readonly isTest: boolean; readonly exact: boolean; readonly kindOrder: number; readonly file: string; readonly lineNum: number; readonly line: string }[] = [];
  const seenFileScope = new Set<string>();
  const seenFnKeys = new Set<string>();
  const isFileQuery = isLikelyFileQuery(graph, q, filePart, symPart);
  const effFilePart = filePart || (isFileQuery ? q : "");
  const symQ = isFileQuery ? "" : normSymPath(symPart || q);
  const dottedSymQ = symQ.includes(".");
  const lastDot = symQ.lastIndexOf(".");
  const qOwner = lastDot > 0 ? symQ.slice(0, lastDot) : "";
  const qField = lastDot > 0 ? symQ.slice(lastDot + 1) : "";
  for (const info of Object.values(graph.files)) {
    if (effFilePart && !fileMatchesPart(graph, info.path, effFilePart)) continue;
    const isTest = isTestFile(graph, info.path);
    for (const t of info.types) {
      if (!symQ || normSymPath(t.name).includes(symQ)) {
        defs.push({ isTest, exact: !symQ || isExactSymName(t.name, symQ), kindOrder: 0, file: info.path, lineNum: t.line, line: `  - ${info.path}:${t.line} ${t.kind} ${t.name}` });
      }
    }
    const seenFnLine = new Set<string>();
    for (const fn of info.functions) {
      if (isFileQuery && fn.access !== "public" && !fn.topLevel) continue;
      const full = fn.owner ? `${fn.owner}.${fn.name}` : fn.name;
      seenFnKeys.add(`${info.path}:${full}`);
      if (!symQ || normQuery(fn.name).includes(symQ) || (dottedSymQ && normSymPath(full).includes(symQ))) {
        seenFnLine.add(`${info.path}:${fn.line}:${normQuery(fn.name)}`);
        defs.push({ isTest, exact: !symQ || normQuery(fn.name) === symQ || isExactSymName(full, symQ), kindOrder: 0, file: info.path, lineNum: fn.line, line: `  - ${info.path}:${fn.line} fn ${full}` });
      }
    }
    if (isFileQuery) continue;
    for (const c of info.publicConstants) {
      if (normQuery(c.name).includes(symQ)) {
        seenFileScope.add(`${info.path}:${c.name}`);
        defs.push({ isTest, exact: normQuery(c.name) === symQ, kindOrder: 1, file: info.path, lineNum: c.line, line: `  - ${info.path}:${c.line} const ${c.name}` });
      }
    }
    for (const d of info.publicDecls) {
      const isQualFn = d.kind === "function" && d.name.includes("::");
      if ((d.kind !== "var" && d.kind !== "const" && d.kind !== "reexport" && d.kind !== "method" && !isQualFn) || !normSymPath(d.name).includes(symQ)) continue;
      const key = `${info.path}:${d.name}`;
      if (seenFileScope.has(key) || (d.kind === "method" && seenFnKeys.has(key))) continue;
      if (isQualFn) {
        const leaf = d.name.slice(d.name.lastIndexOf("::") + 2);
        if (seenFnLine.has(`${info.path}:${d.line}:${normQuery(leaf)}`)) continue;
        seenFnLine.add(`${info.path}:${d.line}:${normQuery(leaf)}`);
      }
      seenFileScope.add(key);
      defs.push({ isTest, exact: isExactSymName(d.name, symQ), kindOrder: d.kind === "method" || isQualFn ? 0 : 1, file: info.path, lineNum: d.line, line: `  - ${info.path}:${d.line} ${isQualFn ? "fn" : d.kind} ${d.name}` });
    }
    for (const p of info.typeStoredProps) {
      if (p.inLocalType) continue;
      const full = p.ownerType ? `${p.ownerType}.${p.name}` : p.name;
      // Match `Owner.field` / `ns::Owner::field` only when the trailing segment matches the field name, so C++ `ns::Type` queries don't flood fields.
      const ownerFieldHit = p.ownerType !== null && Boolean(qOwner && qField) && normSymPath(p.ownerType).includes(qOwner) && normQuery(p.name).includes(qField);
      if (!normQuery(p.name).includes(symQ) && !ownerFieldHit) continue;
      if (!p.ownerType && seenFileScope.has(`${info.path}:${p.name}`)) continue;
      defs.push({
        isTest,
        exact: normQuery(p.name) === symQ || (ownerFieldHit && isExactSymName(full, symQ)),
        kindOrder: 2,
        file: info.path,
        lineNum: p.line,
        line: `  - ${info.path}:${p.line} field ${full}`,
      });
    }
  }
  defs.sort(
    (a, b) =>
      Number(a.isTest) - Number(b.isTest) ||
      Number(!a.exact) - Number(!b.exact) ||
      a.kindOrder - b.kindOrder ||
      cmpStr(a.file, b.file) ||
      a.lineNum - b.lineNum,
  );
  const out: string[] = [];
  appendBudgetedSection(
    out,
    `## Definitions (${defs.length})`,
    defs.map((d) => d.line),
    12,
    FLOW_DEFS_BUDGET,
    "definitions",
  );
  return { lines: out, hasProdDef: defs.some((d) => !d.isTest) };
}

function collectMatchingSubtypes(graph: GraphIR, q: string, filePart: string, symPart: string): string[] {
  const isFileQuery = isLikelyFileQuery(graph, q, filePart, symPart);
  const effFilePart = filePart || (isFileQuery ? q : "");
  const symQ = isFileQuery ? "" : normSymPath(symPart || q);
  const subtypesMap = collectSubtypesMap(graph);
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const info of Object.values(graph.files)) {
    if (effFilePart && !fileMatchesPart(graph, info.path, effFilePart)) continue;
    for (const t of info.types) {
      if (symQ && !normSymPath(t.name).includes(symQ)) continue;
      const subs = filterSubtypesForType(graph, info, t, subtypesMap);
      for (const s of subs) {
        const key = `${s.file}:${s.line}:${s.name}->${t.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const tg = isTestFile(graph, s.file) ? " [test]" : "";
        lines.push(`  - ${s.file}:${s.line} ${s.kind} ${s.name} -> ${t.name}${tg}`);
      }
    }
  }
  const out: string[] = [];
  appendBudgetedSection(out, `## Subtypes / Implementations (${lines.length})`, lines, 12, FLOW_SUBTYPES_BUDGET, "subtypes");
  return out;
}

function spreadDistinctCallerFiles(edges: readonly CallEdge[], graph: GraphIR, targetSym: string): CallEdge[] {
  // Keep ALL production callers strictly ahead of `[test]` callers before distinct-file spreading (#84).
  const spreadGroup = (group: readonly CallEdge[]): CallEdge[] => {
    const firsts: CallEdge[] = [];
    const repeats: CallEdge[] = [];
    const seen = new Set<string>();
    for (const c of group) {
      const bucketKey = `${Number(!isExactSymName(c.toFn, targetSym))}:${Number(c.fromFile === c.toFile)}:${c.fromFile}`;
      if (seen.has(bucketKey)) repeats.push(c);
      else {
        seen.add(bucketKey);
        firsts.push(c);
      }
    }
    return [...firsts, ...repeats];
  };
  const prod = edges.filter((c) => !isTestFile(graph, c.fromFile));
  const tests = edges.filter((c) => isTestFile(graph, c.fromFile));
  return [...spreadGroup(prod), ...spreadGroup(tests)];
}

function formatIncomingCallerLines(edges: readonly CallEdge[], graph: GraphIR): { readonly lines: string[]; readonly weights: number[] } {
  const lines: string[] = [];
  const weights: number[] = [];
  const testCounts = new Map<string, number>();
  const testHidden = new Map<string, number>();
  for (const c of edges) {
    if (isTestFile(graph, c.fromFile)) {
      const seen = testCounts.get(c.fromFile) ?? 0;
      if (seen >= 2) {
        testHidden.set(c.fromFile, (testHidden.get(c.fromFile) ?? 0) + 1);
        continue;
      }
      testCounts.set(c.fromFile, seen + 1);
    }
    const lp = c.inLoop ? " [LOOP]" : "";
    const tg = isTestFile(graph, c.fromFile) ? " [test]" : "";
    lines.push(`  - ${c.fromFile}:${c.line} ${c.fromFn} -> ${c.toFile}:${c.toFn}${formatCallArgs(c.argTypes)}${lp}${tg}`);
    weights.push(1);
  }
  for (const [tf, n] of testHidden) {
    lines.push(`  - ... (+${n} more test callers in ${tf})`);
    weights.push(n);
  }
  return { lines, weights };
}

export function matchFlowData(
  graph: GraphIR,
  target?: string,
): { readonly target: string | null; readonly doors: DoorNode[]; readonly states: StateNode[]; readonly callEdges: CallEdge[] } {
  const { q, filePart, symPart } = parseTargetQuery(target);
  const qSym = normSymPath(q);
  const symPartNorm = normSymPath(symPart);
  const matchesQ = (s: string): boolean => !q || normQuery(s).includes(q);
  const matchesSym = (s: string): boolean => !qSym || normSymPath(s).includes(qSym);
  const matchesEnd = (file: string, fn: string): boolean =>
    filePart && symPart ? fileMatchesPart(graph, file, filePart) && normSymPath(fn).includes(symPartNorm) : matchesQ(file) || matchesSym(fn);
  const isFileQuery = isLikelyFileQuery(graph, q, filePart, symPart);
  return {
    target: target ?? null,
    doors: graph.doors.filter((d) => matchesEnd(d.file, d.symbol) || matchesQ(d.routeOrCommand ?? "")),
    states: graph.states.filter(
      (s) =>
        matchesEnd(s.file, s.name) ||
        (!filePart && (s.writers.some((w) => matchesQ(w.file)) || (!isFileQuery && s.readers.some((r) => matchesQ(r.file))))),
    ),
    callEdges: graph.callEdges.filter((c) => matchesEnd(c.fromFile, c.fromFn) || matchesEnd(c.toFile, c.toFn)),
  };
}

function extractEnclosingOwnerQuery(
  graph: GraphIR,
  target: string | undefined,
  q: string,
  filePart: string,
  symPart: string,
): { readonly ownerRaw: string; readonly ownerQ: string } {
  const normT = !filePart && !symPart && !isLikelyFileQuery(graph, q, filePart, symPart) ? (target ?? "").replaceAll("::", ".") : "";
  const dotIdx = normT ? normT.lastIndexOf(".") : -1;
  const ownerRaw = dotIdx > 0 ? normT.slice(0, dotIdx).trim() : "";
  return { ownerRaw, ownerQ: ownerRaw ? normSymPath(ownerRaw) : "" };
}

function appendFlowTargetDetails(
  lines: string[],
  graph: GraphIR,
  target: string | undefined,
  q: string,
  filePart: string,
  symPart: string,
  doorsLen: number,
  statesLen: number,
): void {
  const targetSym = normSymPath(symPart || q);
  const qSym = normSymPath(q);
  const symPartNorm = normSymPath(symPart);
  const matchesQ = (s: string): boolean => !q || normQuery(s).includes(q);
  const matchesSym = (s: string): boolean => !qSym || normSymPath(s).includes(qSym);
  const matchesEdgeEnd = (file: string, fn: string): boolean =>
    filePart && symPart ? fileMatchesPart(graph, file, filePart) && normSymPath(fn).includes(symPartNorm) : matchesQ(file) || matchesSym(fn);
  const incomingSorted = graph.callEdges
    .filter((c) => matchesEdgeEnd(c.toFile, c.toFn) && !(c.fromFile === c.toFile && !matchesSym(c.toFn)))
    .sort(
      (a, b) =>
        Number(isTestFile(graph, a.fromFile)) - Number(isTestFile(graph, b.fromFile)) ||
        Number(!isExactSymName(a.toFn, targetSym)) - Number(!isExactSymName(b.toFn, targetSym)) ||
        Number(a.fromFile === a.toFile) - Number(b.fromFile === b.toFile) ||
        cmpStr(a.fromFile, b.fromFile) ||
        a.line - b.line,
    );
  const incoming = spreadDistinctCallerFiles(incomingSorted, graph, targetSym);
  const incomingFmt = formatIncomingCallerLines(incoming, graph);
  appendBudgetedSection(lines, `## Incoming Callers (${incoming.length})`, incomingFmt.lines, 18, FLOW_INCOMING_BUDGET, "incoming callers", incomingFmt.weights);
  const { lines: defLines, hasProdDef } = collectMatchingDefinitions(graph, q, filePart, symPart);
  let directCount = 0;
  if (doorsLen === 0) {
    const directCalls = graph.callEdges
      .filter((c) => matchesEdgeEnd(c.fromFile, c.fromFn) && (!hasProdDef || !isTestFile(graph, c.fromFile)))
      .sort(
        (a, b) =>
          Number(isTestFile(graph, a.fromFile)) - Number(isTestFile(graph, b.fromFile)) ||
          Number(!isExactSymName(a.fromFn, targetSym)) - Number(!isExactSymName(b.fromFn, targetSym)) ||
          cmpStr(a.fromFile, b.fromFile) ||
          a.line - b.line,
      );
    directCount = directCalls.length;
    appendBudgetedSection(
      lines,
      "## Direct Call Chains",
      directCalls.map((c) => {
        const eff = c.effects.length > 0 ? ` [${c.effects.join(",")}]` : "";
        const lp = c.inLoop ? " [LOOP]" : "";
        return `  - ${c.fromFile}:${c.line} ${c.fromFn} -> ${c.toFile}:${c.toFn}${formatCallArgs(c.argTypes)}${formatReturnSuffix(c.returnType)}${eff}${lp}`;
      }),
      12,
      FLOW_DIRECT_BUDGET,
      "direct calls",
    );
  }
  const { ownerRaw, ownerQ } = extractEnclosingOwnerQuery(graph, target, q, filePart, symPart);
  const ownerIsType = Boolean(ownerQ) && Object.values(graph.files).some((fi) => fi.types.some((t) => isExactSymName(t.name, ownerQ)));
  if (ownerQ && ownerIsType && doorsLen === 0 && statesLen === 0 && incoming.length === 0 && directCount === 0) {
    const ownerIncoming = spreadDistinctCallerFiles(
      graph.callEdges
        .filter((c) => c.fromFile !== c.toFile && (isExactSymName(c.toFn, ownerQ) || normSymPath(c.toFn).startsWith(`${ownerQ}.`) || normSymPath(c.toFn).includes(`.${ownerQ}.`)))
        .sort((a, b) => Number(isTestFile(graph, a.fromFile)) - Number(isTestFile(graph, b.fromFile)) || cmpStr(a.fromFile, b.fromFile) || a.line - b.line),
      graph,
      ownerQ,
    );
    const ownerFmt = formatIncomingCallerLines(ownerIncoming, graph);
    appendBudgetedSection(lines, `## Enclosing Class Callers ('${ownerRaw}', ${ownerIncoming.length})`, ownerFmt.lines, 12, FLOW_INCOMING_BUDGET, "enclosing class callers", ownerFmt.weights);
  }
  lines.push(...defLines);
  lines.push(...collectMatchingSubtypes(graph, q, filePart, symPart));
  const effImpFilePart = filePart || (isLikelyFileQuery(graph, q, filePart, symPart) ? q : "");
  const symImp = renderSymbolImportersLines(graph, q, effImpFilePart, symPart, { maxSymbols: 10, maxImporters: 10, charBudget: FLOW_IMPORTERS_BUDGET });
  lines.push(...(symImp.length > 0 || !ownerIsType ? symImp : renderSymbolImportersLines(graph, ownerQ, "", "", { maxSymbols: 10, maxImporters: 10, charBudget: FLOW_IMPORTERS_BUDGET })));
}

export function renderFlow(graph: GraphIR, target?: string): string {
  const { q, filePart, symPart } = parseTargetQuery(target);
  const byFrom = buildCallIndex(graph.callEdges);

  const matched = matchFlowData(graph, target);
  const doors = matched.doors;
  const states = matched.states;
  const loopIo = matched.callEdges.filter((c) => isProdLoopIoEdge(graph, c));
  const typeHoles = matched.callEdges.filter((c) => isBoundaryTypeHoleEdge(graph, c));

  const title = target ? `# Dataflow Map: '${target}'` : "# Dataflow Map (System-Wide)";
  const lines: string[] = [
    `${title} — ${doors.length} door(s), ${states.length} state(s), ${loopIo.length} loop-I/O, ${typeHoles.length} type-hole call(s)`,
  ];

  const doorLim = q ? 8 : 15;
  if (doors.length > 0) {
    lines.push("", "## Entry Doors -> Call & Type Pipelines");
    for (const d of doors.slice(0, doorLim)) {
      const route = d.routeOrCommand ? ` (${d.routeOrCommand})` : "";
      lines.push(`  [${d.kind}] ${d.file}:${d.line} ${d.symbol}${route}`);
      const trace = traceDoorLines(d, graph, byFrom);
      if (trace.length > 0) lines.push(...trace);
      else lines.push("    (no internal repo call edges traced)");
    }
    if (doors.length > doorLim) lines.push(`  ... +${doors.length - doorLim} more doors (filter with 'tectum flow <topic>')`);
  }

  const stateLim = q ? 8 : 20;
  if (states.length > 0) {
    const sortedStates = [...states].sort(
      (a, b) => new Set(b.writers.map((w) => w.file)).size - new Set(a.writers.map((w) => w.file)).size || cmpStr(a.id, b.id),
    );
    lines.push("", "## State Ownership (Readers / Writers)");
    for (const s of sortedStates.slice(0, stateLim)) lines.push(formatStateLine(s));
    if (sortedStates.length > stateLim) lines.push(`  ... +${sortedStates.length - stateLim} more states`);
  }

  const loopLim = q ? 8 : 20;
  if (loopIo.length > 0) {
    lines.push("", "## Loop-I/O Hot-Spots (N+1 / Repeated Side Effects)");
    for (const c of loopIo.slice(0, loopLim)) {
      lines.push(`  - ${c.fromFile}:${c.line} ${c.fromFn} -> ${c.toFile}:${c.toFn} [${c.effects.join(", ")}]`);
    }
    if (loopIo.length > loopLim) lines.push(`  ... +${loopIo.length - loopLim} more loop-I/O sites`);
  }

  const appendTypeHoles = (): void => {
    const holeLim = q ? 5 : 15;
    if (typeHoles.length > 0) {
      lines.push("", "## Boundary Type Holes (`any` flowing across calls)");
      for (const c of typeHoles.slice(0, holeLim)) {
        lines.push(`  - ${c.fromFile}:${c.line} ${c.fromFn} -> ${c.toFile}:${c.toFn}(${c.argTypes.join(", ")}) -> ${c.returnType}`);
      }
      if (typeHoles.length > holeLim) lines.push(`  ... +${typeHoles.length - holeLim} more type-hole calls`);
    }
  };

  if (!q) appendTypeHoles();
  if (q) {
    appendFlowTargetDetails(lines, graph, target, q, filePart, symPart, doors.length, states.length);
    appendTypeHoles();
  }

  return `${lines.join("\n")}\n`;
}

export function renderCatalogSummary(graph: GraphIR): string {
  const files: FileInfo[] = Object.values(graph.files)
    .filter((info) => !isTestFile(graph, info.path) && (info.types.length > 0 || info.functions.some((f) => f.topLevel && f.access === "public")))
    .sort((a, b) => cmpStr(a.path, b.path));
  const lines: string[] = [`# Semantic Catalog (${files.length} files)`];
  for (const info of files) {
    lines.push("", `## ${info.path} [${info.layer ?? "UNASSIGNED"}]`);
    for (const t of info.types) lines.push(`  ${t.kind} ${t.name}${t.doc ? ` — ${t.doc}` : ""}`);
    for (const fn of info.functions.filter((f) => f.topLevel && f.access === "public")) {
      const sigPart = fn.sig.startsWith("(") || fn.sig.startsWith("<") || fn.sig.startsWith("[") ? `${fn.name}${fn.sig}` : fn.sig;
      lines.push(`  fn ${sigPart}${fn.doc ? ` — ${fn.doc}` : ""}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
