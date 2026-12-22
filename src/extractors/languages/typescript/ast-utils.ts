/** Pure TypeScript AST helpers for symbol, hygiene, and dataflow extraction. */

import crypto from "node:crypto";
import ts from "typescript";

import type { StoredPropFact } from "../../../core/ir.ts";

export const MAX_AST_DEPTH = 500;

const MUTABLE_CTORS = new Set([
  "Map", "Set", "WeakMap", "WeakSet", "Array",
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
  "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "DataView", "ArrayBuffer", "SharedArrayBuffer",
  "URLSearchParams", "FormData", "Headers",
]);
const STATE_MUT_METHODS = new Set([
  "set", "setKey", "add", "delete", "clear", "push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin",
  "setState", "dispatch", "update", "reset", "enqueue", "dequeue", "append", "write", "resize",
]);
const OBJ_MUT_PROPS = new Set(["assign", "defineProperty", "defineProperties", "setPrototypeOf"]);
const REFLECT_MUT_PROPS = new Set(["set", "defineProperty", "deleteProperty", "setPrototypeOf"]);
const ZOD_OBJ_METHODS = new Set(["object", "strictObject", "looseObject"]);
const ZOD_OPTIONAL_WRAPPERS = new Set(["optional", "nullable", "nullish", "default", "prefault", "catch"]);
const ZOD_TYPE_MAP = new Map<string, string>([
  ["string", "string"], ["enum", "string"], ["nativeEnum", "string"], ["uuid", "string"], ["email", "string"], ["url", "string"], ["literal", "string"],
  ["number", "number"], ["int", "number"], ["bigint", "bigint"], ["date", "date"],
  ["boolean", "boolean"], ["array", "list"], ["tuple", "list"], ["set", "set"], ["record", "dict"], ["map", "dict"], ["any", "any"], ["unknown", "unknown"],
]);

export function astDepthExceeds(root: ts.Node, limit = MAX_AST_DEPTH): boolean {
  const stack: [ts.Node, number][] = [[root, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop()!;
    if (depth > limit) return true;
    ts.forEachChild(node, (child) => {
      stack.push([child, depth + 1]);
    });
  }
  return false;
}

export function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

export function countSourceLines(src: string): number {
  return src ? src.split(/\r\n|\r|\n/).length : 0;
}

export function collapseWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function hasMod(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some((m) => m.kind === kind);
}

export function stripQuotes(s: string): string {
  return s.replace(/^['"]|['"]$/g, "");
}

export function resolveCanonicalSymbol(checker: ts.TypeChecker, node: ts.Node): ts.Symbol | null {
  let sym = checker.getSymbolAtLocation(node);
  if (!sym) return null;
  if ((sym.flags & ts.SymbolFlags.Alias) !== 0) {
    try {
      sym = checker.getAliasedSymbol(sym);
    } catch {
      // allow-swallow unresolved external alias keeps original symbol
    }
  }
  return sym;
}

export function resolveShorthandOrCanonicalSymbol(checker: ts.TypeChecker, node: ts.Identifier): ts.Symbol | null {
  let sym =
    node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
  if (!sym) return null;
  if ((sym.flags & ts.SymbolFlags.Alias) !== 0) {
    try {
      sym = checker.getAliasedSymbol(sym);
    } catch {
      // allow-swallow unresolved external alias keeps original symbol
    }
  }
  return sym;
}

export function unwrapExprAll(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

export function isShallowWrapCall(expr: ts.Expression): ts.Expression | null {
  if (!ts.isCallExpression(expr) || !expr.arguments[0]) return null;
  const ce = unwrapExprAll(expr.expression);
  if (
    ts.isPropertyAccessExpression(ce) &&
    ts.isIdentifier(ce.expression) &&
    ce.expression.text === "Object" &&
    (ce.name.text === "freeze" || ce.name.text === "seal" || ce.name.text === "preventExtensions")
  ) {
    return expr.arguments[0];
  }
  return null;
}

export function isMutableCtorExpr(expr: ts.Expression | undefined): boolean {
  if (!expr) return false;
  const u = unwrapExprAll(expr);
  if (ts.isNewExpression(u) && ts.isIdentifier(u.expression)) return MUTABLE_CTORS.has(u.expression.text);
  if (ts.isCallExpression(u) && ts.isPropertyAccessExpression(u.expression) && ts.isIdentifier(u.expression.expression) && u.expression.expression.text === "Buffer") {
    return u.expression.name.text === "alloc" || u.expression.name.text === "allocUnsafe" || u.expression.name.text === "from";
  }
  return false;
}

export function isStateMutMethod(name: string): boolean {
  return (
    STATE_MUT_METHODS.has(name) ||
    /^(?:write|set)(?:Big)?(?:U?[Ii]nt|Float|Double)(?:8|16|32|64)?(?:LE|BE)?$/.test(name) ||
    /^set(?:UTC)?(?:Time|Milliseconds|Seconds|Minutes|Hours|Date|Month|FullYear|Year)$/.test(name)
  );
}

export function isObjectOrReflectMutator(expr: ts.Expression): boolean {
  const u = unwrapExprAll(expr);
  if (!ts.isPropertyAccessExpression(u) || !ts.isIdentifier(u.expression)) return false;
  return (
    (u.expression.text === "Object" && OBJ_MUT_PROPS.has(u.name.text)) ||
    (u.expression.text === "Reflect" && REFLECT_MUT_PROPS.has(u.name.text))
  );
}

export function isAnyTypeNode(tn: ts.TypeNode | undefined): boolean {
  if (!tn) return false;
  if (tn.kind === ts.SyntaxKind.AnyKeyword) return true;
  if (ts.isTypeReferenceNode(tn) && ts.isIdentifier(tn.typeName) && tn.typeName.text === "Record") {
    const args = tn.typeArguments;
    return Boolean(args && args.length === 2 && (args[1]!.kind === ts.SyntaxKind.AnyKeyword || args[1]!.kind === ts.SyntaxKind.UnknownKeyword));
  }
  return false;
}

export function isLiteralConstExpr(expr: ts.Expression): boolean {
  const u = unwrapExprAll(expr);
  if (
    ts.isStringLiteral(u) ||
    ts.isNoSubstitutionTemplateLiteral(u) ||
    ts.isNumericLiteral(u) ||
    u.kind === ts.SyntaxKind.TrueKeyword ||
    u.kind === ts.SyntaxKind.FalseKeyword ||
    u.kind === ts.SyntaxKind.NullKeyword
  ) {
    return true;
  }
  if (ts.isPrefixUnaryExpression(u) && (u.operator === ts.SyntaxKind.MinusToken || u.operator === ts.SyntaxKind.PlusToken)) {
    return ts.isNumericLiteral(u.operand);
  }
  return false;
}

export function jsdocSummary(node: ts.Node, sf: ts.SourceFile): string {
  const full = sf.text.slice(node.getFullStart(), node.getStart(sf));
  let lastMatch: RegExpExecArray | null = null;
  for (const m of full.matchAll(/\/\*\*([\s\S]*?)\*\//g)) lastMatch = m;
  if (!lastMatch?.[1]) return "";
  const after = full.slice(lastMatch.index + lastMatch[0].length);
  if (/\r?\n[ \t]*\r?\n/.test(after)) return "";
  if (/@(?:fileoverview|file|license|copyright)\b/i.test(lastMatch[1])) return "";
  const cleaned = lastMatch[1]
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*\*\s?/, "").trim())
    .find((l) => l.length > 0 && !l.startsWith("@"));
  return cleaned ? cleaned.slice(0, 120) : "";
}

export function typeParamsSig(tps: ts.NodeArray<ts.TypeParameterDeclaration> | undefined, sf: ts.SourceFile): string {
  if (!tps || tps.length === 0) return "";
  return `<${tps.map((tp) => collapseWs(tp.getText(sf))).join(", ")}>`;
}

export function isMemberPrivate(mem: ts.Node, name: string): boolean {
  return (
    hasMod(mem, ts.SyntaxKind.PrivateKeyword) ||
    hasMod(mem, ts.SyntaxKind.ProtectedKeyword) ||
    name.startsWith("#") ||
    (name.startsWith("_") && !name.startsWith("__@"))
  );
}

export function astShingles(body: ts.Node, sf: ts.SourceFile, k = 5): string[] {
  const toks: string[] = [];
  const walk = (n: ts.Node, depth: number): void => {
    if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (ts.isIdentifier(n)) { toks.push("ID"); return; }
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) { toks.push("STR"); return; }
    if (ts.isNumericLiteral(n)) { toks.push("NUM"); return; }
    toks.push(ts.SyntaxKind[n.kind] ?? String(n.kind));
    if (n.getChildCount(sf) > 0) ts.forEachChild(n, (c) => walk(c, depth + 1));
  };
  walk(body, 0);
  if (toks.length < k) return [];
  const out: string[] = [];
  for (let i = 0; i <= toks.length - k; i++) {
    out.push(crypto.createHash("sha1").update(toks.slice(i, i + k).join("|")).digest("hex").slice(0, 12));
  }
  return out;
}

export function scanBodyMetrics(body: ts.Node, sf: ts.SourceFile): { readonly bodyLoc: number; readonly bodyStmts: number; readonly maxNesting: number; readonly calls: string[] } {
  const bodyLoc = Math.max(1, lineOf(sf, body.getEnd()) - lineOf(sf, body.getStart(sf)) + 1);
  let bodyStmts = ts.isBlock(body) ? 0 : 1;
  let maxNest = 0;
  const calls = new Set<string>();
  const walk = (n: ts.Node, nestDepth: number, recDepth: number): void => {
    if (recDepth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (n !== body && (ts.isFunctionLike(n) || ts.isClassLike(n))) return;
    let nd = nestDepth;
    const isElseIf = ts.isIfStatement(n) && n.parent !== undefined && ts.isIfStatement(n.parent) && n.parent.elseStatement === n;
    if (
      !isElseIf &&
      (ts.isIfStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) ||
        ts.isWhileStatement(n) || ts.isDoStatement(n) || ts.isSwitchStatement(n) || ts.isTryStatement(n))
    ) {
      nd = nestDepth + 1;
      if (nd > maxNest) maxNest = nd;
    }
    if (ts.isStatement(n) && !ts.isBlock(n) && !ts.isEmptyStatement(n)) bodyStmts += 1;
    if (ts.isCallExpression(n)) {
      if (ts.isIdentifier(n.expression)) calls.add(n.expression.text);
      else if (ts.isPropertyAccessExpression(n.expression)) calls.add(n.expression.name.text);
    }
    ts.forEachChild(n, (c) => walk(c, nd, recDepth + 1));
  };
  walk(body, 0, 0);
  return { bodyLoc, bodyStmts, maxNesting: maxNest, calls: [...calls].sort() };
}

function isPureVoidOperand(expr: ts.Expression): boolean {
  const op = unwrapExprAll(expr);
  if (ts.isVoidExpression(op)) return isPureVoidOperand(op.expression);
  if (ts.isIdentifier(op) || ts.isNumericLiteral(op) || ts.isStringLiteral(op) || ts.isNoSubstitutionTemplateLiteral(op)) return true;
  if (op.kind === ts.SyntaxKind.NullKeyword || op.kind === ts.SyntaxKind.TrueKeyword || op.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (ts.isArrayLiteralExpression(op)) return op.elements.length === 0;
  if (ts.isObjectLiteralExpression(op)) return op.properties.length === 0;
  return false;
}

export function silentExprLabel(expr: ts.Expression, sf: ts.SourceFile): string | null {
  const inner = unwrapExprAll(expr);
  if (inner.kind === ts.SyntaxKind.NullKeyword || inner.kind === ts.SyntaxKind.TrueKeyword || inner.kind === ts.SyntaxKind.FalseKeyword) return inner.getText(sf);
  if (ts.isIdentifier(inner) && inner.text === "undefined") return "undefined";
  if (ts.isVoidExpression(inner)) return isPureVoidOperand(inner.expression) ? collapseWs(inner.getText(sf)) : null;
  if (ts.isNumericLiteral(inner) && inner.text === "0") return "0";
  if ((ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) && inner.text === "") return '""';
  if (ts.isArrayLiteralExpression(inner) && inner.elements.length === 0) return "[]";
  if (ts.isObjectLiteralExpression(inner) && inner.properties.length === 0) return "{}";
  return null;
}

export function silentBlockLabel(body: ts.Block, sf: ts.SourceFile): string | null {
  const stmts = body.statements.filter((st) => !ts.isEmptyStatement(st));
  if (stmts.length === 0) return "{}";
  if (stmts.length > 8) return null;
  const parts: string[] = [];
  for (let i = 0; i < stmts.length; i++) {
    const st = stmts[i]!;
    const isLast = i === stmts.length - 1;
    if (isLast && ts.isContinueStatement(st)) { parts.push("continue"); continue; }
    if (isLast && ts.isBreakStatement(st)) { parts.push("break"); continue; }
    if (isLast && ts.isReturnStatement(st)) {
      if (!st.expression) { parts.push("return"); continue; }
      const el = silentExprLabel(st.expression, sf);
      if (el) { parts.push(`return ${el}`); continue; }
      return null;
    }
    if (ts.isExpressionStatement(st)) {
      const innerE = unwrapExprAll(st.expression);
      if (ts.isIdentifier(innerE)) { parts.push(innerE.text); continue; }
      const el = silentExprLabel(st.expression, sf);
      if (el) { parts.push(el); continue; }
    }
    return null;
  }
  return `{ ${parts.join("; ")}; }`;
}

export function isZodChainExpr(expr: ts.Expression, sf: ts.SourceFile): boolean {
  let cur = unwrapExprAll(expr);
  for (let i = 0; i < 10; i++) {
    if (ts.isCallExpression(cur) || ts.isPropertyAccessExpression(cur)) { cur = unwrapExprAll(cur.expression); continue; }
    break;
  }
  if (!ts.isIdentifier(cur)) return false;
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const mod = st.moduleSpecifier.text;
    if (mod !== "zod" && !mod.startsWith("zod/")) continue;
    const ic = st.importClause;
    if (ic?.name?.text === cur.text) return true;
    if (ic?.namedBindings) {
      if (ts.isNamespaceImport(ic.namedBindings) && ic.namedBindings.name.text === cur.text) return true;
      if (ts.isNamedImports(ic.namedBindings) && ic.namedBindings.elements.some((el) => el.name.text === cur.text)) return true;
    }
  }
  return false;
}

export function extractZodFields(init: ts.Expression, ownerName: string, ownerLine: number, sf: ts.SourceFile): StoredPropFact[] | null {
  let cur = unwrapExprAll(init);
  for (let i = 0; i < 8; i++) {
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const m = cur.expression.name.text;
      if (ZOD_OBJ_METHODS.has(m) && cur.arguments[0] && ts.isObjectLiteralExpression(unwrapExprAll(cur.arguments[0]!))) {
        const root = cur.expression.expression;
        if (!ts.isIdentifier(root) || (root.text !== "z" && !/^zod$/i.test(root.text))) return null;
        const obj = unwrapExprAll(cur.arguments[0]!) as ts.ObjectLiteralExpression;
        const out: StoredPropFact[] = [];
        for (const p of obj.properties) {
          if (ts.isShorthandPropertyAssignment(p)) {
            out.push({ name: p.name.text, mut: "const", type: p.name.text, optional: false, ownerType: ownerName, ownerLine, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: lineOf(sf, p.getStart(sf)) });
            continue;
          }
          if (!ts.isPropertyAssignment(p)) continue;
          const fname = stripQuotes(p.name.getText(sf));
          let fExpr = unwrapExprAll(p.initializer), optional = false, fType = "<inferred>", isExplicitAny = false;
          for (let d = 0; d < 10; d++) {
            if (!ts.isCallExpression(fExpr) || !ts.isPropertyAccessExpression(fExpr.expression)) break;
            const fm = fExpr.expression.name.text;
            if (ZOD_OPTIONAL_WRAPPERS.has(fm)) { optional = true; fExpr = unwrapExprAll(fExpr.expression.expression); continue; }
            if (fm === "literal" && fExpr.arguments[0] && ts.isStringLiteral(fExpr.arguments[0])) {
              fType = JSON.stringify(fExpr.arguments[0].text);
              break;
            }
            if (fm === "enum" && fExpr.arguments[0] && ts.isArrayLiteralExpression(fExpr.arguments[0]) && fExpr.arguments[0].elements.length === 1 && ts.isStringLiteral(fExpr.arguments[0].elements[0]!)) {
              fType = JSON.stringify(fExpr.arguments[0].elements[0]!.text);
              break;
            }
            if (ZOD_TYPE_MAP.has(fm)) {
              fType = ZOD_TYPE_MAP.get(fm)!;
              isExplicitAny = fType === "any" || fType === "unknown";
              break;
            }
            if (ZOD_OBJ_METHODS.has(fm)) { fType = "dict"; break; }
            fExpr = unwrapExprAll(fExpr.expression.expression);
          }
          if (fType === "<inferred>" && ts.isIdentifier(fExpr) && fExpr.text !== "z" && !/^zod$/i.test(fExpr.text)) {
            fType = fExpr.text;
          }
          out.push({ name: fname, mut: "const", type: fType, optional, ownerType: ownerName, ownerLine, static: false, fileScope: false, inLocalType: false, untypedDictField: isExplicitAny, line: lineOf(sf, p.getStart(sf)) });
        }
        return out;
      }
      cur = unwrapExprAll(cur.expression.expression);
      continue;
    }
    break;
  }
  return null;
}

export function enclosingNamespacePrefix(node: ts.Node, sf: ts.SourceFile): string {
  const parts: string[] = [];
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isModuleDeclaration(p)) parts.push(stripQuotes(p.name.getText(sf)));
  }
  return parts.length > 0 ? `${parts.reverse().join(".")}.` : "";
}

function unwrapParentWrappers(node: ts.Node): ts.Node | undefined {
  let p = node.parent;
  while (
    p &&
    (ts.isParenthesizedExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isNonNullExpression(p))
  ) {
    p = p.parent;
  }
  return p;
}

export function enclosingFunctionName(node: ts.Node, sf: ts.SourceFile): string {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur)) {
      const ns = enclosingNamespacePrefix(cur, sf);
      if (cur.name) return `${ns}${cur.name.text}`;
      if (hasMod(cur, ts.SyntaxKind.DefaultKeyword)) return `${ns}default`;
    }
    if (ts.isMethodDeclaration(cur) || ts.isGetAccessorDeclaration(cur) || ts.isSetAccessorDeclaration(cur)) {
      const ns = enclosingNamespacePrefix(cur, sf);
      const cls = cur.parent && ts.isClassLike(cur.parent) && cur.parent.name ? `${cur.parent.name.text}.` : "";
      return `${ns}${cls}${stripQuotes(cur.name.getText(sf))}`;
    }
    if (ts.isConstructorDeclaration(cur)) {
      const ns = enclosingNamespacePrefix(cur, sf);
      const cls = cur.parent && ts.isClassLike(cur.parent) && cur.parent.name ? `${cur.parent.name.text}.` : "";
      return `${ns}${cls}constructor`;
    }
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const holder = unwrapParentWrappers(cur);
      if (holder && ts.isExportAssignment(holder)) return "default";
      if (holder && ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name)) {
        return `${enclosingNamespacePrefix(holder, sf)}${holder.name.text}`;
      }
      if (holder && ts.isPropertyAssignment(holder)) return stripQuotes(holder.name.getText(sf));
      if (holder && ts.isPropertyDeclaration(holder)) {
        const ns = enclosingNamespacePrefix(holder, sf);
        const cls = holder.parent && ts.isClassLike(holder.parent) && holder.parent.name ? `${holder.parent.name.text}.` : "";
        return `${ns}${cls}${stripQuotes(holder.name.getText(sf))}`;
      }
    }
    cur = cur.parent;
  }
  return "<module>";
}

export function isInsideLoop(node: ts.Node): boolean {
  let child: ts.Node = node;
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionLike(cur) || ts.isClassLike(cur)) return false;
    if (ts.isForOfStatement(cur) || ts.isForInStatement(cur)) {
      if (child === cur.statement) return true;
    } else if (ts.isForStatement(cur)) {
      if (child !== cur.initializer) return true;
    } else if (ts.isWhileStatement(cur) || ts.isDoStatement(cur)) {
      return true;
    }
    child = cur;
    cur = cur.parent;
  }
  return false;
}

export function formatCheckerType(checker: ts.TypeChecker, ty: ts.Type, maxLen = 64): string {
  if ((ty as ts.Type & { intrinsicName?: string }).intrinsicName === "error") return "<unresolved>";
  const s = collapseWs(checker.typeToString(ty));
  return s.length > maxLen ? `${s.slice(0, maxLen - 3)}...` : s;
}
