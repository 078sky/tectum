/** Sharded per-file TS/JS incremental disk cache (`ts_ast_v1`). */

import crypto from "node:crypto";
import ts from "typescript";

import { isPlainObject, readTectumVersion } from "../../../core/contract.ts";
import { isTestFilePath } from "../../../core/glob.ts";
import { cmpStr } from "../../../core/graph.ts";
import type { CallEdge, DoorNode, EffectTag, FileInfo, StateAccess, StateNode } from "../../../core/ir.ts";
import { loadShardedFileCache, saveShardedFileCache } from "../../protocol.ts";
import type { WorkspaceIndex } from "./program.ts";

const TS_CACHE_DIR = ".tectum/.cache/ts_ast_v1";
const TS_CACHE_VERSION = 11;
const TECTUM_VERSION = readTectumVersion();

export interface CachedStateDecl extends Omit<StateNode, "readers" | "writers"> {
  readonly requireWrite: boolean;
}

export interface CachedStateAccess extends StateAccess {
  readonly stateId: string;
}

export interface CachedReexportOrigin {
  readonly file: string;
  readonly name: string;
}

export interface CachedNsMemberRef {
  readonly dst: string;
  readonly member: string;
}

export interface CachedCjsSubProp {
  readonly prop: string;
  readonly dst: string;
}

export interface CachedCjsCall {
  readonly fromFn: string;
  readonly target: string; // resolved dstRel or "$param0"
  readonly chain: readonly string[];
  readonly line: number;
  readonly inLoop: boolean;
  readonly isAsync: boolean;
  readonly argCount: number;
}

export interface CachedTsEntry {
  readonly hash: string;
  readonly isTest: boolean;
  readonly info: FileInfo;
  readonly doors: readonly DoorNode[];
  readonly rawCallEdges: readonly CallEdge[];
  readonly fnEffects: Readonly<Record<string, readonly EffectTag[]>>;
  readonly stateDecls: readonly CachedStateDecl[];
  readonly stateAccesses: readonly CachedStateAccess[];
  readonly reexports: Readonly<Record<string, CachedReexportOrigin>>;
  readonly importedTargets: readonly string[];
  readonly nsMemberRefs: readonly CachedNsMemberRef[];
  readonly cjsAugSubs: readonly string[];
  readonly cjsSubProps: readonly CachedCjsSubProp[];
  readonly cjsFacadeCalls: readonly CachedCjsCall[];
}

export function computeTsConfigHash(
  compilerOptions: ts.CompilerOptions,
  workspace: WorkspaceIndex,
  entryGlobs: readonly string[],
): string {
  const h = crypto.createHash("sha256");
  h.update(`v${TS_CACHE_VERSION}:${TECTUM_VERSION}:${ts.version}\0`);
  h.update(JSON.stringify(entryGlobs));
  h.update("\0");
  h.update(JSON.stringify(compilerOptions));
  h.update("\0");
  h.update(JSON.stringify([...workspace.wsPkgs.entries()].sort((a, b) => cmpStr(a[0], b[0]))));
  h.update("\0");
  h.update(JSON.stringify([...workspace.subpathExports.entries()].sort((a, b) => cmpStr(a[0], b[0]))));
  h.update("\0");
  h.update(JSON.stringify(workspace.wildcardExports));
  h.update("\0");
  h.update(JSON.stringify(workspace.tsPaths));
  return h.digest("hex").slice(0, 24);
}

export function loadTsAstCache(repoRoot: string, configHash: string): Map<string, CachedTsEntry> {
  return loadShardedFileCache<CachedTsEntry>(
    repoRoot,
    TS_CACHE_DIR,
    (p) => p.version === TS_CACHE_VERSION && p.configHash === configHash,
    (v) => typeof v.hash === "string" && isPlainObject(v.info),
  );
}

export function saveTsAstCacheShards(
  repoRoot: string,
  configHash: string,
  entries: ReadonlyMap<string, CachedTsEntry>,
  dirtyShards: ReadonlySet<number>,
): void {
  saveShardedFileCache(repoRoot, TS_CACHE_DIR, { version: TS_CACHE_VERSION, configHash }, entries, dirtyShards);
}

export function computeDirtyTsFiles(
  relFiles: readonly string[],
  fileHashes: ReadonlyMap<string, string>,
  prevCache: ReadonlyMap<string, CachedTsEntry>,
): { readonly dirtyProd: string[]; readonly dirtyTest: string[]; readonly deleted: string[] } {
  const known = new Set(relFiles);
  const changed = new Set<string>();
  const deleted: string[] = [];
  for (const rel of prevCache.keys()) {
    if (!known.has(rel)) deleted.push(rel);
  }
  for (const rel of relFiles) {
    const h = fileHashes.get(rel);
    const prev = prevCache.get(rel);
    if (!h || !prev || prev.hash !== h || prev.isTest !== isTestFilePath(rel)) {
      changed.add(rel);
    }
  }
  if (changed.size === 0 && deleted.length === 0) {
    return { dirtyProd: [], dirtyTest: [], deleted };
  }
  const prevUsedBy = new Map<string, string[]>();
  for (const [src, entry] of prevCache) {
    if (!known.has(src)) continue;
    for (const dst of entry.importedTargets ?? []) {
      const arr = prevUsedBy.get(dst) ?? [];
      arr.push(src);
      prevUsedBy.set(dst, arr);
    }
  }
  const dirty = new Set<string>(changed);
  const queue: string[] = [...changed, ...deleted];
  const propagated = new Set<string>(queue);
  for (let qi = 0; qi < queue.length; qi++) {
    const src = queue[qi]!;
    for (const imp of prevUsedBy.get(src) ?? []) {
      dirty.add(imp);
      const ent = prevCache.get(imp);
      const isBarrel = Boolean(ent && (Object.keys(ent.reexports ?? {}).length > 0 || (ent.cjsAugSubs?.length ?? 0) > 0));
      if (isBarrel && !propagated.has(imp)) {
        propagated.add(imp);
        queue.push(imp);
      }
    }
  }
  const dirtyProd: string[] = [];
  const dirtyTest: string[] = [];
  for (const rel of relFiles) {
    if (!dirty.has(rel)) continue;
    if (isTestFilePath(rel)) dirtyTest.push(rel);
    else dirtyProd.push(rel);
  }
  return { dirtyProd, dirtyTest, deleted };
}
