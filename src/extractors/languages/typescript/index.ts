// @capability: extractors.typescript
/** TypeScript / JavaScript LanguageExtractor powered by the official TypeScript Compiler API (`ts.Program` + `TypeChecker`). */

import path from "node:path";
import ts from "typescript";

import { classifyLayer } from "../../../core/contract.ts";
import { cmpStr } from "../../../core/graph.ts";
import { emptyFileInfo, type DependencyEdge, type FileInfo, type JsonObject, type PrivateImportFact } from "../../../core/ir.ts";
import type { BatchExtractionResult, LanguageExtractor } from "../../protocol.ts";
import { astDepthExceeds, countSourceLines } from "./ast-utils.ts";
import { stripTsCommentsAndStrings } from "./comments.ts";
import { extractProgramDataflow } from "./dataflow.ts";
import { createTsProgramContext, type ProgramContext, resolveTsSpecifier, TS_JS_EXTENSIONS } from "./program.ts";
import { extractTsFileFacts } from "./symbols.ts";

function moduleAndPackage(relPath: string): { readonly module: string | null; readonly packageName: string | null } {
  const norm = relPath.replaceAll("\\", "/");
  for (const ext of TS_JS_EXTENSIONS) {
    if (norm.endsWith(ext)) {
      let stem = norm.slice(0, -ext.length);
      if (stem.endsWith("/index")) stem = stem.slice(0, -6);
      const parts = stem.split("/").filter(Boolean);
      if (parts.length === 0) return { module: null, packageName: null };
      return { module: parts.join("."), packageName: parts[0] ?? null };
    }
  }
  return { module: null, packageName: null };
}

function makeParseErrorFileInfo(relPath: string, loc: number, parseError: string, layer: string | null): FileInfo {
  const info = { ...emptyFileInfo(relPath, loc, "", "typescript"), parseError };
  const mp = moduleAndPackage(relPath);
  info.layer = layer;
  info.module = mp.module;
  info.packageName = mp.packageName;
  return info;
}

function detectBarrelDeepImports(
  srcRel: string,
  dstRel: string,
  impLine: number,
  knownFiles: ReadonlySet<string>,
  outPriv: PrivateImportFact[],
): void {
  const srcDir = path.posix.dirname(srcRel);
  const dstDir = path.posix.dirname(dstRel);
  if (srcDir === dstDir) return;
  const dstParts = dstDir.split("/");
  // Walk ancestor dirs of dstRel (including dstDir itself); if an ancestor has an index barrel and srcRel is outside it, flag deep bypass.
  for (let i = 1; i <= dstParts.length; i++) {
    const ancestor = dstParts.slice(0, i).join("/");
    if (!ancestor || ancestor === "." || srcRel.startsWith(`${ancestor}/`)) continue;
    const isBarrelSelf = TS_JS_EXTENSIONS.some((ext) => dstRel === `${ancestor}/index${ext}`);
    const hasBarrel = TS_JS_EXTENSIONS.some((ext) => knownFiles.has(`${ancestor}/index${ext}`));
    if (hasBarrel && !isBarrelSelf) {
      const deepTail = dstRel.slice(ancestor.length + 1);
      if (deepTail.includes("/internal/") || deepTail.startsWith("internal/") || path.posix.basename(dstRel).startsWith("_")) {
        outPriv.push({ line: impLine, module: dstRel, name: path.posix.basename(dstRel) });
        return;
      }
    }
  }
}

function resolveReexportOrigin(
  ctx: ProgramContext,
  dstRel: string,
  symName: string,
  cache: Map<string, Map<string, { readonly file: string; readonly name: string }>>,
): { readonly file: string; readonly name: string } | null {
  let map = cache.get(dstRel);
  if (!map) {
    map = new Map();
    cache.set(dstRel, map);
    const abs = ctx.relToAbs.get(dstRel);
    const sf = abs ? ctx.program.getSourceFile(abs) : undefined;
    const modSym = sf ? ctx.checker.getSymbolAtLocation(sf) : undefined;
    if (modSym) {
      for (const expSym of ctx.checker.getExportsOfModule(modSym)) {
        let target = expSym;
        if ((target.flags & ts.SymbolFlags.Alias) !== 0) {
          try { target = ctx.checker.getAliasedSymbol(target); } catch { /* allow-swallow unresolved external alias */ }
        }
        const decl = target.valueDeclaration ?? target.declarations?.[0];
        if (!decl) continue;
        const originFile = ctx.absToRel.get(path.resolve(decl.getSourceFile().fileName));
        if (originFile) map.set(expSym.name, { file: originFile, name: target.name });
      }
    }
  }
  return map.get(symName) ?? null;
}

function parseSingleTsSource(src: string, relPath: string): FileInfo {
  const scriptKind = relPath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : relPath.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : relPath.endsWith(".js") || relPath.endsWith(".mjs") || relPath.endsWith(".cjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  try {
    const sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.ESNext, true, scriptKind);
    if (astDepthExceeds(sf)) {
      return makeParseErrorFileInfo(relPath, countSourceLines(src), "ParseError: Maximum AST nesting depth exceeded (fail-closed)", null);
    }
    const info = extractTsFileFacts(sf, relPath, undefined, { keepStripped: true });
    const mp = moduleAndPackage(relPath);
    info.module = mp.module;
    info.packageName = mp.packageName;
    return info;
  } catch (err) {
    if (err instanceof RangeError) {
      return makeParseErrorFileInfo(relPath, countSourceLines(src), `ParseError: ${err.message} (fail-closed)`, null);
    }
    throw err;
  }
}

function extractTsBatch(
  repoRoot: string,
  relFiles: readonly string[],
  contract: JsonObject,
  opts: { readonly keepStripped?: boolean } = {},
): BatchExtractionResult {
  const ctx = createTsProgramContext(repoRoot, relFiles);
  const files: Record<string, FileInfo> = {};
  const knownFiles = new Set(relFiles);

  for (const rel of relFiles) {
    const layer = classifyLayer(rel, contract);
    const ctxErr = ctx.fileErrors.get(rel);
    if (ctxErr) {
      files[rel] = makeParseErrorFileInfo(rel, 0, ctxErr, layer);
      continue;
    }
    const abs = ctx.relToAbs.get(rel)!;
    const sf = ctx.program.getSourceFile(abs);
    if (!sf) {
      files[rel] = makeParseErrorFileInfo(rel, 0, "ParseError: failed to read or parse file (fail-closed)", layer);
      continue;
    }
    try {
      const info = extractTsFileFacts(sf, rel, ctx.checker, opts);
      info.layer = layer;
      const mp = moduleAndPackage(rel);
      info.module = mp.module;
      info.packageName = mp.packageName;
      files[rel] = info;
    } catch (err) {
      if (err instanceof RangeError) {
        files[rel] = makeParseErrorFileInfo(rel, countSourceLines(sf.text), `ParseError: ${err.message} (fail-closed)`, layer);
        continue;
      }
      throw err;
    }
  }

  const edges: DependencyEdge[] = [];
  const uses: Record<string, string[]> = {};
  const usedBy: Record<string, string[]> = {};
  const symbolUsedBy: Record<string, string[]> = {};
  const reexportCache = new Map<string, Map<string, { readonly file: string; readonly name: string }>>();

  for (const src of Object.keys(files).sort(cmpStr)) {
    const info = files[src]!;
    const tmap = new Map<string, { readonly syms: Set<string>; value: boolean }>();
    const extraPriv: PrivateImportFact[] = [];
    const seenPriv = new Set(info.privateImports.map((p) => `${p.line}:${p.module}:${p.name}`));
    for (const imp of info.imports) {
      const dst = resolveTsSpecifier(src, imp.module, knownFiles, ctx.workspace, {
        repoRoot,
        compilerOptions: ctx.compilerOptions,
        absToRel: ctx.absToRel,
      });
      if (!dst || dst === src) continue;
      detectBarrelDeepImports(src, dst, imp.line, knownFiles, extraPriv);
      for (const nm of imp.names) {
        if (nm.startsWith("_") && nm !== "_" && !nm.startsWith("__")) {
          const pk = `${imp.line}:${imp.module}:${nm}`;
          if (!seenPriv.has(pk)) {
            seenPriv.add(pk);
            extraPriv.push({ line: imp.line, module: imp.module, name: nm });
          }
        }
      }
      const isVal = !imp.typeOnly;
      const symLbl = imp.names.length > 0 ? imp.names.slice(0, 3).join(", ") : path.posix.basename(dst, path.posix.extname(dst));
      const cur = tmap.get(dst) ?? { syms: new Set<string>(), value: false };
      cur.syms.add(symLbl);
      cur.value = cur.value || isVal;
      tmap.set(dst, cur);
      for (const nm of imp.names) {
        if (nm !== "*") {
          const k = `${dst}::${nm}`;
          const bucket = symbolUsedBy[k] ?? [];
          symbolUsedBy[k] = bucket;
          if (!bucket.includes(src)) bucket.push(src);
          const origin = resolveReexportOrigin(ctx, dst, nm, reexportCache);
          if (origin && origin.file !== dst && origin.file !== src) {
            const ok = `${origin.file}::${origin.name}`;
            const ob = symbolUsedBy[ok] ?? [];
            symbolUsedBy[ok] = ob;
            if (!ob.includes(src)) ob.push(src);
          }
        }
      }
    }
    if (extraPriv.length > 0) {
      files[src] = { ...info, privateImports: [...info.privateImports, ...extraPriv] };
    }
    for (const dst of [...tmap.keys()].sort(cmpStr)) {
      const entry = tmap.get(dst)!;
      edges.push({
        from: src,
        to: dst,
        fromLayer: info.layer,
        toLayer: files[dst]?.layer ?? null,
        symbols: [...entry.syms].sort(cmpStr),
        value: entry.value,
      });
      const useBucket = uses[src] ?? [];
      uses[src] = useBucket;
      useBucket.push(dst);
      const usedByBucket = usedBy[dst] ?? [];
      usedBy[dst] = usedByBucket;
      usedByBucket.push(src);
    }
  }

  const { doors, callEdges, states } = extractProgramDataflow(ctx, files, contract);
  return { files, edges, uses, usedBy, symbolUsedBy, doors, callEdges, states };
}

export function createTypeScriptExtractor(): LanguageExtractor {
  return {
    name: "typescript",
    extensions: TS_JS_EXTENSIONS,
    parserLabel: `typescript compiler api ${ts.version}`,
    stripCommentsAndStrings(src: string, relPath = "file.ts"): string {
      return stripTsCommentsAndStrings(src, relPath);
    },
    parseSource(src: string, relPath: string): FileInfo {
      return parseSingleTsSource(src, relPath);
    },
    extractBatch(
      repoRoot: string,
      relFiles: readonly string[],
      contract: JsonObject,
      opts: { readonly keepStripped?: boolean } = {},
    ): BatchExtractionResult {
      return extractTsBatch(repoRoot, relFiles, contract, opts);
    },
  };
}
