// @capability: engine.views
/** Compact agent-oriented projections over ONE GraphIR: `compact`, `area`, and `flow` (Dataflow + State R/W + Loop-I/O). */

import { cmpStr } from "../core/graph.ts";
import type { CallEdge, DoorNode, FileInfo, GraphIR, JsonObject, StateNode } from "../core/ir.ts";
import {
  appendBudgetedSection,
  fileMatchesPart,
  isProdLoopIoEdge,
  isTestFile,
  matchAreaFiles,
  normQuery,
  ownGet,
  parseTargetQuery,
  renderArea,
  renderSymbolImportersLines,
} from "./views-area.ts";

export { matchAreaFiles, renderArea };

const FLOW_INCOMING_BUDGET = 1100;
const FLOW_DIRECT_BUDGET = 800;
const FLOW_DEFS_BUDGET = 700;
const FLOW_IMPORTERS_BUDGET = 700;

function formatCallArgs(argTypes: readonly string[]): string {
  if (argTypes.length === 0) return "()";
  if (argTypes.every((t) => t === "unknown")) return `(${argTypes.length} arg${argTypes.length === 1 ? "" : "s"})`;
  return `(${argTypes.join(", ")})`;
}

function formatReturnSuffix(returnType: string): string {
  return returnType === "unknown" ? "" : ` -> ${returnType}`;
}

function layerSummary(graph: GraphIR): string[] {
  const counts = new Map<string, { files: number; loc: number }>();
  for (const info of Object.values(graph.files)) {
    const lid = info.layer ?? "UNASSIGNED";
    const cur = counts.get(lid) ?? { files: 0, loc: 0 };
    cur.files += 1;
    cur.loc += info.loc;
    counts.set(lid, cur);
  }
  return [...counts.entries()]
    .sort((a, b) => cmpStr(a[0], b[0]))
    .map(([lid, c]) => `  - ${lid}: ${c.files} file(s), ${c.loc} LOC`);
}

export function renderCompact(graph: GraphIR, contract: JsonObject): string {
  const prodFiles = Object.values(graph.files).filter((f) => !isTestFile(graph, f.path));
  const multiWriters = graph.states.filter((s) => new Set(s.writers.map((w) => w.file)).size > 1);
  const loopIo = graph.callEdges.filter((e) => isProdLoopIoEdge(graph, e));
  const lines: string[] = [
    `# Tectum Map (${Object.keys(graph.files).length} files, ${graph.edges.length} edges, ${graph.doors.length} doors, ${graph.states.length} states)`,
    "",
    "## Layers",
    ...layerSummary(graph),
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

  const walk = (edge: CallEdge, depth: number): void => {
    const indent = "  ".repeat(depth + 1);
    const flags: string[] = [];
    if (isProdLoopIoEdge(graph, edge)) flags.push("LOOP-IO!");
    else if (edge.inLoop) flags.push("loop");
    if (edge.effects.length > 0) flags.push(`effects:${edge.effects.join(",")}`);
    if (edge.returnType === "any" || edge.argTypes.includes("any")) flags.push("TYPE-HOLE:any");
    const layer = ownGet(graph.files, edge.toFile)?.layer ?? "?";
    const flagStr = flags.length > 0 ? ` [${flags.join(" | ")}]` : "";
    out.push(`${indent}-> ${edge.toFile}:${edge.toFn}${formatCallArgs(edge.argTypes)}${formatReturnSuffix(edge.returnType)} (${layer})${flagStr}`);
    const key = `${edge.toFile}\0${edge.toFn}`;
    if (depth >= maxDepth || visited.has(key)) return;
    visited.add(key);
    for (const next of (byFrom.get(key) ?? []).slice(0, 5)) walk(next, depth + 1);
  };

  for (const edge of startEdges.slice(0, 5)) walk(edge, 1);
  return out;
}

function formatStateLine(s: StateNode): string {
  const wFiles = [...new Set(s.writers.map((w) => `${w.file}:${w.fn}`))].sort(cmpStr);
  const rFiles = [...new Set(s.readers.map((r) => `${r.file}:${r.fn}`))].sort(cmpStr);
  const distinctWriterFiles = new Set(s.writers.map((w) => w.file)).size;
  const badge = distinctWriterFiles > 1 ? " [MULTI-WRITER!]" : "";
  return `  - ${s.name} (${s.file}:${s.line}, ${s.kind}: ${s.type})${badge}\n      WRITE[${wFiles.length}]: ${wFiles.slice(0, 6).join(", ") || "none"}\n      READ[${rFiles.length}]:  ${rFiles.slice(0, 6).join(", ") || "none"}`;
}

function collectMatchingDefinitions(graph: GraphIR, q: string, filePart: string, symPart: string): string[] {
  const defs: { readonly isTest: boolean; readonly exact: boolean; readonly line: string }[] = [];
  const seenFileScope = new Set<string>();
  const symQ = symPart || q;
  for (const info of Object.values(graph.files)) {
    if (filePart && !fileMatchesPart(graph, info.path, filePart)) continue;
    const isTest = isTestFile(graph, info.path);
    for (const t of info.types) {
      if (normQuery(t.name).includes(symQ)) {
        defs.push({ isTest, exact: normQuery(t.name) === symQ, line: `  - ${info.path}:${t.line} ${t.kind} ${t.name}` });
      }
    }
    for (const fn of info.functions) {
      const full = fn.owner ? `${fn.owner}.${fn.name}` : fn.name;
      if (normQuery(fn.name).includes(symQ) || normQuery(full).includes(symQ)) {
        defs.push({ isTest, exact: normQuery(fn.name) === symQ || normQuery(full) === symQ, line: `  - ${info.path}:${fn.line} fn ${full}` });
      }
    }
    for (const c of info.publicConstants) {
      if (normQuery(c.name).includes(symQ)) {
        seenFileScope.add(`${info.path}:${c.name}`);
        defs.push({ isTest, exact: normQuery(c.name) === symQ, line: `  - ${info.path}:${c.line} const ${c.name}` });
      }
    }
    for (const d of info.publicDecls) {
      if ((d.kind !== "var" && d.kind !== "const" && d.kind !== "reexport") || !normQuery(d.name).includes(symQ)) continue;
      const key = `${info.path}:${d.name}`;
      if (seenFileScope.has(key)) continue;
      seenFileScope.add(key);
      defs.push({ isTest, exact: normQuery(d.name) === symQ, line: `  - ${info.path}:${d.line} ${d.kind} ${d.name}` });
    }
    for (const p of info.typeStoredProps) {
      if (p.inLocalType) continue;
      const full = p.ownerType ? `${p.ownerType}.${p.name}` : p.name;
      if (!normQuery(p.name).includes(symQ) && !normQuery(full).includes(symQ)) continue;
      if (!p.ownerType && seenFileScope.has(`${info.path}:${p.name}`)) continue;
      defs.push({
        isTest,
        exact: normQuery(p.name) === symQ || normQuery(full) === symQ,
        line: `  - ${info.path}:${p.line} field ${full}`,
      });
    }
  }
  defs.sort((a, b) => Number(a.isTest) - Number(b.isTest) || Number(!a.exact) - Number(!b.exact) || cmpStr(a.line, b.line));
  const out: string[] = [];
  appendBudgetedSection(
    out,
    `## Definitions (${defs.length})`,
    defs.map((d) => d.line),
    12,
    FLOW_DEFS_BUDGET,
    "definitions",
  );
  return out;
}

export function matchFlowData(
  graph: GraphIR,
  target?: string,
): { readonly target: string | null; readonly doors: DoorNode[]; readonly states: StateNode[]; readonly callEdges: CallEdge[] } {
  const { q, filePart, symPart } = parseTargetQuery(target);
  const matchesQ = (s: string): boolean => !q || normQuery(s).includes(q);
  const matchesEnd = (file: string, fn: string): boolean =>
    filePart && symPart ? fileMatchesPart(graph, file, filePart) && normQuery(fn).includes(symPart) : matchesQ(file) || matchesQ(fn);
  return {
    target: target ?? null,
    doors: graph.doors.filter((d) => matchesEnd(d.file, d.symbol) || matchesQ(d.routeOrCommand ?? "")),
    states: graph.states.filter(
      (s) => matchesEnd(s.file, s.name) || (!filePart && (s.writers.some((w) => matchesQ(w.file)) || s.readers.some((r) => matchesQ(r.file)))),
    ),
    callEdges: graph.callEdges.filter((c) => matchesEnd(c.fromFile, c.fromFn) || matchesEnd(c.toFile, c.toFn)),
  };
}

export function renderFlow(graph: GraphIR, target?: string): string {
  const { q, filePart, symPart } = parseTargetQuery(target);
  const targetSym = symPart || q;
  const matchesQ = (s: string): boolean => !q || normQuery(s).includes(q);
  const matchesEdgeEnd = (file: string, fn: string): boolean =>
    filePart && symPart
      ? fileMatchesPart(graph, file, filePart) && normQuery(fn).includes(symPart)
      : matchesQ(file) || matchesQ(fn);
  const byFrom = buildCallIndex(graph.callEdges);

  const matched = matchFlowData(graph, target);
  const doors = matched.doors;
  const states = matched.states;
  const loopIo = matched.callEdges.filter((c) => isProdLoopIoEdge(graph, c));
  const typeHoles = matched.callEdges.filter(
    (c) => !isTestFile(graph, c.fromFile) && (c.returnType === "any" || c.argTypes.includes("any")),
  );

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

  const holeLim = q ? 8 : 15;
  if (typeHoles.length > 0) {
    lines.push("", "## Boundary Type Holes (`any` flowing across calls)");
    for (const c of typeHoles.slice(0, holeLim)) {
      lines.push(`  - ${c.fromFile}:${c.line} ${c.fromFn} -> ${c.toFile}:${c.toFn}(${c.argTypes.join(", ")}) -> ${c.returnType}`);
    }
    if (typeHoles.length > holeLim) lines.push(`  ... +${typeHoles.length - holeLim} more type-hole calls`);
  }

  if (q) {
    const incoming = graph.callEdges
      .filter((c) => matchesEdgeEnd(c.toFile, c.toFn))
      .sort(
        (a, b) =>
          Number(isTestFile(graph, a.fromFile)) - Number(isTestFile(graph, b.fromFile)) ||
          Number(normQuery(a.toFn) !== targetSym) - Number(normQuery(b.toFn) !== targetSym) ||
          cmpStr(a.fromFile, b.fromFile) ||
          a.line - b.line,
      );
    appendBudgetedSection(
      lines,
      `## Incoming Callers (${incoming.length})`,
      incoming.map((c) => {
        const lp = c.inLoop ? " [LOOP]" : "";
        const tg = isTestFile(graph, c.fromFile) ? " [test]" : "";
        return `  - ${c.fromFile}:${c.line} ${c.fromFn} -> ${c.toFile}:${c.toFn}${formatCallArgs(c.argTypes)}${lp}${tg}`;
      }),
      15,
      FLOW_INCOMING_BUDGET,
      "incoming callers",
    );
    if (doors.length === 0) {
      const directCalls = graph.callEdges
        .filter((c) => matchesEdgeEnd(c.fromFile, c.fromFn))
        .sort(
          (a, b) =>
            Number(isTestFile(graph, a.fromFile)) - Number(isTestFile(graph, b.fromFile)) ||
            Number(normQuery(a.fromFn) !== targetSym) - Number(normQuery(b.fromFn) !== targetSym) ||
            cmpStr(a.fromFile, b.fromFile) ||
            a.line - b.line,
        );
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
    lines.push(...collectMatchingDefinitions(graph, q, filePart, symPart));
    lines.push(...renderSymbolImportersLines(graph, q, filePart, symPart, { maxSymbols: 10, maxImporters: 10, charBudget: FLOW_IMPORTERS_BUDGET }));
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
      const sigPart = fn.sig.startsWith("(") || fn.sig.startsWith("<") ? `${fn.name}${fn.sig}` : fn.sig;
      lines.push(`  fn ${sigPart}${fn.doc ? ` — ${fn.doc}` : ""}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
