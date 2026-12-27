/** Entry-door and side-effect tag detection for TypeScript/JavaScript ASTs. */

import path from "node:path";
import ts from "typescript";

import { isTestFilePath, matchGlob } from "../../../core/glob.ts";
import type { DoorNode, EffectTag } from "../../../core/ir.ts";
import { enclosingFunctionName, hasMod, lineOf, MAX_AST_DEPTH, resolveCanonicalSymbol, stripQuotes, unwrapExprAll } from "./ast-utils.ts";
import { getLiteralAccessKey, propNameLiteralKey } from "./program.ts";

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

export function detectFileDoors(sf: ts.SourceFile, rel: string, entryGlobs: readonly string[], checker: ts.TypeChecker): DoorNode[] {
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
      if (HTTP_METHODS.has(m) && arg0 && hasRouteHandler && /(?:^|\.)(?:app|router|server|fastify|hono)$/.test(routeRecv)) {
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

export function detectNodeEffect(n: ts.Node, sf: ts.SourceFile, checker: ts.TypeChecker): EffectTag | null {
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
    const isSqlExec = m === "execute" || m === "query";
    const isDbExplicitWrite = DB_WRITE_EXPLICIT.has(m);
    const isDbExplicitRead = DB_READ_EXPLICIT.has(m);
    const isDbGenericWrite = DB_WRITE_GENERIC.has(m);
    const isDbGenericRead = DB_READ_GENERIC.has(m);
    if (!isSqlExec && !isDbExplicitWrite && !isDbExplicitRead && !isDbGenericWrite && !isDbGenericRead) {
      return null;
    }
    if (isNonDbBuiltin(checker, recvExpr, recvLeafLower)) return null;
    const recvLower = recvExpr.getText(sf).toLowerCase();
    if (isSqlExec) {
      const arg0Str = n.arguments[0] ? getLiteralAccessKey(unwrapExprAll(n.arguments[0]), checker) : null;
      if (arg0Str && SQL_WRITE_START_RE.test(arg0Str)) return "db_write";
      if (arg0Str && SQL_READ_START_RE.test(arg0Str)) return "db_read";
      if (DB_SQL_EXEC_RECV_RE.test(recvLower)) return m === "execute" ? "db_write" : "db_read";
      return null;
    }
    if (isDbExplicitWrite) return "db_write";
    if (isDbExplicitRead) return "db_read";
    if (isDbGenericWrite && DB_WRITE_RECV_RE.test(recvLower)) return "db_write";
    if (isDbGenericRead && DB_READ_RECV_RE.test(recvLower)) return "db_read";
  }
  return null;
}
