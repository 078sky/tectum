/** C++/Objective-C++ header-to-implementation reachability map (including 2-hop PIMPL *_internal.h closures). */

import path from "node:path";

import type { DependencyEdge, GraphIR } from "../../core/ir.ts";

const CPP_HDR_EXT_RE = /\.(?:h|hpp|hh|hxx|inl|ipp|metalh)$/i;
const CPP_IMPL_EXT_RE = /\.(?:c|cpp|cc|cxx|mm|m)$/i;
// Only companion header/source roots (`include/` <-> `src/`/`Sources/`) may pair by stem; distinct trees like `app/` vs `lib/` must not collapse.
const COMPANION_SRC_PREFIX_RE = /^(?:src|include|sources|Sources)\//;
const GENERIC_NESTED_OWNERS = new Set(["Impl", "Detail", "Internal", "Private", "State"]);

/** Normalize a relative path to its companion-root-stripped stem (e.g. `include/core/foo.hpp` & `src/core/foo.cpp` -> `core/foo`). */
function normalizedStemPath(rel: string): string {
  const noPrefix = rel.replace(COMPANION_SRC_PREFIX_RE, "");
  const ext = path.posix.extname(noPrefix);
  return ext ? noPrefix.slice(0, -ext.length) : noPrefix;
}

function cppOwnerKeys(owner: string): string[] {
  const parts = owner.split("::").filter(Boolean);
  const out = new Set<string>([owner]);
  const last = parts[parts.length - 1];
  // Unwrap nested PIMPL/detail structs (`ns::Engine::Impl` -> `ns::Engine`) without dropping enclosing namespaces.
  if (parts.length >= 2 && last && GENERIC_NESTED_OWNERS.has(last)) {
    out.add(parts.slice(0, -1).join("::"));
  }
  return [...out];
}

export function buildCppHeaderImplMap(
  graph: GraphIR,
  edges: readonly DependencyEdge[],
  isTestOnly: (rel: string) => boolean,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const hdrDecls = new Map<string, Set<string>>();
  const getHdrDecls = (hdr: string): Set<string> => {
    let s = hdrDecls.get(hdr);
    if (!s) {
      s = new Set<string>();
      const info = graph.files[hdr];
      if (info) {
        for (const t of info.types) {
          for (const k of cppOwnerKeys(t.name)) s.add(k);
        }
        for (const d of info.publicDecls) {
          s.add(d.name);
          const dot = d.name.lastIndexOf(".");
          if (dot !== -1) {
            const ownerPart = d.name.slice(0, dot);
            const memberPart = d.name.slice(dot + 1);
            for (const ok of cppOwnerKeys(ownerPart)) s.add(`${ok}.${memberPart}`);
          }
          // Preserve full namespace qualification for free functions so unrelated `ns2::fn` cannot match `ns1::fn`.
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
    const implStemPath = normalizedStemPath(implRel);
    // Map each public free function definition to its namespace-qualified name from `publicDecls`.
    const implFreeQual = new Map<string, string>();
    for (const d of implInfo.publicDecls) {
      if (d.kind !== "function") continue;
      const col = d.name.lastIndexOf("::");
      const leaf = col >= 0 ? d.name.slice(col + 2) : d.name;
      implFreeQual.set(`${d.line}\0${leaf}`, d.name);
    }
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
      let implementsHdr = implStemPath === normalizedStemPath(hdr);
      if (!implementsHdr) {
        const decls = getHdrDecls(hdr);
        implementsHdr = implInfo.functions.some((fn) => {
          if (fn.owner) {
            return cppOwnerKeys(fn.owner).some((ok) => decls.has(ok) || decls.has(`${ok}.${fn.name}`));
          }
          if (fn.access === "private") return false;
          const qual = implFreeQual.get(`${fn.line}\0${fn.name}`) ?? fn.name;
          return decls.has(qual);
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
