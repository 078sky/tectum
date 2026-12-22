/** Clean TypeScript Compiler API Dataflow extractor: doors, typed cross-file calls, effects, and Single-Writer state R/W. */

import path from "node:path";
import ts from "typescript";

import { isTestFilePath, matchGlob } from "../../../core/glob.ts";
import type { CallEdge, DoorNode, EffectTag, FileInfo, JsonObject, StateAccess, StateNode } from "../../../core/ir.ts";
import { enclosingFunctionName, enclosingNamespacePrefix, formatCheckerType, hasMod, isInsideLoop, isMutableCtorExpr, isObjectOrReflectMutator, isShallowWrapCall, isStateMutMethod, lineOf, MAX_AST_DEPTH, resolveCanonicalSymbol, resolveShorthandOrCanonicalSymbol, stripQuotes, unwrapExprAll } from "./ast-utils.ts";
import { getLiteralAccessKey, propNameLiteralKey, type ProgramContext } from "./program.ts";

const STORE_FACTORY_NAMES = new Set(["createStore", "atom", "deepMap", "persistentAtom", "persistentMap", "signal", "reactive", "writable", "defineStore", "makeAutoObservable"]);
const STATE_LIB_RE = /^(?:zustand(?:\/.*)?|nanostores|@nanostores\/.*|jotai(?:\/.*)?|valtio(?:\/.*)?|pinia|mobx|redux|@reduxjs\/toolkit|solid-js\/store|svelte\/store)$/;
const MUTABLE_OBJ_NAME_RE = /store|cache|state|registry|pool|queue/i;
const CONST_LOOKUP_NAME_RE = /^_?[A-Z][A-Z0-9_]{2,}$/;
const PURE_STORE_GETTER_RE = /^(?:get|is|has|select|find|to|read|peek|subscribe|can|should)(?:[A-Z_]|$)/;
const REMIX_ROUTE_EXPORTS = new Set(["loader", "action"]);
const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "all", "options"]);
const HTTP_CALL_METHODS = new Set(["get", "post", "put", "patch", "delete", "head", "options", "request"]);
const TRPC_METHODS = new Set(["query", "mutation", "subscription"]);
const DB_READ_EXPLICIT = new Set(["findMany", "findFirst", "findUnique", "findOne", "findById"]);
const DB_READ_GENERIC = new Set(["select", "query", "count", "aggregate"]);
const DB_WRITE_EXPLICIT = new Set(["createMany", "updateMany", "upsert", "deleteMany", "insertOne", "insertMany", "updateOne", "deleteOne", "findOneAndUpdate", "findOneAndDelete", "bulkWrite"]);
const DB_WRITE_GENERIC = new Set(["create", "update", "delete", "insert", "save", "execute"]);
const NON_DB_BUILTINS = new Set(["Set", "ReadonlySet", "WeakSet", "Map", "ReadonlyMap", "WeakMap", "Headers", "URLSearchParams", "FormData", "Array", "ReadonlyArray", "Reflect"]);
const NON_DB_RECV_NAMES = new Set(["headers", "searchparams", "urlsearchparams", "formdata"]);
const HTTP_RECV_RE = /^(?:axios|http|https|got|ky)$|(?:http|api|rest|fetch)client$/i;
const DB_WRITE_RECV_RE = /db|database|prisma|knex|sql|sqlite|postgres|mysql|mongo|mongoose|drizzle|typeorm|sequelize|kysely|supabase|repo|repository|table|model|collection|store|dao|entity/i;
const DB_READ_RECV_RE = /db|database|prisma|knex|sql|sqlite|postgres|mysql|mongo|mongoose|drizzle|typeorm|sequelize|kysely|supabase|repo|repository|table|model|collection|dao|entity/i;
const DB_SQL_EXEC_RECV_RE = /db|database|prisma|knex|sql|sqlite|postgres|mysql|mongo|mongoose|drizzle|typeorm|sequelize|kysely|supabase|repo|repository|table|model|collection|pool|conn|connection|tx|trx|pgclient|dbclient|sqlclient/i;
const SQL_WRITE_START_RE = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|MERGE|CREATE|ALTER|DROP|TRUNCATE)\b/i;
const SQL_READ_START_RE = /^\s*(?:SELECT|WITH|EXPLAIN|SHOW|PRAGMA|DESCRIBE)\b/i;
const FS_READ_METHODS = new Set(["readFile", "readFileSync", "readdir", "readdirSync", "stat", "statSync", "createReadStream"]);
const FS_WRITE_METHODS = new Set(["writeFile", "writeFileSync", "appendFile", "appendFileSync", "rm", "rmSync", "unlink", "unlinkSync", "mkdir", "mkdirSync", "createWriteStream"]);
const EXEC_METHODS = new Set(["execSync", "execFile", "execFileSync", "spawn", "spawnSync"]);
const TIMER_FUNCS = new Set(["setTimeout", "setInterval", "setImmediate"]);
const NEXT_ROUTE_EXPORTS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

interface TrackedState extends StateNode {
  readonly declId: ts.Node;
  readonly declSym: ts.Symbol;
  readonly requireWrite: boolean;
  readonly readers: StateAccess[];
  readonly writers: StateAccess[];
  readonly seenAccess: Set<string>;
}

function extractNextAppRoute(rel: string): { readonly kind: "page" | "route"; readonly route: string } | null {
  const m = /(?:^|\/)app\/(?:(.+)\/)?(page|route)\.[tj]sx?$/.exec(rel);
  if (!m) return null;
  return { kind: m[2] as "page" | "route", route: m[1] ? `/${m[1]}` : "/" };
}

function rootRouteReceiver(expr: ts.Expression, sf: ts.SourceFile): string {
  let cur = unwrapExprAll(expr);
  for (let i = 0; i < 8; i++) {
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) && HTTP_METHODS.has(cur.expression.name.text)) {
      cur = unwrapExprAll(cur.expression.expression);
      continue;
    }
    break;
  }
  return cur.getText(sf).toLowerCase();
}

function isPlainHttpOptionsArg(arg: ts.Expression, sf: ts.SourceFile): boolean {
  const u = unwrapExprAll(arg);
  if (!ts.isObjectLiteralExpression(u)) return false;
  return !u.properties.some((p) => {
    if (ts.isMethodDeclaration(p)) return true;
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) {
      return stripQuotes(p.name.getText(sf)) === "handler";
    }
    return false;
  });
}

function detectFileDoors(sf: ts.SourceFile, rel: string, entryGlobs: readonly string[], checker: ts.TypeChecker): DoorNode[] {
  if (isTestFilePath(rel)) return [];
  const doors: DoorNode[] = [];
  const seen = new Set<string>();
  const addDoor = (d: DoorNode): void => {
    if (seen.has(d.id)) return;
    seen.add(d.id);
    doors.push(d);
  };
  const base = path.posix.basename(rel);
  const nextApp = extractNextAppRoute(rel);
  const isNextRoute = nextApp?.kind === "route";
  const isRemixRoute = /(?:^|\/)routes\//.test(rel);
  if (nextApp?.kind === "page") {
    addDoor({ id: `page:${rel}:default`, kind: "page", file: rel, symbol: "default", line: 1, routeOrCommand: nextApp.route });
  }
  if (entryGlobs.some((g) => matchGlob(rel, g))) {
    addDoor({ id: `entrypoint:${rel}:module`, kind: "entrypoint", file: rel, symbol: "<module>", line: 1, routeOrCommand: rel });
  }
  if (sf.text.startsWith("#!")) {
    addDoor({ id: `cli:${rel}:shebang`, kind: "cli", file: rel, symbol: "<cli>", line: 1, routeOrCommand: base });
  }
  for (const st of sf.statements) {
    const sl = lineOf(sf, st.getStart(sf));
    const el = lineOf(sf, st.getEnd());
    if ((isNextRoute || isRemixRoute) && hasMod(st, ts.SyntaxKind.ExportKeyword)) {
      const wantSet = isNextRoute ? NEXT_ROUTE_EXPORTS : REMIX_ROUTE_EXPORTS;
      const routePath = isNextRoute ? nextApp.route : rel.replace(/^(?:.*\/)?routes\//, "/");
      if (ts.isFunctionDeclaration(st) && st.name && wantSet.has(st.name.text)) {
        addDoor({ id: `api:${rel}:${st.name.text}`, kind: "api", file: rel, symbol: st.name.text, line: sl, endLine: el, routeOrCommand: `${st.name.text.toUpperCase()} ${routePath}` });
      } else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && wantSet.has(d.name.text)) {
            addDoor({ id: `api:${rel}:${d.name.text}`, kind: "api", file: rel, symbol: d.name.text, line: sl, endLine: el, routeOrCommand: `${d.name.text.toUpperCase()} ${routePath}` });
          }
        }
      }
    }
  }
  const propOwnerName = (n: ts.Node): string | null => {
    for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
      if (ts.isPropertyAssignment(p)) return propNameLiteralKey(p.name, sf, checker);
      if (ts.isBlock(p) || ts.isFunctionLike(p)) return null;
    }
    return null;
  };
  const walk = (n: ts.Node, depth: number): void => {
    if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const m = n.expression.name.text;
      const recv = n.expression.expression.getText(sf).toLowerCase();
      const routeRecv = HTTP_METHODS.has(m) ? rootRouteReceiver(n.expression.expression, sf) : recv;
      const ln = lineOf(sf, n.getStart(sf));
      const fnArg = [...n.arguments].reverse().find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
      const endLine = fnArg ? lineOf(sf, fnArg.getEnd()) : lineOf(sf, n.getEnd());
      const a0 = n.arguments[0];
      const arg0 = a0 ? (getLiteralAccessKey(unwrapExprAll(a0), checker) ?? (ts.isRegularExpressionLiteral(a0) ? a0.text : null)) : null;
      const hasRouteHandler = n.arguments.length >= 2 && !(n.arguments.length === 2 && isPlainHttpOptionsArg(n.arguments[1]!, sf));
      if (HTTP_METHODS.has(m) && arg0 && hasRouteHandler && /(?:^|\.)(?:app|router|server|fastify|hono|api)$/.test(routeRecv)) {
        addDoor({ id: `api:${rel}:${m}:${arg0}:${ln}`, kind: "api", file: rel, symbol: enclosingFunctionName(n, sf), line: ln, endLine, routeOrCommand: `${m.toUpperCase()} ${arg0}` });
      } else if (TRPC_METHODS.has(m) && /(?:procedure|trpc)/.test(recv)) {
        const sym = propOwnerName(n) ?? enclosingFunctionName(n, sf);
        addDoor({ id: `rpc:${rel}:${sym}:${ln}`, kind: "rpc", file: rel, symbol: sym, line: ln, endLine, routeOrCommand: `trpc.${m}` });
      } else if ((m === "handle" || m === "on") && arg0 && /(?:^|\.)ipcmain$/.test(recv)) {
        addDoor({ id: `rpc:${rel}:ipc:${arg0}:${ln}`, kind: "rpc", file: rel, symbol: enclosingFunctionName(n, sf), line: ln, endLine, routeOrCommand: `ipc:${arg0}` });
      } else if (m === "command" && arg0 && /(?:program|cli|cmd|yargs|commander)/.test(recv)) {
        addDoor({ id: `cli:${rel}:${arg0}:${ln}`, kind: "cli", file: rel, symbol: enclosingFunctionName(n, sf), line: ln, endLine, routeOrCommand: arg0 });
      }
    }
    ts.forEachChild(n, (c) => walk(c, depth + 1));
  };
  walk(sf, 0);
  return doors;
}

function isNonDbBuiltinTypeNode(tn: ts.TypeNode | undefined): boolean {
  if (!tn) return false;
  if (ts.isTypeReferenceNode(tn) && ts.isIdentifier(tn.typeName)) return NON_DB_BUILTINS.has(tn.typeName.text);
  return false;
}

function isNonDbBuiltin(checker: ts.TypeChecker, expr: ts.Expression, leafLower: string): boolean {
  if (NON_DB_RECV_NAMES.has(leafLower)) return true;
  if (ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) && NON_DB_BUILTINS.has(expr.expression.text)) return true;
  const ty = checker.getTypeAtLocation(expr);
  const parts = ty.isUnion() ? ty.types : [ty];
  let sawKnown = false;
  let allNonDb = true;
  for (const p of parts) {
    if ((p.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Null | ts.TypeFlags.Undefined)) !== 0) continue;
    const sym = p.getSymbol() ?? p.aliasSymbol;
    const name = sym?.getName() ?? "";
    if (!NON_DB_BUILTINS.has(name)) { allNonDb = false; break; }
    sawKnown = true;
  }
  if (sawKnown && allNonDb) return true;
  const symNode = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
  const sym = resolveCanonicalSymbol(checker, symNode);
  const decl = sym?.valueDeclaration ?? sym?.declarations?.[0];
  if (decl) {
    if (ts.isVariableDeclaration(decl) || ts.isPropertyDeclaration(decl)) {
      if (isNonDbBuiltinTypeNode(decl.type)) return true;
      if (decl.initializer) {
        const u = unwrapExprAll(decl.initializer);
        if (ts.isNewExpression(u) && ts.isIdentifier(u.expression) && NON_DB_BUILTINS.has(u.expression.text)) return true;
      }
    } else if (ts.isParameter(decl) || ts.isPropertySignature(decl)) {
      if (isNonDbBuiltinTypeNode(decl.type)) return true;
    }
  }
  return false;
}

function detectNodeEffect(n: ts.Node, sf: ts.SourceFile, checker: ts.TypeChecker): EffectTag | null {
  if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "process" && n.name.text === "env") {
    return "env";
  }
  if (!ts.isCallExpression(n)) return null;
  const ce = unwrapExprAll(n.expression);
  if (ts.isIdentifier(ce)) {
    if (ce.text === "fetch") return "http";
    if (TIMER_FUNCS.has(ce.text)) return "timer";
    if (EXEC_METHODS.has(ce.text)) return "exec";
    if (FS_READ_METHODS.has(ce.text)) return "fs_read";
    if (FS_WRITE_METHODS.has(ce.text)) return "fs_write";
    return null;
  }
  if (ts.isPropertyAccessExpression(ce)) {
    const m = ce.name.text;
    const recvExpr = unwrapExprAll(ce.expression);
    const recvLeaf = ts.isIdentifier(recvExpr) ? recvExpr.text : ts.isPropertyAccessExpression(recvExpr) ? recvExpr.name.text : "";
    const recvLeafLower = recvLeaf.toLowerCase();
    if (m === "fetch" && ts.isIdentifier(recvExpr) && (recvExpr.text === "globalThis" || recvExpr.text === "window" || recvExpr.text === "self")) {
      return "http";
    }
    if (FS_READ_METHODS.has(m)) return "fs_read";
    if (FS_WRITE_METHODS.has(m)) return "fs_write";
    if (EXEC_METHODS.has(m)) return "exec";
    if (TIMER_FUNCS.has(m)) return "timer";
    if (HTTP_RECV_RE.test(recvLeafLower)) return HTTP_CALL_METHODS.has(m) ? "http" : null;
    if (isNonDbBuiltin(checker, recvExpr, recvLeafLower)) return null;
    const recvLower = recvExpr.getText(sf).toLowerCase();
    const arg0Str = n.arguments[0] ? getLiteralAccessKey(unwrapExprAll(n.arguments[0]), checker) : null;
    if (m === "execute" || m === "query") {
      if (arg0Str && SQL_WRITE_START_RE.test(arg0Str)) return "db_write";
      if (arg0Str && SQL_READ_START_RE.test(arg0Str)) return "db_read";
      if (DB_SQL_EXEC_RECV_RE.test(recvLower)) return m === "execute" ? "db_write" : "db_read";
      return null;
    }
    if (DB_WRITE_EXPLICIT.has(m)) return "db_write";
    if (DB_READ_EXPLICIT.has(m)) return "db_read";
    if (DB_WRITE_GENERIC.has(m) && DB_WRITE_RECV_RE.test(recvLower)) return "db_write";
    if (DB_READ_GENERIC.has(m) && DB_READ_RECV_RE.test(recvLower)) return "db_read";
  }
  return null;
}

function collectStateFactoryImports(sf: ts.SourceFile): { readonly fns: Set<string>; readonly namespaces: Set<string> } {
  const fns = new Set<string>();
  const namespaces = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!STATE_LIB_RE.test(st.moduleSpecifier.text)) continue;
    const ic = st.importClause;
    if (ic?.name) fns.add(ic.name.text);
    if (ic?.namedBindings) {
      if (ts.isNamespaceImport(ic.namedBindings)) namespaces.add(ic.namedBindings.name.text);
      else for (const el of ic.namedBindings.elements) fns.add(el.name.text);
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
      kind: cls.kind, type: formatCheckerType(checker, checker.getTypeAtLocation(typeNode), 48),
      declId, declSym: sym, requireWrite: cls.requireWrite, readers: [], writers: [], seenAccess: new Set(),
    });
  };
  const registerClassStatics = (cls: ts.ClassLikeDeclaration, cname: string): void => {
    for (const mem of cls.members) {
      if (!ts.isPropertyDeclaration(mem) || !hasMod(mem, ts.SyntaxKind.StaticKeyword)) continue;
      const pname = propNameLiteralKey(mem.name, sf, checker);
      if (!pname) continue;
      const isRo = hasMod(mem, ts.SyntaxKind.ReadonlyKeyword);
      const kind = classifyStateKind(pname, mem.initializer, isRo, stateImports, localFnNames);
      if (!kind) continue;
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
    if (ts.isArrowFunction(u) || ts.isFunctionExpression(u) || ts.isClassExpression(u)) return { file: rel, fn: `${ns}${decl.name.text}` };
  }
  if (ts.isExportAssignment(decl)) {
    const u = unwrapExprAll(decl.expression);
    if (ts.isArrowFunction(u) || ts.isFunctionExpression(u) || ts.isClassExpression(u)) return { file: rel, fn: "default" };
    if (ts.isIdentifier(u)) {
      const innerSym = resolveCanonicalSymbol(checker, u);
      if (innerSym && innerSym !== sym) return resolveTargetDecl(innerSym, absToRel, checker);
    }
  }
  return null;
}

function scanFileCallsAndState(
  sf: ts.SourceFile,
  rel: string,
  isTest: boolean,
  ctx: ProgramContext,
  stateBySym: ReadonlyMap<ts.Symbol, TrackedState>,
  seenCalls: Set<string>,
  callEdges: CallEdge[],
  recordEffect: (file: string, fn: string, tag: EffectTag) => void,
): void {
  const localAliases = new Map<ts.Symbol, TrackedState>();
  const recordHit = (node: ts.Node, st: TrackedState, isAlias: boolean): void => {
    const mode: "read" | "write" = isWriteAccess(node, isAlias) ? "write" : "read";
    const fn = enclosingFunctionName(node, sf);
    const ln = lineOf(sf, node.getStart(sf));
    const ak = `${mode}:${rel}:${fn}:${ln}`;
    if (st.seenAccess.has(ak)) return;
    st.seenAccess.add(ak);
    const acc: StateAccess = { file: rel, fn, line: ln, mode };
    if (mode === "write") { st.writers.push(acc); recordEffect(rel, fn, "state_write"); }
    else st.readers.push(acc);
  };
  const walk = (n: ts.Node, depth: number): void => {
    if (depth > MAX_AST_DEPTH) throw new RangeError("Maximum AST nesting depth exceeded");
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
      const exprU = unwrapExprAll(n.expression);
      const calleeNode = ts.isPropertyAccessExpression(exprU) ? exprU.name : exprU;
      const sym = resolveCanonicalSymbol(ctx.checker, calleeNode);
      const target = sym ? resolveTargetDecl(sym, ctx.absToRel, ctx.checker) : null;
      if (target) {
        const fromFn = enclosingFunctionName(n, sf);
        const ln = lineOf(sf, n.getStart(sf));
        const ckey = `${rel}:${fromFn}->${target.file}:${target.fn}:${ln}`;
        if (!seenCalls.has(ckey)) {
          seenCalls.add(ckey);
          const argTypes = (n.arguments ?? []).slice(0, 4).map((a) => formatCheckerType(ctx.checker, ctx.checker.getTypeAtLocation(a), 48));
          const retTy = formatCheckerType(ctx.checker, ctx.checker.getTypeAtLocation(n), 64);
          const isAsync = Boolean(n.parent && ts.isAwaitExpression(n.parent)) || retTy.startsWith("Promise<");
          callEdges.push({ fromFile: rel, fromFn, toFile: target.file, toFn: target.fn, line: ln, inLoop: isInsideLoop(n), isAsync, argTypes, returnType: retTy, effects: [] });
        }
      }
    }
    if (!isTest && ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && stateBySym.size > 0) {
      const rhsU = unwrapExprAll(n.initializer);
      const rhsNode = ts.isPropertyAccessExpression(rhsU) ? rhsU.name : rhsU;
      const rhsSym = resolveCanonicalSymbol(ctx.checker, rhsNode);
      const targetState = rhsSym ? (stateBySym.get(rhsSym) ?? localAliases.get(rhsSym)) : undefined;
      const lhsSym = resolveCanonicalSymbol(ctx.checker, n.name);
      if (lhsSym && targetState && !stateBySym.has(lhsSym)) localAliases.set(lhsSym, targetState);
    }
    if (!isTest && ts.isIdentifier(n) && stateBySym.size > 0) {
      const isDeclPos = Boolean(n.parent && (ts.isImportSpecifier(n.parent) || ts.isImportClause(n.parent) || ts.isExportSpecifier(n.parent) || (ts.isVariableDeclaration(n.parent) && n.parent.name === n)));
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

export function extractProgramDataflow(
  ctx: ProgramContext,
  files: Record<string, FileInfo>,
  contract: JsonObject,
): { readonly doors: DoorNode[]; readonly callEdges: CallEdge[]; readonly states: StateNode[] } {
  const entryGlobs = Array.isArray(contract.entry_doors) ? contract.entry_doors.filter((g): g is string => typeof g === "string") : [];
  const doors: DoorNode[] = [];
  const callEdges: CallEdge[] = [];
  const stateBySym = new Map<ts.Symbol, TrackedState>();
  const fnEffects = new Map<string, Set<EffectTag>>();
  const recordEffect = (file: string, fn: string, tag: EffectTag): void => {
    const k = `${file}\0${fn}`;
    (fnEffects.get(k) ?? fnEffects.set(k, new Set()).get(k)!).add(tag);
  };

  for (const [rel, abs] of ctx.relToAbs) {
    if (files[rel]?.parseError) continue;
    const sf = ctx.program.getSourceFile(abs);
    if (!sf) continue;
    try {
      const fDoors = detectFileDoors(sf, rel, entryGlobs, ctx.checker);
      doors.push(...fDoors);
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

  const seenCalls = new Set<string>();
  for (const [rel, abs] of ctx.relToAbs) {
    if (files[rel]?.parseError) continue;
    const sf = ctx.program.getSourceFile(abs);
    if (!sf) continue;
    try {
      scanFileCallsAndState(sf, rel, isTestFilePath(rel), ctx, stateBySym, seenCalls, callEdges, recordEffect);
    } catch (err) {
      if (err instanceof RangeError && files[rel]) {
        files[rel] = { ...files[rel]!, parseError: `ParseError: ${err.message} (fail-closed)` };
        continue;
      }
      throw err;
    }
  }

  const finalCallEdges = callEdges
    .filter((c) => !files[c.fromFile]?.parseError && !files[c.toFile]?.parseError)
    .map((c) => {
      const merged = new Set<EffectTag>(fnEffects.get(`${c.toFile}\0${c.toFn}`) ?? []);
      const ctorEffs = fnEffects.get(`${c.toFile}\0${c.toFn}.constructor`);
      if (ctorEffs) for (const e of ctorEffs) merged.add(e);
      const tEffs = [...merged].sort();
      return tEffs.length > 0 ? { ...c, effects: tEffs } : c;
    });
  for (const [rel, info] of Object.entries(files)) {
    if (info.parseError) continue;
    let changed = false;
    const updatedFns = info.functions.map((fn) => {
      const fnKey = fn.owner ? `${fn.owner}.${fn.name}` : fn.name;
      const effs = [...(fnEffects.get(`${rel}\0${fnKey}`) ?? [])].sort();
      if (effs.length === 0) return fn;
      changed = true;
      return { ...fn, effects: effs };
    });
    if (changed) files[rel] = { ...info, functions: updatedFns };
  }
  const states: StateNode[] = [...new Set(stateBySym.values())]
    .filter((s) => !(s.requireWrite && s.writers.length === 0))
    .filter((s) => !(s.kind === "singleton" && s.writers.length === 0 && CONST_LOOKUP_NAME_RE.test(s.name)))
    .map((s) => ({ id: s.id, name: s.name, file: s.file, line: s.line, kind: s.kind, type: s.type, readers: s.readers, writers: s.writers }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { doors, callEdges: finalCallEdges, states };
}
