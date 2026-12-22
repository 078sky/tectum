// @capability: core.graph-algo
/** Deterministic graph algorithms: iterative Tarjan SCC, Johnson elementary cycles, and canonical cycle rotation. */

export function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmpTupleStr(a: readonly string[], b: readonly string[]): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const c = cmpStr(a[i] ?? "", b[i] ?? "");
    if (c !== 0) return c;
  }
  return a.length - b.length;
}

function ownNeighbors(adj: Readonly<Record<string, readonly string[]>>, key: string): readonly string[] {
  return Object.hasOwn(adj, key) ? (adj[key] ?? []) : [];
}

/** Iterative Tarjan SCC algorithm (stack-safe on arbitrary graph sizes, deterministic sorted output). */
export function tarjanSccs(nodes: readonly string[], adj: Readonly<Record<string, readonly string[]>>): string[][] {
  let idxCounter = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const sccs: string[][] = [];

  for (const root of [...nodes].sort(cmpStr)) {
    if (indices.has(root)) continue;
    const callStack: { v: string; neighbors: readonly string[]; ni: number }[] = [];
    indices.set(root, idxCounter);
    lowlink.set(root, idxCounter);
    idxCounter += 1;
    stack.push(root);
    onStack.add(root);
    callStack.push({ v: root, neighbors: ownNeighbors(adj, root), ni: 0 });

    while (callStack.length > 0) {
      const frame = callStack[callStack.length - 1]!;
      if (frame.ni < frame.neighbors.length) {
        const w = frame.neighbors[frame.ni++]!;
        if (!indices.has(w)) {
          indices.set(w, idxCounter);
          lowlink.set(w, idxCounter);
          idxCounter += 1;
          stack.push(w);
          onStack.add(w);
          callStack.push({ v: w, neighbors: ownNeighbors(adj, w), ni: 0 });
        } else if (onStack.has(w)) {
          lowlink.set(frame.v, Math.min(lowlink.get(frame.v)!, indices.get(w)!));
        }
      } else {
        callStack.pop();
        const vLow = lowlink.get(frame.v)!;
        if (callStack.length > 0) {
          const parent = callStack[callStack.length - 1]!;
          lowlink.set(parent.v, Math.min(lowlink.get(parent.v)!, vLow));
        }
        if (vLow === indices.get(frame.v)) {
          const comp: string[] = [];
          while (true) {
            const w = stack.pop()!;
            onStack.delete(w);
            comp.push(w);
            if (w === frame.v) break;
          }
          comp.sort(cmpStr);
          sccs.push(comp);
        }
      }
    }
  }
  return sccs;
}

/** Iterative stack-safe Johnson circuit search from a fixed `start` vertex. */
function johnsonFromStart(
  start: string,
  minRank: number,
  rankOf: ReadonlyMap<string, number>,
  subAdj: ReadonlyMap<string, readonly string[]>,
  cycles: string[][],
  foundRem: number,
): { readonly found: number; readonly truncated: boolean } {
  const blocked = new Set<string>();
  const bmap = new Map<string, Set<string>>();
  const path: string[] = [start];
  let found = 0;
  let truncated = false;

  const unblock = (u: string): void => {
    const q = [u];
    while (q.length > 0) {
      const cur = q.pop()!;
      if (!blocked.has(cur)) continue;
      blocked.delete(cur);
      const deps = bmap.get(cur);
      if (deps) {
        bmap.delete(cur);
        for (const w of deps) q.push(w);
      }
    }
  };

  interface Frame {
    readonly v: string;
    readonly neighbors: readonly string[];
    ni: number;
    closed: boolean;
  }

  blocked.add(start);
  const callStack: Frame[] = [{ v: start, neighbors: subAdj.get(start) ?? [], ni: 0, closed: false }];

  while (callStack.length > 0) {
    const frame = callStack[callStack.length - 1]!;
    if (truncated) {
      callStack.pop();
      if (path.length > 1) path.pop();
      continue;
    }
    if (frame.ni < frame.neighbors.length) {
      const w = frame.neighbors[frame.ni++]!;
      const wr = rankOf.get(w);
      if (wr === undefined || wr < minRank) continue;
      if (w === start) {
        if (found >= foundRem) {
          truncated = true;
        } else {
          cycles.push([...path]);
          found += 1;
          frame.closed = true;
        }
      } else if (!blocked.has(w)) {
        blocked.add(w);
        path.push(w);
        callStack.push({ v: w, neighbors: subAdj.get(w) ?? [], ni: 0, closed: false });
      }
    } else {
      callStack.pop();
      if (frame.closed) {
        unblock(frame.v);
      } else {
        for (const w of frame.neighbors) {
          const wr = rankOf.get(w);
          if (wr === undefined || wr < minRank) continue;
          let s = bmap.get(w);
          if (!s) {
            s = new Set();
            bmap.set(w, s);
          }
          s.add(frame.v);
        }
      }
      if (callStack.length > 0) {
        if (frame.closed) callStack[callStack.length - 1]!.closed = true;
        path.pop();
      }
    }
  }

  return { found, truncated };
}

export function enumerateElementaryCycles(
  nodes: readonly string[],
  adj: Readonly<Record<string, readonly string[]>>,
  maxCyclesPerScc = 256,
  truncatedOut?: string[][],
): string[][] {
  const cycles: string[][] = [];
  for (const scc of tarjanSccs(nodes, adj)) {
    if (scc.length === 1) {
      const only = scc[0]!;
      if (ownNeighbors(adj, only).includes(only)) {
        if (maxCyclesPerScc <= 0) {
          if (truncatedOut) truncatedOut.push([...scc]);
        } else {
          cycles.push([only]);
        }
      }
      continue;
    }
    const sccSet = new Set(scc);
    const rankOf = new Map<string, number>();
    scc.forEach((u, i) => { rankOf.set(u, i); });
    const subAdj = new Map<string, string[]>();
    let totalEdges = 0;
    for (const u of scc) {
      const deduped = [...new Set(ownNeighbors(adj, u).filter((v) => sccSet.has(v)))].sort(cmpStr);
      totalEdges += deduped.length;
      subAdj.set(u, deduped);
    }
    // Fast-path: a pure simple cycle (every node has out-degree 1) has exactly 1 elementary cycle.
    if (totalEdges === scc.length) {
      const start = scc[0]!;
      const cyc: string[] = [start];
      let cur = subAdj.get(start)?.[0];
      while (cur && cur !== start && cyc.length <= scc.length) {
        cyc.push(cur);
        cur = subAdj.get(cur)?.[0];
      }
      if (cur === start) {
        if (maxCyclesPerScc <= 0) {
          if (truncatedOut) truncatedOut.push([...scc]);
        } else {
          cycles.push(cyc);
        }
        continue;
      }
    }
    let found = 0;
    let truncated = false;
    for (let idx = 0; idx < scc.length; idx++) {
      const start = scc[idx]!;
      const res = johnsonFromStart(start, idx, rankOf, subAdj, cycles, maxCyclesPerScc - found);
      found += res.found;
      if (res.truncated) {
        truncated = true;
        break;
      }
    }
    if (truncated && truncatedOut) truncatedOut.push([...scc]);
  }
  return cycles;
}

export function minRotation(cycle: readonly string[]): string[] {
  if (cycle.length === 0) return [];
  let best = [...cycle];
  for (let i = 1; i < cycle.length; i++) {
    const rot = [...cycle.slice(i), ...cycle.slice(0, i)];
    if (cmpTupleStr(rot, best) < 0) best = rot;
  }
  return best;
}
