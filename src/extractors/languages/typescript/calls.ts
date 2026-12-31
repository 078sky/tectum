/** TypeScript/JavaScript top-level function signature, call-site, local alias, and local/callback reference extractor. */

import ts from "typescript";

import { cmpStr } from "../../../core/graph.ts";
import type { BoolDefaultFalseParam, CallSiteFact, FnSigFact, ImportFact } from "../../../core/ir.ts";
import { hasMod, isShallowWrapCall, lineOf, MAX_AST_DEPTH, stripQuotes, unwrapExprAll, unwrapFnWrapperCall } from "./ast-utils.ts";

export interface TsCallsAndRefs {
  readonly fnSigs: Record<string, FnSigFact>;
  readonly callSites: CallSiteFact[];
  readonly localFnRefs: string[];
  readonly nonCallFnRefs: string[];
  readonly defaultExportFn?: string;
  readonly localExportAliases?: Record<string, string>;
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
  }
}

function isUndefinedExpr(expr: ts.Expression): boolean {
  const u = unwrapExprAll(expr);
  return (ts.isIdentifier(u) && u.text === "undefined") || ts.isVoidExpression(u);
}

/** Collect function-scoped bindings (parameters and `var` declarations); `const`/`let` are tracked per block. */
function collectFunctionScopeBindings(fn: ts.FunctionLikeDeclaration): Set<string> {
  const bound = new Set<string>();
  for (const p of fn.parameters) collectBindingNames(p.name, bound);
  if (!fn.body || !ts.isBlock(fn.body)) return bound;
  const walkVar = (node: ts.Node): void => {
    if (node !== fn.body && (ts.isFunctionLike(node) || ts.isClassLike(node))) return;
    if (ts.isVariableDeclarationList(node) && (node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) === 0) {
      for (const d of node.declarations) collectBindingNames(d.name, bound);
    }
    ts.forEachChild(node, walkVar);
  };
  ts.forEachChild(fn.body, walkVar);
  return bound;
}

/** Collect block-scoped lexical bindings (`let`/`const`/nested `function`/`class`) directly within a statement list. */
function collectBlockScopedBindings(stmts: readonly ts.Statement[]): Set<string> {
  const bound = new Set<string>();
  for (const st of stmts) {
    if (ts.isVariableStatement(st) && (st.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0) {
      for (const d of st.declarationList.declarations) collectBindingNames(d.name, bound);
    } else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) {
      bound.add(st.name.text);
    }
  }
  return bound;
}

function collectForLoopBindings(node: ts.ForStatement | ts.ForInStatement | ts.ForOfStatement): Set<string> {
  const bound = new Set<string>();
  const init = node.initializer;
  if (init && ts.isVariableDeclarationList(init) && (init.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0) {
    for (const d of init.declarations) collectBindingNames(d.name, bound);
  }
  return bound;
}

function extractBoolDefaultFalseParams(fnNode: ts.SignatureDeclaration, sf: ts.SourceFile): BoolDefaultFalseParam[] {
  const out: BoolDefaultFalseParam[] = [];
  let argIdx = 0;
  for (let i = 0; i < fnNode.parameters.length; i++) {
    const p = fnNode.parameters[i]!;
    if (i === 0 && ts.isIdentifier(p.name) && p.name.text === "this") continue;
    const idx = argIdx++;
    if (p.dotDotDotToken) continue;
    if (ts.isIdentifier(p.name)) {
      if (p.initializer && unwrapExprAll(p.initializer).kind === ts.SyntaxKind.FalseKeyword) {
        out.push({ name: p.name.text, posIndex: idx });
      }
      continue;
    }
    if (ts.isObjectBindingPattern(p.name)) {
      for (const el of p.name.elements) {
        if (el.dotDotDotToken || !el.initializer) continue;
        if (unwrapExprAll(el.initializer).kind !== ts.SyntaxKind.FalseKeyword) continue;
        const key = el.propertyName
          ? (ts.isComputedPropertyName(el.propertyName) ? "" : stripQuotes(el.propertyName.getText(sf)))
          : (ts.isIdentifier(el.name) ? el.name.text : "");
        if (key) out.push({ name: key, posIndex: null, optObjIndex: idx });
      }
    }
  }
  return out;
}

function collectTopFnsAndSigs(sf: ts.SourceFile): {
  readonly fnSigs: Record<string, FnSigFact>;
  readonly topFnNames: Set<string>;
  readonly topFnNodes: Map<ts.Node, string>;
  readonly defaultExportFn?: string;
  readonly localExportAliases: Record<string, string>;
} {
  const fnSigs: Record<string, FnSigFact> = {};
  const topFnNames = new Set<string>();
  const topFnNodes = new Map<ts.Node, string>();
  const localExportAliases: Record<string, string> = {};
  let defaultExportFn: string | undefined;

  const registerFn = (name: string, fnNode: ts.SignatureDeclaration & { readonly body?: ts.ConciseBody }, declLine: number): void => {
    if (!fnNode.body) return;
    topFnNames.add(name);
    topFnNodes.set(fnNode, name);
    const bparams = extractBoolDefaultFalseParams(fnNode, sf);
    fnSigs[name] = {
      line: declLine,
      kwNames: [],
      hasVarKw: true,
      fixedReturnTupleLen: null,
      ...(bparams.length > 0 ? { boolDefaultFalseParams: bparams } : {}),
    };
  };

  for (const st of sf.statements) {
    const sl = lineOf(sf, st.getStart(sf));
    if (ts.isFunctionDeclaration(st) && st.body) {
      const isDef = hasMod(st, ts.SyntaxKind.DefaultKeyword);
      const name = st.name ? st.name.text : (isDef ? "default" : "");
      if (name) {
        registerFn(name, st, sl);
        if (isDef) defaultExportFn = name;
      }
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        const rawU = unwrapExprAll(d.initializer);
        const sw = isShallowWrapCall(rawU);
        const u = sw ? unwrapExprAll(sw) : rawU;
        const fnNode = ts.isArrowFunction(u) || ts.isFunctionExpression(u) ? u : unwrapFnWrapperCall(rawU);
        if (fnNode) registerFn(d.name.text, fnNode, lineOf(sf, d.getStart(sf)));
      }
    } else if (ts.isExportAssignment(st) && !st.isExportEquals) {
      const rawU = unwrapExprAll(st.expression);
      const sw = isShallowWrapCall(rawU);
      const u = sw ? unwrapExprAll(sw) : rawU;
      const fnNode = ts.isArrowFunction(u) || ts.isFunctionExpression(u) ? u : unwrapFnWrapperCall(rawU);
      if (fnNode) {
        registerFn("default", fnNode, sl);
        defaultExportFn = "default";
      } else if (ts.isIdentifier(u) && topFnNames.has(u.text)) {
        defaultExportFn = u.text;
      } else if (ts.isCallExpression(rawU) && rawU.arguments.length >= 1 && rawU.arguments.length <= 2) {
        const arg0 = unwrapExprAll(rawU.arguments[0]!);
        if (ts.isIdentifier(arg0) && topFnNames.has(arg0.text)) defaultExportFn = arg0.text;
      }
    } else if (ts.isExportDeclaration(st) && !st.moduleSpecifier && !st.isTypeOnly && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        if (!el.isTypeOnly && el.propertyName && el.propertyName.text !== el.name.text) {
          localExportAliases[el.name.text] = el.propertyName.text;
        }
      }
    }
  }
  return { fnSigs, topFnNames, topFnNodes, localExportAliases, ...(defaultExportFn ? { defaultExportFn } : {}) };
}

function buildTsCallSite(n: ts.CallExpression, sf: ts.SourceFile, mod: string, name: string, inFn: boolean): CallSiteFact {
  let posArgCount = 0;
  let hasVarArgs = false;
  const falsePosIndices: number[] = [];
  const dynamicArgIndices: number[] = [];
  const objArgNonFalseKeys: Record<string, string[]> = {};
  const objArgSpreadIndices: number[] = [];

  n.arguments.forEach((arg, idx) => {
    if (ts.isSpreadElement(arg)) {
      hasVarArgs = true;
      return;
    }
    posArgCount += 1;
    const u = unwrapExprAll(arg);
    if (u.kind === ts.SyntaxKind.FalseKeyword || isUndefinedExpr(u)) {
      if (!hasVarArgs) falsePosIndices.push(idx);
      return;
    }
    if (ts.isObjectLiteralExpression(u)) {
      if (!hasVarArgs) {
        const keys: string[] = [];
        let hasSpread = false;
        for (const prop of u.properties) {
          if (ts.isSpreadAssignment(prop)) {
            hasSpread = true;
          } else if (ts.isShorthandPropertyAssignment(prop)) {
            keys.push(prop.name.text);
          } else if (ts.isPropertyAssignment(prop)) {
            if (ts.isComputedPropertyName(prop.name)) {
              hasSpread = true;
            } else {
              const val = unwrapExprAll(prop.initializer);
              if (val.kind !== ts.SyntaxKind.FalseKeyword && !isUndefinedExpr(val)) {
                keys.push(stripQuotes(prop.name.getText(sf)));
              }
            }
          } else if (ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
            if (ts.isComputedPropertyName(prop.name)) hasSpread = true;
            else keys.push(stripQuotes(prop.name.getText(sf)));
          }
        }
        if (hasSpread) objArgSpreadIndices.push(idx);
        if (keys.length > 0) objArgNonFalseKeys[String(idx)] = keys;
      }
      return;
    }
    if (!hasVarArgs) dynamicArgIndices.push(idx);
  });

  return {
    line: lineOf(sf, n.getStart(sf)),
    module: mod,
    name,
    kwArgs: [],
    unpackLen: null,
    inFn,
    posArgCount,
    ...(hasVarArgs ? { hasVarArgs: true } : {}),
    ...(falsePosIndices.length > 0 ? { falsePosIndices } : {}),
    ...(dynamicArgIndices.length > 0 ? { dynamicArgIndices } : {}),
    ...(Object.keys(objArgNonFalseKeys).length > 0 ? { objArgNonFalseKeys } : {}),
    ...(objArgSpreadIndices.length > 0 ? { objArgSpreadIndices } : {}),
  };
}

function collectImportedBindings(imports: readonly ImportFact[]): {
  readonly importedDirect: Set<string>;
  readonly importedMods: Set<string>;
} {
  const importedDirect = new Set<string>();
  const importedMods = new Set<string>();
  for (const imp of imports) {
    if (imp.typeOnly) continue;
    if (imp.names.includes("*") && imp.asname) {
      importedMods.add(imp.asname);
    } else if (imp.names.length > 0) {
      imp.names.forEach((orig, idx) => {
        const al = imp.aliases[idx] ?? orig;
        if (!al || orig === "*") return;
        importedDirect.add(al);
        if (orig === "default") importedMods.add(al);
      });
    } else if (imp.asname) {
      importedMods.add(imp.asname);
    }
  }
  return { importedDirect, importedMods };
}

export function collectTsCallsAndRefs(sf: ts.SourceFile, imports: readonly ImportFact[]): TsCallsAndRefs {
  const { fnSigs, topFnNames, topFnNodes, defaultExportFn, localExportAliases } = collectTopFnsAndSigs(sf);
  const { importedDirect, importedMods } = collectImportedBindings(imports);
  const callSites: CallSiteFact[] = [];
  const localFnRefs = new Set<string>();
  const nonCallFnRefs = new Set<string>();
  const scopes: Set<string>[] = [];
  const calleeNodes = new Set<ts.Node>();
  let fnDepth = 0;
  let activeTopFn: string | null = null;
  const isShadowed = (name: string): boolean => scopes.some((s) => s.has(name));

  const walk = (n: ts.Node, depth: number): void => {
    if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (
      ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isInterfaceDeclaration(n) ||
      ts.isTypeAliasDeclaration(n) || ts.isTypeNode(n) || ts.isTypeParameterDeclaration(n)
    ) return;
    if (ts.isHeritageClause(n) && n.token === ts.SyntaxKind.ImplementsKeyword) return;
    if (ts.isExportAssignment(n) && !n.isExportEquals && ts.isIdentifier(unwrapExprAll(n.expression))) return;

    if (
      ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) ||
      ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) ||
      ts.isConstructorDeclaration(n)
    ) {
      const bound = collectFunctionScopeBindings(n);
      const prevTop = activeTopFn;
      if (topFnNodes.has(n)) activeTopFn = topFnNodes.get(n)!;
      fnDepth += 1;
      for (const p of n.parameters) if (p.initializer) walk(p.initializer, depth + 1);
      scopes.push(bound);
      if (n.body) walk(n.body, depth + 1);
      scopes.pop();
      fnDepth -= 1;
      activeTopFn = prevTop;
      return;
    }
    if (ts.isBlock(n)) {
      const blk = collectBlockScopedBindings(n.statements);
      if (blk.size > 0) scopes.push(blk);
      for (const st of n.statements) walk(st, depth + 1);
      if (blk.size > 0) scopes.pop();
      return;
    }
    if (ts.isCaseClause(n) || ts.isDefaultClause(n)) {
      if (ts.isCaseClause(n)) walk(n.expression, depth + 1);
      const blk = collectBlockScopedBindings(n.statements);
      if (blk.size > 0) scopes.push(blk);
      for (const st of n.statements) walk(st, depth + 1);
      if (blk.size > 0) scopes.pop();
      return;
    }
    if (ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n)) {
      const fb = collectForLoopBindings(n);
      if (fb.size > 0) scopes.push(fb);
      ts.forEachChild(n, (c) => walk(c, depth + 1));
      if (fb.size > 0) scopes.pop();
      return;
    }
    if (ts.isCatchClause(n)) {
      const cb = new Set<string>();
      if (n.variableDeclaration) collectBindingNames(n.variableDeclaration.name, cb);
      if (cb.size > 0) scopes.push(cb);
      walk(n.block, depth + 1);
      if (cb.size > 0) scopes.pop();
      return;
    }
    if (ts.isCallExpression(n)) {
      const exprU = unwrapExprAll(n.expression);
      let mod = "", nm = "";
      if (ts.isIdentifier(exprU)) nm = exprU.text;
      else if (ts.isPropertyAccessExpression(exprU) && ts.isIdentifier(unwrapExprAll(exprU.expression))) {
        mod = (unwrapExprAll(exprU.expression) as ts.Identifier).text;
        nm = exprU.name.text;
      }
      if (nm && !isShadowed(mod || nm)) {
        calleeNodes.add(exprU);
        if (ts.isPropertyAccessExpression(exprU)) calleeNodes.add(unwrapExprAll(exprU.expression));
        if (!mod && topFnNames.has(nm) && nm !== activeTopFn) localFnRefs.add(nm);
        if ((!mod && (topFnNames.has(nm) || importedDirect.has(nm))) || (mod && importedMods.has(mod))) {
          callSites.push(buildTsCallSite(n, sf, mod, nm, fnDepth > 0));
        }
      }
      walk(n.expression, depth + 1);
      for (const a of n.arguments) walk(a, depth + 1);
      return;
    }
    if (ts.isPropertyAccessExpression(n)) {
      const objU = unwrapExprAll(n.expression);
      if (!calleeNodes.has(n) && ts.isIdentifier(objU) && !isShadowed(objU.text) && importedMods.has(objU.text)) {
        nonCallFnRefs.add(`${objU.text}.${n.name.text}`);
        calleeNodes.add(objU);
      }
      walk(n.expression, depth + 1);
      return;
    }
    if (ts.isPropertyAssignment(n)) {
      if (ts.isComputedPropertyName(n.name)) walk(n.name.expression, depth + 1);
      walk(n.initializer, depth + 1);
      return;
    }
    if (ts.isShorthandPropertyAssignment(n)) {
      const nm = n.name.text;
      if (!isShadowed(nm)) {
        if (topFnNames.has(nm) && nm !== activeTopFn) { localFnRefs.add(nm); nonCallFnRefs.add(nm); }
        else if (importedDirect.has(nm)) nonCallFnRefs.add(nm);
      }
      return;
    }
    if (ts.isBindingElement(n)) {
      if (n.propertyName && ts.isComputedPropertyName(n.propertyName)) walk(n.propertyName.expression, depth + 1);
      if (n.initializer) walk(n.initializer, depth + 1);
      if (ts.isObjectBindingPattern(n.name) || ts.isArrayBindingPattern(n.name)) walk(n.name, depth + 1);
      return;
    }
    if (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) {
      if (ts.isComputedPropertyName(n.name)) walk(n.name.expression, depth + 1);
      if (ts.isObjectBindingPattern(n.name) || ts.isArrayBindingPattern(n.name)) walk(n.name, depth + 1);
      if (n.initializer) walk(n.initializer, depth + 1);
      return;
    }
    if (ts.isIdentifier(n)) {
      if (!calleeNodes.has(n) && !isShadowed(n.text)) {
        if (topFnNames.has(n.text) && n.text !== activeTopFn) { localFnRefs.add(n.text); nonCallFnRefs.add(n.text); }
        else if (importedDirect.has(n.text)) nonCallFnRefs.add(n.text);
      }
      return;
    }
    ts.forEachChild(n, (c) => walk(c, depth + 1));
  };

  for (const st of sf.statements) walk(st, 0);
  return {
    fnSigs,
    callSites,
    localFnRefs: [...localFnRefs].sort(cmpStr),
    nonCallFnRefs: [...nonCallFnRefs].sort(cmpStr),
    ...(defaultExportFn ? { defaultExportFn } : {}),
    ...(Object.keys(localExportAliases).length > 0 ? { localExportAliases } : {}),
  };
}
