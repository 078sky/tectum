/** TypeScript/JavaScript top-level function signature, call-site, local alias, and local/callback reference extractor. */

import ts from "typescript";

import { cmpStr } from "../../../core/graph.ts";
import type { BoolDefaultFalseParam, CallSiteFact, FnSigFact, ImportFact } from "../../../core/ir.ts";
import { hasMod, isShallowWrapCall, lineOf, MAX_AST_DEPTH, stripQuotes, unwrapExprAll, unwrapFnWrapperCall } from "./ast-utils.ts";
import { isModuleExportsExpr } from "./cjs-exports.ts";

export interface TsCallsAndRefs {
  readonly fnSigs: Record<string, FnSigFact>;
  readonly callSites: CallSiteFact[];
  readonly localFnRefs: string[];
  readonly mainLocalFnRefs: string[];
  readonly nonCallFnRefs: string[];
  readonly mainNonCallFnRefs: string[];
  readonly memberRefs: string[];
  readonly mainMemberRefs: string[];
  readonly fnLocalRefs: Record<string, string[]>;
  readonly fnNonCallRefs: Record<string, string[]>;
  readonly fnMemberRefs: Record<string, string[]>;
  readonly fnSubscriptKeys: Record<string, string[]>;
  readonly fnTypeRefs: Record<string, string[]>;
  readonly serializerScopes: string[];
  readonly defaultExportFn?: string;
  readonly localExportAliases?: Record<string, string>;
}

const TS_SER_OBJECT_METHODS = new Set(["keys", "entries", "values", "assign"]);
const TS_SER_INST_METHODS = new Set(["toJSON", "toDict", "to_dict"]);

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
  readonly topClassNames: Set<string>;
  readonly topFnNodes: Map<ts.Node, string>;
  readonly defaultExportFn?: string;
  readonly localExportAliases: Record<string, string>;
} {
  const fnSigs: Record<string, FnSigFact> = {};
  const topFnNames = new Set<string>();
  const topClassNames = new Set<string>();
  const topFnNodes = new Map<ts.Node, string>();
  const localExportAliases: Record<string, string> = {};
  let defaultExportFn: string | undefined;
  let pendingDefaultIdent: string | undefined;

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
    if (ts.isClassDeclaration(st) && st.name) {
      topClassNames.add(st.name.text);
    } else if (ts.isFunctionDeclaration(st) && st.body) {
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
    } else if (
      ts.isExpressionStatement(st) &&
      ts.isBinaryExpression(st.expression) &&
      st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const lhs = unwrapExprAll(st.expression.left);
      const rhs = unwrapExprAll(st.expression.right);
      const extractFn = (expr: ts.Expression): (ts.SignatureDeclaration & { readonly body?: ts.ConciseBody }) | null => {
        const rawU = unwrapExprAll(expr);
        const sw = isShallowWrapCall(rawU);
        const u = sw ? unwrapExprAll(sw) : rawU;
        return ts.isArrowFunction(u) || ts.isFunctionExpression(u) ? u : unwrapFnWrapperCall(rawU);
      };
      if (ts.isPropertyAccessExpression(lhs) && isModuleExportsExpr(lhs.expression)) {
        const fnNode = extractFn(rhs);
        if (fnNode) registerFn(lhs.name.text, fnNode, sl);
        else if (ts.isIdentifier(rhs) && lhs.name.text !== rhs.text) localExportAliases[lhs.name.text] = rhs.text;
      } else if (isModuleExportsExpr(lhs)) {
        if (ts.isObjectLiteralExpression(rhs)) {
          for (const prop of rhs.properties) {
            const pl = lineOf(sf, prop.getStart(sf));
            if (ts.isMethodDeclaration(prop) && !ts.isComputedPropertyName(prop.name)) {
              registerFn(stripQuotes(prop.name.getText(sf)), prop, pl);
            } else if (ts.isPropertyAssignment(prop) && !ts.isComputedPropertyName(prop.name)) {
              const pn = stripQuotes(prop.name.getText(sf));
              const fnNode = extractFn(prop.initializer);
              const initU = unwrapExprAll(prop.initializer);
              if (fnNode) registerFn(pn, fnNode, pl);
              else if (ts.isIdentifier(initU) && pn !== initU.text) localExportAliases[pn] = initU.text;
            }
          }
        } else {
          const fnNode = extractFn(rhs);
          if (fnNode) {
            const fnName = (ts.isFunctionExpression(fnNode) && fnNode.name?.text) || "default";
            registerFn(fnName, fnNode, sl);
            defaultExportFn = fnName;
          } else if (ts.isIdentifier(rhs)) {
            pendingDefaultIdent = rhs.text;
          }
        }
      }
    }
  }
  if (!defaultExportFn && pendingDefaultIdent && topFnNames.has(pendingDefaultIdent)) {
    defaultExportFn = pendingDefaultIdent;
  }
  return { fnSigs, topFnNames, topClassNames, topFnNodes, localExportAliases, ...(defaultExportFn ? { defaultExportFn } : {}) };
}

function buildTsCallSite(n: ts.CallExpression, sf: ts.SourceFile, mod: string, name: string, inFn: boolean, scope: string): CallSiteFact {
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
    scope,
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

interface CallWalkCtx {
  readonly sf: ts.SourceFile;
  readonly topFnNames: ReadonlySet<string>;
  readonly topClassNames: ReadonlySet<string>;
  readonly topFnNodes: ReadonlyMap<ts.Node, string>;
  readonly importedDirect: ReadonlySet<string>;
  readonly importedMods: ReadonlySet<string>;
  readonly callSites: CallSiteFact[];
  readonly localFnRefs: Set<string>;
  readonly mainLocalFnRefs: Set<string>;
  readonly nonCallFnRefs: Set<string>;
  readonly mainNonCallFnRefs: Set<string>;
  readonly memberRefs: Set<string>;
  readonly mainMemberRefs: Set<string>;
  readonly fnLocalRefs: Map<string, Set<string>>;
  readonly fnNonCallRefs: Map<string, Set<string>>;
  readonly fnMemberRefs: Map<string, Set<string>>;
  readonly fnSubscriptKeys: Map<string, Set<string>>;
  readonly fnTypeRefs: Map<string, Set<string>>;
  readonly serializerScopes: Set<string>;
  readonly scopes: Set<string>[];
  readonly calleeNodes: Set<ts.Node>;
  fnDepth: number;
  clsDepth: number;
  activeTopFn: string | null;
  activeTopClass: string | null;
  activeTopMethod: string | null;
  activeClass: string | null;
  activeMethod: string | null;
}

function curScope(ctx: CallWalkCtx): string {
  if (ctx.activeTopFn !== null) return ctx.activeTopFn;
  if (ctx.activeTopClass !== null && ctx.activeTopMethod !== null) return `${ctx.activeTopClass}.${ctx.activeTopMethod}`;
  return "<module>";
}

function putScope(map: Map<string, Set<string>>, scope: string, val: string): void {
  let s = map.get(scope);
  if (!s) { s = new Set(); map.set(scope, s); }
  s.add(val);
}

function collectTypeRefNames(ctx: CallWalkCtx, typeNode: ts.TypeNode | undefined, depth = 0): void {
  if (!typeNode || depth > MAX_AST_DEPTH) return;
  if (ts.isTypeReferenceNode(typeNode)) {
    const tn = typeNode.typeName;
    const nm = ts.isIdentifier(tn) ? tn.text : ts.isQualifiedName(tn) ? tn.right.text : "";
    if (nm) putScope(ctx.fnTypeRefs, curScope(ctx), nm);
  }
  ts.forEachChild(typeNode, (c) => { if (ts.isTypeNode(c)) collectTypeRefNames(ctx, c, depth + 1); });
}

function freezeScopeMap(map: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const k of [...map.keys()].sort(cmpStr)) {
    const vals = [...map.get(k)!].sort(cmpStr);
    if (vals.length > 0) out[k] = vals;
  }
  return out;
}

function isPlainWriteTarget(node: ts.Node): boolean {
  return Boolean(
    node.parent &&
      ts.isBinaryExpression(node.parent) &&
      node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      node.parent.left === node,
  );
}

function addLocalRef(ctx: CallWalkCtx, nm: string, isCls = false): void {
  putScope(ctx.fnLocalRefs, curScope(ctx), nm);
  if (isCls) return;
  if (ctx.activeTopFn === "main") ctx.mainLocalFnRefs.add(nm);
  else ctx.localFnRefs.add(nm);
}

function addNonCallRef(ctx: CallWalkCtx, ref: string): void {
  putScope(ctx.fnNonCallRefs, curScope(ctx), ref);
  if (ctx.activeTopFn === "main") ctx.mainNonCallFnRefs.add(ref);
  else ctx.nonCallFnRefs.add(ref);
}

function addMemberAccess(ctx: CallWalkCtx, objU: ts.Expression, propName: string, node: ts.Node): void {
  if (!propName || isPlainWriteTarget(node)) return;
  const selfRec =
    ctx.activeMethod !== null &&
    propName === ctx.activeMethod &&
    (objU.kind === ts.SyntaxKind.ThisKeyword || (ctx.activeClass !== null && ts.isIdentifier(objU) && objU.text === ctx.activeClass));
  if (selfRec) return;
  putScope(ctx.fnMemberRefs, curScope(ctx), propName);
  if (ctx.activeTopFn === "main") ctx.mainMemberRefs.add(propName);
  else ctx.memberRefs.add(propName);
}

function isShadowedIn(ctx: CallWalkCtx, name: string): boolean {
  return ctx.scopes.some((s) => s.has(name));
}

function walkExprOrBindingNode(ctx: CallWalkCtx, n: ts.Node, depth: number): boolean {
  if (ts.isCallExpression(n)) {
    const exprU = unwrapExprAll(n.expression);
    let mod = "", nm = "";
    if (ts.isIdentifier(exprU)) nm = exprU.text;
    else if (ts.isPropertyAccessExpression(exprU) && ts.isIdentifier(unwrapExprAll(exprU.expression))) {
      mod = (unwrapExprAll(exprU.expression) as ts.Identifier).text;
      nm = exprU.name.text;
    }
    if (ts.isPropertyAccessExpression(exprU)) {
      const mName = exprU.name.text;
      if ((mod === "JSON" && mName === "stringify") || (mod === "Object" && TS_SER_OBJECT_METHODS.has(mName)) || TS_SER_INST_METHODS.has(mName)) {
        ctx.serializerScopes.add(curScope(ctx));
      }
      if (mName === "get" && n.arguments.length >= 1) {
        const a0 = unwrapExprAll(n.arguments[0]!);
        if ((ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0)) && a0.text) {
          putScope(ctx.fnSubscriptKeys, curScope(ctx), a0.text);
        }
      }
    }
    if (nm && !isShadowedIn(ctx, mod || nm)) {
      ctx.calleeNodes.add(exprU);
      if (ts.isPropertyAccessExpression(exprU)) ctx.calleeNodes.add(unwrapExprAll(exprU.expression));
      if (!mod && ctx.topFnNames.has(nm) && nm !== ctx.activeTopFn) addLocalRef(ctx, nm);
      else if (!mod && ctx.topClassNames.has(nm)) addLocalRef(ctx, nm, true);
      if ((!mod && (ctx.topFnNames.has(nm) || ctx.importedDirect.has(nm))) || (mod && ctx.importedMods.has(mod))) {
        ctx.callSites.push(buildTsCallSite(n, ctx.sf, mod, nm, ctx.fnDepth > 0, curScope(ctx)));
      }
    }
    walkTsCallNode(ctx, n.expression, depth + 1);
    for (const a of n.arguments) walkTsCallNode(ctx, a, depth + 1);
    return true;
  }
  if (ts.isSpreadAssignment(n)) {
    ctx.serializerScopes.add(curScope(ctx));
    walkTsCallNode(ctx, n.expression, depth + 1);
    return true;
  }
  if (ts.isPropertyAccessExpression(n)) {
    const objU = unwrapExprAll(n.expression);
    addMemberAccess(ctx, objU, n.name.text, n);
    if (!ctx.calleeNodes.has(n) && ts.isIdentifier(objU) && !isShadowedIn(ctx, objU.text) && ctx.importedMods.has(objU.text)) {
      addNonCallRef(ctx, `${objU.text}.${n.name.text}`);
      ctx.calleeNodes.add(objU);
    }
    walkTsCallNode(ctx, n.expression, depth + 1);
    return true;
  }
  if (ts.isElementAccessExpression(n)) {
    const argU = unwrapExprAll(n.argumentExpression);
    if ((ts.isStringLiteral(argU) || ts.isNoSubstitutionTemplateLiteral(argU)) && argU.text) {
      addMemberAccess(ctx, unwrapExprAll(n.expression), argU.text, n);
      if (!isPlainWriteTarget(n)) putScope(ctx.fnSubscriptKeys, curScope(ctx), argU.text);
    }
    walkTsCallNode(ctx, n.expression, depth + 1);
    walkTsCallNode(ctx, n.argumentExpression, depth + 1);
    return true;
  }
  if (ts.isPropertyAssignment(n)) {
    if (ts.isComputedPropertyName(n.name)) walkTsCallNode(ctx, n.name.expression, depth + 1);
    walkTsCallNode(ctx, n.initializer, depth + 1);
    return true;
  }
  if (ts.isShorthandPropertyAssignment(n)) {
    const nm = n.name.text;
    if (!isShadowedIn(ctx, nm)) {
      if (ctx.topFnNames.has(nm) && nm !== ctx.activeTopFn) { addLocalRef(ctx, nm); addNonCallRef(ctx, nm); }
      else if (ctx.topClassNames.has(nm)) addLocalRef(ctx, nm, true);
      else if (ctx.importedDirect.has(nm)) addNonCallRef(ctx, nm);
    }
    return true;
  }
  if (ts.isBindingElement(n)) {
    if (n.parent && ts.isObjectBindingPattern(n.parent)) {
      const key = n.propertyName
        ? (!ts.isComputedPropertyName(n.propertyName) ? stripQuotes(n.propertyName.getText(ctx.sf)) : "")
        : (ts.isIdentifier(n.name) ? n.name.text : "");
      if (key && key !== ctx.activeMethod) {
        putScope(ctx.fnMemberRefs, curScope(ctx), key);
        if (ctx.activeTopFn === "main") ctx.mainMemberRefs.add(key);
        else ctx.memberRefs.add(key);
      }
    }
    if (n.propertyName && ts.isComputedPropertyName(n.propertyName)) walkTsCallNode(ctx, n.propertyName.expression, depth + 1);
    if (n.initializer) walkTsCallNode(ctx, n.initializer, depth + 1);
    if (ts.isObjectBindingPattern(n.name) || ts.isArrayBindingPattern(n.name)) walkTsCallNode(ctx, n.name, depth + 1);
    return true;
  }
  if (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n)) {
    collectTypeRefNames(ctx, n.type, depth + 1);
    walkTsCallNode(ctx, n.expression, depth + 1);
    return true;
  }
  if (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n)) {
    if (n.type) collectTypeRefNames(ctx, n.type, depth + 1);
    if (ts.isComputedPropertyName(n.name)) walkTsCallNode(ctx, n.name.expression, depth + 1);
    if (ts.isObjectBindingPattern(n.name) || ts.isArrayBindingPattern(n.name)) walkTsCallNode(ctx, n.name, depth + 1);
    if (n.initializer) {
      if (ts.isPropertyDeclaration(n)) {
        const initU = unwrapExprAll(n.initializer);
        const prevMethod = ctx.activeMethod;
        const prevTopMethod = ctx.activeTopMethod;
        if (ts.isArrowFunction(initU) || ts.isFunctionExpression(initU)) {
          const pn = !ts.isComputedPropertyName(n.name) ? stripQuotes(n.name.getText(ctx.sf)) : null;
          ctx.activeMethod = pn;
          if (ctx.fnDepth === 0 && ctx.clsDepth === 1 && ctx.activeTopClass !== null) ctx.activeTopMethod = pn;
        } else if (!hasMod(n, ts.SyntaxKind.StaticKeyword) && ctx.fnDepth === 0 && ctx.clsDepth === 1 && ctx.activeTopClass !== null) {
          ctx.activeTopMethod = "constructor";
        }
        walkTsCallNode(ctx, n.initializer, depth + 1);
        ctx.activeMethod = prevMethod;
        ctx.activeTopMethod = prevTopMethod;
        return true;
      }
      walkTsCallNode(ctx, n.initializer, depth + 1);
    }
    return true;
  }
  if (ts.isIdentifier(n)) {
    if (!ctx.calleeNodes.has(n) && !isShadowedIn(ctx, n.text)) {
      if (ctx.topFnNames.has(n.text) && n.text !== ctx.activeTopFn) { addLocalRef(ctx, n.text); addNonCallRef(ctx, n.text); }
      else if (ctx.topClassNames.has(n.text)) addLocalRef(ctx, n.text, true);
      else if (ctx.importedDirect.has(n.text)) addNonCallRef(ctx, n.text);
    }
    return true;
  }
  return false;
}

function walkTsCallNode(ctx: CallWalkCtx, n: ts.Node, depth: number): void {
  if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
  if (
    ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isInterfaceDeclaration(n) ||
    ts.isTypeAliasDeclaration(n) || ts.isTypeNode(n) || ts.isTypeParameterDeclaration(n)
  ) return;
  if (ts.isHeritageClause(n) && n.token === ts.SyntaxKind.ImplementsKeyword) return;
  if (ts.isExportAssignment(n) && !n.isExportEquals && ts.isIdentifier(unwrapExprAll(n.expression))) return;
  if (
    ctx.fnDepth === 0 &&
    ts.isExpressionStatement(n) &&
    ts.isBinaryExpression(n.expression) &&
    n.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    const lhs = unwrapExprAll(n.expression.left);
    const rhs = unwrapExprAll(n.expression.right);
    if (ts.isPropertyAccessExpression(lhs) && isModuleExportsExpr(lhs.expression) && ts.isIdentifier(rhs)) return;
    if (isModuleExportsExpr(lhs)) {
      if (ts.isIdentifier(rhs)) return;
      if (ts.isObjectLiteralExpression(rhs)) {
        for (const prop of rhs.properties) {
          if (ts.isShorthandPropertyAssignment(prop)) continue;
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(unwrapExprAll(prop.initializer))) continue;
          walkTsCallNode(ctx, prop, depth + 1);
        }
        return;
      }
    }
  }

  if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
    const prevClass = ctx.activeClass;
    const prevMethod = ctx.activeMethod;
    const prevTopClass = ctx.activeTopClass;
    const prevTopMethod = ctx.activeTopMethod;
    ctx.activeClass = n.name?.text ?? null;
    ctx.activeMethod = null;
    if (ctx.fnDepth === 0 && ctx.clsDepth === 0) {
      ctx.activeTopClass = n.name?.text ?? null;
      ctx.activeTopMethod = null;
    }
    ctx.clsDepth += 1;
    ts.forEachChild(n, (c) => { if (c !== n.name) walkTsCallNode(ctx, c, depth + 1); });
    ctx.clsDepth -= 1;
    ctx.activeClass = prevClass;
    ctx.activeMethod = prevMethod;
    ctx.activeTopClass = prevTopClass;
    ctx.activeTopMethod = prevTopMethod;
    return;
  }
  if (
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) ||
    ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) ||
    ts.isConstructorDeclaration(n)
  ) {
    const bound = collectFunctionScopeBindings(n);
    const prevTop = ctx.activeTopFn;
    const prevMethod = ctx.activeMethod;
    const prevTopMethod = ctx.activeTopMethod;
    if (ctx.fnDepth === 0 && ctx.topFnNodes.has(n)) ctx.activeTopFn = ctx.topFnNodes.get(n)!;
    const isClsMem = Boolean(n.parent && ts.isClassLike(n.parent));
    if (isClsMem && (ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n))) {
      const mn = !ts.isComputedPropertyName(n.name) ? stripQuotes(n.name.getText(ctx.sf)) : null;
      ctx.activeMethod = mn;
      if (ctx.fnDepth === 0 && ctx.clsDepth === 1 && ctx.activeTopClass !== null) ctx.activeTopMethod = mn;
    } else if (isClsMem && ts.isConstructorDeclaration(n)) {
      ctx.activeMethod = null;
      if (ctx.fnDepth === 0 && ctx.clsDepth === 1 && ctx.activeTopClass !== null) ctx.activeTopMethod = "constructor";
    }
    ctx.fnDepth += 1;
    for (const p of n.parameters) {
      if (p.type) collectTypeRefNames(ctx, p.type, depth + 1);
      if (ts.isObjectBindingPattern(p.name) || ts.isArrayBindingPattern(p.name)) walkTsCallNode(ctx, p.name, depth + 1);
      if (p.initializer) walkTsCallNode(ctx, p.initializer, depth + 1);
    }
    ctx.scopes.push(bound);
    if (n.body) walkTsCallNode(ctx, n.body, depth + 1);
    ctx.scopes.pop();
    ctx.fnDepth -= 1;
    ctx.activeTopFn = prevTop;
    ctx.activeMethod = prevMethod;
    ctx.activeTopMethod = prevTopMethod;
    return;
  }
  if (ts.isBlock(n)) {
    const blk = collectBlockScopedBindings(n.statements);
    if (blk.size > 0) ctx.scopes.push(blk);
    for (const st of n.statements) walkTsCallNode(ctx, st, depth + 1);
    if (blk.size > 0) ctx.scopes.pop();
    return;
  }
  if (ts.isCaseClause(n) || ts.isDefaultClause(n)) {
    if (ts.isCaseClause(n)) walkTsCallNode(ctx, n.expression, depth + 1);
    const blk = collectBlockScopedBindings(n.statements);
    if (blk.size > 0) ctx.scopes.push(blk);
    for (const st of n.statements) walkTsCallNode(ctx, st, depth + 1);
    if (blk.size > 0) ctx.scopes.pop();
    return;
  }
  if (ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n)) {
    const fb = collectForLoopBindings(n);
    if (fb.size > 0) ctx.scopes.push(fb);
    ts.forEachChild(n, (c) => walkTsCallNode(ctx, c, depth + 1));
    if (fb.size > 0) ctx.scopes.pop();
    return;
  }
  if (ts.isCatchClause(n)) {
    const cb = new Set<string>();
    if (n.variableDeclaration) collectBindingNames(n.variableDeclaration.name, cb);
    if (cb.size > 0) ctx.scopes.push(cb);
    walkTsCallNode(ctx, n.block, depth + 1);
    if (cb.size > 0) ctx.scopes.pop();
    return;
  }
  if (walkExprOrBindingNode(ctx, n, depth)) return;
  ts.forEachChild(n, (c) => walkTsCallNode(ctx, c, depth + 1));
}

export function collectTsCallsAndRefs(sf: ts.SourceFile, imports: readonly ImportFact[]): TsCallsAndRefs {
  const { fnSigs, topFnNames, topClassNames, topFnNodes, defaultExportFn, localExportAliases } = collectTopFnsAndSigs(sf);
  const { importedDirect, importedMods } = collectImportedBindings(imports);
  const ctx: CallWalkCtx = {
    sf, topFnNames, topClassNames, topFnNodes, importedDirect, importedMods,
    callSites: [], localFnRefs: new Set(), mainLocalFnRefs: new Set(), nonCallFnRefs: new Set(),
    mainNonCallFnRefs: new Set(), memberRefs: new Set(), mainMemberRefs: new Set(),
    fnLocalRefs: new Map(), fnNonCallRefs: new Map(), fnMemberRefs: new Map(), fnSubscriptKeys: new Map(),
    fnTypeRefs: new Map(), serializerScopes: new Set(), scopes: [], calleeNodes: new Set(),
    fnDepth: 0, clsDepth: 0, activeTopFn: null, activeTopClass: null, activeTopMethod: null, activeClass: null, activeMethod: null,
  };
  for (const st of sf.statements) walkTsCallNode(ctx, st, 0);
  return {
    fnSigs, callSites: ctx.callSites,
    localFnRefs: [...ctx.localFnRefs].sort(cmpStr), mainLocalFnRefs: [...ctx.mainLocalFnRefs].sort(cmpStr),
    nonCallFnRefs: [...ctx.nonCallFnRefs].sort(cmpStr), mainNonCallFnRefs: [...ctx.mainNonCallFnRefs].sort(cmpStr),
    memberRefs: [...ctx.memberRefs].sort(cmpStr), mainMemberRefs: [...ctx.mainMemberRefs].sort(cmpStr),
    fnLocalRefs: freezeScopeMap(ctx.fnLocalRefs), fnNonCallRefs: freezeScopeMap(ctx.fnNonCallRefs),
    fnMemberRefs: freezeScopeMap(ctx.fnMemberRefs), fnSubscriptKeys: freezeScopeMap(ctx.fnSubscriptKeys),
    fnTypeRefs: freezeScopeMap(ctx.fnTypeRefs), serializerScopes: [...ctx.serializerScopes].sort(cmpStr),
    ...(defaultExportFn ? { defaultExportFn } : {}),
    ...(Object.keys(localExportAliases).length > 0 ? { localExportAliases } : {}),
  };
}
