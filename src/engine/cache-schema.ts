/** Runtime structural validator for cached GraphIR disk snapshots (fail-safe rebuild on mismatch). */

import { isPlainObject } from "../core/contract.ts";
import type { FileInfo, GraphIR } from "../core/ir.ts";

const FILE_INFO_ARRAY_KEYS = [
  "capabilities",
  "coupled",
  "imports",
  "types",
  "typeStoredProps",
  "publicDecls",
  "functions",
  "silentExcepts",
  "inlineImports",
  "publicConstants",
  "highEntropyConstants",
  "callSites",
  "missingCtxManagers",
  "unclosedResources",
  "privateImports",
  "sysPathMutations",
  "hardcodedUserPaths",
  "untypedAnyUsages",
  "doors",
  "localStates",
] as const;

function isOptionalStringArray(val: unknown): boolean {
  return val === undefined || (Array.isArray(val) && val.every((x) => typeof x === "string"));
}

function isOptionalStringListRecord(val: unknown): boolean {
  return val === undefined || isValidStringListRecord(val);
}

function isValidFileInfo(val: unknown): val is FileInfo {
  if (!isPlainObject(val)) return false;
  if (typeof val.path !== "string" || typeof val.language !== "string") return false;
  if (val.layer !== null && typeof val.layer !== "string") return false;
  if (val.module !== null && typeof val.module !== "string") return false;
  if (val.packageName !== null && typeof val.packageName !== "string") return false;
  if (typeof val.loc !== "number" || !Number.isFinite(val.loc)) return false;
  if (val.parseError !== null && typeof val.parseError !== "string") return false;
  if (!isPlainObject(val.fnSigs)) return false;
  if (
    !isOptionalStringArray(val.explicitAll) ||
    !isOptionalStringArray(val.localFnRefs) ||
    !isOptionalStringArray(val.mainLocalFnRefs) ||
    !isOptionalStringArray(val.nonCallFnRefs) ||
    !isOptionalStringArray(val.mainNonCallFnRefs) ||
    !isOptionalStringArray(val.memberRefs) ||
    !isOptionalStringArray(val.mainMemberRefs) ||
    !isOptionalStringArray(val.mainGuardMemberRefs) ||
    !isOptionalStringArray(val.serializerScopes) ||
    !isOptionalStringArray(val.internalImportSpecs) ||
    !isOptionalStringArray(val.moduleDefinedNames) ||
    !isOptionalStringListRecord(val.fnLocalRefs) ||
    !isOptionalStringListRecord(val.fnNonCallRefs) ||
    !isOptionalStringListRecord(val.fnMemberRefs) ||
    !isOptionalStringListRecord(val.fnSubscriptKeys) ||
    !isOptionalStringListRecord(val.fnTypeRefs)
  ) {
    return false;
  }
  if (val.hasDynamicExports !== undefined && typeof val.hasDynamicExports !== "boolean") {
    return false;
  }
  if (
    val.undefinedNames !== undefined &&
    (!Array.isArray(val.undefinedNames) ||
      val.undefinedNames.some(
        (x) => !isPlainObject(x) || typeof x.name !== "string" || typeof x.line !== "number" || typeof x.scope !== "string",
      ))
  ) {
    return false;
  }
  if (
    val.regexConstants !== undefined &&
    (!Array.isArray(val.regexConstants) ||
      val.regexConstants.some(
        (x) =>
          !isPlainObject(x) ||
          typeof x.name !== "string" ||
          typeof x.value !== "string" ||
          typeof x.valueHash !== "string" ||
          typeof x.line !== "number",
      ))
  ) {
    return false;
  }
  if (val.defaultExportFn !== undefined && typeof val.defaultExportFn !== "string") {
    return false;
  }
  if (val.localExportAliases !== undefined && (!isPlainObject(val.localExportAliases) || Object.values(val.localExportAliases).some((x) => typeof x !== "string"))) {
    return false;
  }
  return FILE_INFO_ARRAY_KEYS.every((k) => Array.isArray(val[k]));
}

function isValidStringListRecord(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return Object.values(val).every((v) => Array.isArray(v) && v.every((x) => typeof x === "string"));
}

function isValidCoupledRecord(val: unknown): boolean {
  if (!isPlainObject(val)) return false;
  return Object.values(val).every(
    (v) =>
      Array.isArray(v) &&
      v.every((x) => isPlainObject(x) && typeof x.file === "string" && typeof x.line === "number" && typeof x.note === "string"),
  );
}

function isValidEdge(val: unknown): boolean {
  return (
    isPlainObject(val) &&
    typeof val.from === "string" &&
    typeof val.to === "string" &&
    (val.fromLayer === null || typeof val.fromLayer === "string") &&
    (val.toLayer === null || typeof val.toLayer === "string") &&
    Array.isArray(val.symbols) &&
    val.symbols.every((s) => typeof s === "string") &&
    typeof val.value === "boolean"
  );
}

function isValidDoor(val: unknown): boolean {
  return (
    isPlainObject(val) &&
    typeof val.id === "string" &&
    typeof val.kind === "string" &&
    typeof val.file === "string" &&
    typeof val.symbol === "string" &&
    typeof val.line === "number"
  );
}

function isValidCallEdge(val: unknown): boolean {
  return (
    isPlainObject(val) &&
    typeof val.fromFile === "string" &&
    typeof val.fromFn === "string" &&
    (val.fromScope === undefined || typeof val.fromScope === "string") &&
    typeof val.toFile === "string" &&
    typeof val.toFn === "string" &&
    typeof val.line === "number" &&
    typeof val.inLoop === "boolean" &&
    typeof val.isAsync === "boolean" &&
    Array.isArray(val.argTypes) &&
    val.argTypes.every((s) => typeof s === "string") &&
    typeof val.returnType === "string" &&
    Array.isArray(val.effects) &&
    val.effects.every((s) => typeof s === "string")
  );
}

function isValidStateAccess(val: unknown): boolean {
  return (
    isPlainObject(val) &&
    typeof val.file === "string" &&
    typeof val.fn === "string" &&
    typeof val.line === "number" &&
    (val.mode === "read" || val.mode === "write")
  );
}

function isValidStateNode(val: unknown): boolean {
  return (
    isPlainObject(val) &&
    typeof val.id === "string" &&
    typeof val.name === "string" &&
    typeof val.file === "string" &&
    typeof val.line === "number" &&
    typeof val.kind === "string" &&
    typeof val.type === "string" &&
    Array.isArray(val.readers) &&
    val.readers.every(isValidStateAccess) &&
    Array.isArray(val.writers) &&
    val.writers.every(isValidStateAccess)
  );
}

/** Return true iff `val` matches the full GraphIR schema required by views and gate checks. */
export function isValidCachedGraph(val: unknown): val is GraphIR {
  if (!isPlainObject(val)) return false;
  if (val.schemaVersion !== 2 || typeof val.repoRoot !== "string") return false;
  if (!isPlainObject(val.files) || !Object.values(val.files).every(isValidFileInfo)) return false;
  if (!Array.isArray(val.edges) || !val.edges.every(isValidEdge)) return false;
  if (!Array.isArray(val.doors) || !val.doors.every(isValidDoor)) return false;
  if (!Array.isArray(val.callEdges) || !val.callEdges.every(isValidCallEdge)) return false;
  if (!Array.isArray(val.states) || !val.states.every(isValidStateNode)) return false;
  if (!isValidStringListRecord(val.uses) || !isValidStringListRecord(val.usedBy) || !isValidStringListRecord(val.symbolUsedBy)) {
    return false;
  }
  return isValidCoupledRecord(val.coupled);
}
