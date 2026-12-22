// @capability: extractors.protocol
/** Pluggable LanguageExtractor protocol producing unified GraphIR batches (files, edges, doors, calls, state R/W). */

import type {
  CallEdge,
  DependencyEdge,
  DoorNode,
  FileInfo,
  JsonObject,
  StateNode,
} from "../core/ir.ts";

export interface BatchExtractionResult {
  readonly files: Record<string, FileInfo>;
  readonly edges: DependencyEdge[];
  readonly uses: Record<string, string[]>;
  readonly usedBy: Record<string, string[]>;
  readonly symbolUsedBy: Record<string, string[]>;
  readonly doors: DoorNode[];
  readonly callEdges: CallEdge[];
  readonly states: StateNode[];
}

export interface LanguageExtractor {
  readonly name: string;
  readonly extensions: readonly string[];
  readonly parserLabel: string;

  /** Extract normalized FileInfo + cross-file edges + doors + call graph + state R/W for all repo files of this language. */
  extractBatch(
    repoRoot: string,
    relFiles: readonly string[],
    contract: JsonObject,
    opts?: { readonly keepStripped?: boolean },
  ): BatchExtractionResult;

  /** Parse a single in-memory snippet (used for unit tests and single-file inspection). */
  parseSource(src: string, relPath: string): FileInfo;

  /** Mask comments and string literals while preserving line count (for effect regex rules). */
  stripCommentsAndStrings(src: string, relPath?: string): string;

  /** Optional batched strip for cache hits (avoids per-file subprocess spawns). */
  stripBatch?(repoRoot: string, relFiles: readonly string[]): Record<string, string>;
}

export function emptyBatchResult(): BatchExtractionResult {
  return {
    files: {},
    edges: [],
    uses: {},
    usedBy: {},
    symbolUsedBy: {},
    doors: [],
    callEdges: [],
    states: [],
  };
}
