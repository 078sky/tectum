/** Pure-AST lightweight test-file extractor (`#81`), namespace member refs (`#78`), and CJS facade call resolution (`#85`). */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import { emptyFileInfo, type CallEdge, type FileInfo } from "../../../core/ir.ts";
import { astDepthExceeds, countSourceLines, enclosingFunctionName, isInsideLoop, lineOf, MAX_AST_DEPTH, unwrapExprAll } from "./ast-utils.ts";
import { moduleAndPackage } from "./program.ts";
import { extractTsFileFacts } from "./symbols.ts";
import type { CachedCjsCall, CachedCjsSubProp, CachedNsMemberRef, CachedReexportOrigin, CachedTsEntry } from "./ts-cache.ts";

function scriptKindForPath(relPath: string): ts.ScriptKind {
  if (relPath.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (relPath.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (relPath.endsWith(".js") || relPath.endsWith(".mjs") || relPath.endsWith(".cjs")) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function staticReqSpec(node: ts.CallExpression): string | null {
  const ce = unwrapExprAll(node.expression);
  if (!ts.isIdentifier(ce) || ce.text !== "require") return null;
  const arg = node.arguments[0] ? unwrapExprAll(node.arguments[0]) : undefined;
  return arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)) ? arg.text : null;
}

function detectCjsHofParam(sf: ts.SourceFile): string | null {
  for (const st of sf.statements) {
    if (!ts.isExpressionStatement(st)) continue;
    const expr = unwrapExprAll(st.expression);
    if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
    const lhs = unwrapExprAll(expr.left);
    if (!ts.isPropertyAccessExpression(lhs) || !ts.isIdentifier(lhs.expression) || lhs.expression.text !== "module" || lhs.name.text !== "exports") continue;
    const rhs = unwrapExprAll(expr.right);
    if ((ts.isFunctionExpression(rhs) || ts.isArrowFunction(rhs)) && rhs.parameters.length === 1 && ts.isIdentifier(rhs.parameters[0]!.name)) {
      return rhs.parameters[0]!.name.text;
    }
  }
  return null;
}

function memberChainFromExpr(expr: ts.Expression): { readonly root: string; readonly chain: string[] } | null {
  const chain: string[] = [];
  let cur = unwrapExprAll(expr);
  while (ts.isPropertyAccessExpression(cur)) {
    chain.push(cur.name.text);
    cur = unwrapExprAll(cur.expression);
  }
  if (!ts.isIdentifier(cur) || chain.length === 0) return null;
  chain.reverse();
  return { root: cur.text, chain };
}

/** Collect namespace member refs (`#78`), CJS HOF augmentations (`#85`), sub-module attachments, and CJS facade calls. */
export function collectFileNsAndCjsRefs(
  sf: ts.SourceFile,
  rel: string,
  info: FileInfo,
  resolveSpec: (spec: string) => string | null,
): {
  readonly nsMemberRefs: CachedNsMemberRef[];
  readonly cjsAugSubs: string[];
  readonly cjsSubProps: CachedCjsSubProp[];
  readonly cjsFacadeCalls: CachedCjsCall[];
} {
  const nsAliasToDst = new Map<string, string>();
  const cjsAliasToDst = new Map<string, string>();
  for (const imp of info.imports) {
    const dst = resolveSpec(imp.module);
    if (!dst || dst === rel) continue;
    if (imp.names.includes("*") && imp.asname) nsAliasToDst.set(imp.asname, dst);
    else if (imp.names.includes("default") && imp.asname) cjsAliasToDst.set(imp.asname, dst);
  }
  const hofParam = detectCjsHofParam(sf);
  const exportAliases = new Set<string>(["exports"]);
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || !d.initializer) continue;
      const u = unwrapExprAll(d.initializer);
      if (
        (ts.isPropertyAccessExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === "module" && u.name.text === "exports") ||
        (ts.isIdentifier(u) && u.text === "exports")
      ) {
        exportAliases.add(d.name.text);
      }
    }
  }
  const cjsAugSubs: string[] = [];
  const cjsSubProps: CachedCjsSubProp[] = [];
  const seenAug = new Set<string>();
  const seenSubProp = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isExpressionStatement(st)) continue;
    const expr = unwrapExprAll(st.expression);
    if (ts.isCallExpression(expr) && expr.arguments.length >= 1) {
      const ce = unwrapExprAll(expr.expression);
      const spec = ts.isCallExpression(ce) ? staticReqSpec(ce) : null;
      const arg0 = unwrapExprAll(expr.arguments[0]!);
      const isTargetArg =
        (ts.isIdentifier(arg0) && exportAliases.has(arg0.text)) ||
        (ts.isPropertyAccessExpression(arg0) && ts.isIdentifier(arg0.expression) && arg0.expression.text === "module" && arg0.name.text === "exports");
      if (spec && isTargetArg) {
        const dst = resolveSpec(spec);
        if (dst && dst !== rel && !seenAug.has(dst)) {
          seenAug.add(dst);
          cjsAugSubs.push(dst);
        }
      }
    }
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const lhs = unwrapExprAll(expr.left);
      const rhs = unwrapExprAll(expr.right);
      const spec = ts.isCallExpression(rhs) ? staticReqSpec(rhs) : null;
      if (spec && ts.isPropertyAccessExpression(lhs)) {
        const base = unwrapExprAll(lhs.expression);
        const isTargetLhs =
          (ts.isIdentifier(base) && exportAliases.has(base.text)) ||
          (ts.isPropertyAccessExpression(base) && ts.isIdentifier(base.expression) && base.expression.text === "module" && base.name.text === "exports");
        if (isTargetLhs) {
          const dst = resolveSpec(spec);
          const prop = lhs.name.text;
          const sk = `${prop}\0${dst ?? ""}`;
          if (dst && dst !== rel && !seenSubProp.has(sk)) {
            seenSubProp.add(sk);
            cjsSubProps.push({ prop, dst });
          }
        }
      }
    }
  }

  const nsMemberRefs: CachedNsMemberRef[] = [];
  const seenNs = new Set<string>();
  const cjsFacadeCalls: CachedCjsCall[] = [];
  const isJsLike = rel.endsWith(".js") || rel.endsWith(".cjs") || rel.endsWith(".mjs") || rel.endsWith(".jsx");
  if (nsAliasToDst.size === 0 && !(isJsLike && (cjsAliasToDst.size > 0 || hofParam !== null))) {
    return { nsMemberRefs, cjsAugSubs, cjsSubProps, cjsFacadeCalls };
  }

  const walk = (n: ts.Node, depth: number): void => {
    if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression)) {
      const nsDst = nsAliasToDst.get(n.expression.text);
      if (nsDst) {
        const member = n.name.text;
        const k = `${nsDst}\0${member}`;
        if (!seenNs.has(k)) { seenNs.add(k); nsMemberRefs.push({ dst: nsDst, member }); }
      }
    }
    if (isJsLike && ts.isCallExpression(n)) {
      const ce = unwrapExprAll(n.expression);
      const mc = memberChainFromExpr(ce);
      if (mc && mc.chain.length <= 2) {
        const target =
          hofParam !== null && mc.root === hofParam
            ? "$param0"
            : (cjsAliasToDst.get(mc.root) ?? nsAliasToDst.get(mc.root) ?? null);
        if (target) {
          cjsFacadeCalls.push({
            fromFn: enclosingFunctionName(n, sf),
            target,
            chain: mc.chain,
            line: lineOf(sf, n.getStart(sf)),
            inLoop: isInsideLoop(n),
            isAsync: Boolean(n.parent && ts.isAwaitExpression(n.parent)),
            argCount: Math.min(n.arguments.length, 4),
          });
          if (target !== "$param0" && mc.chain.length === 1) {
            const k = `${target}\0${mc.chain[0]!}`;
            if (!seenNs.has(k)) { seenNs.add(k); nsMemberRefs.push({ dst: target, member: mc.chain[0]! }); }
          }
        }
      }
    }
    ts.forEachChild(n, (c) => walk(c, depth + 1));
  };
  walk(sf, 0);
  return { nsMemberRefs, cjsAugSubs, cjsSubProps, cjsFacadeCalls };
}

function resolveReexportEntry(
  reexportsByFile: ReadonlyMap<string, Readonly<Record<string, CachedReexportOrigin>>>,
  dst: string,
  sym: string,
): { readonly file: string; readonly name: string } {
  const rec = reexportsByFile.get(dst);
  const hit = rec && Object.hasOwn(rec, sym) ? rec[sym] : undefined;
  return hit ? { file: hit.file, name: hit.name } : { file: dst, name: sym };
}

function defaultExportTargetName(info: FileInfo | undefined, localAlias: string): string {
  if (!info) return localAlias || "default";
  const exactType = info.types.find((t) => t.name === localAlias);
  if (exactType) return exactType.name;
  const exactFn = info.functions.find((f) => f.topLevel && f.name === localAlias);
  if (exactFn) return exactFn.name;
  const defFn = info.functions.find((f) => f.topLevel && f.name === "default");
  if (defFn) return "default";
  const singleType = info.types.filter((t) => t.access === "public");
  if (singleType.length === 1) return singleType[0]!.name;
  return localAlias || "default";
}

function scanTestFileCallEdges(
  sf: ts.SourceFile,
  rel: string,
  directBindings: ReadonlyMap<string, { readonly file: string; readonly fn: string; readonly isDefault: boolean }>,
  nsBindings: ReadonlyMap<string, string>,
  prodFiles: Readonly<Record<string, FileInfo>>,
  reexportsByFile: ReadonlyMap<string, Readonly<Record<string, CachedReexportOrigin>>>,
): CallEdge[] {
  const rawCallEdges: CallEdge[] = [];
  const seenCalls = new Set<string>();
  const varInstances = new Map<string, { readonly file: string; readonly cls: string }>();
  const pushTestEdge = (node: ts.Node, toFile: string, toFn: string, argTypes: readonly string[], returnType: string, isAsync: boolean): void => {
    const fromFn = enclosingFunctionName(node, sf);
    const ln = lineOf(sf, node.getStart(sf));
    const ck = `${rel}:${fromFn}->${toFile}:${toFn}:${ln}`;
    if (seenCalls.has(ck)) return;
    seenCalls.add(ck);
    rawCallEdges.push({ fromFile: rel, fromFn, toFile, toFn, line: ln, inLoop: isInsideLoop(node), isAsync, argTypes, returnType, effects: [] });
  };
  const walkTest = (n: ts.Node, depth: number): void => {
    if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const u = unwrapExprAll(n.initializer);
      if (ts.isNewExpression(u) && ts.isIdentifier(u.expression)) {
        const b = directBindings.get(u.expression.text);
        if (b) varInstances.set(n.name.text, { file: b.file, cls: b.fn });
      }
    }
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const exprU = unwrapExprAll(n.expression);
      const args = (n.arguments ?? []).slice(0, 4).map(() => "unknown");
      const isAsync = Boolean(n.parent && ts.isAwaitExpression(n.parent));
      if (ts.isIdentifier(exprU)) {
        const b = directBindings.get(exprU.text);
        if (b) pushTestEdge(n, b.file, b.fn, args, "unknown", isAsync);
      } else if (ts.isPropertyAccessExpression(exprU)) {
        const objU = unwrapExprAll(exprU.expression);
        const prop = exprU.name.text;
        if (ts.isIdentifier(objU)) {
          const root = objU.text;
          const nsDst = nsBindings.get(root);
          if (nsDst) {
            const origin = resolveReexportEntry(reexportsByFile, nsDst, prop);
            pushTestEdge(n, origin.file, origin.name, args, "unknown", isAsync);
          } else {
            const b = directBindings.get(root);
            const vi = varInstances.get(root);
            if (b) {
              const targetInfo = prodFiles[b.file];
              if (targetInfo?.functions.some((f) => f.owner === b.fn && f.name === prop)) {
                pushTestEdge(n, b.file, `${b.fn}.${prop}`, args, "unknown", isAsync);
              } else if (b.isDefault && targetInfo?.functions.some((f) => f.topLevel && f.name === prop)) {
                pushTestEdge(n, b.file, prop, args, "unknown", isAsync);
              }
            } else if (vi && prodFiles[vi.file]?.functions.some((f) => f.owner === vi.cls && f.name === prop)) {
              pushTestEdge(n, vi.file, `${vi.cls}.${prop}`, args, "unknown", isAsync);
            }
          }
        } else if (ts.isNewExpression(objU) && ts.isIdentifier(objU.expression)) {
          const b = directBindings.get(objU.expression.text);
          if (b && prodFiles[b.file]?.functions.some((f) => f.owner === b.fn && f.name === prop)) {
            pushTestEdge(n, b.file, `${b.fn}.${prop}`, args, "unknown", isAsync);
          }
        }
      }
    } else if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName;
      if (ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text)) {
        const b = directBindings.get(tag.text);
        if (b) pushTestEdge(n, b.file, b.fn, [], "JSX", false);
      } else if (ts.isPropertyAccessExpression(tag) && ts.isIdentifier(tag.expression)) {
        const nsDst = nsBindings.get(tag.expression.text);
        if (nsDst) {
          const origin = resolveReexportEntry(reexportsByFile, nsDst, tag.name.text);
          pushTestEdge(n, origin.file, origin.name, [], "JSX", false);
        }
      }
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) {
      const rhsU = unwrapExprAll(n.right);
      if (ts.isIdentifier(rhsU)) {
        const b = directBindings.get(rhsU.text);
        if (b) pushTestEdge(n, b.file, b.fn, ["instanceof"], "boolean", false);
      }
    }
    ts.forEachChild(n, (c) => walkTest(c, depth + 1));
  };
  walkTest(sf, 0);
  return rawCallEdges;
}

/** Parse a test file without `ts.Program` / `TypeChecker` (`#81`), keeping `FileInfo` + lightweight AST `[test]` callEdges. */
export function extractLightweightTestFile(
  repoRoot: string,
  rel: string,
  layer: string | null,
  fileHash: string,
  resolveSpec: (spec: string) => string | null,
  prodFiles: Readonly<Record<string, FileInfo>>,
  reexportsByFile: ReadonlyMap<string, Readonly<Record<string, CachedReexportOrigin>>>,
  opts: { readonly keepStripped?: boolean } = {},
): CachedTsEntry {
  const abs = path.resolve(repoRoot, rel);
  const mp = moduleAndPackage(rel);
  const makeErr = (msg: string, loc = 0): CachedTsEntry => {
    const info: FileInfo = { ...emptyFileInfo(rel, loc, "", "typescript"), parseError: msg, layer, module: mp.module, packageName: mp.packageName };
    return {
      hash: fileHash, isTest: true, info, doors: [], rawCallEdges: [], fnEffects: {},
      stateDecls: [], stateAccesses: [], reexports: {}, importedTargets: [], nsMemberRefs: [], cjsAugSubs: [], cjsSubProps: [], cjsFacadeCalls: [],
    };
  };
  let src: string;
  try { src = fs.readFileSync(abs, "utf-8"); } catch (err) {
    return makeErr(`ParseError: ${err instanceof Error ? err.message : String(err)} (fail-closed)`);
  }
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile(abs, src, ts.ScriptTarget.ESNext, true, scriptKindForPath(rel));
    if (astDepthExceeds(sf)) return makeErr("ParseError: Maximum AST nesting depth exceeded (fail-closed)", countSourceLines(src));
  } catch (err) {
    return makeErr(`ParseError: ${err instanceof Error ? err.message : String(err)} (fail-closed)`, countSourceLines(src));
  }
  let info: FileInfo;
  try {
    info = extractTsFileFacts(sf, rel, undefined, opts);
    info.layer = layer;
    info.module = mp.module;
    info.packageName = mp.packageName;
  } catch (err) {
    if (err instanceof RangeError) return makeErr(`ParseError: ${err.message} (fail-closed)`, countSourceLines(src));
    throw err;
  }
  const importedTargets: string[] = [];
  const seenTargets = new Set<string>();
  const directBindings = new Map<string, { readonly file: string; readonly fn: string; readonly isDefault: boolean }>();
  const nsBindings = new Map<string, string>();
  for (const imp of info.imports) {
    const dst = resolveSpec(imp.module);
    if (!dst || dst === rel) continue;
    if (!seenTargets.has(dst)) { seenTargets.add(dst); importedTargets.push(dst); }
    if (imp.typeOnly) continue;
    if (imp.names.includes("*") && imp.asname) {
      nsBindings.set(imp.asname, dst);
      continue;
    }
    for (let i = 0; i < imp.names.length; i++) {
      const orig = imp.names[i]!;
      const local = imp.aliases[i] || imp.asname || orig;
      if (!local) continue;
      if (orig === "default") {
        const origin = resolveReexportEntry(reexportsByFile, dst, "default");
        const fn = origin.name === "default" ? defaultExportTargetName(prodFiles[origin.file], local) : origin.name;
        directBindings.set(local, { file: origin.file, fn, isDefault: true });
      } else {
        const origin = resolveReexportEntry(reexportsByFile, dst, orig);
        directBindings.set(local, { file: origin.file, fn: origin.name, isDefault: false });
      }
    }
  }
  let rawCallEdges: CallEdge[] = [];
  if (!info.parseError) {
    try {
      rawCallEdges = scanTestFileCallEdges(sf, rel, directBindings, nsBindings, prodFiles, reexportsByFile);
    } catch (err) {
      if (err instanceof RangeError) return makeErr(`ParseError: ${err.message} (fail-closed)`, countSourceLines(src));
      throw err;
    }
  }
  const refs = info.parseError
    ? { nsMemberRefs: [], cjsAugSubs: [], cjsSubProps: [], cjsFacadeCalls: [] }
    : collectFileNsAndCjsRefs(sf, rel, info, resolveSpec);
  return {
    hash: fileHash, isTest: true, info, doors: [], rawCallEdges, fnEffects: {},
    stateDecls: [], stateAccesses: [], reexports: {}, importedTargets,
    nsMemberRefs: refs.nsMemberRefs, cjsAugSubs: refs.cjsAugSubs, cjsSubProps: refs.cjsSubProps, cjsFacadeCalls: refs.cjsFacadeCalls,
  };
}

/** Resolve CJS HOF module-augmentation calls (`#85`) and namespace member refs (`#78`) across all cached + fresh entries. */
export function resolveCjsFacadeEdgesAndNsSymbols(
  entries: ReadonlyMap<string, CachedTsEntry>,
  files: Readonly<Record<string, FileInfo>>,
  reexportsByFile: ReadonlyMap<string, Readonly<Record<string, CachedReexportOrigin>>>,
  callEdges: CallEdge[],
  symbolUsedBy: Record<string, string[]>,
): void {
  const addSymImporter = (file: string, sym: string, src: string): void => {
    if (!file || !sym || file === src) return;
    const k = `${file}::${sym}`;
    const bucket = symbolUsedBy[k] ?? [];
    symbolUsedBy[k] = bucket;
    if (!bucket.includes(src)) bucket.push(src);
  };

  for (const [src, ent] of entries) {
    for (const ref of ent.nsMemberRefs ?? []) {
      const origin = resolveReexportEntry(reexportsByFile, ref.dst, ref.member);
      addSymImporter(ref.dst, ref.member, src);
      if (origin.file !== ref.dst) addSymImporter(origin.file, origin.name, src);
    }
  }

  const subToOwner = new Map<string, string>();
  const ownerMembers = new Map<string, Map<string, { readonly file: string; readonly fn: string }>>();
  const ensureOwner = (owner: string): Map<string, { readonly file: string; readonly fn: string }> => {
    let m = ownerMembers.get(owner);
    if (!m) {
      m = new Map();
      ownerMembers.set(owner, m);
      for (const fn of files[owner]?.functions ?? []) {
        if (fn.topLevel && fn.name !== "default") m.set(fn.name, { file: owner, fn: fn.name });
      }
    }
    return m;
  };
  for (const [owner, ent] of entries) {
    if ((ent.cjsAugSubs?.length ?? 0) === 0 && (ent.cjsSubProps?.length ?? 0) === 0) continue;
    const m = ensureOwner(owner);
    for (const sub of ent.cjsAugSubs ?? []) {
      if (!subToOwner.has(sub)) subToOwner.set(sub, owner);
      for (const fn of files[sub]?.functions ?? []) {
        if (fn.topLevel && fn.name !== "default" && !m.has(fn.name)) m.set(fn.name, { file: sub, fn: fn.name });
      }
    }
    for (const sp of ent.cjsSubProps ?? []) {
      for (const fn of files[sp.dst]?.functions ?? []) {
        if (fn.topLevel && fn.name !== "default") m.set(`${sp.prop}.${fn.name}`, { file: sp.dst, fn: fn.name });
      }
    }
  }

  const seenEdges = new Set<string>(callEdges.map((c) => `${c.fromFile}:${c.fromFn}->${c.toFile}:${c.toFn}:${c.line}`));
  for (const [src, ent] of entries) {
    for (const fc of ent.cjsFacadeCalls ?? []) {
      const owner = fc.target === "$param0" ? subToOwner.get(src) : fc.target;
      if (!owner) continue;
      const memberKey = fc.chain.join(".");
      let hit = ownerMembers.get(owner)?.get(memberKey);
      if (!hit && fc.chain.length === 1) {
        const directFn = files[owner]?.functions.find((f) => f.topLevel && f.name === fc.chain[0]);
        if (directFn) hit = { file: owner, fn: directFn.name };
      }
      if (!hit) continue;
      const ck = `${src}:${fc.fromFn}->${hit.file}:${hit.fn}:${fc.line}`;
      if (!seenEdges.has(ck)) {
        seenEdges.add(ck);
        callEdges.push({
          fromFile: src, fromFn: fc.fromFn, toFile: hit.file, toFn: hit.fn, line: fc.line,
          inLoop: fc.inLoop, isAsync: fc.isAsync,
          argTypes: Array.from({ length: fc.argCount }, () => "unknown"), returnType: "unknown", effects: [],
        });
      }
      addSymImporter(hit.file, hit.fn, src);
    }
  }
}
