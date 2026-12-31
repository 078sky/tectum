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
const STATE_READ_MUT_METHODS = new Set(["pop", "shift", "splice", "dequeue"]);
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

function unwrapRealAlias(checker: ts.TypeChecker, sym: ts.Symbol): ts.Symbol {
  if ((sym.flags & ts.SymbolFlags.Alias) === 0) return sym;
  try {
    const aliased = checker.getAliasedSymbol(sym);
    // Guard against TypeScript's shared global `unknownSymbol` singleton (declarations === undefined)
    // returned for unresolved external/CJS imports so distinct imports never collide as one state.
    if (aliased && (aliased.valueDeclaration || (aliased.declarations && aliased.declarations.length > 0))) {
      return aliased;
    }
  } catch {
    // allow-swallow unresolved external alias keeps original symbol
  }
  return sym;
}

export function resolveCanonicalSymbol(checker: ts.TypeChecker, node: ts.Node): ts.Symbol | null {
  const sym = checker.getSymbolAtLocation(node);
  return sym ? unwrapRealAlias(checker, sym) : null;
}

export function resolveShorthandOrCanonicalSymbol(checker: ts.TypeChecker, node: ts.Identifier): ts.Symbol | null {
  const sym =
    node.parent && ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? checker.getShorthandAssignmentValueSymbol(node.parent)
      : checker.getSymbolAtLocation(node);
  return sym ? unwrapRealAlias(checker, sym) : null;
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

const NON_HOF_WRAP_CALLEES = new Set([
  "map", "filter", "reduce", "reduceRight", "forEach", "find", "findIndex", "findLast", "findLastIndex",
  "some", "every", "flatMap", "sort", "toSorted", "then", "catch", "finally",
  "replace", "replaceAll", "on", "once", "off", "addEventListener", "removeEventListener",
  "subscribe", "setTimeout", "setInterval", "setImmediate", "nextTick", "queueMicrotask",
  "use", "get", "post", "put", "patch", "delete", "all",
]);

/** Unwrap HOF function wrappers (`helpers.try(async () => ...)`, `React.memo((p) => ...)`, `debounce(fn, 100)`). */
export function unwrapFnWrapperCall(expr: ts.Expression): ts.ArrowFunction | ts.FunctionExpression | null {
  let cur = unwrapExprAll(expr);
  for (let depth = 0; depth < 2; depth++) {
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) return cur;
    const sw = isShallowWrapCall(cur);
    if (sw) { cur = unwrapExprAll(sw); continue; }
    if (!ts.isCallExpression(cur) || cur.arguments.length < 1 || cur.arguments.length > 3) return null;
    const callee = unwrapExprAll(cur.expression);
    const calleeName = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
    if (!calleeName || NON_HOF_WRAP_CALLEES.has(calleeName)) return null;
    const firstArg = unwrapExprAll(cur.arguments[0]!);
    if (ts.isArrowFunction(firstArg) || ts.isFunctionExpression(firstArg)) return firstArg;
    if (cur.arguments.length === 1 && ts.isCallExpression(firstArg)) { cur = firstArg; continue; }
    return null;
  }
  return ts.isArrowFunction(cur) || ts.isFunctionExpression(cur) ? cur : null;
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

export function isStateReadMutMethod(name: string): boolean {
  return STATE_READ_MUT_METHODS.has(name);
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

export function isRegexConstExpr(expr: ts.Expression): boolean {
  const u = unwrapExprAll(expr);
  if (ts.isRegularExpressionLiteral(u)) return true;
  if (
    (ts.isNewExpression(u) || ts.isCallExpression(u)) &&
    ts.isIdentifier(u.expression) &&
    u.expression.text === "RegExp" &&
    (u.arguments?.length ?? 0) >= 1
  ) {
    const a0 = unwrapExprAll(u.arguments![0]!);
    return ts.isStringLiteral(a0) || ts.isNoSubstitutionTemplateLiteral(a0);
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
  if (isRegexConstExpr(u)) return true;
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

export function computeTsExactBodyHash(body: ts.ConciseBody, sf: ts.SourceFile): string | undefined {
  const text = body.getText(sf);
  if (!text) return undefined;
  const scanner = ts.createScanner(ts.ScriptTarget.ESNext, true, sf.languageVariant, text);
  const toks: string[] = [];
  for (let tok = scanner.scan(); tok !== ts.SyntaxKind.EndOfFileToken; tok = scanner.scan()) {
    if (tok === ts.SyntaxKind.StringLiteral || tok === ts.SyntaxKind.NoSubstitutionTemplateLiteral) {
      toks.push(`STR:${scanner.getTokenValue()}`);
    } else {
      toks.push(`${tok}:${scanner.getTokenText()}`);
    }
  }
  if (toks.length === 0) return undefined;
  return crypto.createHash("sha256").update(toks.join("\0")).digest("hex").slice(0, 24);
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
  let child: ts.Node = node;
  let p = node.parent;
  while (p) {
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isAsExpression(p) ||
      ts.isTypeAssertionExpression(p) ||
      ts.isSatisfiesExpression(p) ||
      ts.isNonNullExpression(p)
    ) {
      child = p;
      p = p.parent;
      continue;
    }
    if (ts.isCallExpression(p) && p.arguments[0] === child && unwrapFnWrapperCall(p) !== null) {
      child = p;
      p = p.parent;
      continue;
    }
    break;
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
      if (holder && ts.isBinaryExpression(holder) && holder.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const lhs = unwrapExprAll(holder.left);
        if (ts.isIdentifier(lhs)) return lhs.text;
        if (ts.isPropertyAccessExpression(lhs)) {
          const base = unwrapExprAll(lhs.expression);
          if (ts.isIdentifier(base)) {
            if (base.text === "module" && lhs.name.text === "exports") return "default";
            if (base.text === "exports") return lhs.name.text;
            return `${base.text}.${lhs.name.text}`;
          }
          return lhs.name.text;
        }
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

const IMPORT_QUAL_RE = /import\("[^"]*"\)\./g;

export function stripImportQualifiers(s: string): string {
  return s.replace(IMPORT_QUAL_RE, "");
}

function clampTypeText(raw: string, maxLen: number): string {
  const s = stripImportQualifiers(collapseWs(raw));
  return s.length > maxLen ? `${s.slice(0, maxLen - 3)}...` : s;
}

/** Recover explicit AST type annotation when TypeChecker reports an unresolved external type (`#98`). */
function fallbackAstTypeText(checker: ts.TypeChecker, node: ts.Node, maxLen = 64): string | null {
  if ((ts.isParameter(node) || ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) && node.type) {
    return clampTypeText(node.type.getText(node.getSourceFile()), maxLen);
  }
  const unw = ts.isExpression(node) ? unwrapExprAll(node) : node;
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
    return clampTypeText(node.type.getText(node.getSourceFile()), maxLen);
  }
  if (ts.isNewExpression(unw)) {
    return clampTypeText(unw.expression.getText(unw.getSourceFile()), maxLen);
  }
  const target = ts.isCallExpression(unw) ? unw.expression : unw;
  const sym = checker.getSymbolAtLocation(target);
  const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
  if (!decl) return null;
  if (
    (ts.isParameter(decl) || ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl) || ts.isPropertySignature(decl)) &&
    decl.type
  ) {
    return clampTypeText(decl.type.getText(decl.getSourceFile()), maxLen);
  }
  if ((ts.isFunctionLike(decl) || ts.isCallSignatureDeclaration(decl)) && decl.type) {
    return clampTypeText(decl.type.getText(decl.getSourceFile()), maxLen);
  }
  return null;
}

export function formatCheckerType(checker: ts.TypeChecker, ty: ts.Type, maxLen = 64, node?: ts.Node): string {
  if ((ty as ts.Type & { intrinsicName?: string }).intrinsicName === "error") {
    if (node) {
      const fb = fallbackAstTypeText(checker, node, maxLen);
      if (fb) return fb;
    }
    return "<unresolved>";
  }
  return clampTypeText(checker.typeToString(ty), maxLen);
}

export function collectFileIdentRefs(sf: ts.SourceFile): { readonly valueIds: Set<string>; readonly typeIds: Set<string> } {
  const valueIds = new Set<string>();
  const typeIds = new Set<string>();
  const walk = (n: ts.Node, inType: boolean): void => {
    if (ts.isImportDeclaration(n) || (ts.isExportDeclaration(n) && n.moduleSpecifier)) return;
    if (ts.isExportDeclaration(n) && !n.moduleSpecifier) {
      if (n.exportClause && ts.isNamedExports(n.exportClause)) {
        for (const el of n.exportClause.elements) {
          const id = (el.propertyName ?? el.name).text;
          if (n.isTypeOnly || el.isTypeOnly) typeIds.add(id);
          else valueIds.add(id);
        }
      }
      return;
    }
    if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isTypeNode(n) || ts.isTypeParameterDeclaration(n)) {
      const scanType = (t: ts.Node): void => {
        if (ts.isIdentifier(t)) typeIds.add(t.text);
        ts.forEachChild(t, scanType);
      };
      scanType(n);
      return;
    }
    if (ts.isHeritageClause(n) && n.token === ts.SyntaxKind.ImplementsKeyword) {
      for (const t of n.types) walk(t, true);
      return;
    }
    if (ts.isIdentifier(n)) {
      if (inType) typeIds.add(n.text);
      else valueIds.add(n.text);
      return;
    }
    if (ts.isPropertyAccessExpression(n)) { walk(n.expression, inType); return; }
    if (ts.isPropertyAssignment(n)) {
      if (ts.isComputedPropertyName(n.name)) walk(n.name.expression, false);
      walk(n.initializer, false);
      return;
    }
    if (ts.isShorthandPropertyAssignment(n)) { valueIds.add(n.name.text); return; }
    if (ts.isBindingElement(n)) {
      if (n.propertyName && ts.isComputedPropertyName(n.propertyName)) walk(n.propertyName.expression, false);
      if (n.initializer) walk(n.initializer, false);
      if (ts.isObjectBindingPattern(n.name) || ts.isArrayBindingPattern(n.name)) walk(n.name, false);
      return;
    }
    if (ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isPropertyDeclaration(n)) {
      if (n.name && ts.isComputedPropertyName(n.name)) walk(n.name.expression, false);
      if (n.name && (ts.isObjectBindingPattern(n.name) || ts.isArrayBindingPattern(n.name))) walk(n.name, false);
      if (n.type) walk(n.type, true);
      if (n.initializer) walk(n.initializer, false);
      if (ts.canHaveModifiers(n)) for (const m of ts.getModifiers(n) ?? []) walk(m, false);
      return;
    }
    ts.forEachChild(n, (c) => walk(c, inType));
  };
  ts.forEachChild(sf, (c) => walk(c, false));
  return { valueIds, typeIds };
}

export function isPureTypeSymbol(checker: ts.TypeChecker | undefined, node: ts.Node): boolean {
  if (!checker) return false;
  let sym = checker.getSymbolAtLocation(node);
  if (!sym) return false;
  if (sym.flags & ts.SymbolFlags.Alias) {
    const aliased = checker.getAliasedSymbol(sym);
    if (!aliased || aliased.flags === 0 || (aliased.flags & ts.SymbolFlags.Alias)) return false;
    sym = aliased;
  }
  if (sym.flags === 0) return false;
  return Boolean(sym.flags & (ts.SymbolFlags.Type | ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias)) && !(sym.flags & ts.SymbolFlags.Value);
}
