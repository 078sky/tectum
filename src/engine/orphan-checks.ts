/** Orphan / unreachable production module detection over GraphIR, with Python `__init__.py` and C++/ObjC++ header-impl reachability. */

import path from "node:path";

import { isPlainObject, knownLayerIds } from "../core/contract.ts";
import { isTestFilePath, matchGlob } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { DependencyEdge, GraphIR, JsonObject } from "../core/ir.ts";

const CPP_HDR_EXT_RE = /\.(?:h|hpp|hh|hxx|inl|ipp|metalh)$/i;
const CPP_IMPL_EXT_RE = /\.(?:cpp|cc|cxx|mm|m)$/i;
const GENERIC_NESTED_OWNERS = new Set(["Impl", "Detail", "Internal", "Private", "State"]);

function cppOwnerKeys(owner: string): string[] {
  const parts = owner.split("::").filter(Boolean);
  const out = new Set<string>();
  const last = parts[parts.length - 1];
  if (last && !GENERIC_NESTED_OWNERS.has(last)) out.add(last);
  if (parts.length >= 2) {
    out.add(`${parts[parts.length - 2]}::${parts[parts.length - 1]}`);
    if (GENERIC_NESTED_OWNERS.has(last ?? "")) out.add(parts[parts.length - 2]!);
  }
  out.add(owner);
  return [...out];
}

function buildCppHeaderImplMap(
  graph: GraphIR,
  edges: readonly DependencyEdge[],
  isTestOnly: (rel: string) => boolean,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const stem = (p: string): string => path.posix.basename(p, path.posix.extname(p));
  const hdrDecls = new Map<string, Set<string>>();
  const getHdrDecls = (hdr: string): Set<string> => {
    let s = hdrDecls.get(hdr);
    if (!s) {
      s = new Set<string>();
      const info = graph.files[hdr];
      if (info) {
        for (const t of info.types) {
          for (const k of cppOwnerKeys(t.name)) s.add(k);
          if (!GENERIC_NESTED_OWNERS.has(t.simpleName)) s.add(t.simpleName);
        }
        for (const d of info.publicDecls) {
          s.add(d.name);
          const dot = d.name.lastIndexOf(".");
          if (dot !== -1) {
            const ownerPart = d.name.slice(0, dot);
            const memberPart = d.name.slice(dot + 1);
            for (const ok of cppOwnerKeys(ownerPart)) s.add(`${ok}.${memberPart}`);
          } else {
            const col = d.name.lastIndexOf("::");
            if (col !== -1) s.add(d.name.slice(col + 2));
          }
        }
      }
      hdrDecls.set(hdr, s);
    }
    return s;
  };

  // Build header -> header include graph so split TUs including a private `*_internal.h` still link to transitive public headers.
  const hdrAdj = new Map<string, string[]>();
  const implDirectHdrs = new Map<string, string[]>();
  for (const e of edges) {
    if (!Object.hasOwn(graph.files, e.from) || !Object.hasOwn(graph.files, e.to)) continue;
    if (isTestOnly(e.from) || isTestOnly(e.to)) continue;
    if (!CPP_HDR_EXT_RE.test(e.to)) continue;
    if (CPP_HDR_EXT_RE.test(e.from)) {
      const list = hdrAdj.get(e.from) ?? hdrAdj.set(e.from, []).get(e.from)!;
      list.push(e.to);
    } else if (CPP_IMPL_EXT_RE.test(e.from)) {
      const list = implDirectHdrs.get(e.from) ?? implDirectHdrs.set(e.from, []).get(e.from)!;
      list.push(e.to);
    }
  }

  for (const [implRel, direct] of implDirectHdrs) {
    const implInfo = graph.files[implRel]!;
    const implStem = stem(implRel);
    const closure = new Set<string>(direct);
    const q = [...direct];
    for (let head = 0; head < q.length; head += 1) {
      for (const nxt of hdrAdj.get(q[head]!) ?? []) {
        if (!closure.has(nxt)) {
          closure.add(nxt);
          q.push(nxt);
        }
      }
    }
    for (const hdr of closure) {
      let implementsHdr = implStem === stem(hdr);
      if (!implementsHdr) {
        const decls = getHdrDecls(hdr);
        implementsHdr = implInfo.functions.some((fn) => {
          if (fn.owner) {
            return cppOwnerKeys(fn.owner).some((ok) => decls.has(ok) || decls.has(`${ok}.${fn.name}`));
          }
          return fn.access !== "private" && decls.has(fn.name);
        });
      }
      if (implementsHdr) {
        const list = out.get(hdr) ?? [];
        if (!list.includes(implRel)) list.push(implRel);
        out.set(hdr, list);
      }
    }
  }
  return out;
}

export function checkOrphanModules(
  graph: GraphIR,
  edges: readonly DependencyEdge[],
  contract: JsonObject,
  exOrphan: ReadonlyMap<string, number>,
  exOrphanUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  const hh = contract.hygiene;
  if (!isPlainObject(hh) || !("forbid_orphan_modules_layers" in hh)) return;
  const knownLayers = knownLayerIds(contract);
  const rawOrphan = hh.forbid_orphan_modules_layers;
  if (!Array.isArray(rawOrphan) || rawOrphan.some((x) => typeof x !== "string" || !knownLayers.has(x))) {
    addV("hygiene", "hygiene.forbid_orphan_modules_layers must be a list of known layer IDs (fail-closed)");
    return;
  }
  if (rawOrphan.length === 0) return;

  const orphanLayers = new Set<string>(rawOrphan as string[]);
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const entryDoors = Array.isArray(contract.entry_doors)
    ? contract.entry_doors.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    : [];
  const doorFiles = new Set<string>(graph.doors.map((d) => d.file));
  const allFiles = Object.keys(graph.files).sort(cmpStr);
  const cppHeaderImpls = buildCppHeaderImplMap(graph, edges, isTestOnly);

  const prodAdj = new Map<string, string[]>();
  const reachable = new Set<string>();
  const queue: string[] = [];
  const enqueue = (rel: string): void => {
    if (!reachable.has(rel)) {
      reachable.add(rel);
      queue.push(rel);
    }
  };

  for (const e of edges) {
    if (!Object.hasOwn(graph.files, e.to) || isTestOnly(e.to)) continue;
    if (Object.hasOwn(graph.files, e.from)) {
      if (isTestOnly(e.from)) continue;
      const next = prodAdj.get(e.from) ?? prodAdj.set(e.from, []).get(e.from)!;
      next.push(e.to);
    } else if (e.symbols.includes("<dir-symlink>") && e.fromLayer !== null && !orphanLayers.has(e.fromLayer)) {
      const dirProbe = e.from ? `${e.from}/__dir__` : "__dir__";
      if (!isTestOnly(dirProbe)) enqueue(e.to);
    }
  }

  for (const rel of allFiles) {
    if (isTestOnly(rel)) continue;
    const info = graph.files[rel]!;
    if (
      (info.layer !== null && !orphanLayers.has(info.layer)) ||
      doorFiles.has(rel) ||
      info.doors.length > 0 ||
      entryDoors.some((g) => matchGlob(rel, g))
    ) {
      enqueue(rel);
    }
  }

  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    if (cur.endsWith(".py")) {
      let dir = path.posix.dirname(cur);
      while (dir && dir !== ".") {
        const initRel = `${dir}/__init__.py`;
        if (Object.hasOwn(graph.files, initRel) && !isTestOnly(initRel)) enqueue(initRel);
        const parent = path.posix.dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
    for (const imp of cppHeaderImpls.get(cur) ?? []) enqueue(imp);
    for (const nxt of prodAdj.get(cur) ?? []) enqueue(nxt);
  }

  for (const rel of allFiles) {
    if (isTestOnly(rel) || path.posix.basename(rel) === "__init__.py") continue;
    const info = graph.files[rel]!;
    if (!info.layer || !orphanLayers.has(info.layer) || reachable.has(rel)) continue;
    const exIdx = exOrphan.get(rel);
    if (exIdx !== undefined) {
      exOrphanUsed.add(exIdx);
      continue;
    }
    const importers = Object.hasOwn(graph.usedBy, rel) ? graph.usedBy[rel]! : [];
    const testImporters = importers.filter((imp) => isTestOnly(imp));
    const fixNote = testImporters.length > 0
      ? `Wire '${rel}' into production code (currently imported only by tests: ${testImporters.slice(0, 3).join(", ")}), mark it in entry_doors, or delete it.`
      : `Wire '${rel}' into production code, mark it in entry_doors if dynamically loaded, or delete the unused module.`;
    addV(
      "orphan_module",
      `${rel} (${info.layer}) is unreachable from any production entrypoint or non-checked layer | FIX: ${fixNote}`,
    );
  }
}
