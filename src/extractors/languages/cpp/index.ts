// @capability: extractors.cpp
/** C++20, Objective-C++, and Metal Shading Language extractor with sharded incremental AST cache and zero external toolchain deps. */

import fs from "node:fs";
import path from "node:path";

import { classifyLayer, isPlainObject, strippedLayersForContract } from "../../../core/contract.ts";
import { cmpStr } from "../../../core/graph.ts";
import type { FileInfo, JsonObject } from "../../../core/ir.ts";
import {
  emptyBatchResult,
  hashFileBytesSha256,
  loadShardedFileCache,
  saveShardedFileCache,
  shardForRel,
  type BatchExtractionResult,
  type LanguageExtractor,
} from "../../protocol.ts";
import { CPP_ALL_EXTENSIONS } from "./dialect.ts";
import { stripCppCommentsAndStrings } from "./lexer.ts";
import { parseCppFile } from "./parser.ts";
import type { CppParsedFile } from "./parser-types.ts";
import { assembleCppBatch } from "./resolve.ts";

const CPP_CACHE_DIR = ".tectum/.cache/cpp_ast_v1";
const CPP_CACHE_SCHEMA = 12;

interface CachedCppEntry {
  readonly hash: string;
  readonly parsed: CppParsedFile;
}

function loadCppAstCache(repoRoot: string): Map<string, CachedCppEntry> {
  return loadShardedFileCache<CachedCppEntry>(
    repoRoot,
    CPP_CACHE_DIR,
    (p) => p.schema === CPP_CACHE_SCHEMA,
    (v) => typeof v.hash === "string" && isPlainObject(v.parsed) && isPlainObject((v.parsed as { info?: unknown }).info),
  );
}

function saveCppAstCache(repoRoot: string, entries: ReadonlyMap<string, CachedCppEntry>, dirtyShards: ReadonlySet<number>): void {
  saveShardedFileCache(repoRoot, CPP_CACHE_DIR, { schema: CPP_CACHE_SCHEMA }, entries, dirtyShards);
}

function extractCppBatch(
  repoRoot: string,
  relFiles: readonly string[],
  contract: JsonObject,
  opts?: { readonly keepStripped?: boolean; readonly useCache?: boolean },
): BatchExtractionResult {
  if (relFiles.length === 0) return emptyBatchResult();
  const keepStripped = opts?.keepStripped ?? false;
  const useCache = opts?.useCache ?? false;
  const targetStripLayers = keepStripped ? strippedLayersForContract(contract) : null;
  const sortedRels = [...relFiles].sort(cmpStr);

  const cacheEntries = useCache ? loadCppAstCache(repoRoot) : new Map<string, CachedCppEntry>();
  const nextCache = new Map<string, CachedCppEntry>();
  const dirtyShards = new Set<number>();
  const parsedByRel = new Map<string, CppParsedFile>();

  for (const rel of sortedRels) {
    const abs = path.join(repoRoot, rel);
    const fhash = useCache ? hashFileBytesSha256(abs) : null;
    const cached = fhash ? cacheEntries.get(rel) : undefined;

    if (cached && cached.hash === fhash) {
      let parsed = cached.parsed;
      if (keepStripped && !parsed.info.parseError) {
        const effLayer = classifyLayer(rel, contract);
        const needStrip = targetStripLayers === null || (effLayer !== null && targetStripLayers.has(effLayer));
        if (needStrip) {
          try {
            const rawSrc = fs.readFileSync(abs, "utf-8");
            parsed = { ...parsed, info: { ...parsed.info, stripped: stripCppCommentsAndStrings(rawSrc) } };
          } catch {
            // allow-swallow unreadable file keeps cached info safely
          }
        }
      }
      parsedByRel.set(rel, parsed);
      nextCache.set(rel, cached);
      continue;
    }

    let rawSrc = "";
    try {
      rawSrc = fs.readFileSync(abs, "utf-8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const errParsed = parseCppFile("", rel, false);
      parsedByRel.set(rel, { ...errParsed, info: { ...errParsed.info, parseError: `ReadError: ${msg}` } });
      continue;
    }
    const effLayer = keepStripped ? classifyLayer(rel, contract) : null;
    const needStrip = keepStripped && (targetStripLayers === null || (effLayer !== null && targetStripLayers.has(effLayer)));
    const parsed = parseCppFile(rawSrc, rel, needStrip);
    parsedByRel.set(rel, parsed);
    if (fhash) {
      let withoutStripped: CppParsedFile = parsed;
      if (parsed.info.stripped !== undefined) {
        const cleanInfo: FileInfo = { ...parsed.info };
        delete (cleanInfo as { stripped?: string }).stripped;
        withoutStripped = { ...parsed, info: cleanInfo };
      }
      nextCache.set(rel, { hash: fhash, parsed: withoutStripped });
      dirtyShards.add(shardForRel(rel));
    }
  }

  if (useCache) {
    for (const oldRel of cacheEntries.keys()) {
      if (!nextCache.has(oldRel)) dirtyShards.add(shardForRel(oldRel));
    }
    saveCppAstCache(repoRoot, nextCache, dirtyShards);
  }

  return assembleCppBatch(repoRoot, parsedByRel, contract, keepStripped);
}

function stripCppBatch(repoRoot: string, relFiles: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of relFiles) {
    const abs = path.join(repoRoot, rel);
    try {
      out[rel] = stripCppCommentsAndStrings(fs.readFileSync(abs, "utf-8"));
    } catch {
      // allow-swallow unreadable file skipped safely during strip batch
    }
  }
  return out;
}

export function createCppExtractor(): LanguageExtractor {
  return {
    name: "cpp",
    extensions: CPP_ALL_EXTENSIONS,
    parserLabel: `cpp20-objcpp-metal-ast-s${CPP_CACHE_SCHEMA}`,
    extractBatch: extractCppBatch,
    parseSource(src: string, relPath: string): FileInfo {
      return parseCppFile(src, relPath, true).info;
    },
    stripCommentsAndStrings(src: string): string {
      return stripCppCommentsAndStrings(src);
    },
    stripBatch: stripCppBatch,
  };
}
