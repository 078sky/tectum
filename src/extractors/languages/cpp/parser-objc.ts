/** Objective-C++ (`@interface`, `@protocol`, `@implementation`) and parameter/type signature helpers for the C++ extractor. */

import { formatSignatureCompact } from "../../../core/glob.ts";
import type {
  FunctionFact,
  PublicDeclFact,
  StateNode,
  StoredPropFact,
  TypeFact,
} from "../../../core/ir.ts";
import { analyzeCppFunctionBody, type BodyAnalysisResult } from "./body-analysis.ts";
import { findMatchingAngle, findMatchingBrace, findMatchingParen } from "./body-hygiene.ts";
import {
  CPP_POST_TYPE_QUALIFIERS,
  CPP_PRIMITIVE_TYPES,
  CPP_TYPE_PREFIX_ONLY_KW,
  METAL_GPU_ATTRS,
  METAL_STAGE_QUALIFIERS,
} from "./dialect.ts";
import { type CppComment, type CppToken, decodeCppStringLiteral, findDoxygenBefore } from "./lexer.ts";

export interface ParsedParam {
  readonly name: string;
  readonly type: string;
}

export interface ObjcParseSink {
  readonly relPath: string;
  readonly isTestFile: boolean;
  readonly comments: readonly CppComment[];
  readonly swallowSpans: readonly [number, number][];
  readonly fileConstStrings: ReadonlyMap<string, string>;
  readonly types: TypeFact[];
  readonly typeStoredProps: StoredPropFact[];
  readonly publicDecls: PublicDeclFact[];
  readonly functions: FunctionFact[];
  readonly localStates: StateNode[];
  readonly declaredSymbols: Set<string>;
  readonly onBody: (res: BodyAnalysisResult) => void;
}

export function collapseCppType(tokens: readonly CppToken[], start: number, end: number): string {
  if (start > end) return "";
  const parts: string[] = [];
  for (let i = start; i <= end; i++) {
    const t = tokens[i]!;
    if (t.kind === "pp") continue;
    if (t.text === "[" && i + 1 <= end && tokens[i + 1]!.text === "[") {
      // Skip C++/Metal `[[...]]` attribute blocks from type string
      let j = i + 2;
      let d = 2;
      while (j <= end && d > 0) {
        if (tokens[j]!.text === "[") d += 1;
        else if (tokens[j]!.text === "]") d -= 1;
        j += 1;
      }
      i = j - 1;
      continue;
    }
    parts.push(t.text);
  }
  return parts
    .join(" ")
    .replace(/\s*::\s*/g, "::")
    .replace(/\s*<\s*/g, "<")
    .replace(/\s*>\s*/g, ">")
    .replace(/\s*,\s*/g, ", ")
    .replace(/\s*([*&])\s*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function skipCppAttributes(
  tokens: readonly CppToken[],
  start: number,
  endIdx: number,
): { readonly next: number; readonly attrs: string[]; readonly hostNames: string[] } {
  const attrs: string[] = [];
  const hostNames: string[] = [];
  let i = start;
  while (i <= endIdx) {
    const t = tokens[i]!;
    if (t.text === "[" && i + 1 <= endIdx && tokens[i + 1]!.text === "[") {
      let j = i + 2;
      let depth = 2;
      while (j <= endIdx && depth > 0) {
        const cur = tokens[j]!;
        if (cur.text === "[") depth += 1;
        else if (cur.text === "]") depth -= 1;
        else if (depth >= 2 && cur.kind === "ident") {
          attrs.push(cur.text);
          if (cur.text === "host_name" && j + 2 <= endIdx && tokens[j + 1]!.text === "(" && tokens[j + 2]!.kind === "string") {
            const hn = decodeCppStringLiteral(tokens[j + 2]!.text).trim();
            if (hn) hostNames.push(hn);
          }
        }
        j += 1;
      }
      i = j;
      continue;
    }
    if (t.kind === "ident" && (t.text === "__attribute__" || t.text === "__declspec" || t.text === "alignas" || t.text === "API_AVAILABLE")) {
      if (i + 1 <= endIdx && tokens[i + 1]!.text === "(") {
        const cp = findMatchingParen(tokens, i + 1, endIdx);
        if (cp !== -1) {
          i = cp + 1;
          continue;
        }
      }
    }
    break;
  }
  return { next: i, attrs, hostNames };
}

export function parseCppParamList(tokens: readonly CppToken[], openParen: number, closeParen: number): ParsedParam[] {
  const params: ParsedParam[] = [];
  const innerStart = openParen + 1;
  const innerEnd = closeParen - 1;
  if (innerStart > innerEnd) return params;
  // Single `void` parameter in C/C++ means 0 parameters
  if (innerStart === innerEnd && tokens[innerStart]!.text === "void") return params;

  const segs: [number, number][] = [];
  let segStart = innerStart;
  let pDepth = 0;
  let aDepth = 0;
  let bDepth = 0;
  for (let i = innerStart; i <= innerEnd; i++) {
    const txt = tokens[i]!.text;
    if (txt === "(") pDepth += 1;
    else if (txt === ")") pDepth = Math.max(0, pDepth - 1);
    else if (txt === "[") bDepth += 1;
    else if (txt === "]") bDepth = Math.max(0, bDepth - 1);
    else if (txt === "<") aDepth += 1;
    else if (txt === ">") aDepth = Math.max(0, aDepth - 1);
    else if (txt === "," && pDepth === 0 && aDepth === 0 && bDepth === 0) {
      segs.push([segStart, i - 1]);
      segStart = i + 1;
    }
  }
  segs.push([segStart, innerEnd]);

  for (const [s, rawE] of segs) {
    if (s > rawE) continue;
    // Strip default value `= ...` and Metal trailing attributes `[[buffer(0)]]`
    let e = rawE;
    let d = 0;
    for (let i = s; i <= rawE; i++) {
      const txt = tokens[i]!.text;
      if (txt === "(" || txt === "<" || txt === "[") d += 1;
      else if (txt === ")" || txt === ">" || txt === "]") d = Math.max(0, d - 1);
      else if (txt === "=" && d === 0) {
        e = i - 1;
        break;
      }
    }
    // Strip trailing `[[...]]` Metal parameter attributes or array brackets `[N]`
    let declEnd = e;
    while (declEnd >= s && tokens[declEnd]!.text === "]") {
      let j = declEnd;
      let bd = 0;
      while (j >= s) {
        if (tokens[j]!.text === "]") bd += 1;
        else if (tokens[j]!.text === "[") {
          bd -= 1;
          if (bd === 0) break;
        }
        j -= 1;
      }
      if (bd !== 0) break;
      declEnd = j - 1;
    }
    if (declEnd < s) continue;
    const lastTok = tokens[declEnd]!;
    if (lastTok.text === "...") {
      params.push({ name: "...", type: "..." });
      continue;
    }
    // Function-pointer / ObjC-block parameter: `void (*cb)(int)` or `void (^cb)(int)`
    if (lastTok.text === ")") {
      let fpName: string | null = null;
      let pd = 0;
      let argsOpen = -1;
      for (let j = declEnd; j >= s; j--) {
        if (tokens[j]!.text === ")") pd += 1;
        else if (tokens[j]!.text === "(") {
          pd -= 1;
          if (pd === 0) { argsOpen = j; break; }
        }
      }
      if (argsOpen > s && tokens[argsOpen - 1]!.text === ")") {
        let pd2 = 0;
        let ptrOpen = -1;
        for (let j = argsOpen - 1; j >= s; j--) {
          if (tokens[j]!.text === ")") pd2 += 1;
          else if (tokens[j]!.text === "(") {
            pd2 -= 1;
            if (pd2 === 0) { ptrOpen = j; break; }
          }
        }
        if (ptrOpen !== -1) {
          for (let j = argsOpen - 2; j > ptrOpen; j--) {
            if (tokens[j]!.kind === "ident" && !CPP_POST_TYPE_QUALIFIERS.has(tokens[j]!.text)) {
              fpName = tokens[j]!.text;
              break;
            }
          }
        }
      }
      const type = collapseCppType(tokens, s, declEnd) || "unknown";
      params.push({ name: fpName ?? `arg${params.length}`, type });
      continue;
    }

    const isNamedIdent =
      declEnd > s &&
      lastTok.kind === "ident" &&
      !CPP_POST_TYPE_QUALIFIERS.has(lastTok.text) &&
      !CPP_PRIMITIVE_TYPES.has(lastTok.text) &&
      tokens[declEnd - 1]!.text !== "::" &&
      tokens.slice(s, declEnd).some((tk) => tk.kind !== "pp" && !(tk.kind === "ident" && CPP_TYPE_PREFIX_ONLY_KW.has(tk.text)));

    if (isNamedIdent) {
      const name = lastTok.text;
      const type = collapseCppType(tokens, s, declEnd - 1) || "unknown";
      params.push({ name, type });
    } else {
      const type = collapseCppType(tokens, s, declEnd) || "unknown";
      params.push({ name: `arg${params.length}`, type });
    }
  }
  return params;
}

export function hasGpuStageOrAttr(qualifiers: readonly string[], attrs: readonly string[]): boolean {
  return (
    qualifiers.some((q) => METAL_STAGE_QUALIFIERS.has(q)) ||
    attrs.some((a) => METAL_GPU_ATTRS.has(a))
  );
}

function parseObjcMethodHeader(
  tokens: readonly CppToken[],
  startIdx: number,
  endIdx: number,
): {
  readonly isClassMethod: boolean;
  readonly selector: string;
  readonly returnType: string;
  readonly params: ParsedParam[];
  readonly headerEnd: number;
} | null {
  const isClassMethod = tokens[startIdx]!.text === "+";
  let i = startIdx + 1;
  let returnType = "id";
  if (i <= endIdx && tokens[i]!.text === "(") {
    const cp = findMatchingParen(tokens, i, endIdx);
    if (cp === -1) return null;
    returnType = collapseCppType(tokens, i + 1, cp - 1) || "id";
    i = cp + 1;
  }
  if (i > endIdx || tokens[i]!.kind !== "ident") return null;

  const selParts: string[] = [];
  const params: ParsedParam[] = [];

  // Unary method: `- (void)endEncoding;` or `- (void)render { ... }`
  if (i + 1 > endIdx || tokens[i + 1]!.text !== ":") {
    const sel = tokens[i]!.text;
    i += 1;
    while (i <= endIdx && tokens[i]!.text !== ";" && tokens[i]!.text !== "{") i += 1;
    return { isClassMethod, selector: sel, returnType, params, headerEnd: i };
  }

  // Keyword method: `- (void)encode:(id<MTLCommandBuffer>)cb toTexture:(id<MTLTexture>)tex`
  while (i <= endIdx && tokens[i]!.text !== ";" && tokens[i]!.text !== "{") {
    if (tokens[i]!.kind === "ident" && i + 1 <= endIdx && tokens[i + 1]!.text === ":") {
      selParts.push(tokens[i]!.text);
      i += 2;
      let pType = "id";
      if (i <= endIdx && tokens[i]!.text === "(") {
        const cp = findMatchingParen(tokens, i, endIdx);
        if (cp !== -1) {
          pType = collapseCppType(tokens, i + 1, cp - 1) || "id";
          i = cp + 1;
        }
      }
      let pName = `arg${params.length}`;
      if (i <= endIdx && tokens[i]!.kind === "ident") {
        pName = tokens[i]!.text;
        i += 1;
      }
      params.push({ name: pName, type: pType });
      continue;
    }
    i += 1;
  }
  if (selParts.length === 0) return null;
  return {
    isClassMethod,
    selector: `${selParts.join(":")}:`,
    returnType,
    params,
    headerEnd: i,
  };
}

function parseObjcPropertyDecl(
  tokens: readonly CppToken[],
  startIdx: number,
  endIdx: number,
  ownerName: string,
  ownerLine: number,
  sink: ObjcParseSink,
): number {
  let i = startIdx + 1;
  let isReadonly = false;
  let isOptional = false;
  let isClassProp = false;
  if (i <= endIdx && tokens[i]!.text === "(") {
    const cp = findMatchingParen(tokens, i, endIdx);
    if (cp !== -1) {
      for (let j = i + 1; j < cp; j++) {
        const a = tokens[j]!.text;
        if (a === "readonly") isReadonly = true;
        else if (a === "nullable") isOptional = true;
        else if (a === "class") isClassProp = true;
      }
      i = cp + 1;
    }
  }
  let semi = i;
  while (semi <= endIdx && tokens[semi]!.text !== ";") semi += 1;
  if (semi > endIdx) return endIdx;
  let nameIdx = -1;
  for (let j = semi - 1; j >= i; j--) {
    if (tokens[j]!.text === ">") {
      let ad = 0;
      while (j >= i) {
        if (tokens[j]!.text === ">") ad += 1;
        else if (tokens[j]!.text === "<") { ad -= 1; if (ad === 0) break; }
        j -= 1;
      }
      continue;
    }
    if (tokens[j]!.kind === "ident" && !CPP_POST_TYPE_QUALIFIERS.has(tokens[j]!.text)) {
      nameIdx = j;
      break;
    }
  }
  if (nameIdx > i) {
    const name = tokens[nameIdx]!.text;
    const type = collapseCppType(tokens, i, nameIdx - 1) || "id";
    if (type.includes("nullable") || type.includes("optional")) isOptional = true;
    const line = tokens[startIdx]!.line;
    sink.typeStoredProps.push({
      name,
      mut: isReadonly ? "const" : "var",
      type,
      optional: isOptional,
      ownerType: ownerName,
      ownerLine,
      static: isClassProp,
      fileScope: false,
      inLocalType: false,
      untypedDictField: false,
      line,
    });
    sink.publicDecls.push({
      kind: "property",
      name: `${ownerName}.${name}`,
      sig: type,
      access: "public",
      enclosingNonPublic: false,
      line,
    });
  }
  return semi;
}

function recordObjcMethod(
  tokens: readonly CppToken[],
  methodIdx: number,
  endIdx: number,
  ownerName: string,
  methodNames: string[],
  sink: ObjcParseSink,
): number {
  const mh = parseObjcMethodHeader(tokens, methodIdx, endIdx);
  if (!mh) return methodIdx + 1;
  methodNames.push(mh.selector);
  sink.declaredSymbols.add(`${ownerName}.${mh.selector}`);
  const sigStr = formatSignatureCompact(
    mh.params.map((p) => `${p.name}: ${p.type}`).join(", "),
    ` -> ${mh.returnType}`,
    { maxLen: 240 },
  );
  const mLine = tokens[methodIdx]!.line;
  if (mh.headerEnd <= endIdx && tokens[mh.headerEnd]!.text === "{") {
    const closeB = findMatchingBrace(tokens, mh.headerEnd, endIdx);
    if (closeB !== -1) {
      const mEndLine = tokens[closeB]!.endLine;
      const body = analyzeCppFunctionBody(tokens, mh.headerEnd, closeB, {
        fnName: `${ownerName}.${mh.selector}`,
        ownerType: ownerName,
        isTestFile: sink.isTestFile,
        swallowSpans: sink.swallowSpans,
        fileConstStrings: sink.fileConstStrings,
        params: mh.params,
      });
      sink.onBody(body);
      sink.functions.push({
        name: mh.selector,
        owner: ownerName,
        ownerPublic: true,
        topLevel: false,
        access: "public",
        kind: mh.isClassMethod ? "classmethod" : "method",
        sig: sigStr,
        paramTypes: mh.params.map((p) => p.type),
        returnType: mh.returnType,
        doc: findDoxygenBefore(sink.comments, mLine),
        line: mLine,
        endLine: mEndLine,
        loc: Math.max(1, mEndLine - mLine + 1),
        effectiveLoc: body.bodyLoc,
        bodyLoc: body.bodyLoc,
        bodyStmts: body.bodyStmts,
        paramCount: mh.params.length,
        maxNesting: body.maxNesting,
        gpuJit: false,
        untypedDictSlots: [],
        tokenShingles: body.tokenShingles,
        calls: body.calls,
        effects: body.effects,
      });
      sink.publicDecls.push({
        kind: "method",
        name: `${ownerName}.${mh.selector}`,
        sig: sigStr,
        access: "public",
        enclosingNonPublic: false,
        line: mLine,
      });
      if (mh.isClassMethod && /^(?:shared|default|current)(?:Instance|Manager|Engine|Renderer|Device)?$/i.test(mh.selector)) {
        sink.localStates.push({
          id: `${sink.relPath}:${ownerName}.${mh.selector}`,
          name: `${ownerName}.${mh.selector}`,
          file: sink.relPath,
          line: mLine,
          kind: "singleton",
          type: ownerName,
          readers: [],
          writers: [],
        });
      }
      return closeB + 1;
    }
  }
  sink.publicDecls.push({
    kind: "method",
    name: `${ownerName}.${mh.selector}`,
    sig: sigStr,
    access: "public",
    enclosingNonPublic: false,
    line: mLine,
  });
  return mh.headerEnd + 1;
}

/** Parse an `@interface`, `@protocol`, or `@implementation` block until its matching `@end`. */
export function parseObjcBlock(
  tokens: readonly CppToken[],
  startIdx: number,
  endIdx: number,
  sink: ObjcParseSink,
): { readonly nextIdx: number; readonly missingEnd: boolean } {
  const kw = tokens[startIdx]!.text;
  const declLine = tokens[startIdx]!.line;
  let i = startIdx + 1;
  if (i > endIdx || tokens[i]!.kind !== "ident") return { nextIdx: startIdx + 1, missingEnd: false };

  const name = tokens[i]!.text;
  i += 1;
  if (kw === "@protocol" && i <= endIdx && (tokens[i]!.text === ";" || tokens[i]!.text === ",")) {
    while (i <= endIdx && tokens[i]!.text !== ";") i += 1;
    return { nextIdx: i, missingEnd: false };
  }

  let isCategoryOrExt = false;
  if (i <= endIdx && tokens[i]!.text === "(") {
    const cp = findMatchingParen(tokens, i, endIdx);
    if (cp !== -1) { isCategoryOrExt = true; i = cp + 1; }
  }
  const bases: string[] = [];
  if (i <= endIdx && tokens[i]!.text === ":") {
    i += 1;
    if (i <= endIdx && tokens[i]!.kind === "ident") { bases.push(tokens[i]!.text); i += 1; }
  }
  if (i <= endIdx && tokens[i]!.text === "<") {
    const ca = findMatchingAngle(tokens, i, endIdx);
    if (ca !== -1) {
      for (let j = i + 1; j < ca; j++) if (tokens[j]!.kind === "ident") bases.push(tokens[j]!.text);
      i = ca + 1;
    }
  }
  if (i <= endIdx && tokens[i]!.text === "{") {
    const cb = findMatchingBrace(tokens, i, endIdx);
    if (cb !== -1) i = cb + 1;
  }

  const methodNames: string[] = [];
  let endTokenIdx = -1;
  const propStartIdx = sink.typeStoredProps.length;

  while (i <= endIdx) {
    const t = tokens[i]!;
    if (t.kind === "objc_kw" && t.text === "@end") { endTokenIdx = i; break; }
    if (t.kind === "objc_kw" && t.text === "@property") {
      i = parseObjcPropertyDecl(tokens, i, endIdx, name, declLine, sink) + 1;
      continue;
    }
    if (t.kind === "punct" && (t.text === "-" || t.text === "+")) {
      i = recordObjcMethod(tokens, i, endIdx, name, methodNames, sink);
      continue;
    }
    i += 1;
  }

  if (endTokenIdx === -1) return { nextIdx: endIdx, missingEnd: true };
  if ((kw === "@interface" || kw === "@protocol") && !isCategoryOrExt) {
    const ownProps = sink.typeStoredProps.slice(propStartIdx);
    sink.types.push({
      name,
      simpleName: name,
      kind: kw === "@protocol" ? "protocol" : "class",
      access: "public",
      bases,
      isDataModel: ownProps.length > 0 && methodNames.length === 0,
      isFrozenModel: ownProps.length > 0 && ownProps.every((p) => p.mut === "const"),
      local: false,
      topLevel: true,
      doc: findDoxygenBefore(sink.comments, declLine),
      line: declLine,
      endLine: tokens[endTokenIdx]!.endLine,
      methodNames,
    });
    sink.publicDecls.push({
      kind: kw === "@protocol" ? "protocol" : "class",
      name,
      sig: bases.length > 0 ? `: ${bases.join(", ")}` : "",
      access: "public",
      enclosingNonPublic: false,
      line: declLine,
    });
    sink.declaredSymbols.add(name);
  } else if (kw === "@implementation") {
    sink.declaredSymbols.add(name);
  }
  return { nextIdx: endTokenIdx, missingEnd: false };
}
