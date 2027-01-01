/** C++/Objective-C++ header-to-implementation reachability map (including 2-hop PIMPL *_internal.h closures). */

import path from "node:path";

import type { DependencyEdge, GraphIR } from "../../core/ir.ts";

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

export function buildCppHeaderImplMap(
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
