/** CommonJS, AMD (`define`), and UMD IIFE export extraction for TypeScript/JavaScript files. */

import ts from "typescript";

import type { PublicConstantFact, PublicDeclFact } from "../../../core/ir.ts";
import { collapseWs, isLiteralConstExpr, isShallowWrapCall, lineOf, stripQuotes, unwrapExprAll, unwrapFnWrapperCall } from "./ast-utils.ts";

const UPPER_CONST_RE = /^[A-Z][A-Z0-9_]{2,}$/;

export interface CjsExportAccum {
  readonly sf: ts.SourceFile;
  readonly publicDecls: PublicDeclFact[];
  readonly publicConstants: PublicConstantFact[];
  readonly cjsExportAliases: ReadonlySet<string>;
}

export interface CjsExportHooks {
  readonly recordPublicFn: (fnNode: ts.FunctionLikeDeclaration, name: string, line: number, docNode: ts.Node) => void;
  readonly recordPublicClass: (cls: ts.ClassExpression, line: number, name: string) => void;
}

type LocalFnRec = { readonly node: ts.FunctionLikeDeclaration; readonly line: number; readonly docNode: ts.Node };

export function isModuleExportsExpr(expr: ts.Expression): boolean {
  const u = unwrapExprAll(expr);
  if (ts.isIdentifier(u) && u.text === "exports") return true;
  return ts.isPropertyAccessExpression(u) && ts.isIdentifier(u.expression) && u.expression.text === "module" && u.name.text === "exports";
}

function recordCjsAssignedMember(
  acc: CjsExportAccum,
  hooks: CjsExportHooks,
  propName: string,
  rhsRaw: ts.Expression,
  sl: number,
  docNode: ts.Node,
): void {
  const { sf } = acc;
  const rawUnw = unwrapExprAll(rhsRaw);
  const sw = isShallowWrapCall(rawUnw);
  const unw = sw ? unwrapExprAll(sw) : rawUnw;
  const fnNode = ts.isArrowFunction(unw) || ts.isFunctionExpression(unw) ? unw : unwrapFnWrapperCall(rawUnw);
  if (fnNode) { hooks.recordPublicFn(fnNode, propName, sl, docNode); return; }
  if (ts.isClassExpression(unw)) { hooks.recordPublicClass(unw, sl, propName); return; }
  if (UPPER_CONST_RE.test(propName) && isLiteralConstExpr(rhsRaw)) {
    const rawVal = collapseWs(rhsRaw.getText(sf));
    acc.publicConstants.push({ name: propName, value: rawVal, valueHash: rawVal, line: sl });
  }
  acc.publicDecls.push({ kind: "export", name: propName, sig: `exports.${propName}`, access: "public", enclosingNonPublic: false, line: sl });
}

function recordCjsObjectExports(
  acc: CjsExportAccum,
  hooks: CjsExportHooks,
  obj: ts.ObjectLiteralExpression,
  localFns?: ReadonlyMap<string, LocalFnRec>,
): void {
  const { sf } = acc;
  for (const prop of obj.properties) {
    const pl = lineOf(sf, prop.getStart(sf));
    if (ts.isMethodDeclaration(prop)) {
      hooks.recordPublicFn(prop, stripQuotes(prop.name.getText(sf)), pl, prop);
    } else if (ts.isPropertyAssignment(prop)) {
      const pn = stripQuotes(prop.name.getText(sf));
      const val = unwrapExprAll(prop.initializer);
      const lf = ts.isIdentifier(val) ? localFns?.get(val.text) : undefined;
      if (lf) hooks.recordPublicFn(lf.node, pn, lf.line, lf.docNode);
      else recordCjsAssignedMember(acc, hooks, pn, prop.initializer, pl, prop);
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      const pn = prop.name.text;
      const lf = localFns?.get(pn);
      if (lf) hooks.recordPublicFn(lf.node, pn, lf.line, lf.docNode);
      else acc.publicDecls.push({ kind: "export", name: pn, sig: `exports.${pn}`, access: "public", enclosingNonPublic: false, line: pl });
    }
  }
}

function extractFactoryBlockExports(acc: CjsExportAccum, hooks: CjsExportHooks, fnNode: ts.FunctionExpression | ts.ArrowFunction): void {
  if (!fnNode.body || !ts.isBlock(fnNode.body)) return;
  const { sf } = acc;
  const localFns = new Map<string, LocalFnRec>();
  const localObj = new Map<string, ts.ObjectLiteralExpression>();
  const objAssigns = new Map<string, { readonly prop: string; readonly rhs: ts.Expression; readonly line: number; readonly docNode: ts.Node }[]>();
  for (const st of fnNode.body.statements) {
    const ln = lineOf(sf, st.getStart(sf));
    if (ts.isFunctionDeclaration(st) && st.name) {
      localFns.set(st.name.text, { node: st, line: ln, docNode: st });
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !d.initializer) continue;
        const u = unwrapExprAll(d.initializer);
        if (ts.isFunctionExpression(u) || ts.isArrowFunction(u)) localFns.set(d.name.text, { node: u, line: lineOf(sf, d.getStart(sf)), docNode: st });
        else if (ts.isObjectLiteralExpression(u)) localObj.set(d.name.text, u);
      }
    } else if (ts.isExpressionStatement(st)) {
      const e = unwrapExprAll(st.expression);
      if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isPropertyAccessExpression(e.left) && ts.isIdentifier(e.left.expression)) {
        const key = e.left.expression.text;
        (objAssigns.get(key) ?? objAssigns.set(key, []).get(key)!).push({ prop: e.left.name.text, rhs: e.right, line: ln, docNode: st });
      }
    }
  }
  for (const st of fnNode.body.statements) {
    if (!ts.isReturnStatement(st) || !st.expression) continue;
    const ret = unwrapExprAll(st.expression);
    if (ts.isObjectLiteralExpression(ret)) {
      recordCjsObjectExports(acc, hooks, ret, localFns);
    } else if (ts.isIdentifier(ret)) {
      const obj = localObj.get(ret.text);
      if (obj) recordCjsObjectExports(acc, hooks, obj, localFns);
      for (const a of objAssigns.get(ret.text) ?? []) {
        const val = unwrapExprAll(a.rhs);
        const lf = ts.isIdentifier(val) ? localFns.get(val.text) : undefined;
        if (lf) hooks.recordPublicFn(lf.node, a.prop, lf.line, lf.docNode);
        else recordCjsAssignedMember(acc, hooks, a.prop, a.rhs, a.line, a.docNode);
      }
    }
  }
}

export function handleCommonJsExportStmt(acc: CjsExportAccum, hooks: CjsExportHooks, st: ts.ExpressionStatement, sl: number): void {
  const expr = unwrapExprAll(st.expression);
  // AMD `define(..., factory)` & UMD IIFE `(function(factory){...})(function(){... return { ... }})` exports (#103)
  if (ts.isCallExpression(expr)) {
    const callee = unwrapExprAll(expr.expression);
    const isAmd = ts.isIdentifier(callee) && callee.text === "define";
    const isIife = ts.isFunctionExpression(callee) || ts.isArrowFunction(callee);
    if (isAmd || isIife) {
      const factoryArg = [...expr.arguments]
        .reverse()
        .map((a) => unwrapExprAll(a))
        .find((a): a is ts.FunctionExpression | ts.ArrowFunction => ts.isFunctionExpression(a) || ts.isArrowFunction(a));
      if (factoryArg) extractFactoryBlockExports(acc, hooks, factoryArg);
      else if (isIife) extractFactoryBlockExports(acc, hooks, callee);
    }
    return;
  }
  if (!ts.isBinaryExpression(expr) || expr.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
  const lhs = unwrapExprAll(expr.left);
  const rhs = expr.right;
  if (isModuleExportsExpr(lhs)) {
    const rawUnw = unwrapExprAll(rhs);
    const sw = isShallowWrapCall(rawUnw);
    const unw = sw ? unwrapExprAll(sw) : rawUnw;
    if (ts.isArrowFunction(unw) || ts.isFunctionExpression(unw)) {
      const fnName = (ts.isFunctionExpression(unw) && unw.name?.text) || "default";
      hooks.recordPublicFn(unw, fnName, sl, st);
      // CommonJS module-factory pattern: `module.exports = function (mod) { mod.foo = async function ...; }`
      if (unw.parameters.length === 1 && ts.isIdentifier(unw.parameters[0]!.name) && unw.body && ts.isBlock(unw.body)) {
        const paramName = unw.parameters[0]!.name.text;
        for (const inner of unw.body.statements) {
          if (!ts.isExpressionStatement(inner)) continue;
          const ie = unwrapExprAll(inner.expression);
          if (!ts.isBinaryExpression(ie) || ie.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
          const il = unwrapExprAll(ie.left);
          if (ts.isPropertyAccessExpression(il)) {
            const base = unwrapExprAll(il.expression);
            if (ts.isIdentifier(base) && base.text === paramName) {
              recordCjsAssignedMember(acc, hooks, il.name.text, ie.right, lineOf(acc.sf, inner.getStart(acc.sf)), inner);
            } else if (ts.isPropertyAccessExpression(base) && ts.isIdentifier(base.expression) && base.expression.text === paramName) {
              recordCjsAssignedMember(acc, hooks, `${base.name.text}.${il.name.text}`, ie.right, lineOf(acc.sf, inner.getStart(acc.sf)), inner);
            }
          }
        }
      }
    } else if (ts.isClassExpression(unw)) {
      hooks.recordPublicClass(unw, sl, "default");
    } else if (ts.isObjectLiteralExpression(unw)) {
      recordCjsObjectExports(acc, hooks, unw);
    } else if (ts.isIdentifier(unw)) {
      acc.publicDecls.push({ kind: "export", name: "default", sig: `module.exports = ${unw.text}`, access: "public", enclosingNonPublic: false, line: sl });
    }
    return;
  }
  if (ts.isPropertyAccessExpression(lhs)) {
    const baseExpr = unwrapExprAll(lhs.expression);
    const isCjsTarget = isModuleExportsExpr(baseExpr) || (ts.isIdentifier(baseExpr) && acc.cjsExportAliases.has(baseExpr.text));
    if (isCjsTarget) {
      recordCjsAssignedMember(acc, hooks, lhs.name.text, rhs, sl, st);
    } else if (ts.isPropertyAccessExpression(baseExpr)) {
      const rootExpr = unwrapExprAll(baseExpr.expression);
      const isRootCjs = isModuleExportsExpr(rootExpr) || (ts.isIdentifier(rootExpr) && acc.cjsExportAliases.has(rootExpr.text));
      if (isRootCjs) recordCjsAssignedMember(acc, hooks, `${baseExpr.name.text}.${lhs.name.text}`, rhs, sl, st);
    }
  }
}
