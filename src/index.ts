/** Public package exports for Tectum (TypeScript). */

export { runCli } from "./cli.ts";
export {
  classifyLayer,
  collectExternalSymlinks,
  collectSourceFiles,
  DEFAULT_CONTRACT_REL,
  type ExternalSymlinkHit,
  findRepoRoot,
  getHooksConfig,
  type HooksConfig,
  knownLayerIds,
  loadContract,
} from "./core/contract.ts";
export {
  type DuplicateConstantMatch,
  type DuplicateFunctionNameMatch,
  detectDuplicateConstants,
  detectDuplicateFunctionNames,
  detectShingleClones,
  detectStructuralTypeDuplicates,
  type ShingleCloneMatch,
  type StructuralTypeDuplicate,
} from "./core/dedup.ts";
export { matchGlob } from "./core/glob.ts";
export { enumerateElementaryCycles, tarjanSccs } from "./core/graph.ts";
export {
  type CallEdge,
  type CallSiteFact,
  type CapabilityTag,
  type CheckAdvisory,
  type CoupledTag,
  type DependencyEdge,
  type DoorKind,
  type DoorNode,
  type EffectTag,
  emptyFileInfo,
  type FileInfo,
  type FnSigFact,
  type FunctionFact,
  type GateResult,
  type GraphIR,
  type HardcodedUserPathFact,
  type HighEntropyConstFact,
  type ImportFact,
  type InlineImportFact,
  type JsonObject,
  type MissingCtxManagerFact,
  type PrivateImportFact,
  type PublicConstantFact,
  type PublicDeclFact,
  type SilentExceptFact,
  type StateAccess,
  type StateNode,
  type StoredPropFact,
  type SysPathMutationFact,
  type TypeFact,
  type UnclosedResourceFact,
  type UndefinedNameFact,
  type UntypedAnyFact,
  type Violation,
} from "./core/ir.ts";
export {
  buildBaselinePayload,
  checkAppendOnlyLedger,
  checkBaselineRatchet,
  checkContractRatchet,
  checkIsolatedFileCommit,
  checkMergeLedgerPreservation,
  type ContractRatchetOptions,
  DEFAULT_BASELINE_REL,
  parseBaselineJson,
} from "./core/ratchet.ts";
export { buildRepoGraph } from "./engine/build-map.ts";
export { evaluateContract } from "./engine/gate.ts";
export {
  matchAreaFiles,
  matchFlowData,
  renderArea,
  renderCatalogSummary,
  renderCompact,
  renderFlow,
} from "./engine/views.ts";
export { createCppExtractor } from "./extractors/languages/cpp/index.ts";
export { createPythonExtractor } from "./extractors/languages/python/index.ts";
export { createTypeScriptExtractor } from "./extractors/languages/typescript/index.ts";
export {
  type BatchExtractionResult,
  emptyBatchResult,
  type LanguageExtractor,
} from "./extractors/protocol.ts";
export { extractorByExtension, extractorsForContract } from "./extractors/registry.ts";
export { evaluatePreToolUse, type GuardDecision } from "./guards/agent-guard.ts";
export {
  checkPartialIndexDrift,
  cmdPreCommit,
  cmdPreMergeCommit,
  cmdPrePush,
  stampFilePath,
  stampStatus,
  stampWrite,
  verifyCommitRange,
} from "./guards/git-guard.ts";
export { initProject, type TectumLang } from "./templates/scaffold.ts";
