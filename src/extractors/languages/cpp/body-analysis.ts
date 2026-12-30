/** Function/method body analysis for C++20, Objective-C++, and Metal: calls, effects, shader dispatch, hygiene, and state R/W. */

import type {
  EffectTag,
  HardcodedUserPathFact,
  InlineImportFact,
  SilentExceptFact,
  UnclosedResourceFact,
} from "../../../core/ir.ts";
import type { RawStateRef } from "../../protocol.ts";
import {
  computeCppShingles,
  CPP_PERSONAL_PATH_RE,
  detectSilentCatchAt,
  findMatchingAngle,
  findMatchingDelim,
  findMatchingParen,
  type LocalStaticVar,
  recordControlNesting,
  scanLocalMutableStatics,
  scanResourceTracker,
} from "./body-hygiene.ts";
import { CPP_CONTROL_KEYWORDS, CPP_PRIMITIVE_TYPES, CPP_STORAGE_AND_QUALIFIERS } from "./dialect.ts";
import { type CppToken, decodeCppStringLiteral } from "./lexer.ts";

export interface CppRawCall {
  readonly fromFn: string;
  readonly callee: string;
  readonly leaf: string;
  readonly receiver: string;
  readonly line: number;
  readonly inLoop: boolean;
  readonly isAsync: boolean;
  readonly effects: readonly EffectTag[];
  readonly stringArgs?: readonly string[];
  readonly argParamMap?: readonly [number, number][];
}

export interface CppRawShaderRef {
  readonly fromFn: string;
  readonly shaderFn: string;
  readonly line: number;
  readonly inLoop: boolean;
}

export interface CppDirectShaderLoader {
  readonly fn: string;
  readonly paramIdx: number;
}

export interface CppDynamicShaderCall {
  readonly fromFn: string;
  readonly line: number;
  readonly inLoop: boolean;
}

export interface BodyAnalysisResult {
  readonly bodyLoc: number;
  readonly bodyStmts: number;
  readonly maxNesting: number;
  readonly isAsync: boolean;
  readonly tokenShingles: readonly string[];
  readonly calls: readonly string[];
  readonly rawCalls: readonly CppRawCall[];
  readonly effects: readonly EffectTag[];
  readonly shaderRefs: readonly CppRawShaderRef[];
  readonly directShaderLoaders: readonly CppDirectShaderLoader[];
  readonly dynamicShaderCalls: readonly CppDynamicShaderCall[];
  readonly stateRefs: readonly RawStateRef[];
  readonly silentExcepts: readonly SilentExceptFact[];
  readonly inlineImports: readonly InlineImportFact[];
  readonly hardcodedUserPaths: readonly HardcodedUserPathFact[];
  readonly unclosedResources: readonly UnclosedResourceFact[];
  readonly closerNames: ReadonlySet<string>;
  readonly acquiredResources: readonly string[];
  readonly localStatics: readonly LocalStaticVar[];
  readonly fnName: string;
}

const ASYNC_TOKENS = new Set(["co_await", "co_yield", "co_return", "dispatch_async", "addCompletedHandler", "completionHandler"]);
const CALL_SKIP_KW = new Set([
  ...CPP_CONTROL_KEYWORDS,
  "defined",
  "typeof",
  "__typeof__",
  "__attribute__",
  "__declspec",
  "alignas",
  "static_cast",
  "dynamic_cast",
  "reinterpret_cast",
  "const_cast",
  "bit_cast",
  "API_AVAILABLE",
  "NS_ENUM",
  "NS_OPTIONS",
]);

const STATE_MUT_METHODS = new Set([
  "push_back",
  "emplace_back",
  "emplace",
  "emplace_front",
  "push_front",
  "push",
  "pop",
  "pop_back",
  "pop_front",
  "insert",
  "insert_or_assign",
  "try_emplace",
  "erase",
  "clear",
  "reset",
  "assign",
  "resize",
  "reserve",
  "swap",
  "store",
  "exchange",
  "fetch_add",
  "fetch_sub",
  "fetch_or",
  "fetch_and",
  "set",
  "put",
  "add",
  "remove",
  "update",
  "write",
  "append",
  "setObject",
  "addObject",
  "removeObject",
  "removeAllObjects",
  "setValue",
]);

const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<="]);
const NON_STATE_IDENTS = new Set([
  ...CPP_CONTROL_KEYWORDS,
  ...CPP_PRIMITIVE_TYPES,
  ...CPP_STORAGE_AND_QUALIFIERS,
  "true",
  "false",
  "nullptr",
  "NULL",
  "nil",
  "YES",
  "NO",
  "this",
  "self",
  "super",
  "std",
  "metal",
  "simd",
  "MTL",
  "NS",
]);

const FS_READ_FUNCS = new Set(["ifstream", "fread", "pread", "preadv", "directory_iterator", "recursive_directory_iterator", "dataWithContentsOfFile", "stringWithContentsOfFile", "contentsAtPath"]);
const FS_WRITE_FUNCS = new Set(["ofstream", "fwrite", "pwrite", "pwritev", "fsync", "fdatasync", "unlink", "create_directory", "create_directories", "remove_all", "copy_file", "writeToFile", "createFileAtPath"]);
const FS_QUAL_WRITE_FUNCS = new Set(["remove", "rename", "resize_file"]);
const POSIX_OPEN_WRITE_FLAGS = new Set(["O_WRONLY", "O_RDWR", "O_CREAT", "O_TRUNC", "O_APPEND"]);
const POSIX_OPEN_READ_FLAGS = new Set(["O_RDONLY"]);
const EXEC_FUNCS = new Set(["system", "popen", "execv", "execve", "execvp", "execl", "execlp", "posix_spawn", "fork"]);
const HTTP_FUNCS = new Set(["curl_easy_perform", "curl_multi_perform", "dataTaskWithURL", "dataTaskWithRequest", "downloadTaskWithURL"]);
const ENV_FUNCS = new Set(["getenv", "setenv", "unsetenv", "putenv"]);
const TIMER_FUNCS = new Set(["sleep_for", "sleep_until", "usleep", "nanosleep", "dispatch_after", "scheduledTimerWithTimeInterval"]);
const SQL_FUNCS = new Set(["sqlite3_exec", "sqlite3_prepare_v2", "sqlite3_prepare_v3"]);

function detectMmapEffect(argStart: number, argEnd: number, tokens: readonly CppToken[]): EffectTag | null {
  let hasShared = false;
  let hasWrite = false;
  let commaCount = 0;
  let pD = 0;
  const fdToks: string[] = [];
  for (let i = argStart; i <= argEnd; i++) {
    const tx = tokens[i]!.text;
    if (tx === "MAP_ANON" || tx === "MAP_ANONYMOUS") return null;
    if (tx === "MAP_SHARED") hasShared = true;
    else if (tx === "PROT_WRITE") hasWrite = true;
    if (tx === "(") pD += 1;
    else if (tx === ")") pD = Math.max(0, pD - 1);
    else if (tx === "," && pD === 0) { commaCount += 1; continue; }
    if (commaCount === 4) fdToks.push(tx);
  }
  if (fdToks.join("") === "-1") return null;
  return hasShared && hasWrite ? "fs_write" : "fs_read";
}

function detectCallEffect(leaf: string, callee: string, argStart: number, argEnd: number, tokens: readonly CppToken[], isGlobalScope = false): EffectTag | null {
  if (leaf === "fopen") {
    for (let i = argStart; i <= argEnd; i++) {
      if (tokens[i]!.kind === "string") {
        const mode = decodeCppStringLiteral(tokens[i]!.text);
        if (/[wa+]/.test(mode)) return "fs_write";
        if (mode.includes("r")) return "fs_read";
      }
    }
    return "fs_read";
  }
  if (leaf === "open") {
    let sawRead = false;
    let topCommas = 0;
    let pD = 0;
    for (let i = argStart; i <= argEnd; i++) {
      const tx = tokens[i]!.text;
      if (POSIX_OPEN_WRITE_FLAGS.has(tx)) return "fs_write";
      if (POSIX_OPEN_READ_FLAGS.has(tx)) sawRead = true;
      if (tx === "(") pD += 1;
      else if (tx === ")") pD = Math.max(0, pD - 1);
      else if (tx === "," && pD === 0) topCommas += 1;
    }
    if (sawRead) return "fs_read";
    if (isGlobalScope) return topCommas >= 2 ? "fs_write" : "fs_read";
  }
  if (leaf === "mmap") return detectMmapEffect(argStart, argEnd, tokens);
  if (SQL_FUNCS.has(leaf)) {
    for (let i = argStart; i <= argEnd; i++) {
      if (tokens[i]!.kind === "string") {
        const sql = decodeCppStringLiteral(tokens[i]!.text);
        if (/^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(sql)) return "db_write";
        if (/^\s*(?:SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(sql)) return "db_read";
      }
    }
    return "db_read";
  }
  if (FS_WRITE_FUNCS.has(leaf)) return "fs_write";
  if (FS_QUAL_WRITE_FUNCS.has(leaf) && (isGlobalScope || callee.startsWith("filesystem::") || callee.startsWith("fs::"))) return "fs_write";
  if (FS_READ_FUNCS.has(leaf)) return "fs_read";
  if (EXEC_FUNCS.has(leaf)) return "exec";
  if (HTTP_FUNCS.has(leaf)) return "http";
  if (ENV_FUNCS.has(leaf)) return "env";
  if (TIMER_FUNCS.has(leaf)) return "timer";
  if (callee.includes("NSURLSession") || callee.includes("httplib::")) return "http";
  if (callee.includes("NSFileManager")) return /create|remove|write|move|copy/i.test(leaf) ? "fs_write" : "fs_read";
  return null;
}

const SHADER_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{2,}$/;

function extractStringFromExpr(
  tokens: readonly CppToken[],
  start: number,
  end: number,
  constStrings: ReadonlyMap<string, string>,
): string | null {
  for (let i = start; i <= end; i++) {
    const t = tokens[i]!;
    if (t.kind === "string") {
      const val = decodeCppStringLiteral(t.text).trim();
      if (val && /^[A-Za-z_][A-Za-z0-9_]*$/.test(val)) return val;
    } else if (t.kind === "ident" && constStrings.has(t.text)) {
      const val = constStrings.get(t.text)!;
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(val)) return val;
    }
  }
  return null;
}

function findForwardedParamIdx(
  tokens: readonly CppToken[],
  start: number,
  end: number,
  paramIndexByName: ReadonlyMap<string, number>,
): number {
  for (let i = start; i <= end; i++) {
    const t = tokens[i]!;
    if (t.kind !== "ident") continue;
    const pIdx = paramIndexByName.get(t.text);
    if (pIdx === undefined) continue;
    const prev = i > start ? tokens[i - 1] : undefined;
    if (!prev || (prev.text !== "." && prev.text !== "->" && prev.text !== "::")) return pIdx;
  }
  return -1;
}

function extractCallArgHints(
  tokens: readonly CppToken[],
  start: number,
  end: number,
  constStrings: ReadonlyMap<string, string>,
  paramIndexByName: ReadonlyMap<string, number>,
  splitByComma: boolean,
): { readonly stringArgs: string[]; readonly argParamMap: [number, number][] } {
  const seen = new Set<string>();
  const stringArgs: string[] = [];
  const argParamMap: [number, number][] = [];
  const spans: [number, number][] = [];
  if (!splitByComma) {
    spans.push([start, end]);
  } else {
    let segStart = start;
    let pD = 0;
    let bD = 0;
    let brD = 0;
    for (let i = start; i <= end; i++) {
      const tx = tokens[i]!.text;
      if (tx === "(") pD += 1;
      else if (tx === ")") pD = Math.max(0, pD - 1);
      else if (tx === "[") bD += 1;
      else if (tx === "]") bD = Math.max(0, bD - 1);
      else if (tx === "{") brD += 1;
      else if (tx === "}") brD = Math.max(0, brD - 1);
      else if (tx === "," && pD === 0 && bD === 0 && brD === 0) {
        if (segStart <= i - 1) spans.push([segStart, i - 1]);
        segStart = i + 1;
      }
    }
    if (segStart <= end) spans.push([segStart, end]);
  }
  for (let argIdx = 0; argIdx < spans.length; argIdx++) {
    const [s, e] = spans[argIdx]!;
    for (let i = s; i <= e; i++) {
      const t = tokens[i]!;
      if (t.kind === "string") {
        const val = decodeCppStringLiteral(t.text).trim();
        if (SHADER_IDENT_RE.test(val) && !seen.has(val)) { seen.add(val); stringArgs.push(val); }
      } else if (t.kind === "ident") {
        const cs = constStrings.get(t.text);
        if (cs && SHADER_IDENT_RE.test(cs) && !seen.has(cs)) { seen.add(cs); stringArgs.push(cs); }
      }
    }
    const pIdx = findForwardedParamIdx(tokens, s, e, paramIndexByName);
    if (pIdx !== -1) argParamMap.push([argIdx, pIdx]);
  }
  return { stringArgs, argParamMap };
}

function isObjcMessageOpen(tokens: readonly CppToken[], idx: number, endIdx: number): number {
  const t = tokens[idx]!;
  if (t.kind !== "punct" || t.text !== "[") return -1;
  const prev = idx > 0 ? tokens[idx - 1] : undefined;
  const next = idx + 1 <= endIdx ? tokens[idx + 1] : undefined;
  if (!next || next.text === "]") return -1;
  if (prev && (prev.kind === "ident" || prev.kind === "number" || prev.kind === "string" || prev.text === ")" || prev.text === "]" || prev.text === "@")) {
    return -1;
  }
  const closeIdx = findMatchingDelim(tokens, idx, "[", "]", endIdx);
  if (closeIdx === -1 || closeIdx <= idx + 2) return -1;
  // Distinguish C++ `[[attr]]` from Objective-C nested message `[[recv msg] outerSel:]`
  if (next.text === "[") {
    const innerClose = findMatchingDelim(tokens, idx + 1, "[", "]", closeIdx - 1);
    if (innerClose === -1 || innerClose + 1 === closeIdx) return -1;
  }
  if (prev?.text === "[" && closeIdx + 1 <= endIdx && tokens[closeIdx + 1]!.text === "]") {
    return -1;
  }
  const after = closeIdx + 1 <= endIdx ? tokens[closeIdx + 1] : undefined;
  if (after && (after.text === "(" || after.text === "{" || after.text === "<" || after.text === "mutable" || after.text === "constexpr" || after.text === "->")) {
    return -1;
  }
  if (next.kind !== "ident" && next.text !== "[") return -1;
  return closeIdx;
}

function parseObjcMessageSend(
  tokens: readonly CppToken[],
  openIdx: number,
  closeIdx: number,
): { readonly receiver: string; readonly firstSel: string; readonly fullSel: string; readonly firstArgStart: number; readonly firstArgEnd: number } | null {
  let i = openIdx + 1;
  let receiver = "";
  if (tokens[i]!.text === "[") {
    const nestedClose = findMatchingDelim(tokens, i, "[", "]", closeIdx - 1);
    if (nestedClose === -1) return null;
    receiver = "<expr>";
    i = nestedClose + 1;
  } else if (tokens[i]!.kind === "ident") {
    receiver = tokens[i]!.text;
    i += 1;
    while (i < closeIdx && (tokens[i]!.text === "." || tokens[i]!.text === "->" || tokens[i]!.text === "::") && tokens[i + 1]?.kind === "ident") {
      receiver += `${tokens[i]!.text}${tokens[i + 1]!.text}`;
      i += 2;
    }
  } else {
    return null;
  }
  if (i >= closeIdx || tokens[i]!.kind !== "ident") return null;
  if (i === closeIdx - 1) {
    const sel = tokens[i]!.text;
    return { receiver, firstSel: sel, fullSel: sel, firstArgStart: closeIdx, firstArgEnd: closeIdx - 1 };
  }
  if (tokens[i + 1]?.text !== ":") return null;
  const parts: string[] = [];
  let firstArgStart = -1;
  let firstArgEnd = -1;
  let pDepth = 0;
  let bDepth = 0;
  let brDepth = 0;
  for (let j = i; j < closeIdx; j++) {
    const tk = tokens[j]!;
    if (tk.kind === "punct") {
      if (tk.text === "(") pDepth += 1;
      else if (tk.text === ")") pDepth = Math.max(0, pDepth - 1);
      else if (tk.text === "[") bDepth += 1;
      else if (tk.text === "]") bDepth = Math.max(0, bDepth - 1);
      else if (tk.text === "{") brDepth += 1;
      else if (tk.text === "}") brDepth = Math.max(0, brDepth - 1);
    }
    if (pDepth === 0 && bDepth === 0 && brDepth === 0 && tk.kind === "ident" && j + 1 < closeIdx && tokens[j + 1]!.text === ":") {
      if (parts.length === 1 && firstArgEnd === -1) firstArgEnd = j - 1;
      parts.push(tk.text);
      if (parts.length === 1) firstArgStart = j + 2;
    }
  }
  if (parts.length === 0) return null;
  if (firstArgEnd === -1) firstArgEnd = closeIdx - 1;
  return { receiver, firstSel: parts[0]!, fullSel: `${parts.join(":")}:`, firstArgStart, firstArgEnd };
}

function collectLocalVarNames(tokens: readonly CppToken[], bodyStart: number, bodyEnd: number, paramNames: readonly string[]): Set<string> {
  const locals = new Set<string>(paramNames);
  for (let i = bodyStart + 1; i < bodyEnd; i++) {
    const t = tokens[i]!;
    if (t.kind !== "ident") continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    // Simple local declaration heuristic: `(auto|const|Type|*|&|>) name (=|;|{|()` at statement start
    const looksTypedBefore =
      prev !== undefined &&
      (prev.text === "*" || prev.text === "&" || prev.text === ">" || (prev.kind === "ident" && !CPP_CONTROL_KEYWORDS.has(prev.text) && prev.text !== "return"));
    if (looksTypedBefore && next && (next.text === "=" || next.text === ";" || next.text === "{") && !NON_STATE_IDENTS.has(t.text)) {
      locals.add(t.text);
    }
  }
  return locals;
}

interface BodyScanCtx {
  readonly tokens: readonly CppToken[];
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly fnName: string;
  readonly fileConstStrings: ReadonlyMap<string, string>;
  readonly paramIndexByName: ReadonlyMap<string, number>;
  readonly localVars: ReadonlySet<string>;
  readonly callsSet: Set<string>;
  readonly rawCalls: CppRawCall[];
  readonly effectsSet: Set<EffectTag>;
  readonly shaderRefs: CppRawShaderRef[];
  readonly directShaderLoaders: CppDirectShaderLoader[];
  readonly dynamicShaderCalls: CppDynamicShaderCall[];
  readonly closerNames: Set<string>;
  readonly pushStateRef: (name: string, line: number, mode: "read" | "write") => void;
}

function handleObjcMessageToken(ctx: BodyScanCtx, i: number, inLoop: boolean): void {
  const { tokens, bodyEnd, fnName, fileConstStrings, paramIndexByName, localVars } = ctx;
  const closeBracket = isObjcMessageOpen(tokens, i, bodyEnd);
  if (closeBracket === -1) return;
  const msg = parseObjcMessageSend(tokens, i, closeBracket);
  if (!msg) return;
  const t = tokens[i]!;
  ctx.callsSet.add(msg.fullSel);
  ctx.closerNames.add(msg.firstSel);
  const eff = detectCallEffect(msg.firstSel, `${msg.receiver}.${msg.firstSel}`, msg.firstArgStart, msg.firstArgEnd, tokens);
  if (eff) ctx.effectsSet.add(eff);
  const hints = msg.firstArgStart <= closeBracket - 1
    ? extractCallArgHints(tokens, msg.firstArgStart, closeBracket - 1, fileConstStrings, paramIndexByName, false)
    : { stringArgs: [], argParamMap: [] };
  ctx.rawCalls.push({
    fromFn: fnName,
    callee: `${msg.receiver}.${msg.fullSel}`,
    leaf: msg.firstSel,
    receiver: msg.receiver,
    line: t.line,
    inLoop,
    isAsync: msg.firstSel === "dispatch_async",
    effects: eff ? [eff] : [],
    ...(hints.stringArgs.length > 0 ? { stringArgs: hints.stringArgs } : {}),
    ...(hints.argParamMap.length > 0 ? { argParamMap: hints.argParamMap } : {}),
  });
  if (msg.firstSel === "newFunctionWithName" && msg.firstArgStart <= msg.firstArgEnd) {
    const sh = extractStringFromExpr(tokens, msg.firstArgStart, msg.firstArgEnd, fileConstStrings);
    if (sh) ctx.shaderRefs.push({ fromFn: fnName, shaderFn: sh, line: t.line, inLoop });
    else {
      const pIdx = findForwardedParamIdx(tokens, msg.firstArgStart, msg.firstArgEnd, paramIndexByName);
      if (pIdx !== -1) ctx.directShaderLoaders.push({ fn: fnName, paramIdx: pIdx });
      else ctx.dynamicShaderCalls.push({ fromFn: fnName, line: t.line, inLoop });
    }
  }
  if (!localVars.has(msg.receiver) && !NON_STATE_IDENTS.has(msg.receiver) && msg.receiver !== "<expr>") {
    const isWrite = STATE_MUT_METHODS.has(msg.firstSel) || /^set[A-Z]/.test(msg.firstSel);
    ctx.pushStateRef(msg.receiver, t.line, isWrite ? "write" : "read");
  }
  if (/^(?:shared|default|current)(?:Instance|Manager|Engine|Renderer|Device)?$/i.test(msg.firstSel) && msg.receiver !== "<expr>") {
    const after = closeBracket + 1 < bodyEnd ? tokens[closeBracket + 1] : undefined;
    const after2 = closeBracket + 2 < bodyEnd ? tokens[closeBracket + 2] : undefined;
    const after3 = closeBracket + 3 < bodyEnd ? tokens[closeBracket + 3] : undefined;
    const isWrite = after?.text === "." && after2?.kind === "ident" && after3 !== undefined && ASSIGN_OPS.has(after3.text);
    ctx.pushStateRef(`${msg.receiver}.${msg.firstSel}`, t.line, isWrite ? "write" : "read");
  }
}

function handleCppIdentToken(ctx: BodyScanCtx, i: number, inLoop: boolean): void {
  const { tokens, bodyStart, bodyEnd, fnName, fileConstStrings, paramIndexByName, localVars } = ctx;
  const t = tokens[i]!;
  let openP = -1;
  if (i + 1 < bodyEnd && tokens[i + 1]!.text === "(") openP = i + 1;
  else if (i + 1 < bodyEnd && tokens[i + 1]!.text === "<") {
    const closeA = findMatchingAngle(tokens, i + 1, bodyEnd);
    if (closeA !== -1 && closeA + 1 < bodyEnd && tokens[closeA + 1]!.text === "(") openP = closeA + 1;
  }
  if (openP !== -1) {
    const closeP = findMatchingParen(tokens, openP, bodyEnd);
    if (closeP !== -1) {
      let callee = t.text;
      let receiver = "";
      let isGlobalScope = false;
      if (i >= bodyStart + 2 && (tokens[i - 1]!.text === "::" || tokens[i - 1]!.text === "." || tokens[i - 1]!.text === "->")) {
        const prevTok = tokens[i - 2]!;
        if (prevTok.kind === "ident" && !CPP_CONTROL_KEYWORDS.has(prevTok.text) && !CPP_STORAGE_AND_QUALIFIERS.has(prevTok.text)) {
          receiver = prevTok.text;
          callee = `${prevTok.text}${tokens[i - 1]!.text}${t.text}`;
        } else if (tokens[i - 1]!.text === "::") {
          isGlobalScope = true;
        }
      }
      ctx.callsSet.add(callee);
      ctx.closerNames.add(t.text);
      const eff = detectCallEffect(t.text, callee, openP + 1, closeP - 1, tokens, isGlobalScope);
      if (eff) ctx.effectsSet.add(eff);
      const hints = openP + 1 <= closeP - 1
        ? extractCallArgHints(tokens, openP + 1, closeP - 1, fileConstStrings, paramIndexByName, true)
        : { stringArgs: [], argParamMap: [] };
      ctx.rawCalls.push({
        fromFn: fnName,
        callee,
        leaf: t.text,
        receiver,
        line: t.line,
        inLoop,
        isAsync: t.text === "dispatch_async",
        effects: eff ? [eff] : [],
        ...(hints.stringArgs.length > 0 ? { stringArgs: hints.stringArgs } : {}),
        ...(hints.argParamMap.length > 0 ? { argParamMap: hints.argParamMap } : {}),
      });
      if (t.text === "newFunction" || t.text === "newFunctionWithName") {
        const sh = extractStringFromExpr(tokens, openP + 1, closeP - 1, fileConstStrings);
        if (sh) ctx.shaderRefs.push({ fromFn: fnName, shaderFn: sh, line: t.line, inLoop });
        else {
          const pIdx = hints.argParamMap.find(([argI]) => argI === 0)?.[1] ?? -1;
          if (pIdx !== -1) ctx.directShaderLoaders.push({ fn: fnName, paramIdx: pIdx });
          else ctx.dynamicShaderCalls.push({ fromFn: fnName, line: t.line, inLoop });
        }
      }
      if (receiver && /^(?:instance|shared|sharedInstance|getInstance|defaultInstance)$/i.test(t.text)) {
        const after = closeP + 1 < bodyEnd ? tokens[closeP + 1] : undefined;
        const mem = closeP + 2 < bodyEnd ? tokens[closeP + 2] : undefined;
        const afterMem = closeP + 3 < bodyEnd ? tokens[closeP + 3] : undefined;
        const isWrite =
          (after?.text === "." || after?.text === "->") &&
          mem?.kind === "ident" &&
          (STATE_MUT_METHODS.has(mem.text) || (afterMem !== undefined && ASSIGN_OPS.has(afterMem.text)));
        ctx.pushStateRef(`${receiver}.${t.text}`, t.line, isWrite ? "write" : "read");
      }
      return;
    }
  }

  // Recognize C++ stream variable declarations: `std::ifstream ifs{path};` / `std::ofstream ofs(path);`
  if ((t.text === "ifstream" || t.text === "ofstream" || t.text === "fstream") && i + 2 < bodyEnd && tokens[i + 1]!.kind === "ident") {
    const afterVar = tokens[i + 2]!.text;
    if (afterVar === "{" || afterVar === "(" || afterVar === ";" || afterVar === "=") {
      if (t.text === "ifstream" || t.text === "fstream") ctx.effectsSet.add("fs_read");
      if (t.text === "ofstream" || t.text === "fstream") ctx.effectsSet.add("fs_write");
    }
  }

  if (localVars.has(t.text) || NON_STATE_IDENTS.has(t.text)) return;
  const prev = i > bodyStart + 1 ? tokens[i - 1] : undefined;
  if (prev && (prev.text === "." || prev.text === "->")) return;
  const next = i + 1 < bodyEnd ? tokens[i + 1] : undefined;
  let isWrite = false;
  if (prev && (prev.text === "++" || prev.text === "--")) isWrite = true;
  else if (next && (ASSIGN_OPS.has(next.text) || next.text === "++" || next.text === "--")) isWrite = true;
  else if (next && next.text === "[") {
    const cb = findMatchingDelim(tokens, i + 1, "[", "]", bodyEnd);
    if (cb !== -1 && cb + 1 < bodyEnd && ASSIGN_OPS.has(tokens[cb + 1]!.text)) isWrite = true;
  } else if (next && (next.text === "." || next.text === "->") && i + 2 < bodyEnd && tokens[i + 2]!.kind === "ident") {
    const mem = tokens[i + 2]!.text;
    const afterMem = i + 3 < bodyEnd ? tokens[i + 3] : undefined;
    if (STATE_MUT_METHODS.has(mem) || (afterMem && (ASSIGN_OPS.has(afterMem.text) || afterMem.text === "++" || afterMem.text === "--"))) {
      isWrite = true;
    }
  }
  ctx.pushStateRef(t.text, t.line, isWrite ? "write" : "read");
}

export function analyzeCppFunctionBody(
  tokens: readonly CppToken[],
  bodyStart: number,
  bodyEnd: number,
  opts: {
    readonly fnName: string;
    readonly isTestFile: boolean;
    readonly swallowSpans: readonly [number, number][];
    readonly fileConstStrings: ReadonlyMap<string, string>;
    readonly paramNames?: readonly string[];
  },
): BodyAnalysisResult {
  const { fnName, isTestFile, swallowSpans, fileConstStrings, paramNames = [] } = opts;
  const bodyLoc = Math.max(1, tokens[bodyEnd]!.endLine - tokens[bodyStart]!.line + 1);
  const { maxNesting, loopDepthAt, bodyStmts } = recordControlNesting(tokens, bodyStart, bodyEnd);
  const paramIndexByName = new Map<string, number>();
  for (let pi = 0; pi < paramNames.length; pi++) {
    const pn = paramNames[pi];
    if (pn && !paramIndexByName.has(pn)) paramIndexByName.set(pn, pi);
  }
  const localVars = collectLocalVarNames(tokens, bodyStart, bodyEnd, paramNames);

  let isAsync = false;
  const callsSet = new Set<string>();
  const rawCalls: CppRawCall[] = [];
  const effectsSet = new Set<EffectTag>();
  const shaderRefs: CppRawShaderRef[] = [];
  const directShaderLoaders: CppDirectShaderLoader[] = [];
  const dynamicShaderCalls: CppDynamicShaderCall[] = [];
  const stateRefs: RawStateRef[] = [];
  const seenStateRef = new Set<string>();
  const silentExcepts: SilentExceptFact[] = [];
  const inlineImports: InlineImportFact[] = [];
  const hardcodedUserPaths: HardcodedUserPathFact[] = [];
  const closerNames = new Set<string>();
  const seenHardcoded = new Set<string>();

  const ctx: BodyScanCtx = {
    tokens, bodyStart, bodyEnd, fnName, fileConstStrings, paramIndexByName, localVars, callsSet, rawCalls, effectsSet, shaderRefs, directShaderLoaders, dynamicShaderCalls, closerNames,
    pushStateRef: (name, line, mode) => {
      const k = `${name}:${line}:${mode}`;
      if (seenStateRef.has(k)) return;
      seenStateRef.add(k);
      stateRefs.push({ fn: fnName, name, line, mode });
    },
  };

  for (let i = bodyStart + 1; i < bodyEnd; i++) {
    const t = tokens[i]!;
    const inLoop = (loopDepthAt.get(i) ?? 0) > 0;
    if (t.kind === "pp") {
      const m = /^#\s*(?:include|import)\s*([<"])([^>"]+)[>"]/i.exec(t.text);
      if (m?.[2]) inlineImports.push({ line: t.line, function: fnName, module: m[2].trim() });
      continue;
    }
    if (t.kind === "string" && !isTestFile) {
      const pm = CPP_PERSONAL_PATH_RE.exec(decodeCppStringLiteral(t.text));
      if (pm?.[0] && !seenHardcoded.has(`${t.line}:${pm[0]}`)) {
        seenHardcoded.add(`${t.line}:${pm[0]}`);
        hardcodedUserPaths.push({ line: t.line, sample: pm[0].slice(0, 80) });
      }
      continue;
    }
    if (t.kind === "ident" && ASYNC_TOKENS.has(t.text)) isAsync = true;
    if ((t.kind === "ident" && t.text === "catch") || (t.kind === "objc_kw" && t.text === "@catch")) {
      const sc = detectSilentCatchAt(tokens, i, bodyEnd, swallowSpans);
      if (sc) silentExcepts.push(sc);
    }
    if (t.kind === "punct" && t.text === "[") { handleObjcMessageToken(ctx, i, inLoop); continue; }
    if (t.kind === "ident" && !CALL_SKIP_KW.has(t.text)) handleCppIdentToken(ctx, i, inLoop);
  }

  const resScan = scanResourceTracker(tokens, bodyStart, bodyEnd, fnName, closerNames);
  const localStatics = scanLocalMutableStatics(tokens, bodyStart, bodyEnd);
  const shingles = !isTestFile && bodyStmts >= 3 ? computeCppShingles(tokens, bodyStart + 1, bodyEnd - 1) : [];

  return {
    bodyLoc, bodyStmts, maxNesting, isAsync, tokenShingles: shingles, calls: [...callsSet].sort(),
    rawCalls, effects: [...effectsSet].sort(), shaderRefs,
    directShaderLoaders,
    dynamicShaderCalls, stateRefs, silentExcepts, inlineImports,
    hardcodedUserPaths, unclosedResources: resScan.unclosed, closerNames, acquiredResources: resScan.acquired,
    localStatics, fnName,
  };
}
