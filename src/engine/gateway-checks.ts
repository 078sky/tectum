/** Top-level single-gateway ownership enforcement and bidirectional write-only state checks. */

import path from "node:path";

import { isForbiddenIdentifier, isPlainObject } from "../core/contract.ts";
import { globHasTraversal, isTestFilePath, matchGlob } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { GraphIR, JsonObject } from "../core/ir.ts";
import { reportScopedFileMatch, validateScopedRuleExceptions } from "./gate-checks.ts";

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function compileOptRegex(
  gw: JsonObject,
  key: "forbidden_imports" | "pattern",
  flags: string,
  name: string,
  addV: (rule: string, detail: string) => void,
): RegExp | null | "invalid" {
  const raw = gw[key];
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") {
    addV("contract_schema", `gateways['${name}'].${key} must be a regex string (fail-closed)`);
    return "invalid";
  }
  try { return new RegExp(raw, flags); } catch (exc) {
    addV("contract_schema", `gateways['${name}'] has invalid ${key} regex (fail-closed): ${String(exc)}`);
    return "invalid";
  }
}

function validateGatewayEntry(
  gw: unknown,
  idx: number,
  seenNames: Set<string>,
  knownLayers: ReadonlySet<string>,
  prodFiles: readonly string[],
  addV: (rule: string, detail: string) => void,
): { readonly name: string; readonly owners: readonly string[]; readonly scopes: ReadonlySet<string>; readonly impRe: RegExp | null; readonly patRe: RegExp | null } | null {
  if (!isPlainObject(gw) || typeof gw.name !== "string" || !gw.name.trim()) {
    addV("contract_schema", `contract.gateways[${idx}] must be an object with non-empty string 'name' (fail-closed)`);
    return null;
  }
  const name = gw.name;
  if (isForbiddenIdentifier(name)) {
    addV("contract_schema", `contract.gateways[${idx}].name '${name}' is a reserved prototype property name (fail-closed)`);
    return null;
  }
  if (seenNames.has(name)) {
    addV("contract_schema", `contract.gateways has duplicate gateway name '${name}' (fail-closed)`);
    return null;
  }
  seenNames.add(name);
  const rawOwners = gw.owners;
  if (!Array.isArray(rawOwners) || rawOwners.length === 0 || rawOwners.some((o) => typeof o !== "string" || !o.trim() || globHasTraversal(o) || o.startsWith("/") || o.startsWith("\\") || path.isAbsolute(o))) {
    addV("contract_schema", `gateways['${name}'].owners must be a non-empty list of repo-relative paths/globs without '..' (fail-closed)`);
    return null;
  }
  const owners = rawOwners as string[];
  const rawScopes = gw.scopes;
  if (!Array.isArray(rawScopes) || rawScopes.length === 0 || rawScopes.some((s) => typeof s !== "string" || !knownLayers.has(s))) {
    addV("contract_schema", `gateways['${name}'].scopes must be a non-empty list of known layer IDs (fail-closed)`);
    return null;
  }
  const impRe = compileOptRegex(gw, "forbidden_imports", "", name, addV);
  const patRe = compileOptRegex(gw, "pattern", "gm", name, addV);
  if (impRe === "invalid" || patRe === "invalid") return null;
  if (!impRe && !patRe) {
    addV("contract_schema", `gateways['${name}'] defines neither 'forbidden_imports' nor 'pattern' (fail-closed)`);
    return null;
  }
  for (const og of owners) {
    if (!prodFiles.some((f) => matchGlob(f, og))) {
      addV("gateway_zero_owner", `gateways['${name}'] owner glob '${og}' matches 0 non-test scanned files (fail-closed) | FIX: Point owners to an existing production module or remove the stale glob.`);
    }
  }
  return { name, owners, scopes: new Set<string>(rawScopes as string[]), impRe, patRe };
}

export function checkGatewayRules(
  graph: GraphIR,
  gatewayRules: unknown,
  knownLayers: ReadonlySet<string>,
  exGwList: readonly JsonObject[],
  exGwMap: ReadonlyMap<string, number>,
  exGwUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  if (!Array.isArray(gatewayRules)) {
    addV("contract_schema", "contract.gateways must be a JSON array (fail-closed)");
    return;
  }
  const invalidExc = validateScopedRuleExceptions(exGwList, "exceptions.gateways", "contract_schema", addV);
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  const prodFiles = Object.keys(graph.files).filter((f) => !isTestOnly(f)).sort(cmpStr);
  const strippedMap = graph.stripped ?? {};
  const seenNames = new Set<string>();

  gatewayRules.forEach((rawGw, idx) => {
    const gw = validateGatewayEntry(rawGw, idx, seenNames, knownLayers, prodFiles, addV);
    if (!gw) return;
    const ownersStr = gw.owners.join(", ");
    for (const rel of prodFiles) {
      const info = ownGet(graph.files, rel)!;
      if (!info.layer || !gw.scopes.has(info.layer)) continue;
      if (gw.owners.some((og) => matchGlob(rel, og))) continue;
      reportScopedFileMatch({
        rel,
        info,
        ruleName: gw.name,
        impRe: gw.impRe,
        patRe: gw.patRe,
        strippedMap,
        excLabel: "exceptions.gateways",
        exList: exGwList,
        exMap: exGwMap,
        exUsed: exGwUsed,
        invalidExc,
        emitUnexcepted: (reason, f, layer) =>
          addV(
            "gateway_bypass",
            `${f} (${layer}) bypasses gateway '${gw.name}' (${reason}) | FIX: Route through approved gateway owner(s) [${ownersStr}] instead of direct ${reason}.`,
          ),
        emitScopedMiss: (kind, hit, f, layer) =>
          addV(
            "gateway_bypass",
            `${f} (${layer}) bypasses gateway '${gw.name}' (${kind === "import" ? `unexcepted import '${hit}'` : `unexcepted '${hit}'`}) | FIX: Route through approved gateway owner(s) [${ownersStr}] instead of direct '${hit}'.`,
          ),
        addV,
      });
    }
  });
}

export function checkWriteOnlyState(
  graph: GraphIR,
  contract: JsonObject,
  exWos: ReadonlyMap<string, number>,
  exWosUsed: Set<number>,
  addV: (rule: string, detail: string) => void,
  isTestOnlyFile?: (rel: string) => boolean,
): void {
  const db = contract.data_boundaries;
  if (!isPlainObject(db) || db.forbid_write_only_state !== true) return;
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  for (const st of graph.states) {
    if (isTestOnly(st.file)) continue;
    const prodWriters = st.writers.filter((w) => !isTestOnly(w.file));
    if (prodWriters.length === 0) continue;
    const prodReaders = st.readers.filter((r) => !isTestOnly(r.file));
    if (prodReaders.length > 0) continue;
    const exIdx = exWos.get(`${st.name}\0${st.file}`);
    if (exIdx !== undefined) {
      exWosUsed.add(exIdx);
      continue;
    }
    const writerFiles = [...new Set(prodWriters.map((w) => w.file))].sort(cmpStr);
    addV(
      "write_only_state",
      `${st.file}:${st.line} state '${st.name}' (${st.kind}) is written by [${writerFiles.join(", ")}] but has 0 production readers | FIX: Wire a production reader for '${st.name}' or remove the unused write-only state.`,
    );
  }
}
