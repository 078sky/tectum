/** Duplicate exported constant and public top-level function-name detection across production modules. */

import { isNonIncludableCppSource, isTestFilePath } from "./glob.ts";
import { cmpStr } from "./graph.ts";
import type { FileInfo } from "./ir.ts";

const TS_BARREL_RE = /(?:^|\/)index\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;

export interface DuplicateConstantMatch {
  readonly name: string;
  readonly canonName: string;
  readonly canonFile: string;
  readonly canonLine: number;
  readonly canonValue: string;
  readonly dupFile: string;
  readonly dupLine: number;
  readonly dupValue: string;
  readonly valueDrift: boolean;
  readonly renamedValueDup: boolean;
}

export interface DuplicateFunctionNameMatch {
  readonly name: string;
  readonly language: string;
  readonly canonFile: string;
  readonly canonLine: number;
  readonly dupFile: string;
  readonly dupLine: number;
}

export function detectDuplicateConstants(
  files: Readonly<Record<string, FileInfo>>,
  opts: { readonly layerRank?: Readonly<Record<string, number>>; readonly allowNames?: ReadonlySet<string> } = {},
): DuplicateConstantMatch[] {
  const layerRank = opts.layerRank ?? {};
  const allowed = opts.allowNames ?? new Set<string>();
  interface ConstOcc {
    readonly name: string;
    readonly file: string;
    readonly line: number;
    readonly value: string;
    readonly valueHash: string;
    readonly layer: string;
    readonly caps: readonly string[];
  }
  const byName = new Map<string, ConstOcc[]>();
  const byVal = new Map<string, ConstOcc[]>();

  for (const rel of Object.keys(files).sort(cmpStr)) {
    if (isTestFilePath(rel)) continue;
    const info = files[rel]!;
    const layer = info.layer ?? "UNASSIGNED";
    const caps = [...new Set(info.capabilities.map((c) => c.id).filter(Boolean))].sort(cmpStr);
    const seenInFile = new Set<string>();
    for (const c of info.publicConstants) {
      if (!c.name || allowed.has(c.name) || seenInFile.has(c.name)) continue;
      seenInFile.add(c.name);
      const arr = byName.get(c.name) ?? [];
      arr.push({ name: c.name, file: rel, line: c.line, value: c.value, valueHash: c.valueHash || c.value, layer, caps });
      byName.set(c.name, arr);
    }
    const seenValInFile = new Set<string>();
    for (const hc of info.highEntropyConstants) {
      if (!hc.name || !hc.valueKey || allowed.has(hc.name) || seenValInFile.has(hc.valueKey)) continue;
      seenValInFile.add(hc.valueKey);
      const arr = byVal.get(hc.valueKey) ?? [];
      arr.push({ name: hc.name, file: rel, line: hc.line, value: hc.value, valueHash: hc.valueKey, layer, caps });
      byVal.set(hc.valueKey, arr);
    }
  }

  const rankOf = (layer: string): number => (Object.hasOwn(layerRank, layer) ? (layerRank[layer] ?? 999) : 999);
  const cmpOcc = (a: ConstOcc, b: ConstOcc): number =>
    rankOf(a.layer) - rankOf(b.layer) ||
    (a.caps.length > 0 ? 0 : 1) - (b.caps.length > 0 ? 0 : 1) ||
    (isNonIncludableCppSource(a.file) ? 1 : 0) - (isNonIncludableCppSource(b.file) ? 1 : 0) ||
    cmpStr(a.file, b.file) || a.line - b.line;

  const out: DuplicateConstantMatch[] = [];
  const reported = new Set<string>();
  for (const nm of [...byName.keys()].sort(cmpStr)) {
    const occs = byName.get(nm)!;
    if (occs.length < 2) continue;
    occs.sort(cmpOcc);
    const canon = occs[0]!;
    for (const dup of occs.slice(1)) {
      reported.add(`${dup.name}\0${dup.file}`);
      out.push({
        name: nm, canonName: nm, canonFile: canon.file, canonLine: canon.line, canonValue: canon.value,
        dupFile: dup.file, dupLine: dup.line, dupValue: dup.value,
        valueDrift: dup.valueHash !== canon.valueHash, renamedValueDup: false,
      });
    }
  }
  for (const vk of [...byVal.keys()].sort(cmpStr)) {
    const occs = byVal.get(vk)!;
    if (new Set(occs.map((o) => o.file)).size < 2) continue;
    occs.sort(cmpOcc);
    const canon = occs[0]!;
    for (const dup of occs.slice(1)) {
      if (dup.file === canon.file || reported.has(`${dup.name}\0${dup.file}`)) continue;
      reported.add(`${dup.name}\0${dup.file}`);
      out.push({
        name: dup.name, canonName: canon.name, canonFile: canon.file, canonLine: canon.line, canonValue: canon.value,
        dupFile: dup.file, dupLine: dup.line, dupValue: dup.value,
        valueDrift: false, renamedValueDup: dup.name !== canon.name,
      });
    }
  }
  return out.sort((a, b) => Number(b.valueDrift) - Number(a.valueDrift) || cmpStr(a.name, b.name) || cmpStr(a.dupFile, b.dupFile) || a.dupLine - b.dupLine);
}

export function detectDuplicateFunctionNames(
  files: Readonly<Record<string, FileInfo>>,
  opts: {
    readonly layerRank?: Readonly<Record<string, number>>;
    readonly allowNames?: ReadonlySet<string>;
    readonly isTestOnlyFile?: (rel: string) => boolean;
  } = {},
): DuplicateFunctionNameMatch[] {
  const layerRank = opts.layerRank ?? {};
  const allowed = opts.allowNames ?? new Set<string>();
  const isTestOnly = (rel: string): boolean => (opts.isTestOnlyFile ? opts.isTestOnlyFile(rel) : isTestFilePath(rel));
  interface FnOcc {
    readonly name: string;
    readonly language: string;
    readonly file: string;
    readonly line: number;
    readonly layer: string;
  }
  const byKey = new Map<string, FnOcc[]>();

  for (const rel of Object.keys(files).sort(cmpStr)) {
    if (isTestOnly(rel)) continue;
    if (rel === "__init__.py" || rel.endsWith("/__init__.py") || TS_BARREL_RE.test(rel) || rel.endsWith(".d.ts")) continue;
    const info = files[rel]!;
    const layer = info.layer ?? "UNASSIGNED";
    const seenInFile = new Set<string>();
    const isCppLang = info.language === "cpp" || info.language === "objcpp";
    // Queue qualified names per (line, leaf) so same-line functions sharing a leaf across namespaces keep exact order.
    const qualQueues = isCppLang ? new Map<string, string[]>() : null;
    if (qualQueues) {
      for (const d of info.publicDecls) {
        if (d.kind !== "function") continue;
        const col = d.name.lastIndexOf("::");
        const leaf = col >= 0 ? d.name.slice(col + 2) : d.name;
        const qk = `${d.line}\0${leaf}`;
        (qualQueues.get(qk) ?? qualQueues.set(qk, []).get(qk)!).push(d.name);
      }
    }
    for (const fn of info.functions) {
      if (!fn.topLevel || fn.access !== "public" || fn.owner !== null) continue;
      if (!fn.name || fn.name === "main" || fn.name === "default" || (fn.name.startsWith("__") && fn.name.endsWith("__"))) continue;
      const q = qualQueues?.get(`${fn.line}\0${fn.name}`);
      const effName = q && q.length > 0 ? q.shift()! : fn.name;
      if (allowed.has(fn.name) || allowed.has(effName) || seenInFile.has(effName)) continue;
      seenInFile.add(effName);
      const gk = `${info.language}\0${effName}`;
      const arr = byKey.get(gk) ?? [];
      arr.push({ name: effName, language: info.language, file: rel, line: fn.line, layer });
      byKey.set(gk, arr);
    }
  }

  const rankOf = (layer: string): number => (Object.hasOwn(layerRank, layer) ? (layerRank[layer] ?? 999) : 999);
  const cmpOcc = (a: FnOcc, b: FnOcc): number =>
    rankOf(a.layer) - rankOf(b.layer) ||
    (isNonIncludableCppSource(a.file) ? 1 : 0) - (isNonIncludableCppSource(b.file) ? 1 : 0) ||
    cmpStr(a.file, b.file) || a.line - b.line;

  const out: DuplicateFunctionNameMatch[] = [];
  for (const gk of [...byKey.keys()].sort(cmpStr)) {
    const occs = byKey.get(gk)!;
    if (occs.length < 2) continue;
    occs.sort(cmpOcc);
    const canon = occs[0]!;
    for (const dup of occs.slice(1)) {
      out.push({
        name: canon.name,
        language: canon.language,
        canonFile: canon.file,
        canonLine: canon.line,
        dupFile: dup.file,
        dupLine: dup.line,
      });
    }
  }
  return out.sort((a, b) => cmpStr(a.name, b.name) || cmpStr(a.dupFile, b.dupFile) || a.dupLine - b.dupLine);
}
