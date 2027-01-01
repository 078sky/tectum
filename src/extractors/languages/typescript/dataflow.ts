/** Clean TypeScript Compiler API Dataflow extractor: doors, typed cross-file calls, effects, and Single-Writer state R/W. */

import path from "node:path";
import ts from "typescript";

import { isTestFilePath } from "../../../core/glob.ts";
import type { CallEdge, DoorNode, EffectTag, FileInfo, JsonObject, StateAccess, StateNode } from "../../../core/ir.ts";
import { enclosingFunctionName, enclosingNamespacePrefix, formatCheckerType, hasMod, isInsideLoop, isMutableCtorExpr, isObjectOrReflectMutator, isShallowWrapCall, isStateMutMethod, isStateReadMutMethod, lineOf, MAX_AST_DEPTH, resolveCanonicalSymbol, resolveShorthandOrCanonicalSymbol, stripQuotes, unwrapExprAll, unwrapFnWrapperCall } from "./ast-utils.ts";
import { detectFileDoors, detectNodeEffect } from "./effects.ts";
import { propNameLiteralKey, resolveTsSpecifier, type ProgramContext } from "./program.ts";
import type { CachedStateAccess, CachedStateDecl } from "./ts-cache.ts";

export interface ProgramDataflowPerFile {
  readonly doorsByFile: ReadonlyMap<string, readonly DoorNode[]>;
  readonly rawCallsByFile: ReadonlyMap<string, readonly CallEdge[]>;
  readonly fnEffectsByFile: ReadonlyMap<string, Readonly<Record<string, readonly EffectTag[]>>>;
  readonly stateDeclsByFile: ReadonlyMap<string, readonly CachedStateDecl[]>;
  readonly stateAccessesByFile: ReadonlyMap<string, readonly CachedStateAccess[]>;
}

const STORE_FACTORY_NAMES = new Set(["createStore", "atom", "deepMap", "persistentAtom", "persistentMap", "signal", "reactive", "writable", "defineStore", "makeAutoObservable"]);
const NON_STATE_RTK_EXPORTS = new Set([
  "createAction", "createAsyncThunk", "createSelector", "createDraftSafeSelector",
  "createListenerMiddleware", "addListener", "removeListener", "clearAllListeners",
  "isAllOf", "isAnyOf", "isAsyncThunkAction", "isFulfilled", "isPending", "isRejected", "isRejectedWithValue",
  "nanoid", "miniSerializeError", "unwrapResult", "current", "original", "isDraft", "freeze",
]);
const STATE_LIB_RE = /^(?:zustand(?:\/.*)?|nanostores|@nanostores\/.*|jotai(?:\/.*)?|valtio(?:\/.*)?|pinia|mobx|redux|@reduxjs\/toolkit|solid-js\/store|svelte\/store)$/;
const MUTABLE_OBJ_NAME_RE = /store|cache|state|registry|pool|queue/i;
const CONST_LOOKUP_NAME_RE = /^_?[A-Z][A-Z0-9_]{2,}$/;
const PURE_STORE_GETTER_RE = /^(?:get|is|has|select|find|to|read|peek|subscribe|can|should)(?:[A-Z_]|$)/;

interface TrackedState extends StateNode {
  readonly declId: ts.Node;
  readonly declSym: ts.Symbol;
  readonly requireWrite: boolean;
  readonly readers: StateAccess[];
  readonly writers: StateAccess[];
  readonly seenAccess: Set<string>;
}

function collectStateFactoryImports(sf: ts.SourceFile): { readonly fns: Set<string>; readonly namespaces: Set<string> } {
  const fns = new Set<string>();
  const namespaces = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = st.moduleSpecifier.text;
    if (!STATE_LIB_RE.test(spec)) continue;
    const ic = st.importClause;
    if (ic?.isTypeOnly) continue;
    const isRtk = spec === "@reduxjs/toolkit" || spec.startsWith("@reduxjs/toolkit/");
    if (ic?.name) fns.add(ic.name.text);
    if (ic?.namedBindings) {
      if (ts.isNamespaceImport(ic.namedBindings)) namespaces.add(ic.namedBindings.name.text);
      else {
        for (const el of ic.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const orig = (el.propertyName ?? el.name).text;
          if (isRtk && NON_STATE_RTK_EXPORTS.has(orig)) continue;
          fns.add(el.name.text);
        }
      }
    }
  }
  return { fns, namespaces };
}

function isFunctionTableFacade(obj: ts.ObjectLiteralExpression, localFnNames: ReadonlySet<string>): boolean {
  if (obj.properties.length === 0) return false;
  return obj.properties.every((p) => {
    if (ts.isMethodDeclaration(p)) return true;
    if (ts.isShorthandPropertyAssignment(p)) return localFnNames.has(p.name.text);
    if (ts.isPropertyAssignment(p)) {
      const init = unwrapExprAll(p.initializer);
      return ts.isArrowFunction(init) || ts.isFunctionExpression(init) || (ts.isIdentifier(init) && localFnNames.has(init.text));
    }
    return false;
  });
}

function classifyStateKind(
  name: string,
  init: ts.Expression | undefined,
  isConst: boolean,
  stateImports: { readonly fns: ReadonlySet<string>; readonly namespaces: ReadonlySet<string> },
  localFnNames: ReadonlySet<string>,
): { readonly kind: StateNode["kind"]; readonly requireWrite: boolean } | null {
  if (!init) return isConst ? null : { kind: "global_var", requireWrite: false };
  const rawU = unwrapExprAll(init);
  const sw = isShallowWrapCall(rawU);
  const u = sw ? unwrapExprAll(sw) : rawU;
  if (ts.isArrowFunction(u) || ts.isFunctionExpression(u) || ts.isClassExpression(u)) return null;
  if (ts.isCallExpression(u)) {
    let callee: ts.Expression = unwrapExprAll(u.expression);
    while (ts.isCallExpression(callee)) callee = unwrapExprAll(callee.expression);
    const fn = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    const isNsFactory = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && stateImports.namespaces.has(callee.expression.text);
    if (STORE_FACTORY_NAMES.has(fn) || (ts.isIdentifier(callee) && stateImports.fns.has(callee.text)) || isNsFactory) {
      return { kind: "store", requireWrite: false };
    }
  }
  if (isMutableCtorExpr(u)) {
    return { kind: /cache/i.test(name) ? "cache" : "singleton", requireWrite: isConst && CONST_LOOKUP_NAME_RE.test(name) };
  }
  if (!isConst) return { kind: "global_var", requireWrite: false };
  if (ts.isObjectLiteralExpression(u)) {
    if (isFunctionTableFacade(u, localFnNames)) return null;
    return { kind: MUTABLE_OBJ_NAME_RE.test(name) ? "cache" : "singleton", requireWrite: true };
  }
  if (ts.isArrayLiteralExpression(u)) {
    return { kind: MUTABLE_OBJ_NAME_RE.test(name) ? "cache" : "singleton", requireWrite: true };
  }
  return null;
}

function registerFileStates(sf: ts.SourceFile, rel: string, checker: ts.TypeChecker, stateBySym: Map<ts.Symbol, TrackedState>): void {
  const stateImports = collectStateFactoryImports(sf);
  const localFnNames = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) localFnNames.add(st.name.text);
    else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer) {
          const u = unwrapExprAll(d.initializer);
          if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) localFnNames.add(d.name.text);
        }
      }
    }
  }
  const addState = (sym: ts.Symbol | null, name: string, declId: ts.Node, typeNode: ts.Node, cls: { readonly kind: StateNode["kind"]; readonly requireWrite: boolean }): void => {
    if (!sym || stateBySym.has(sym)) return;
    stateBySym.set(sym, {
      id: `${rel}:${name}`, name, file: rel, line: lineOf(sf, declId.getStart(sf)),
      kind: cls.kind, type: formatCheckerType(checker, checker.getTypeAtLocation(typeNode), 48, typeNode),
      declId, declSym: sym, requireWrite: cls.requireWrite, readers: [], writers: [], seenAccess: new Set(),
    });
  };
  const isPrimitiveLiteral = (init: ts.Expression | undefined): boolean => {
    if (!init) return false;
    const u = unwrapExprAll(init);
    if (
      ts.isStringLiteral(u) ||
      ts.isNoSubstitutionTemplateLiteral(u) ||
      ts.isNumericLiteral(u) ||
      u.kind === ts.SyntaxKind.TrueKeyword ||
      u.kind === ts.SyntaxKind.FalseKeyword
    ) return true;
    return ts.isPrefixUnaryExpression(u) && ts.isNumericLiteral(u.operand);
  };
  const registerClassStatics = (cls: ts.ClassLikeDeclaration, cname: string): void => {
    for (const mem of cls.members) {
      if (!ts.isPropertyDeclaration(mem) || !hasMod(mem, ts.SyntaxKind.StaticKeyword)) continue;
      const pname = propNameLiteralKey(mem.name, sf, checker);
      if (!pname) continue;
      const isRo = hasMod(mem, ts.SyntaxKind.ReadonlyKeyword);
      const rawKind = classifyStateKind(pname, mem.initializer, isRo, stateImports, localFnNames);
      if (!rawKind) continue;
      const kind =
        !isRo && (CONST_LOOKUP_NAME_RE.test(pname) || isPrimitiveLiteral(mem.initializer))
          ? { ...rawKind, requireWrite: true }
          : rawKind;
      const sym = resolveCanonicalSymbol(checker, mem.name);
      addState(sym, `${cname}.${pname}`, mem.name, mem, kind);
    }
  };
  for (const st of sf.statements) {
    if (ts.isClassDeclaration(st)) {
      registerClassStatics(st, st.name?.text ?? "default");
    } else if (ts.isVariableStatement(st)) {
      const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const rawU = d.initializer ? unwrapExprAll(d.initializer) : undefined;
        const sw = rawU ? isShallowWrapCall(rawU) : null;
        const unw = sw ? unwrapExprAll(sw) : rawU;
        if (unw && ts.isClassExpression(unw)) { registerClassStatics(unw, d.name.text); continue; }
        const kind = classifyStateKind(d.name.text, d.initializer, isConst, stateImports, localFnNames);
        if (!kind) continue;
        addState(resolveCanonicalSymbol(checker, d.name), d.name.text, d.name, d.name, kind);
      }
    }
  }
}

function isReadMutAccess(node: ts.Node): boolean {
  let cur = node;
  if (ts.isIdentifier(node) && node.parent && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) {
    cur = node.parent;
  }
  while (cur.parent) {
    const p = cur.parent;
    if (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) { cur = p; continue; }
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur) { cur = p; continue; }
    break;
  }
  const p = cur.parent;
  if (!p || !ts.isCallExpression(p) || p.expression !== cur) return false;
  const ce = unwrapExprAll(p.expression);
  return ts.isPropertyAccessExpression(ce) && isStateReadMutMethod(ce.name.text);
}

function isWriteAccess(node: ts.Node, isAlias: boolean): boolean {
  let cur = node;
  let stepped = false;
  let inDestructuring = false;
  if (ts.isIdentifier(node) && node.parent && ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) {
    cur = node.parent;
  }
  while (cur.parent) {
    const p = cur.parent;
    if (ts.isParenthesizedExpression(p) || ts.isNonNullExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) { cur = p; continue; }
    if (!inDestructuring && (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur) { stepped = true; cur = p; continue; }
    if (
      (ts.isShorthandPropertyAssignment(p) && p.name === cur) ||
      (ts.isPropertyAssignment(p) && p.initializer === cur) ||
      ts.isSpreadElement(p) ||
      ts.isSpreadAssignment(p) ||
      ts.isArrayLiteralExpression(p) ||
      ts.isObjectLiteralExpression(p)
    ) {
      inDestructuring = true;
      cur = p;
      continue;
    }
    break;
  }
  const p = cur.parent;
  if (!p) return false;
  if (inDestructuring) {
    if (isAlias && !stepped) return false;
    return ts.isBinaryExpression(p) && p.left === cur && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  }
  if (ts.isCallExpression(p)) {
    const ce = unwrapExprAll(p.expression);
    if (p.expression === cur && ts.isPropertyAccessExpression(ce)) {
      if (isStateMutMethod(ce.name.text)) return true;
      // Zustand `<store>.getState().<action>()` write tracking
      if (ce.name.text === "getState" && p.parent && ts.isPropertyAccessExpression(p.parent) && p.parent.expression === p && p.parent.parent && ts.isCallExpression(p.parent.parent) && p.parent.parent.expression === p.parent) {
        const action = p.parent.name.text;
        return !PURE_STORE_GETTER_RE.test(action);
      }
      return false;
    }
    if (p.arguments[0] === cur && isObjectOrReflectMutator(ce)) return true;
    return false;
  }
  if (isAlias && !stepped) return false;
  if (ts.isBinaryExpression(p) && p.left === cur && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
  if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken;
  return ts.isDeleteExpression(p);
}

function resolveTargetDecl(sym: ts.Symbol, absToRel: ReadonlyMap<string, string>, checker: ts.TypeChecker): { readonly file: string; readonly fn: string } | null {
  const decl = sym.valueDeclaration ?? sym.declarations?.[0];
  if (!decl) return null;
  const dsf = decl.getSourceFile();
  const rel = absToRel.get(path.resolve(dsf.fileName));
  if (!rel) return null;
  const ns = enclosingNamespacePrefix(decl, dsf);
  if (ts.isFunctionDeclaration(decl)) {
    if (decl.name) return { file: rel, fn: `${ns}${decl.name.text}` };
    if (hasMod(decl, ts.SyntaxKind.DefaultKeyword)) return { file: rel, fn: `${ns}default` };
    return null;
  }
  if (ts.isClassDeclaration(decl)) {
    if (decl.name) return { file: rel, fn: `${ns}${decl.name.text}` };
    if (hasMod(decl, ts.SyntaxKind.DefaultKeyword)) return { file: rel, fn: `${ns}default` };
    return null;
  }
  if (ts.isConstructorDeclaration(decl) && decl.parent && ts.isClassLike(decl.parent)) {
    const cname = decl.parent.name ? decl.parent.name.text : (hasMod(decl.parent, ts.SyntaxKind.DefaultKeyword) ? "default" : "");
    return cname ? { file: rel, fn: `${ns}${cname}` } : null;
  }
  if (ts.isMethodDeclaration(decl) || ts.isGetAccessorDeclaration(decl) || ts.isSetAccessorDeclaration(decl)) {
    const cls = decl.parent && ts.isClassLike(decl.parent) && decl.parent.name ? `${decl.parent.name.text}.` : "";
    return { file: rel, fn: `${ns}${cls}${stripQuotes(decl.name.getText(dsf))}` };
  }
  if (ts.isMethodSignature(decl) && decl.parent && ts.isInterfaceDeclaration(decl.parent)) {
    return { file: rel, fn: `${ns}${decl.parent.name.text}.${stripQuotes(decl.name.getText(dsf))}` };
  }
  if (ts.isPropertySignature(decl) && decl.parent && ts.isInterfaceDeclaration(decl.parent)) {
    const isCallable = Boolean(
      (decl.type && ts.isFunctionTypeNode(decl.type)) ||
      checker.getTypeAtLocation(decl).getCallSignatures().length > 0,
    );
    if (isCallable) return { file: rel, fn: `${ns}${decl.parent.name.text}.${stripQuotes(decl.name.getText(dsf))}` };
  }
  if (ts.isPropertyDeclaration(decl) && decl.initializer) {
    const u = unwrapExprAll(decl.initializer);
    if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) {
      const cls = decl.parent && ts.isClassLike(decl.parent) && decl.parent.name ? `${decl.parent.name.text}.` : "";
      return { file: rel, fn: `${ns}${cls}${stripQuotes(decl.name.getText(dsf))}` };
    }
  }
  if (ts.isPropertyAssignment(decl)) {
    const u = unwrapExprAll(decl.initializer);
    if (ts.isArrowFunction(u) || ts.isFunctionExpression(u)) {
      return { file: rel, fn: stripQuotes(decl.name.getText(dsf)) };
    }
  }
  if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer) {
    const u = unwrapExprAll(decl.initializer);
    if (ts.isArrowFunction(u) || ts.isFunctionExpression(u) || ts.isClassExpression(u) || unwrapFnWrapperCall(u) !== null) {
      return { file: rel, fn: `${ns}${decl.name.text}` };
    }
  }
  if (ts.isExportAssignment(decl)) {
    const u = unwrapExprAll(decl.expression);
    if (ts.isArrowFunction(u) || ts.isFunctionExpression(u) || ts.isClassExpression(u) || unwrapFnWrapperCall(u) !== null) {
      return { file: rel, fn: "default" };
    }
    if (ts.isIdentifier(u)) {
      const innerSym = resolveCanonicalSymbol(checker, u);
      if (innerSym && innerSym !== sym) return resolveTargetDecl(innerSym, absToRel, checker);
    }
    // HOF-wrapped identifier default export: `export default memo(ConversationView)` / `export default forwardRef(Comp)`
    if (ts.isCallExpression(u) && u.arguments.length >= 1 && u.arguments.length <= 2) {
      const arg0 = unwrapExprAll(u.arguments[0]!);
      if (ts.isIdentifier(arg0)) {
        const innerSym = resolveCanonicalSymbol(checker, arg0);
        if (innerSym && innerSym !== sym) return resolveTargetDecl(innerSym, absToRel, checker);
      }
    }
  }
  const cjsBin = ts.isBinaryExpression(decl)
    ? decl
    : ts.isPropertyAccessExpression(decl) && decl.parent && ts.isBinaryExpression(decl.parent) && decl.parent.left === decl
      ? decl.parent
      : null;
  if (cjsBin && cjsBin.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const lhs = unwrapExprAll(cjsBin.left);
    const rhs = unwrapExprAll(cjsBin.right);
    if (ts.isArrowFunction(rhs) || ts.isFunctionExpression(rhs) || ts.isClassExpression(rhs) || unwrapFnWrapperCall(rhs) !== null) {
      if (ts.isPropertyAccessExpression(lhs)) {
        const isModExp = ts.isIdentifier(lhs.expression) && lhs.expression.text === "module" && lhs.name.text === "exports";
        return { file: rel, fn: isModExp ? "default" : lhs.name.text };
      }
    }
  }
  return null;
}

function collectFileImportLocalNames(sf: ts.SourceFile): string[] {
  const names: string[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue;
    const ic = st.importClause;
    if (ic.name) names.push(ic.name.text);
    if (ic.namedBindings) {
      if (ts.isNamespaceImport(ic.namedBindings)) names.push(ic.namedBindings.name.text);
      else for (const el of ic.namedBindings.elements) names.push(el.name.text);
    }
  }
  return names;
}

function recordTrackedStateHit(
  node: ts.Node,
  st: TrackedState,
  isAlias: boolean,
  sf: ts.SourceFile,
  rel: string,
  fileStateAccesses: CachedStateAccess[],
  recordEffect: (file: string, fn: string, tag: EffectTag) => void,
): void {
  const isWrite = isWriteAccess(node, isAlias);
  const fn = enclosingFunctionName(node, sf);
  const ln = lineOf(sf, node.getStart(sf));
  const pushMode = (mode: "read" | "write"): void => {
    const ak = `${mode}:${rel}:${fn}:${ln}`;
    if (st.seenAccess.has(ak)) return;
    st.seenAccess.add(ak);
    const acc: StateAccess = { file: rel, fn, line: ln, mode };
    fileStateAccesses.push({ stateId: st.id, ...acc });
    if (mode === "write") { st.writers.push(acc); recordEffect(rel, fn, "state_write"); }
    else st.readers.push(acc);
  };
  pushMode(isWrite ? "write" : "read");
  if (isWrite && isReadMutAccess(node)) pushMode("read");
}

function scanFileCallsAndState(
  sf: ts.SourceFile,
  rel: string,
  isTest: boolean,
  ctx: ProgramContext,
  knownFiles: ReadonlySet<string>,
  stateBySym: ReadonlyMap<ts.Symbol, TrackedState>,
  stateNames: ReadonlySet<string>,
  seenCalls: Set<string>,
  callEdges: CallEdge[],
  fileStateAccesses: CachedStateAccess[],
  recordEffect: (file: string, fn: string, tag: EffectTag) => void,
): void {
  const localAliases = new Map<ts.Symbol, TrackedState>();
  const candidateNames = !isTest && stateBySym.size > 0 ? new Set<string>([...stateNames, ...collectFileImportLocalNames(sf)]) : null;
  const recordHit = (node: ts.Node, st: TrackedState, isAlias: boolean): void =>
    recordTrackedStateHit(node, st, isAlias, sf, rel, fileStateAccesses, recordEffect);
  const pushEdge = (
    node: ts.Node,
    targetNode: ts.Node,
    fixed?: { readonly argTypes: readonly string[]; readonly returnType: string; readonly isAsync: boolean },
  ): void => {
    const sym = resolveCanonicalSymbol(ctx.checker, targetNode);
    const target = sym ? resolveTargetDecl(sym, ctx.absToRel, ctx.checker) : null;
    if (!target) return;
    const fromFn = enclosingFunctionName(node, sf);
    const ln = lineOf(sf, node.getStart(sf));
    const ckey = `${rel}:${fromFn}->${target.file}:${target.fn}:${ln}`;
    if (seenCalls.has(ckey)) return;
    seenCalls.add(ckey);
    let argTypes: readonly string[];
    let returnType: string;
    let isAsync: boolean;
    if (fixed) {
      ({ argTypes, returnType, isAsync } = fixed);
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      if (isTest) {
        argTypes = (node.arguments ?? []).slice(0, 4).map(() => "unknown");
        returnType = "unknown";
        isAsync = Boolean(node.parent && ts.isAwaitExpression(node.parent));
      } else {
        const calleeDecl = sym?.valueDeclaration ?? sym?.declarations?.[0];
        const fnDecl = calleeDecl && ts.isFunctionLike(calleeDecl)
          ? calleeDecl
          : (calleeDecl && ts.isVariableDeclaration(calleeDecl) && calleeDecl.initializer && (ts.isArrowFunction(calleeDecl.initializer) || ts.isFunctionExpression(calleeDecl.initializer)) ? calleeDecl.initializer : null);
        argTypes = (node.arguments ?? []).slice(0, 4).map((a, idx) => {
          const t = formatCheckerType(ctx.checker, ctx.checker.getTypeAtLocation(a), 48, a);
          if (t !== "<unresolved>") return t;
          const pType = fnDecl?.parameters[idx]?.type;
          return pType ? pType.getText(pType.getSourceFile()).replace(/\s+/g, " ").trim().slice(0, 48) : t;
        });
        let ret = formatCheckerType(ctx.checker, ctx.checker.getTypeAtLocation(node), 64, node);
        if (ret === "<unresolved>" && fnDecl?.type) {
          ret = fnDecl.type.getText(fnDecl.type.getSourceFile()).replace(/\s+/g, " ").trim().slice(0, 64);
        }
        returnType = ret;
        isAsync = Boolean(node.parent && ts.isAwaitExpression(node.parent)) || returnType.startsWith("Promise<");
      }
    } else {
      argTypes = [];
      returnType = "unknown";
      isAsync = false;
    }
    callEdges.push({ fromFile: rel, fromFn, toFile: target.file, toFn: target.fn, line: ln, inLoop: isInsideLoop(node), isAsync, argTypes, returnType, effects: [] });
  };
  const walk = (n: ts.Node, depth: number): void => {
    if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const exprU = unwrapExprAll(n.expression);
      // Direct CJS HOF call: `require('./sub')(Target)` (#85)
      if (ts.isCallExpression(n) && ts.isCallExpression(exprU)) {
        const innerCallee = unwrapExprAll(exprU.expression);
        const reqArg = exprU.arguments[0] ? unwrapExprAll(exprU.arguments[0]) : undefined;
        if (ts.isIdentifier(innerCallee) && innerCallee.text === "require" && reqArg && (ts.isStringLiteral(reqArg) || ts.isNoSubstitutionTemplateLiteral(reqArg))) {
          const dst = resolveTsSpecifier(rel, reqArg.text, knownFiles, ctx.workspace);
          if (dst && dst !== rel) {
            const fromFn = enclosingFunctionName(n, sf);
            const ln = lineOf(sf, n.getStart(sf));
            const ckey = `${rel}:${fromFn}->${dst}:default:${ln}`;
            if (!seenCalls.has(ckey)) {
              seenCalls.add(ckey);
              callEdges.push({
                fromFile: rel, fromFn, toFile: dst, toFn: "default", line: ln, inLoop: isInsideLoop(n),
                isAsync: Boolean(n.parent && ts.isAwaitExpression(n.parent)),
                argTypes: (n.arguments ?? []).slice(0, 4).map(() => "unknown"), returnType: "unknown", effects: [],
              });
            }
          }
        }
      }
      const calleeNode = ts.isPropertyAccessExpression(exprU) ? exprU.name : exprU;
      pushEdge(n, calleeNode);
    } else if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName;
      if (ts.isPropertyAccessExpression(tag)) {
        pushEdge(n, tag.name, { argTypes: [], returnType: "JSX", isAsync: false });
      } else if (ts.isIdentifier(tag) && /^[A-Z]/.test(tag.text)) {
        pushEdge(n, tag, { argTypes: [], returnType: "JSX", isAsync: false });
      }
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) {
      const rhsU = unwrapExprAll(n.right);
      const clsNode = ts.isPropertyAccessExpression(rhsU) ? rhsU.name : rhsU;
      pushEdge(n, clsNode, { argTypes: ["instanceof"], returnType: "boolean", isAsync: false });
    }
    if (candidateNames && ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const rhsU = unwrapExprAll(n.initializer);
      const rhsNode = ts.isPropertyAccessExpression(rhsU) ? rhsU.name : rhsU;
      if (ts.isIdentifier(rhsNode) && candidateNames.has(rhsNode.text)) {
        const rhsSym = resolveCanonicalSymbol(ctx.checker, rhsNode);
        const targetState = rhsSym ? (stateBySym.get(rhsSym) ?? localAliases.get(rhsSym)) : undefined;
        const lhsSym = resolveCanonicalSymbol(ctx.checker, n.name);
        if (lhsSym && targetState && !stateBySym.has(lhsSym)) {
          localAliases.set(lhsSym, targetState);
          candidateNames.add(n.name.text);
        }
      }
    }
    if (candidateNames && ts.isIdentifier(n) && candidateNames.has(n.text)) {
      const isDeclPos = Boolean(
        n.parent &&
          (ts.isImportSpecifier(n.parent) ||
            ts.isImportClause(n.parent) ||
            ts.isExportSpecifier(n.parent) ||
            (ts.isExportAssignment(n.parent) && n.parent.expression === n) ||
            (ts.isVariableDeclaration(n.parent) && n.parent.name === n)),
      );
      if (!isDeclPos) {
        const sym = resolveShorthandOrCanonicalSymbol(ctx.checker, n);
        const own = sym ? stateBySym.get(sym) : undefined;
        const al = sym ? localAliases.get(sym) : undefined;
        if (own && n !== own.declId) recordHit(n, own, false);
        else if (al) recordHit(n, al, true);
      }
    }
    ts.forEachChild(n, (c) => walk(c, depth + 1));
  };
  walk(sf, 0);
}

export function extractProgramDataflowPerFile(
  ctx: ProgramContext,
  files: Record<string, FileInfo>,
  contract: JsonObject,
  targetRels: readonly string[],
  knownFiles: ReadonlySet<string>,
  extraStateOwnerRels?: ReadonlySet<string>,
): ProgramDataflowPerFile {
  const entryGlobs = Array.isArray(contract.entry_doors) ? contract.entry_doors.filter((g): g is string => typeof g === "string") : [];
  const doorsByFile = new Map<string, DoorNode[]>();
  const rawCallsByFile = new Map<string, CallEdge[]>();
  const fnEffectsByFile = new Map<string, Record<string, EffectTag[]>>();
  const stateDeclsByFile = new Map<string, CachedStateDecl[]>();
  const stateAccessesByFile = new Map<string, CachedStateAccess[]>();
  const stateBySym = new Map<ts.Symbol, TrackedState>();
  const targetSet = new Set(targetRels);

  const fnEffectsMap = new Map<string, Map<string, Set<EffectTag>>>();
  const recordEffect = (file: string, fn: string, tag: EffectTag): void => {
    let fMap = fnEffectsMap.get(file);
    if (!fMap) { fMap = new Map(); fnEffectsMap.set(file, fMap); }
    let s = fMap.get(fn);
    if (!s) { s = new Set(); fMap.set(fn, s); }
    s.add(tag);
  };

  // Register states on target files AND any cached state-owning file loaded into this incremental program.
  if (extraStateOwnerRels && extraStateOwnerRels.size > 0) {
    for (const sf of ctx.program.getSourceFiles()) {
      const rel = ctx.absToRel.get(path.resolve(sf.fileName));
      if (!rel || targetSet.has(rel) || !extraStateOwnerRels.has(rel) || isTestFilePath(rel)) continue;
      registerFileStates(sf, rel, ctx.checker, stateBySym);
    }
  }

  for (const rel of targetRels) {
    if (files[rel]?.parseError) continue;
    const abs = ctx.relToAbs.get(rel);
    const sf = abs ? ctx.program.getSourceFile(abs) : undefined;
    if (!sf) continue;
    try {
      const fDoors = isTestFilePath(rel) ? [] : detectFileDoors(sf, rel, entryGlobs, ctx.checker);
      doorsByFile.set(rel, fDoors);
      if (files[rel]) files[rel] = { ...files[rel]!, doors: fDoors };
      if (isTestFilePath(rel)) continue;
      registerFileStates(sf, rel, ctx.checker, stateBySym);
      const walkEff = (n: ts.Node, depth: number): void => {
        if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
        const eff = detectNodeEffect(n, sf, ctx.checker);
        if (eff) recordEffect(rel, enclosingFunctionName(n, sf), eff);
        ts.forEachChild(n, (c) => walkEff(c, depth + 1));
      };
      walkEff(sf, 0);
    } catch (err) {
      if (err instanceof RangeError && files[rel]) {
        files[rel] = { ...files[rel]!, parseError: `ParseError: ${err.message} (fail-closed)` };
        continue;
      }
      throw err;
    }
  }

  for (const st of new Set(stateBySym.values())) {
    if (!targetSet.has(st.file)) continue;
    const arr = stateDeclsByFile.get(st.file) ?? [];
    arr.push({ id: st.id, name: st.name, file: st.file, line: st.line, kind: st.kind, type: st.type, requireWrite: st.requireWrite });
    stateDeclsByFile.set(st.file, arr);
  }

  const stateNames = new Set<string>();
  for (const s of stateBySym.values()) {
    stateNames.add(s.name);
    const dot = s.name.lastIndexOf(".");
    if (dot >= 0 && dot + 1 < s.name.length) stateNames.add(s.name.slice(dot + 1));
  }
  for (const rel of targetRels) {
    if (files[rel]?.parseError) continue;
    const abs = ctx.relToAbs.get(rel);
    const sf = abs ? ctx.program.getSourceFile(abs) : undefined;
    if (!sf) continue;
    const fileCalls: CallEdge[] = [];
    const fileAccesses: CachedStateAccess[] = [];
    const seenCalls = new Set<string>();
    try {
      scanFileCallsAndState(sf, rel, isTestFilePath(rel), ctx, knownFiles, stateBySym, stateNames, seenCalls, fileCalls, fileAccesses, recordEffect);
      rawCallsByFile.set(rel, fileCalls);
      stateAccessesByFile.set(rel, fileAccesses);
    } catch (err) {
      if (err instanceof RangeError && files[rel]) {
        files[rel] = { ...files[rel]!, parseError: `ParseError: ${err.message} (fail-closed)` };
        continue;
      }
      throw err;
    }
  }

  for (const [rel, fMap] of fnEffectsMap) {
    const rec: Record<string, EffectTag[]> = {};
    for (const [fn, tags] of fMap) rec[fn] = [...tags].sort();
    fnEffectsByFile.set(rel, rec);
  }
  return { doorsByFile, rawCallsByFile, fnEffectsByFile, stateDeclsByFile, stateAccessesByFile };
}

export function assembleStatesFromCached(
  decls: readonly CachedStateDecl[],
  accesses: readonly CachedStateAccess[],
  files: Readonly<Record<string, FileInfo>>,
): StateNode[] {
  const byId = new Map<string, { decl: CachedStateDecl; readers: StateAccess[]; writers: StateAccess[]; seen: Set<string> }>();
  for (const d of decls) {
    if (files[d.file]?.parseError || byId.has(d.id)) continue;
    byId.set(d.id, { decl: d, readers: [], writers: [], seen: new Set() });
  }
  for (const a of accesses) {
    if (files[a.file]?.parseError) continue;
    const slot = byId.get(a.stateId);
    if (!slot) continue;
    const ak = `${a.mode}:${a.file}:${a.fn}:${a.line}`;
    if (slot.seen.has(ak)) continue;
    slot.seen.add(ak);
    const entry: StateAccess = { file: a.file, fn: a.fn, line: a.line, mode: a.mode };
    if (a.mode === "write") slot.writers.push(entry);
    else slot.readers.push(entry);
  }
  return [...byId.values()]
    .filter(({ decl, writers }) => !(decl.requireWrite && writers.length === 0))
    .filter(({ decl, writers }) => !(decl.kind === "singleton" && writers.length === 0 && CONST_LOOKUP_NAME_RE.test(decl.name)))
    .map(({ decl, readers, writers }) => ({
      id: decl.id, name: decl.name, file: decl.file, line: decl.line, kind: decl.kind, type: decl.type, readers, writers,
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
