// @capability: extractors.protocol
/** Pluggable LanguageExtractor protocol producing unified GraphIR batches (files, edges, doors, calls, state R/W). */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { isPlainObject } from "../core/contract.ts";
import { cmpStr } from "../core/graph.ts";
import type {
  CallEdge,
  DependencyEdge,
  DoorNode,
  FileInfo,
  JsonObject,
  StateNode,
} from "../core/ir.ts";

export interface RawStateRef {
  readonly name: string;
  readonly fn: string;
  readonly line: number;
  readonly mode: "read" | "write";
  readonly usr?: string;
}

export function computeBridgeDirHash(scriptPath: string): string {
  if (!fs.existsSync(scriptPath)) return "missing";
  const dir = path.dirname(scriptPath);
  const hash = crypto.createHash("sha256");
  const pyFiles = fs.readdirSync(dir).filter((f) => f.endsWith(".py")).sort(cmpStr);
  for (const f of pyFiles) {
    hash.update(f);
    hash.update("\0");
    hash.update(fs.readFileSync(path.join(dir, f)));
  }
  return hash.digest("hex").slice(0, 12);
}

export interface BatchExtractionResult {
  readonly files: Record<string, FileInfo>;
  readonly edges: DependencyEdge[];
  readonly uses: Record<string, string[]>;
  readonly usedBy: Record<string, string[]>;
  readonly symbolUsedBy: Record<string, string[]>;
  readonly doors: DoorNode[];
  readonly callEdges: CallEdge[];
  readonly states: StateNode[];
  /** Optional repo-local files outside `scan_roots` (e.g. included C/C++ headers) whose content affects extraction output. */
  readonly externalDeps?: readonly string[];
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
    opts?: { readonly keepStripped?: boolean; readonly useCache?: boolean },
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

export function shardForRel(rel: string, shards = 16): number {
  let h = 2166136261;
  for (let i = 0; i < rel.length; i++) h = Math.imul(h ^ rel.charCodeAt(i), 16777619);
  return (h >>> 0) % shards;
}

export function hashFileBytesSha256(absPath: string): string | null {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex").slice(0, 32);
  } catch {
    // allow-swallow unreadable file falls through to parser diagnostics
    return null;
  }
}

export function readCachedJsonFile(gzPath: string, legacyJsonPath?: string): { readonly found: boolean; readonly value: unknown } {
  const target = fs.existsSync(gzPath) ? gzPath : (legacyJsonPath && fs.existsSync(legacyJsonPath) ? legacyJsonPath : null);
  if (!target) return { found: false, value: undefined };
  const raw = fs.readFileSync(target);
  const text = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b
    ? gunzipSync(raw).toString("utf-8")
    : raw.toString("utf-8");
  return { found: true, value: JSON.parse(text) as unknown };
}

export function writeGzipJsonAtomic(gzPath: string, payload: unknown, legacyJsonPath?: string): void {
  let tmp = "";
  try {
    fs.mkdirSync(path.dirname(gzPath), { recursive: true });
    tmp = `${gzPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}`;
    fs.writeFileSync(tmp, gzipSync(Buffer.from(JSON.stringify(payload), "utf-8"), { level: 1 }));
    fs.renameSync(tmp, gzPath);
    if (legacyJsonPath && legacyJsonPath !== gzPath && fs.existsSync(legacyJsonPath)) {
      try { fs.rmSync(legacyJsonPath, { force: true }); } catch { /* allow-swallow stale legacy cleanup best-effort */ }
    }
  } catch {
    // allow-swallow read-only filesystem skips disk cache write safely
    if (tmp) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* allow-swallow cleanup best-effort */ }
    }
  }
}

export function loadShardedFileCache<T>(
  repoRoot: string,
  cacheRelDir: string,
  headerMatches: (parsed: Record<string, unknown>) => boolean,
  isEntry: (val: Record<string, unknown>) => boolean,
  shards = 16,
): Map<string, T> {
  const out = new Map<string, T>();
  const dir = path.join(repoRoot, cacheRelDir);
  if (!fs.existsSync(dir)) return out;
  for (let s = 0; s < shards; s++) {
    const gzPath = path.join(dir, `s${s}.json.gz`);
    const legacyPath = path.join(dir, `s${s}.json`);
    try {
      const { found, value: parsed } = readCachedJsonFile(gzPath, legacyPath);
      if (!found || !isPlainObject(parsed) || !headerMatches(parsed) || !isPlainObject(parsed.files)) continue;
      for (const [rel, val] of Object.entries(parsed.files)) {
        if (isPlainObject(val) && isEntry(val)) out.set(rel, val as unknown as T);
      }
    } catch {
      // allow-swallow corrupted shard rebuilds cleanly
    }
  }
  return out;
}

export function saveShardedFileCache<T>(
  repoRoot: string,
  cacheRelDir: string,
  header: Readonly<Record<string, unknown>>,
  entries: ReadonlyMap<string, T>,
  dirtyShards: ReadonlySet<number>,
  shards = 16,
): void {
  if (dirtyShards.size === 0) return;
  const dir = path.join(repoRoot, cacheRelDir);
  const buckets = new Map<number, Record<string, T>>();
  for (const s of dirtyShards) buckets.set(s, {});
  for (const [k, v] of entries) {
    const b = buckets.get(shardForRel(k, shards));
    if (b) b[k] = v;
  }
  for (const [s, filesObj] of buckets) {
    writeGzipJsonAtomic(path.join(dir, `s${s}.json.gz`), { ...header, files: filesObj }, path.join(dir, `s${s}.json`));
  }
}
