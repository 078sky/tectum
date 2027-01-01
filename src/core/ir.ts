// @capability: core.ir
/** Unified GraphIR schema (Architecture + Symbols + Dataflow + State R/W + Effects + Gate). */

export type DoorKind = "page" | "api" | "rpc" | "cli" | "worker" | "event" | "entrypoint";

export type EffectTag =
  | "db_read"
  | "db_write"
  | "http"
  | "fs_read"
  | "fs_write"
  | "exec"
  | "env"
  | "state_write"
  | "timer";

export interface CapabilityTag {
  readonly id: string;
  readonly line: number;
}

export interface CoupledTag {
  readonly id: string;
  readonly line: number;
  readonly note: string;
}

export interface ImportFact {
  readonly module: string;
  readonly topModule: string;
  readonly asname: string;
  readonly names: readonly string[];
  readonly aliases: readonly string[];
  readonly level: number;
  readonly typeOnly: boolean;
  readonly local?: boolean;
  readonly scope?: string;
  readonly conditional?: boolean;
  readonly line: number;
}

export interface TypeFact {
  readonly name: string;
  readonly simpleName: string;
  readonly kind: string;
  readonly access: "public" | "private" | "internal";
  readonly bases: readonly string[];
  readonly isDataModel: boolean;
  readonly isFrozenModel: boolean;
  readonly local: boolean;
  readonly topLevel: boolean;
  readonly doc: string;
  readonly line: number;
  readonly endLine: number;
  readonly methodNames: readonly string[];
  readonly templateUsr?: string;
}

export interface StoredPropFact {
  readonly name: string;
  readonly mut: "let" | "var" | "const";
  readonly type: string;
  readonly inferredNumeric?: string;
  readonly optional: boolean;
  readonly ownerType: string | null;
  readonly ownerLine: number | null;
  readonly static: boolean;
  readonly fileScope: boolean;
  readonly inLocalType: boolean;
  readonly untypedDictField: boolean;
  readonly line: number;
}

export interface PublicDeclFact {
  readonly kind: string;
  readonly name: string;
  readonly sig: string;
  readonly access: "public" | "private" | "internal";
  readonly enclosingNonPublic: boolean;
  readonly line: number;
}

export interface FunctionFact {
  readonly name: string;
  readonly owner: string | null;
  readonly ownerPublic: boolean;
  readonly topLevel: boolean;
  readonly access: "public" | "private" | "internal";
  readonly kind: string;
  readonly sig: string;
  readonly paramTypes: readonly string[];
  readonly returnType: string;
  readonly doc: string;
  readonly line: number;
  readonly endLine: number;
  readonly loc: number;
  readonly effectiveLoc: number;
  readonly bodyLoc: number;
  readonly bodyStmts: number;
  readonly paramCount: number;
  readonly maxNesting: number;
  readonly gpuJit: boolean;
  readonly hasCustomDecorator?: boolean;
  readonly isAccessor?: boolean;
  readonly untypedDictSlots: readonly string[];
  readonly tokenShingles: readonly string[];
  readonly exactBodyHash?: string;
  readonly calls: readonly string[];
  readonly effects: readonly EffectTag[];
}

export interface PublicConstantFact {
  readonly name: string;
  readonly value: string;
  readonly valueHash: string;
  readonly line: number;
}

export interface HighEntropyConstFact {
  readonly name: string;
  readonly value: string;
  readonly valueKey: string;
  readonly line: number;
}

export interface SilentExceptFact {
  readonly line: number;
  readonly handler: string;
  readonly body: string;
}

export interface InlineImportFact {
  readonly line: number;
  readonly function: string;
  readonly module: string;
}

export interface BoolDefaultFalseParam {
  readonly name: string;
  readonly posIndex: number | null;
  readonly optObjIndex?: number;
}

export interface FnSigFact {
  readonly line: number;
  readonly kwNames: readonly string[];
  readonly hasVarKw: boolean;
  readonly fixedReturnTupleLen: number | null;
  readonly reboundLine?: number;
  readonly boolDefaultFalseParams?: readonly BoolDefaultFalseParam[];
}

export interface CallSiteFact {
  readonly line: number;
  readonly module: string;
  readonly name: string;
  readonly kwArgs: readonly string[];
  readonly unpackLen: number | null;
  readonly inFn?: boolean;
  readonly scope?: string;
  readonly posArgCount?: number;
  readonly hasVarArgs?: boolean;
  readonly hasVarKw?: boolean;
  readonly nonFalseKwArgs?: readonly string[];
  readonly falsePosIndices?: readonly number[];
  readonly dynamicArgIndices?: readonly number[];
  readonly objArgNonFalseKeys?: Readonly<Record<string, readonly string[]>>;
  readonly objArgSpreadIndices?: readonly number[];
}

export interface MissingCtxManagerFact {
  readonly line: number;
  readonly className: string;
  readonly resources: readonly string[];
}

export interface UnclosedResourceFact {
  readonly line: number;
  readonly function: string;
  readonly resource: string;
}

export interface PrivateImportFact {
  readonly line: number;
  readonly module: string;
  readonly name: string;
}

export interface SysPathMutationFact {
  readonly line: number;
  readonly op: string;
}

export interface HardcodedUserPathFact {
  readonly line: number;
  readonly sample: string;
}

export interface UndefinedNameFact {
  readonly name: string;
  readonly line: number;
  readonly scope: string;
}

export interface UntypedAnyFact {
  readonly line: number;
  readonly kind: string;
}

export interface DoorNode {
  readonly id: string;
  readonly kind: DoorKind;
  readonly file: string;
  readonly symbol: string;
  readonly line: number;
  readonly endLine?: number;
  readonly routeOrCommand?: string;
}

export interface CallEdge {
  readonly fromFile: string;
  readonly fromFn: string;
  readonly fromScope?: string;
  readonly toFile: string;
  readonly toFn: string;
  readonly line: number;
  readonly inLoop: boolean;
  readonly isAsync: boolean;
  readonly argTypes: readonly string[];
  readonly returnType: string;
  readonly effects: readonly EffectTag[];
}

export interface StateAccess {
  readonly file: string;
  readonly fn: string;
  readonly line: number;
  readonly mode: "read" | "write";
}

export interface StateNode {
  readonly id: string;
  readonly name: string;
  readonly file: string;
  readonly line: number;
  readonly kind: "store" | "cache" | "global_var" | "db_table" | "singleton";
  readonly type: string;
  readonly readers: readonly StateAccess[];
  readonly writers: readonly StateAccess[];
}

export interface DependencyEdge {
  readonly from: string;
  readonly to: string;
  readonly fromLayer: string | null;
  readonly toLayer: string | null;
  readonly symbols: readonly string[];
  readonly value: boolean;
}

export interface FileInfo {
  readonly path: string;
  readonly language: string;
  layer: string | null;
  module: string | null;
  packageName: string | null;
  readonly loc: number;
  readonly parseError: string | null;
  readonly stripped?: string;
  readonly capabilities: readonly CapabilityTag[];
  readonly coupled: readonly CoupledTag[];
  readonly imports: readonly ImportFact[];
  readonly types: readonly TypeFact[];
  readonly typeStoredProps: readonly StoredPropFact[];
  readonly publicDecls: readonly PublicDeclFact[];
  readonly functions: readonly FunctionFact[];
  readonly silentExcepts: readonly SilentExceptFact[];
  readonly inlineImports: readonly InlineImportFact[];
  readonly publicConstants: readonly PublicConstantFact[];
  readonly highEntropyConstants: readonly HighEntropyConstFact[];
  readonly fnSigs: Readonly<Record<string, FnSigFact>>;
  readonly callSites: readonly CallSiteFact[];
  readonly missingCtxManagers: readonly MissingCtxManagerFact[];
  readonly unclosedResources: readonly UnclosedResourceFact[];
  readonly privateImports: readonly PrivateImportFact[];
  readonly sysPathMutations: readonly SysPathMutationFact[];
  readonly hardcodedUserPaths: readonly HardcodedUserPathFact[];
  readonly untypedAnyUsages: readonly UntypedAnyFact[];
  readonly doors: readonly DoorNode[];
  readonly localStates: readonly StateNode[];
  readonly explicitAll?: readonly string[];
  readonly localFnRefs?: readonly string[];
  readonly mainLocalFnRefs?: readonly string[];
  readonly nonCallFnRefs?: readonly string[];
  readonly mainNonCallFnRefs?: readonly string[];
  readonly memberRefs?: readonly string[];
  readonly mainMemberRefs?: readonly string[];
  readonly mainGuardMemberRefs?: readonly string[];
  readonly fnLocalRefs?: Readonly<Record<string, readonly string[]>>;
  readonly fnNonCallRefs?: Readonly<Record<string, readonly string[]>>;
  readonly fnMemberRefs?: Readonly<Record<string, readonly string[]>>;
  readonly fnSubscriptKeys?: Readonly<Record<string, readonly string[]>>;
  readonly fnTypeRefs?: Readonly<Record<string, readonly string[]>>;
  readonly serializerScopes?: readonly string[];
  readonly internalImportSpecs?: readonly string[];
  readonly defaultExportFn?: string;
  readonly localExportAliases?: Readonly<Record<string, string>>;
  readonly undefinedNames?: readonly UndefinedNameFact[];
  readonly moduleDefinedNames?: readonly string[];
  readonly hasDynamicExports?: boolean;
  readonly regexConstants?: readonly PublicConstantFact[];
}

export interface GraphIR {
  readonly schemaVersion: 2;
  readonly repoRoot: string;
  readonly files: Readonly<Record<string, FileInfo>>;
  readonly edges: readonly DependencyEdge[];
  readonly uses: Readonly<Record<string, readonly string[]>>;
  readonly usedBy: Readonly<Record<string, readonly string[]>>;
  readonly symbolUsedBy: Readonly<Record<string, readonly string[]>>;
  readonly doors: readonly DoorNode[];
  readonly callEdges: readonly CallEdge[];
  readonly states: readonly StateNode[];
  readonly coupled: Readonly<Record<string, readonly { readonly file: string; readonly line: number; readonly note: string }[]>>;
  readonly stripped?: Readonly<Record<string, string>>;
}

export interface Violation {
  readonly rule: string;
  readonly detail: string;
}

export interface CheckAdvisory {
  readonly kind: string;
  readonly detail: string;
}

export interface TruncatedScc {
  readonly kind: "value" | "type" | "strict";
  readonly members: readonly string[];
  readonly maxCycles: number;
  readonly witness?: readonly string[];
}

export interface GateResult {
  readonly ok: boolean;
  readonly filesChecked: number;
  readonly edgesChecked: number;
  readonly capabilitiesChecked: number;
  readonly coupledWires: number;
  readonly allowedCycles: number;
  readonly baselinedViolations?: number;
  readonly truncatedSccs?: readonly TruncatedScc[];
  readonly unscannedSourceDirs?: readonly string[];
  readonly advisories?: readonly CheckAdvisory[];
  readonly debtCounts: Readonly<Record<string, number>>;
  readonly violations: readonly Violation[];
}

export type JsonObject = Record<string, unknown>;

export function emptyFileInfo(relPath: string, loc: number, stripped: string, language: string): FileInfo {
  return {
    path: relPath,
    language,
    layer: null,
    module: null,
    packageName: null,
    loc,
    parseError: null,
    stripped,
    capabilities: [],
    coupled: [],
    imports: [],
    types: [],
    typeStoredProps: [],
    publicDecls: [],
    functions: [],
    silentExcepts: [],
    inlineImports: [],
    publicConstants: [],
    highEntropyConstants: [],
    fnSigs: {},
    callSites: [],
    missingCtxManagers: [],
    unclosedResources: [],
    privateImports: [],
    sysPathMutations: [],
    hardcodedUserPaths: [],
    untypedAnyUsages: [],
    doors: [],
    localStates: [],
  };
}

export function expectedImportModule(
  rel: string,
  mod: string | null,
  imp: { readonly module: string; readonly level: number },
): string {
  if (imp.level <= 0) return imp.module;
  const isPkgInit = rel.endsWith("/__init__.py") || rel === "__init__.py";
  const parts = mod ? mod.split(".") : [];
  const pkgParts = isPkgInit ? parts : parts.slice(0, -1);
  const up = imp.level - 1;
  const kept = up === 0 ? pkgParts : pkgParts.slice(0, Math.max(0, pkgParts.length - up));
  return imp.module ? [...kept, imp.module].join(".") : kept.join(".");
}

/** Return lexical scope chain from innermost to outermost (e.g. ["outer.<locals>.inner", "outer"]). */
export function lexicalScopeChain(scope: string | undefined): string[] {
  if (!scope || scope === "<module>") return [];
  const out: string[] = [scope];
  let cur = scope;
  while (true) {
    const idx = cur.lastIndexOf(".<locals>.");
    if (idx <= 0) break;
    cur = cur.slice(0, idx);
    out.push(cur);
  }
  return out;
}

/** Return top-level root scope name (stripping any nested `.<locals>.*` suffix). */
export function rootScopeName(scope: string): string {
  const idx = scope.indexOf(".<locals>.");
  return idx > 0 ? scope.slice(0, idx) : scope;
}

/** Return all local binding names introduced by an import statement (regardless of whether target resolves in-repo). */
export function importBoundNames(
  rel: string,
  mod: string | null,
  imp: Pick<ImportFact, "module" | "asname" | "names" | "aliases" | "level">,
): string[] {
  if (imp.names.length === 0) {
    if (imp.asname) return [imp.asname];
    const expMod = expectedImportModule(rel, mod, imp);
    if (!expMod) return [];
    return expMod.includes(".") ? [expMod, expMod.split(".")[0]!] : [expMod];
  }
  if (imp.names.includes("*")) return imp.asname ? [imp.asname] : [];
  const out: string[] = [];
  imp.names.forEach((nm, i) => {
    const al = imp.aliases[i] ?? nm;
    if (al) out.push(al);
  });
  return out;
}
