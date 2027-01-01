/** TypeScript/JavaScript AST hygiene, mutation, inline-import, silent-catch, and resource-lifecycle scanner. */

import ts from "typescript";

import type { HardcodedUserPathFact, InlineImportFact, ImportFact, SilentExceptFact, UnclosedResourceFact, UntypedAnyFact } from "../../../core/ir.ts";
import { isObjectOrReflectMutator, isStateMutMethod, isZodChainExpr, lineOf, MAX_AST_DEPTH, silentBlockLabel, silentExprLabel, stripQuotes, unwrapExprAll } from "./ast-utils.ts";
import { propNameLiteralKey } from "./program.ts";

const HARDCODED_USER_PATH_RE = /(?:file:\/\/\/(?:Users\/(?!(?:foo|bar|user|test|example|demo|Shared)\/)|home\/(?!(?:project|node|app|user|foo|bar|test|example|demo|agent|op|runner|ubuntu)\/)|(?:mnt|root)\/)[^\s"')>]+|\/Users\/(?!(?:foo|bar|user|test|example|demo)\/)[A-Za-z0-9._-]+\/|\/home\/(?!(?:project|node|app|user|foo|bar|test|example|demo|agent|op|runner|ubuntu)\/)[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\(?!(?:foo|bar|user|test|example|demo|runneradmin)\\)[A-Za-z0-9._-]+\\|\/(?:tmp|var\/tmp)\/(?!(?:test|demo|example|foo|bar))[A-Za-z0-9._-]+)/;
const RESOURCE_OPENS = new Map<string, readonly string[]>([
  ["setInterval", ["clearInterval"]],
  ["createReadStream", ["close", "destroy", "pipe", "pipeline"]],
  ["createWriteStream", ["end", "close", "destroy", "pipeline"]],
  ["addEventListener", ["removeEventListener", "AbortController", "signal", "close", "disconnect"]],
  ["$connect", ["$disconnect"]],
]);

export interface HygieneTarget {
  readonly sf: ts.SourceFile;
  readonly checker: ts.TypeChecker | undefined;
  readonly swallowSpans: readonly [number, number][];
  readonly imports: ImportFact[];
  readonly inlineImports: InlineImportFact[];
  readonly silentExcepts: SilentExceptFact[];
  readonly hardcodedUserPaths: HardcodedUserPathFact[];
  readonly untypedAnyUsages: UntypedAnyFact[];
  readonly unclosedResources: UnclosedResourceFact[];
  readonly mutatedNames: Set<string>;
}

function isReturnedOrPassedCleanup(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isReturnStatement(p)) return true;
    if (ts.isFunctionLike(p) || ts.isBlock(p) || ts.isStatement(p)) return false;
  }
  return false;
}

function isUsingManagedResource(node: ts.Node): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isVariableDeclaration(p)) {
      const list = p.parent;
      return Boolean(list && ts.isVariableDeclarationList(list) && (list.flags & ts.NodeFlags.Using) !== 0);
    }
    if (ts.isFunctionLike(p) || ts.isBlock(p) || ts.isStatement(p)) return false;
  }
  return false;
}

function isReturnedResourceVar(node: ts.Node, scopeClosers: ReadonlySet<string>): boolean {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) {
      return scopeClosers.has(`returned:${p.name.text}`);
    }
    if (ts.isFunctionLike(p) || ts.isBlock(p) || ts.isStatement(p)) return false;
  }
  return false;
}

function isConsumedByForAwait(node: ts.Node, scopeClosers: ReadonlySet<string>): boolean {
  let child: ts.Node = node;
  for (let p: ts.Node | undefined = node.parent; p; child = p, p = p.parent) {
    if (ts.isForOfStatement(p) && p.awaitModifier && child === p.expression) return true;
    if (ts.isYieldExpression(p) && p.asteriskToken) return true;
    if (ts.isVariableDeclaration(p) && ts.isIdentifier(p.name) && scopeClosers.has(`for-await:${p.name.text}`)) return true;
    if (ts.isFunctionLike(p) || ts.isBlock(p) || ts.isStatement(p)) return false;
  }
  return false;
}

function hasEventListenerAutoCleanup(node: ts.CallExpression, sf: ts.SourceFile): boolean {
  const arg2 = node.arguments[2] ? unwrapExprAll(node.arguments[2]) : undefined;
  if (!arg2 || !ts.isObjectLiteralExpression(arg2)) return false;
  for (const p of arg2.properties) {
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === "signal") return true;
    if (ts.isPropertyAssignment(p)) {
      const key = stripQuotes(p.name.getText(sf));
      if (key === "once" && unwrapExprAll(p.initializer).kind === ts.SyntaxKind.TrueKeyword) return true;
      if (key === "signal" && unwrapExprAll(p.initializer).kind !== ts.SyntaxKind.UndefinedKeyword) return true;
    }
  }
  return false;
}

function isExemptResourceCall(
  node: ts.CallExpression,
  ce: ts.Expression,
  cname: string,
  scopeClosers: ReadonlySet<string>,
  sf: ts.SourceFile,
): boolean {
  if (isUsingManagedResource(node)) return true;
  if (cname === "addEventListener") {
    if (hasEventListenerAutoCleanup(node, sf)) return true;
    if (ts.isIdentifier(ce) || isReturnedOrPassedCleanup(node) || (node.parent !== undefined && ts.isCallExpression(node.parent))) return true;
  }
  if (cname === "createReadStream" && isConsumedByForAwait(node, scopeClosers)) return true;
  if (isReturnedOrPassedCleanup(node) || isReturnedResourceVar(node, scopeClosers)) return true;
  return false;
}

function hasSwallow(acc: HygieneTarget, sl: number, el: number): boolean {
  return acc.swallowSpans.some(([s, e]) => s <= el && e >= sl);
}

function collectReturnedIds(expr: ts.Expression, out: Set<string>): void {
  const u = unwrapExprAll(expr);
  if (ts.isIdentifier(u)) { out.add(`returned:${u.text}`); return; }
  if (ts.isArrayLiteralExpression(u)) {
    for (const el of u.elements) {
      const ue = unwrapExprAll(el);
      if (ts.isIdentifier(ue)) out.add(`returned:${ue.text}`);
    }
  } else if (ts.isObjectLiteralExpression(u)) {
    for (const prop of u.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) out.add(`returned:${prop.name.text}`);
      else if (ts.isPropertyAssignment(prop)) {
        const up = unwrapExprAll(prop.initializer);
        if (ts.isIdentifier(up)) out.add(`returned:${up.text}`);
      }
    }
  }
}

export function collectCloserNames(root: ts.Node): Set<string> {
  const names = new Set<string>();
  const walk = (n: ts.Node, inNestedFn: boolean, depth: number): void => {
    if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (ts.isCallExpression(n)) {
      const ce = unwrapExprAll(n.expression);
      if (ts.isIdentifier(ce)) names.add(ce.text);
      else if (ts.isPropertyAccessExpression(ce)) names.add(ce.name.text);
      for (const a of n.arguments) {
        const ua = unwrapExprAll(a);
        if (ts.isIdentifier(ua)) names.add(ua.text);
        else if (ts.isPropertyAccessExpression(ua)) names.add(ua.name.text);
      }
    } else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression)) {
      names.add(n.expression.text);
    } else if (ts.isForOfStatement(n) && n.awaitModifier) {
      const ex = unwrapExprAll(n.expression);
      if (ts.isIdentifier(ex)) names.add(`for-await:${ex.text}`);
    } else if (!inNestedFn && ts.isReturnStatement(n) && n.expression) {
      collectReturnedIds(n.expression, names);
    }
    const nextNested = inNestedFn || (n !== root && ts.isFunctionLike(n));
    ts.forEachChild(n, (c) => walk(c, nextNested, depth + 1));
  };
  walk(root, false, 0);
  return names;
}

export function findAcquiredResourcesInCtor(body: ts.Block, clsClosers: ReadonlySet<string>, sf: ts.SourceFile): string[] {
  const ctorClosers = new Set([...clsClosers, ...collectCloserNames(body)]);
  const acquired: string[] = [];
  const walk = (n: ts.Node, depth: number): void => {
    if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (ts.isClassLike(n)) return;
    if (ts.isCallExpression(n)) {
      const ce = unwrapExprAll(n.expression);
      const cname = ts.isIdentifier(ce) ? ce.text : ts.isPropertyAccessExpression(ce) ? ce.name.text : "";
      const closeFns = RESOURCE_OPENS.get(cname);
      if (
        closeFns &&
        !isExemptResourceCall(n, ce, cname, ctorClosers, sf) &&
        !closeFns.some((c) => clsClosers.has(c)) &&
        !acquired.includes(cname)
      ) {
        acquired.push(cname);
      }
    }
    ts.forEachChild(n, (c) => walk(c, depth + 1));
  };
  walk(body, 0);
  return acquired;
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

function rootIdentName(expr: ts.Expression): string | null {
  let cur = unwrapExprAll(expr);
  while (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) cur = unwrapExprAll(cur.expression);
  return ts.isIdentifier(cur) ? cur.text : null;
}

function staticLiteralSpec(arg: ts.Expression | undefined): string | null {
  if (!arg) return null;
  const u = unwrapExprAll(arg);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) return u.text;
  if (ts.isBinaryExpression(u) && u.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = staticLiteralSpec(u.left), r = staticLiteralSpec(u.right);
    return l !== null && r !== null ? l + r : null;
  }
  return null;
}

function extractRequireBindings(node: ts.CallExpression, sf: ts.SourceFile): { readonly asname: string; readonly names: string[]; readonly aliases: string[] } {
  let cur: ts.Node = node;
  let propName: string | null = null;
  if (cur.parent && ts.isAwaitExpression(cur.parent) && cur.parent.expression === cur) cur = cur.parent;
  if (cur.parent && ts.isPropertyAccessExpression(cur.parent) && cur.parent.expression === cur) {
    propName = cur.parent.name.text;
    cur = cur.parent;
  }
  while (cur.parent && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent;
  const parent = cur.parent;
  if (parent && ts.isVariableDeclaration(parent) && parent.initializer === cur) {
    if (ts.isIdentifier(parent.name)) {
      const alias = parent.name.text;
      if (propName) return { asname: "", names: [propName], aliases: [alias] };
      return { asname: alias, names: ["default"], aliases: [alias] };
    }
    if (ts.isObjectBindingPattern(parent.name)) {
      const names: string[] = [];
      const aliases: string[] = [];
      for (const el of parent.name.elements) {
        if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue;
        const orig = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
        names.push(orig);
        aliases.push(el.name.text);
      }
      if (names.length > 0) return { asname: "", names, aliases };
    }
  }
  // CJS object property value (`prop: require('./mod')`, #82)
  if (parent && ts.isPropertyAssignment(parent) && parent.initializer === cur) {
    const alias = stripQuotes(parent.name.getText(sf));
    if (propName) return { asname: "", names: [propName], aliases: [alias || propName] };
    return { asname: alias, names: ["default"], aliases: alias ? [alias] : [] };
  }
  // CJS assignment (`Target.sub = require('./sub')` / `x = require('./x')`, #85)
  if (parent && ts.isBinaryExpression(parent) && parent.right === cur && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    const lhs = unwrapExprAll(parent.left);
    const alias = ts.isIdentifier(lhs) ? lhs.text : ts.isPropertyAccessExpression(lhs) ? lhs.name.text : "";
    if (propName) return { asname: "", names: [propName], aliases: [alias || propName] };
    return { asname: alias, names: ["default"], aliases: alias ? [alias] : [] };
  }
  // CJS HOF augmentation call (`require('./sub')(Target)`, #85)
  if (parent && ts.isCallExpression(parent) && parent.expression === cur && !propName) {
    return { asname: "", names: ["default"], aliases: [] };
  }
  if (propName) return { asname: "", names: [propName], aliases: [propName] };
  return { asname: "", names: [], aliases: [] };
}

function checkCallNode(
  acc: HygieneTarget,
  node: ts.CallExpression,
  curFn: string | null,
  scopeClosers: ReadonlySet<string>,
  localShadows: ReadonlySet<string>,
): void {
  const { sf } = acc;
  const ce = unwrapExprAll(node.expression);
  if (ts.isPropertyAccessExpression(ce) && isStateMutMethod(ce.name.text)) {
    const root = rootIdentName(ce.expression);
    if (root && !localShadows.has(root)) acc.mutatedNames.add(root);
  }
  if (node.arguments[0] && isObjectOrReflectMutator(ce)) {
    const root = rootIdentName(node.arguments[0]);
    if (root && !localShadows.has(root)) acc.mutatedNames.add(root);
  }
  // AMD `define(['dep1', ...], function(d1, ...) {})` / `define('id', ['dep1', ...], fn)` dependencies (#103)
  if (ts.isIdentifier(ce) && ce.text === "define") {
    const depIdx = node.arguments.findIndex((a) => ts.isArrayLiteralExpression(a));
    if (depIdx >= 0 && depIdx <= 1) {
      const depArr = node.arguments[depIdx] as ts.ArrayLiteralExpression;
      const cbArg = node.arguments[depIdx + 1];
      const cbFn = cbArg ? unwrapExprAll(cbArg) : undefined;
      const params = cbFn && (ts.isFunctionExpression(cbFn) || ts.isArrowFunction(cbFn)) ? cbFn.parameters : [];
      const ln = lineOf(sf, node.getStart(sf));
      depArr.elements.forEach((el, idx) => {
        const spec = staticLiteralSpec(el);
        if (!spec) return;
        const p = params[idx];
        const asname = p && ts.isIdentifier(p.name) ? p.name.text : "";
        acc.imports.push({
          module: spec,
          topModule: spec.startsWith(".") ? "" : (spec.split("/")[0] ?? ""),
          asname,
          names: ["default"],
          aliases: asname ? [asname] : [],
          level: 0,
          typeOnly: false,
          line: ln,
        });
      });
    }
  }
  if (ce.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(ce) && ce.text === "require")) {
    const spec = staticLiteralSpec(node.arguments[0]);
    if (spec) {
      const ln = lineOf(sf, node.getStart(sf));
      let inTypeCtx = false;
      for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
        if (ts.isTypeNode(p) || ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p)) { inTypeCtx = true; break; }
        if (ts.isBlock(p) || ts.isFunctionLike(p)) break;
      }
      const { asname, names, aliases } = extractRequireBindings(node, sf);
      acc.imports.push({ module: spec, topModule: spec.startsWith(".") ? "" : (spec.split("/")[0] ?? ""), asname, names, aliases, level: 0, typeOnly: inTypeCtx, line: ln });
      if (curFn && !inTypeCtx) acc.inlineImports.push({ line: ln, function: curFn, module: spec });
    }
  }
  if (ts.isPropertyAccessExpression(ce) && (ce.name.text === "catch" || ce.name.text === "then")) {
    const rejArg = ce.name.text === "catch" ? node.arguments[0] : node.arguments[1];
    if (rejArg && !isZodChainExpr(ce.expression, sf)) {
      let isThenable = true;
      if (acc.checker) {
        const ty = acc.checker.getTypeAtLocation(ce.expression);
        if ((ty.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) === 0) {
          isThenable = (ty.isUnion() ? ty.types : [ty]).some((p) => Boolean(p.getProperty("then")));
        }
      }
      const cb = unwrapExprAll(rejArg);
      if (isThenable && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.body) {
        const lbl = ts.isBlock(cb.body) ? silentBlockLabel(cb.body, sf) : silentExprLabel(cb.body, sf);
        const sl = lineOf(sf, ce.name.getStart(sf));
        if (lbl && !hasSwallow(acc, sl, lineOf(sf, node.getEnd()))) {
          acc.silentExcepts.push({ line: sl, handler: ce.name.text === "then" ? ".then(..., rej)" : ".catch(...)", body: lbl });
        }
      }
    }
  }
  const cname = ts.isIdentifier(ce) ? ce.text : ts.isPropertyAccessExpression(ce) ? ce.name.text : "";
  const closers = RESOURCE_OPENS.get(cname);
  if (closers && curFn !== null && !isExemptResourceCall(node, ce, cname, scopeClosers, sf) && !closers.some((cl) => scopeClosers.has(cl))) {
    acc.unclosedResources.push({ line: lineOf(sf, node.getStart(sf)), function: curFn, resource: cname });
  }
}

export function scanMutationsAndHygiene(acc: HygieneTarget): void {
  const { sf } = acc;
  const walk = (
    node: ts.Node,
    curFn: string | null,
    scopeClosers: ReadonlySet<string>,
    localShadows: ReadonlySet<string>,
    inClass: boolean,
    depth: number,
  ): void => {
    if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const lhs = unwrapExprAll(node.left);
      if (ts.isPropertyAccessExpression(lhs) || ts.isElementAccessExpression(lhs)) {
        const root = rootIdentName(lhs);
        if (root && !localShadows.has(root)) acc.mutatedNames.add(root);
      }
    } else if (ts.isDeleteExpression(node)) {
      const root = rootIdentName(node.expression);
      if (root && !localShadows.has(root)) acc.mutatedNames.add(root);
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) {
      const root = rootIdentName(node.operand);
      if (root && !localShadows.has(root)) acc.mutatedNames.add(root);
    }

    if (ts.isCallExpression(node)) checkCallNode(acc, node, curFn, scopeClosers, localShadows);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      const spec = node.argument.literal.text;
      acc.imports.push({ module: spec, topModule: spec.startsWith(".") ? "" : (spec.split("/")[0] ?? ""), asname: "", names: [], aliases: [], level: 0, typeOnly: true, line: lineOf(sf, node.getStart(sf)) });
    }
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const spec = staticLiteralSpec(node.moduleReference.expression);
      if (spec) {
        acc.imports.push({ module: spec, topModule: spec.startsWith(".") ? "" : (spec.split("/")[0] ?? ""), asname: node.name.text, names: ["*"], aliases: [node.name.text], level: 0, typeOnly: node.isTypeOnly, line: lineOf(sf, node.getStart(sf)) });
      }
    }
    if (ts.isCatchClause(node)) {
      const lbl = silentBlockLabel(node.block, sf);
      const sl = lineOf(sf, node.getStart(sf));
      if (lbl && !hasSwallow(acc, sl, lineOf(sf, node.getEnd()))) acc.silentExcepts.push({ line: sl, handler: "catch", body: lbl });
    }
    if (node.kind === ts.SyntaxKind.AnyKeyword) {
      const p = node.parent;
      const kind = p && ts.isAsExpression(p) ? "as any" : p && ts.isTypeAssertionExpression(p) ? "<any>" : ": any";
      acc.untypedAnyUsages.push({ line: lineOf(sf, node.getStart(sf)), kind });
    }
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const m = HARDCODED_USER_PATH_RE.exec(node.text);
      if (m) {
        const startPos = node.getStart(sf);
        const rawIdx = sf.text.indexOf(m[0], startPos);
        const matchPos = rawIdx !== -1 && rawIdx < node.getEnd() ? rawIdx : startPos + m.index;
        acc.hardcodedUserPaths.push({ line: lineOf(sf, matchPos), sample: m[0].slice(0, 60) });
      }
    }

    let nextFn = curFn;
    let nextClosers = scopeClosers;
    let nextShadows = localShadows;
    let nextInClass = inClass;
    if (ts.isClassLike(node)) {
      nextClosers = collectCloserNames(node);
      nextInClass = true;
    } else if (ts.isFunctionLike(node)) {
      if (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
        nextFn = node.name ? stripQuotes(node.name.getText(sf)) : "<anonymous>";
      } else if (ts.isConstructorDeclaration(node)) {
        nextFn = "constructor";
      } else if (node.parent && ts.isVariableDeclaration(node.parent) && ts.isIdentifier(node.parent.name)) {
        nextFn = node.parent.name.text;
      } else if (node.parent && ts.isPropertyDeclaration(node.parent)) {
        nextFn = propNameLiteralKey(node.parent.name, sf, acc.checker) ?? stripQuotes(node.parent.name.getText(sf));
      } else if (curFn === null) {
        nextFn = "<dynamic>";
      }
      const fnClosers = collectCloserNames(node);
      nextClosers = inClass ? new Set([...scopeClosers, ...fnClosers]) : fnClosers;
      const sh = new Set(localShadows);
      for (const p of node.parameters) collectBindingNames(p.name, sh);
      nextShadows = sh;
    } else if (ts.isBlock(node)) {
      const sh = new Set(localShadows);
      for (const st of node.statements) {
        if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) collectBindingNames(d.name, sh);
        else if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name) sh.add(st.name.text);
      }
      nextShadows = sh;
    } else if ((ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)) && node.initializer && ts.isVariableDeclarationList(node.initializer)) {
      const sh = new Set(localShadows);
      for (const d of node.initializer.declarations) collectBindingNames(d.name, sh);
      nextShadows = sh;
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      const sh = new Set(localShadows);
      collectBindingNames(node.variableDeclaration.name, sh);
      nextShadows = sh;
    }

    const isForIterExpr = (ch: ts.Node): boolean => (ts.isForOfStatement(node) || ts.isForInStatement(node)) && ch === node.expression;
    ts.forEachChild(node, (ch) => walk(ch, nextFn, nextClosers, isForIterExpr(ch) ? localShadows : nextShadows, nextInClass, depth + 1));
  };
  walk(sf, null, new Set(), new Set(), false, 0);
}
