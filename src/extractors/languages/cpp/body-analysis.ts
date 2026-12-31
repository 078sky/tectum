/** Function/method body analysis for C++20, Objective-C++, and Metal: calls, effects, shader dispatch, hygiene, and state R/W. */

import type {
  EffectTag,
  HardcodedUserPathFact,
  InlineImportFact,
  SilentExceptFact,
  UnclosedResourceFact,
} from "../../../core/ir.ts";
import type { RawStateRef } from "../../protocol.ts";
import { detectCppCallEffect } from "./body-effects.ts";
import {
  computeCppShingles,
  CPP_PERSONAL_PATH_RE,
  detectSilentCatchAt,
  findInitExprEnd,
  findRangeForCloseParen,
  isObjcMessageOpen,
  type LocalStaticVar,
  parseObjcMessageSend,
  recordControlNesting,
  scanLocalMutableStatics,
  scanResourceTracker,
} from "./body-hygiene.ts";
import { CPP_CONTROL_KEYWORDS, CPP_PRIMITIVE_TYPES, CPP_STORAGE_AND_QUALIFIERS, unwrapCppTypeName } from "./dialect.ts";
import { type CppToken, decodeCppStringLiteral } from "./lexer.ts";
import { collectSkippedPpRegion, findMatchingAngle, findMatchingDelim, findMatchingParen, findTopLevelTernaryQuestion } from "./pp-balance.ts";

export interface CppRawCall {
  readonly fromFn: string;
  readonly fromOwner?: string | null;
  readonly callKind: "free" | "member" | "scoped" | "objc";
  readonly accessOp?: "." | "->" | "::";
  readonly callee: string;
  readonly leaf: string;
  readonly receiver: string;
  readonly receiverType?: string;
  readonly receiverIsSmartWrapper?: boolean;
  readonly parentReceiver?: string;
  readonly parentReceiverType?: string;
  readonly argCount: number;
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

const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "<<=", ">>="]);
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

const SHADER_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{2,}$/;

function extractStringsFromExpr(
  tokens: readonly CppToken[],
  start: number,
  end: number,
  constStrings: ReadonlyMap<string, string>,
  localVarStrings?: ReadonlyMap<string, readonly string[]>,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (v: string): void => {
    if (SHADER_IDENT_RE.test(v) && !seen.has(v)) { seen.add(v); out.push(v); }
  };
  for (let i = start; i <= end; i++) {
    const t = tokens[i]!;
    if (t.kind === "string") {
      add(decodeCppStringLiteral(t.text).trim());
    } else if (t.kind === "ident") {
      const cs = constStrings.get(t.text);
      if (cs) add(cs);
      for (const ls of localVarStrings?.get(t.text) ?? []) add(ls);
    }
  }
  return out;
}

function findForwardedParamIdx(
  tokens: readonly CppToken[],
  start: number,
  end: number,
  paramIndexByName: ReadonlyMap<string, number>,
): number {
  // Ignore boolean ternary condition (`cond ? a : b`) so `bool flag ? @"k1" : @"k2"` never taints result with `flag`.
  const qIdx = findTopLevelTernaryQuestion(tokens, start, end);
  const scanStart = qIdx !== -1 ? qIdx + 1 : start;
  for (let i = scanStart; i <= end; i++) {
    const t = tokens[i]!;
    if (t.kind !== "ident") continue;
    const pIdx = paramIndexByName.get(t.text);
    if (pIdx === undefined) continue;
    const prev = i > scanStart ? tokens[i - 1] : undefined;
    if (!prev || (prev.text !== "." && prev.text !== "->" && prev.text !== "::")) return pIdx;
  }
  return -1;
}

function extractCallArgHints(
  tokens: readonly CppToken[],
  start: number,
  end: number,
  constStrings: ReadonlyMap<string, string>,
  localVarStrings: ReadonlyMap<string, readonly string[]>,
  paramIndexByName: ReadonlyMap<string, number>,
  splitByComma: boolean,
): { readonly stringArgs: string[]; readonly argParamMap: [number, number][]; readonly argCount: number } {
  const seen = new Set<string>();
  const stringArgs: string[] = [];
  const argParamMap: [number, number][] = [];
  const spans: [number, number][] = [];
  if (!splitByComma) {
    if (start <= end) spans.push([start, end]);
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
    for (const val of extractStringsFromExpr(tokens, s, e, constStrings, localVarStrings)) {
      if (!seen.has(val)) { seen.add(val); stringArgs.push(val); }
    }
    const pIdx = findForwardedParamIdx(tokens, s, e, paramIndexByName);
    if (pIdx !== -1) argParamMap.push([argIdx, pIdx]);
  }
  return { stringArgs, argParamMap, argCount: spans.length };
}

interface VarTypeHint {
  readonly type: string;
  readonly isSmartWrapper: boolean;
}

const CAST_OR_MAKE_RE = /^(?:make_unique|make_shared|static_cast|dynamic_cast|reinterpret_cast|const_cast)$/;

function inferAutoRhsType(tokens: readonly CppToken[], rhsStart: number, bodyEnd: number): VarTypeHint | null {
  let k = rhsStart;
  while (k < bodyEnd && tokens[k]!.text === "::") k += 1;
  if (k >= bodyEnd || tokens[k]!.kind !== "ident") return null;
  const parts = [tokens[k]!.text];
  let cur = k;
  while (cur + 2 < bodyEnd && tokens[cur + 1]!.text === "::" && tokens[cur + 2]!.kind === "ident") {
    parts.push(tokens[cur + 2]!.text);
    cur += 2;
  }
  const leaf = parts[parts.length - 1]!;
  if (CAST_OR_MAKE_RE.test(leaf) && cur + 1 < bodyEnd && tokens[cur + 1]!.text === "<") {
    const ca = findMatchingAngle(tokens, cur + 1, bodyEnd);
    if (ca !== -1 && ca > cur + 2) {
      const inner = tokens.slice(cur + 2, ca).map((x) => x.text).join(" ").replace(/\s*::\s*/g, "::").replace(/\s*<\s*/g, "<").replace(/\s*>\s*/g, ">").replace(/\s*([*&])\s*/g, "$1");
      const unw = unwrapCppTypeName(inner);
      if (unw.type) return { type: unw.type, isSmartWrapper: leaf.startsWith("make_") || unw.isSmartWrapper };
    }
  }
  if (cur + 1 < bodyEnd && tokens[cur + 1]!.text === "(") {
    return { type: `@ret:${parts.join("::")}`, isSmartWrapper: false };
  }
  return null;
}

function collectLocalVarsAndTypes(
  tokens: readonly CppToken[],
  bodyStart: number,
  bodyEnd: number,
  params: readonly { readonly name: string; readonly type: string }[],
  paramIndexByName: Map<string, number>,
  fileConstStrings: ReadonlyMap<string, string>,
  skippedIndices?: ReadonlySet<number>,
): {
  readonly localVars: Set<string>;
  readonly varTypes: Map<string, VarTypeHint>;
  readonly localVarStrings: Map<string, string[]>;
} {
  const localVars = new Set<string>();
  const varTypes = new Map<string, VarTypeHint>();
  const localVarStrings = new Map<string, string[]>();
  for (const p of params) {
    if (!p.name) continue;
    localVars.add(p.name);
    const unw = unwrapCppTypeName(p.type);
    if (unw.type && unw.type !== "auto" && unw.type !== "unknown") varTypes.set(p.name, unw);
  }
  for (let i = bodyStart + 1; i < bodyEnd; i++) {
    if (skippedIndices?.has(i)) continue;
    const t = tokens[i]!;
    if (t.kind !== "ident" || NON_STATE_IDENTS.has(t.text)) continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const looksTypedBefore =
      prev !== undefined &&
      (prev.text === "*" || prev.text === "&" || prev.text === ">" || (prev.kind === "ident" && !CPP_CONTROL_KEYWORDS.has(prev.text) && prev.text !== "return"));
    const rangeForClose = next?.text === ":" ? findRangeForCloseParen(tokens, i, bodyStart, bodyEnd) : -1;
    if (!looksTypedBefore || !next || (next.text !== "=" && next.text !== ";" && next.text !== "{" && next.text !== "(" && rangeForClose === -1)) continue;
    if (next.text !== "(") localVars.add(t.text);
    if (rangeForClose !== -1 && i + 2 <= rangeForClose - 1 && !paramIndexByName.has(t.text)) {
      const pIdx = findForwardedParamIdx(tokens, i + 2, rangeForClose - 1, paramIndexByName);
      if (pIdx !== -1) paramIndexByName.set(t.text, pIdx);
    } else if (next.text === "=" && i + 2 < bodyEnd) {
      const rhsEnd = findInitExprEnd(tokens, i + 2, bodyEnd);
      if (rhsEnd >= i + 2) {
        const rhsStrs = extractStringsFromExpr(tokens, i + 2, rhsEnd, fileConstStrings, localVarStrings);
        if (rhsStrs.length > 0) localVarStrings.set(t.text, rhsStrs);
        if (!paramIndexByName.has(t.text)) {
          const pIdx = findForwardedParamIdx(tokens, i + 2, rhsEnd, paramIndexByName);
          if (pIdx !== -1) paramIndexByName.set(t.text, pIdx);
        }
      }
    }
    // Find declaration start back to statement boundary (`;`, `{`, `}`, `(`)
    let ds = i - 1;
    let ad = 0;
    while (ds > bodyStart) {
      const tx = tokens[ds]!.text;
      if (tx === ">") ad += 1;
      else if (tx === "<") ad = Math.max(0, ad - 1);
      else if (ad === 0 && (tx === ";" || tx === "{" || tx === "}" || tx === "(" || tx === "," || tx === ":")) { ds += 1; break; }
      ds -= 1;
    }
    if (ds <= bodyStart) ds = bodyStart + 1;
    if (ds >= i) continue;
    const typeToks = tokens.slice(ds, i);
    const rawTy = typeToks.map((x) => x.text).join(" ").replace(/\s*::\s*/g, "::").replace(/\s*<\s*/g, "<").replace(/\s*>\s*/g, ">").replace(/\s*([*&])\s*/g, "$1").trim();
    if (!rawTy || typeToks.some((x) => x.text === "=" || x.text === "?" || x.text === "return")) continue;
    if (next.text === "(" && !varTypes.has(t.text)) {
      // Distinguish `Type var(args)` from a function call `foo(args)`: must start with a type/qualifier token
      const firstT = typeToks[0]!;
      if (firstT.kind !== "ident" || CPP_CONTROL_KEYWORDS.has(firstT.text)) continue;
      localVars.add(t.text);
    }
    const unw = unwrapCppTypeName(rawTy);
    if (unw.type === "auto") {
      if (next.text === "=" && i + 2 < bodyEnd) {
        const rhsHint = inferAutoRhsType(tokens, i + 2, bodyEnd);
        if (rhsHint && !varTypes.has(t.text)) varTypes.set(t.text, rhsHint);
      }
    } else if (unw.type && !varTypes.has(t.text)) {
      varTypes.set(t.text, unw);
    }
  }
  return { localVars, varTypes, localVarStrings };
}

interface BodyScanCtx {
  readonly tokens: readonly CppToken[];
  readonly bodyStart: number;
  readonly bodyEnd: number;
  readonly fnName: string;
  readonly ownerType: string | null;
  readonly fileConstStrings: ReadonlyMap<string, string>;
  readonly localVarStrings: ReadonlyMap<string, readonly string[]>;
  readonly paramIndexByName: ReadonlyMap<string, number>;
  readonly localVars: ReadonlySet<string>;
  readonly localStaticDeclIdxs: ReadonlyMap<string, ReadonlySet<number>>;
  readonly varTypes: ReadonlyMap<string, VarTypeHint>;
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
  const { tokens, bodyEnd, fnName, fileConstStrings, localVarStrings, paramIndexByName, localVars } = ctx;
  const closeBracket = isObjcMessageOpen(tokens, i, bodyEnd);
  if (closeBracket === -1) return;
  const msg = parseObjcMessageSend(tokens, i, closeBracket);
  if (!msg) return;
  const t = tokens[i]!;
  ctx.callsSet.add(msg.fullSel);
  ctx.closerNames.add(msg.firstSel);
  const eff = detectCppCallEffect(msg.firstSel, `${msg.receiver}.${msg.firstSel}`, msg.firstArgStart, msg.firstArgEnd, tokens);
  if (eff) ctx.effectsSet.add(eff);
  const hints = msg.firstArgStart <= closeBracket - 1
    ? extractCallArgHints(tokens, msg.firstArgStart, closeBracket - 1, fileConstStrings, localVarStrings, paramIndexByName, false)
    : { stringArgs: [], argParamMap: [], argCount: 0 };
  const recvHint = ctx.varTypes.get(msg.receiver);
  ctx.rawCalls.push({
    fromFn: fnName,
    fromOwner: ctx.ownerType,
    callKind: "objc",
    callee: `${msg.receiver}.${msg.fullSel}`,
    leaf: msg.firstSel,
    receiver: msg.receiver,
    ...(recvHint ? { receiverType: recvHint.type, receiverIsSmartWrapper: recvHint.isSmartWrapper } : {}),
    argCount: msg.fullSel.includes(":") ? msg.fullSel.split(":").length - 1 : 0,
    line: t.line,
    inLoop,
    isAsync: msg.firstSel === "dispatch_async",
    effects: eff ? [eff] : [],
    ...(hints.stringArgs.length > 0 ? { stringArgs: hints.stringArgs } : {}),
    ...(hints.argParamMap.length > 0 ? { argParamMap: hints.argParamMap } : {}),
  });
  if (msg.firstSel === "newFunctionWithName" && msg.firstArgStart <= msg.firstArgEnd) {
    const shs = extractStringsFromExpr(tokens, msg.firstArgStart, msg.firstArgEnd, fileConstStrings, localVarStrings);
    if (shs.length > 0) {
      for (const sh of shs) ctx.shaderRefs.push({ fromFn: fnName, shaderFn: sh, line: t.line, inLoop });
    } else {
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
  const { tokens, bodyStart, bodyEnd, fnName, fileConstStrings, localVarStrings, paramIndexByName, localVars } = ctx;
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
      let callKind: "free" | "member" | "scoped" = "free";
      let accessOp: "." | "->" | "::" | undefined;
      let parentReceiver: string | undefined;
      let isGlobalScope = false;
      const prev1 = i > bodyStart ? tokens[i - 1] : undefined;
      if (prev1 && prev1.text === "::") {
        callKind = "scoped";
        accessOp = "::";
        let q = i - 2;
        const scopeParts: string[] = [];
        while (q > bodyStart) {
          if (tokens[q]!.text === ">") {
            let ad = 0;
            while (q > bodyStart) {
              if (tokens[q]!.text === ">") ad += 1;
              else if (tokens[q]!.text === "<") { ad -= 1; if (ad === 0) break; }
              q -= 1;
            }
            q -= 1;
          }
          if (q > bodyStart && tokens[q]!.kind === "ident" && !CPP_CONTROL_KEYWORDS.has(tokens[q]!.text) && !CPP_STORAGE_AND_QUALIFIERS.has(tokens[q]!.text)) {
            scopeParts.unshift(tokens[q]!.text);
            if (q - 1 > bodyStart && tokens[q - 1]!.text === "::") { q -= 2; continue; }
          }
          break;
        }
        if (scopeParts.length > 0) {
          receiver = scopeParts.join("::");
          callee = `${receiver}::${t.text}`;
        } else {
          isGlobalScope = true;
          callee = `::${t.text}`;
        }
      } else if (prev1 && (prev1.text === "." || prev1.text === "->")) {
        callKind = "member";
        accessOp = prev1.text;
        const prev2 = i >= bodyStart + 2 ? tokens[i - 2] : undefined;
        if (prev2 && prev2.kind === "ident" && !CPP_CONTROL_KEYWORDS.has(prev2.text) && !CPP_STORAGE_AND_QUALIFIERS.has(prev2.text)) {
          receiver = prev2.text;
          callee = `${receiver}${accessOp}${t.text}`;
          if (i >= bodyStart + 4 && (tokens[i - 3]!.text === "." || tokens[i - 3]!.text === "->") && tokens[i - 4]!.kind === "ident") {
            parentReceiver = tokens[i - 4]!.text;
          }
        }
      }
      ctx.callsSet.add(callee);
      ctx.closerNames.add(t.text);
      const eff = detectCppCallEffect(t.text, callee, openP + 1, closeP - 1, tokens, isGlobalScope);
      if (eff) ctx.effectsSet.add(eff);
      const hints = openP + 1 <= closeP - 1
        ? extractCallArgHints(tokens, openP + 1, closeP - 1, fileConstStrings, localVarStrings, paramIndexByName, true)
        : { stringArgs: [], argParamMap: [], argCount: 0 };
      const recvHint = callKind === "member" && receiver ? ctx.varTypes.get(receiver) : undefined;
      const parentHint = parentReceiver ? ctx.varTypes.get(parentReceiver) : undefined;
      ctx.rawCalls.push({
        fromFn: fnName,
        fromOwner: ctx.ownerType,
        callKind,
        ...(accessOp ? { accessOp } : {}),
        callee,
        leaf: t.text,
        receiver,
        ...(recvHint ? { receiverType: recvHint.type, receiverIsSmartWrapper: recvHint.isSmartWrapper } : {}),
        ...(parentReceiver ? { parentReceiver } : {}),
        ...(parentHint ? { parentReceiverType: parentHint.type } : {}),
        argCount: hints.argCount,
        line: t.line,
        inLoop,
        isAsync: t.text === "dispatch_async",
        effects: eff ? [eff] : [],
        ...(hints.stringArgs.length > 0 ? { stringArgs: hints.stringArgs } : {}),
        ...(hints.argParamMap.length > 0 ? { argParamMap: hints.argParamMap } : {}),
      });
      if (t.text === "newFunction" || t.text === "newFunctionWithName") {
        const shs = extractStringsFromExpr(tokens, openP + 1, closeP - 1, fileConstStrings, localVarStrings);
        if (shs.length > 0) {
          for (const sh of shs) ctx.shaderRefs.push({ fromFn: fnName, shaderFn: sh, line: t.line, inLoop });
        } else {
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

  const lsDecls = ctx.localStaticDeclIdxs.get(t.text);
  if (lsDecls?.has(i)) return;
  if ((!lsDecls && localVars.has(t.text)) || NON_STATE_IDENTS.has(t.text)) return;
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
  ctx.pushStateRef(lsDecls ? `${fnName}::${t.text}` : t.text, t.line, isWrite ? "write" : "read");
}

export function analyzeCppFunctionBody(
  tokens: readonly CppToken[],
  bodyStart: number,
  bodyEnd: number,
  opts: {
    readonly fnName: string;
    readonly ownerType?: string | null;
    readonly isTestFile: boolean;
    readonly swallowSpans: readonly [number, number][];
    readonly fileConstStrings: ReadonlyMap<string, string>;
    readonly paramNames?: readonly string[];
    readonly params?: readonly { readonly name: string; readonly type: string }[];
  },
): BodyAnalysisResult {
  const { fnName, ownerType = null, isTestFile, swallowSpans, fileConstStrings, paramNames = [], params } = opts;
  const effParams = params ?? paramNames.map((name) => ({ name, type: "unknown" }));
  const { skipped: skippedPp, skippedLines } = collectSkippedPpRegion(tokens, bodyStart + 1, bodyEnd - 1, tokens[bodyStart]!.line, tokens[bodyEnd]!.endLine);
  const bodyLoc = Math.max(1, tokens[bodyEnd]!.endLine - tokens[bodyStart]!.line + 1 - skippedLines);
  const { maxNesting, loopDepthAt, bodyStmts } = recordControlNesting(tokens, bodyStart, bodyEnd, skippedPp);
  const paramIndexByName = new Map<string, number>();
  for (let pi = 0; pi < effParams.length; pi++) {
    const pn = effParams[pi]?.name;
    if (pn && !paramIndexByName.has(pn)) paramIndexByName.set(pn, pi);
  }
  const { localVars, varTypes, localVarStrings } = collectLocalVarsAndTypes(
    tokens, bodyStart, bodyEnd, effParams, paramIndexByName, fileConstStrings, skippedPp,
  );
  const localStatics = scanLocalMutableStatics(tokens, bodyStart, bodyEnd, skippedPp);
  const localStaticDeclIdxs = new Map<string, Set<number>>();
  for (const ls of localStatics) {
    const set = localStaticDeclIdxs.get(ls.name) ?? localStaticDeclIdxs.set(ls.name, new Set()).get(ls.name)!;
    if (ls.declTokenIdx !== undefined) set.add(ls.declTokenIdx);
  }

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
    tokens, bodyStart, bodyEnd, fnName, ownerType, fileConstStrings, localVarStrings, paramIndexByName, localVars, localStaticDeclIdxs, varTypes, callsSet, rawCalls, effectsSet, shaderRefs, directShaderLoaders, dynamicShaderCalls, closerNames,
    pushStateRef: (name, line, mode) => {
      const k = `${name}:${line}:${mode}`;
      if (seenStateRef.has(k)) return;
      seenStateRef.add(k);
      stateRefs.push({ fn: fnName, name, line, mode });
    },
  };

  for (let i = bodyStart + 1; i < bodyEnd; i++) {
    if (skippedPp.has(i)) continue;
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

  const resScan = scanResourceTracker(tokens, bodyStart, bodyEnd, fnName, closerNames, skippedPp);
  const shingles = !isTestFile && bodyStmts >= 3 ? computeCppShingles(tokens, bodyStart + 1, bodyEnd - 1, 8, skippedPp) : [];

  return {
    bodyLoc, bodyStmts, maxNesting, isAsync, tokenShingles: shingles, calls: [...callsSet].sort(),
    rawCalls, effects: [...effectsSet].sort(), shaderRefs,
    directShaderLoaders,
    dynamicShaderCalls, stateRefs, silentExcepts, inlineImports,
    hardcodedUserPaths, unclosedResources: resScan.unclosed, closerNames, acquiredResources: resScan.acquired,
    localStatics, fnName,
  };
}
