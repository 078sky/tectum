/** C++20, Objective-C++, and Metal Shading Language lexer, comment/string masker, and directive extractor. */

import type { CapabilityTag, CoupledTag } from "../../../core/ir.ts";
import { countLinesCpp } from "./dialect.ts";

type CppTokenKind = "ident" | "objc_kw" | "number" | "string" | "char" | "punct" | "pp";

export interface CppToken {
  readonly kind: CppTokenKind;
  readonly text: string;
  readonly line: number;
  readonly endLine: number;
  readonly start: number;
  readonly end: number;
}

export interface CppComment {
  readonly raw: string;
  readonly line: number;
  readonly endLine: number;
  readonly start: number;
  readonly end: number;
  readonly isStandalone: boolean;
  readonly isDoc: boolean;
}

export interface CppLexResult {
  readonly tokens: CppToken[];
  readonly comments: CppComment[];
  readonly maskRanges: [number, number][];
  readonly loc: number;
  readonly parseError: string | null;
}

const OBJC_DIRECTIVES = new Set([
  "@interface",
  "@implementation",
  "@protocol",
  "@end",
  "@property",
  "@synthesize",
  "@dynamic",
  "@import",
  "@class",
  "@selector",
  "@try",
  "@catch",
  "@finally",
  "@throw",
  "@autoreleasepool",
  "@synchronized",
  "@public",
  "@private",
  "@protected",
  "@package",
  "@optional",
  "@required",
  "@available",
  "@encode",
  "@compatibility_alias",
]);

const MULTI_CHAR_PUNCT_3 = new Set(["<=>", "->*", "...", "<<="]);
const MULTI_CHAR_PUNCT_2 = new Set([
  "::",
  "->",
  ".*",
  "<=",
  ">=",
  "==",
  "!=",
  "&&",
  "||",
  "++",
  "--",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "<<",
]);

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36 || code >= 128;
}

function isIdentContinue(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isHexOrIdentDigit(code: number): boolean {
  return isDigit(code) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isRawStringPrefix(src: string, pos: number): number {
  const ch = src[pos];
  if (ch === "R" && src[pos + 1] === '"') return 1;
  if ((ch === "L" || ch === "u" || ch === "U") && src[pos + 1] === "R" && src[pos + 2] === '"') return 2;
  if (ch === "u" && src[pos + 1] === "8" && src[pos + 2] === "R" && src[pos + 3] === '"') return 3;
  return 0;
}

function isNormalStringPrefix(src: string, pos: number): number {
  const ch = src[pos];
  if (ch === '"' || ch === "'") return 0;
  if (ch === "@" && src[pos + 1] === '"') return 1;
  if ((ch === "L" || ch === "u" || ch === "U") && (src[pos + 1] === '"' || src[pos + 1] === "'")) return 1;
  if (ch === "u" && src[pos + 1] === "8" && (src[pos + 2] === '"' || src[pos + 2] === "'")) return 2;
  return -1;
}

interface LexState {
  readonly src: string;
  readonly len: number;
  pos: number;
  line: number;
  atLineStart: boolean;
  readonly tokens: CppToken[];
  readonly comments: CppComment[];
  readonly maskRanges: [number, number][];
  parseError: string | null;
}

function advanceNewline(st: LexState): void {
  if (st.src[st.pos] === "\r" && st.src[st.pos + 1] === "\n") st.pos += 2;
  else st.pos += 1;
  st.line += 1;
  st.atLineStart = true;
}

function finishCommentSpan(
  st: LexState,
  start: number,
  startLine: number,
  standalone: boolean,
  isBlock: boolean,
  recordComment: boolean,
): void {
  const end = st.pos;
  st.maskRanges.push([start, end]);
  if (!recordComment) return;
  const raw = st.src.slice(start, end);
  const isDoc = isBlock
    ? (raw.startsWith("/**") && !raw.startsWith("/***") && raw !== "/**/") || raw.startsWith("/*!")
    : (raw.startsWith("///") && !raw.startsWith("////")) || raw.startsWith("//!");
  st.comments.push({ raw, line: startLine, endLine: st.line, start, end, isStandalone: standalone, isDoc });
}

function scanLineComment(st: LexState, recordComment: boolean): void {
  const start = st.pos;
  const startLine = st.line;
  const standalone = st.atLineStart;
  st.pos += 2;
  while (st.pos < st.len) {
    const ch = st.src[st.pos]!;
    if (ch === "\\" && (st.src[st.pos + 1] === "\n" || (st.src[st.pos + 1] === "\r" && st.src[st.pos + 2] === "\n"))) {
      st.pos += 1;
      advanceNewline(st);
      continue;
    }
    if (ch === "\n" || ch === "\r") break;
    st.pos += 1;
  }
  finishCommentSpan(st, start, startLine, standalone, false, recordComment);
}

function scanBlockComment(st: LexState, recordComment: boolean): void {
  const start = st.pos;
  const startLine = st.line;
  const standalone = st.atLineStart;
  st.pos += 2;
  let closed = false;
  while (st.pos < st.len) {
    const ch = st.src[st.pos]!;
    if (ch === "*" && st.src[st.pos + 1] === "/") {
      st.pos += 2;
      closed = true;
      break;
    }
    if (ch === "\n" || ch === "\r") advanceNewline(st);
    else st.pos += 1;
  }
  if (!closed && !st.parseError) {
    st.parseError = `SyntaxError: Unterminated block comment starting at line ${startLine}`;
  }
  finishCommentSpan(st, start, startLine, standalone, true, recordComment);
}

function scanRawString(st: LexState, prefixLen: number): CppToken | null {
  const start = st.pos;
  const startLine = st.line;
  let p = st.pos + prefixLen + 1; // right after opening `"`
  let delim = "";
  while (p < st.len && st.src[p] !== "(") {
    const ch = st.src[p]!;
    if (delim.length >= 16 || ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ")" || ch === "\\") {
      return null;
    }
    delim += ch;
    p += 1;
  }
  if (p >= st.len || st.src[p] !== "(") return null;
  st.pos = p + 1;
  const closeSeq = `)${delim}"`;
  let closed = false;
  while (st.pos < st.len) {
    if (st.src.startsWith(closeSeq, st.pos)) {
      st.pos += closeSeq.length;
      closed = true;
      break;
    }
    const ch = st.src[st.pos]!;
    if (ch === "\n" || ch === "\r") advanceNewline(st);
    else st.pos += 1;
  }
  if (!closed && !st.parseError) {
    st.parseError = `SyntaxError: Unterminated raw string literal starting at line ${startLine}`;
  }
  const end = st.pos;
  st.maskRanges.push([start, end]);
  st.atLineStart = false;
  return { kind: "string", text: st.src.slice(start, end), line: startLine, endLine: st.line, start, end };
}

function scanQuotedLiteral(st: LexState, prefixLen: number): CppToken {
  const start = st.pos;
  const startLine = st.line;
  const quotePos = st.pos + prefixLen;
  const quote = st.src[quotePos]!;
  st.pos = quotePos + 1;
  let closed = false;
  while (st.pos < st.len) {
    const ch = st.src[st.pos]!;
    if (ch === "\\") {
      st.pos += 1;
      if (st.pos < st.len) {
        if (st.src[st.pos] === "\n" || st.src[st.pos] === "\r") advanceNewline(st);
        else st.pos += 1;
      }
      continue;
    }
    if (ch === quote) {
      st.pos += 1;
      closed = true;
      break;
    }
    if (ch === "\n" || ch === "\r") break;
    st.pos += 1;
  }
  if (!closed && !st.parseError) {
    st.parseError = `SyntaxError: Unterminated ${quote === '"' ? "string" : "character"} literal at line ${startLine}`;
  }
  const end = st.pos;
  st.maskRanges.push([start, end]);
  st.atLineStart = false;
  return {
    kind: quote === '"' ? "string" : "char",
    text: st.src.slice(start, end),
    line: startLine,
    endLine: st.line,
    start,
    end,
  };
}

function scanPreprocessorDirective(st: LexState): void {
  const start = st.pos;
  const startLine = st.line;
  st.pos += 1;
  st.atLineStart = false;
  let cleaned = "#";
  while (st.pos < st.len) {
    const ch = st.src[st.pos]!;
    if (ch === "\n" || ch === "\r") break;
    if (ch === "\\" && (st.src[st.pos + 1] === "\n" || (st.src[st.pos + 1] === "\r" && st.src[st.pos + 2] === "\n"))) {
      st.pos += 1;
      advanceNewline(st);
      cleaned += " ";
      continue;
    }
    if (ch === "/" && st.src[st.pos + 1] === "/") {
      scanLineComment(st, true);
      break;
    }
    if (ch === "/" && st.src[st.pos + 1] === "*") {
      scanBlockComment(st, true);
      cleaned += " ";
      continue;
    }
    if (ch === '"' || ch === "'") {
      const litStart = st.pos;
      const tok = scanQuotedLiteral(st, 0);
      cleaned += st.src.slice(litStart, tok.end);
      continue;
    }
    cleaned += ch;
    st.pos += 1;
  }
  const end = st.pos;
  st.tokens.push({
    kind: "pp",
    text: cleaned.trim(),
    line: startLine,
    endLine: st.line,
    start,
    end,
  });
}

function scanNumber(st: LexState): CppToken {
  const start = st.pos;
  const startLine = st.line;
  if (st.src[st.pos] === ".") st.pos += 1;
  while (st.pos < st.len) {
    const ch = st.src[st.pos]!;
    const code = ch.charCodeAt(0);
    if (ch === "'") {
      const nextCode = st.pos + 1 < st.len ? st.src.charCodeAt(st.pos + 1) : 0;
      if (isHexOrIdentDigit(nextCode)) {
        st.pos += 2;
        continue;
      }
      break;
    }
    if ((ch === "e" || ch === "E" || ch === "p" || ch === "P") && (st.src[st.pos + 1] === "+" || st.src[st.pos + 1] === "-")) {
      st.pos += 2;
      continue;
    }
    if (ch === "." || isHexOrIdentDigit(code)) {
      st.pos += 1;
      continue;
    }
    break;
  }
  st.atLineStart = false;
  return { kind: "number", text: st.src.slice(start, st.pos), line: startLine, endLine: st.line, start, end: st.pos };
}

function scanNextToken(st: LexState): void {
  const ch = st.src[st.pos]!;
  if (ch === " " || ch === "\t" || ch === "\f" || ch === "\v") {
    st.pos += 1;
    return;
  }
  if (ch === "\n" || ch === "\r") {
    advanceNewline(st);
    return;
  }
  if (ch === "/" && st.src[st.pos + 1] === "/") {
    scanLineComment(st, true);
    return;
  }
  if (ch === "/" && st.src[st.pos + 1] === "*") {
    scanBlockComment(st, true);
    return;
  }
  if (ch === "#" && st.atLineStart) {
    scanPreprocessorDirective(st);
    return;
  }
  const rawPfx = isRawStringPrefix(st.src, st.pos);
  if (rawPfx > 0) {
    const rawTok = scanRawString(st, rawPfx);
    if (rawTok) {
      st.tokens.push(rawTok);
      return;
    }
  }
  const strPfx = isNormalStringPrefix(st.src, st.pos);
  if (strPfx >= 0) {
    st.tokens.push(scanQuotedLiteral(st, strPfx));
    return;
  }
  if (ch === "@" && st.pos + 1 < st.len && isIdentStart(st.src.charCodeAt(st.pos + 1))) {
    const start = st.pos;
    st.pos += 1;
    while (st.pos < st.len && isIdentContinue(st.src.charCodeAt(st.pos))) st.pos += 1;
    const text = st.src.slice(start, st.pos);
    st.atLineStart = false;
    if (OBJC_DIRECTIVES.has(text)) {
      st.tokens.push({ kind: "objc_kw", text, line: st.line, endLine: st.line, start, end: st.pos });
    } else {
      st.tokens.push({ kind: "punct", text: "@", line: st.line, endLine: st.line, start, end: start + 1 });
      st.tokens.push({ kind: "ident", text: text.slice(1), line: st.line, endLine: st.line, start: start + 1, end: st.pos });
    }
    return;
  }
  const code = ch.charCodeAt(0);
  if (isDigit(code) || (ch === "." && st.pos + 1 < st.len && isDigit(st.src.charCodeAt(st.pos + 1)))) {
    st.tokens.push(scanNumber(st));
    return;
  }
  if (isIdentStart(code)) {
    const start = st.pos;
    st.pos += 1;
    while (st.pos < st.len && isIdentContinue(st.src.charCodeAt(st.pos))) st.pos += 1;
    st.atLineStart = false;
    st.tokens.push({ kind: "ident", text: st.src.slice(start, st.pos), line: st.line, endLine: st.line, start, end: st.pos });
    return;
  }
  const start = st.pos;
  const s3 = st.src.slice(start, start + 3);
  if (MULTI_CHAR_PUNCT_3.has(s3)) {
    st.pos += 3;
    st.atLineStart = false;
    st.tokens.push({ kind: "punct", text: s3, line: st.line, endLine: st.line, start, end: st.pos });
    return;
  }
  const s2 = st.src.slice(start, start + 2);
  if (MULTI_CHAR_PUNCT_2.has(s2)) {
    st.pos += 2;
    st.atLineStart = false;
    st.tokens.push({ kind: "punct", text: s2, line: st.line, endLine: st.line, start, end: st.pos });
    return;
  }
  st.pos += 1;
  st.atLineStart = false;
  st.tokens.push({ kind: "punct", text: ch, line: st.line, endLine: st.line, start, end: st.pos });
}

export function lexCppSource(rawSrc: string): CppLexResult {
  const src = rawSrc.startsWith("\uFEFF") ? rawSrc.slice(1) : rawSrc;
  const st: LexState = {
    src,
    len: src.length,
    pos: 0,
    line: 1,
    atLineStart: true,
    tokens: [],
    comments: [],
    maskRanges: [],
    parseError: null,
  };
  while (st.pos < st.len) scanNextToken(st);
  return {
    tokens: st.tokens,
    comments: st.comments,
    maskRanges: st.maskRanges,
    loc: countLinesCpp(src),
    parseError: st.parseError,
  };
}

export function applyMaskRanges(rawSrc: string, ranges: readonly [number, number][]): string {
  const src = rawSrc.startsWith("\uFEFF") ? rawSrc.slice(1) : rawSrc;
  if (ranges.length === 0) return src;
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const chunks: string[] = [];
  let cursor = 0;
  for (const [s, e] of sorted) {
    if (e <= cursor) continue;
    const cs = Math.max(s, cursor);
    if (cs > cursor) chunks.push(src.slice(cursor, cs));
    chunks.push(src.slice(cs, e).replace(/[^\r\n]/g, " "));
    cursor = e;
  }
  if (cursor < src.length) chunks.push(src.slice(cursor));
  return chunks.join("");
}

/** Mask all C++20/ObjC++/Metal comments and string/char literals with spaces while preserving line count. */
export function stripCppCommentsAndStrings(src: string): string {
  const lexed = lexCppSource(src);
  return applyMaskRanges(src, lexed.maskRanges);
}

/** Decode content of a quoted C++/ObjC string literal (`"..."`, `@"..."`, `u8"..."`, `R"d(...)d"`). */
export function decodeCppStringLiteral(raw: string): string {
  let s = raw;
  if (s.startsWith("@")) s = s.slice(1);
  const rawMatch = /^(?:u8|u|U|L)?R"([^\s()\\]{0,16})\(([\s\S]*)\)\1"$/.exec(s);
  if (rawMatch) return rawMatch[2] ?? "";
  s = s.replace(/^(?:u8|u|U|L)/, "");
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
    return s.slice(1, -1).replace(/\\(["\\ntr])/g, (_, esc: string) => {
      if (esc === "n") return "\n";
      if (esc === "t") return "\t";
      if (esc === "r") return "\r";
      return esc;
    });
  }
  return s;
}

const CAP_TAG_RE = /@capability:\s*([A-Za-z0-9._-]+)/g;
const COUPLED_TAG_RE = /COUPLED:\s*([^\n*]+)/g;

export function extractCppCommentFacts(comments: readonly CppComment[]): {
  readonly capabilities: CapabilityTag[];
  readonly coupled: CoupledTag[];
  readonly swallowSpans: [number, number][];
} {
  const capabilities: CapabilityTag[] = [];
  const coupled: CoupledTag[] = [];
  const swallowSpans: [number, number][] = [];
  let swallowStart = -1;
  let swallowEnd = -1;
  const flushSwallow = (): void => {
    if (swallowStart !== -1) swallowSpans.push([swallowStart, swallowEnd + 1]);
    swallowStart = -1;
    swallowEnd = -1;
  };
  for (const c of comments) {
    const hasSwallow = c.raw.toLowerCase().includes("allow-swallow");
    if (hasSwallow) {
      if (!c.isStandalone) {
        flushSwallow();
        swallowSpans.push([c.line, c.endLine]);
      } else if (swallowStart !== -1 && c.line <= swallowEnd + 1) {
        swallowEnd = Math.max(swallowEnd, c.endLine);
      } else {
        flushSwallow();
        swallowStart = c.line;
        swallowEnd = c.endLine;
      }
    } else if (c.isStandalone && swallowStart !== -1 && c.line <= swallowEnd + 1) {
      swallowEnd = Math.max(swallowEnd, c.endLine);
    } else {
      flushSwallow();
    }
    for (const m of c.raw.matchAll(CAP_TAG_RE)) {
      if (m[1]) capabilities.push({ id: m[1].trim(), line: c.line });
    }
    for (const m of c.raw.matchAll(COUPLED_TAG_RE)) {
      const parts = (m[1] ?? "").trim().split(/\s+/);
      if (parts[0]) coupled.push({ id: parts[0], line: c.line, note: parts.slice(1).join(" ").slice(0, 120) });
    }
  }
  flushSwallow();
  return { capabilities, coupled, swallowSpans };
}

/** Extract Doxygen summary (`///` or `/** ... *\/`) directly attached above `declLine`. */
export function findDoxygenBefore(comments: readonly CppComment[], declLine: number): string {
  const attached: CppComment[] = [];
  let expectEnd = declLine - 1;
  for (let i = comments.length - 1; i >= 0; i--) {
    const c = comments[i]!;
    if (c.endLine > expectEnd) continue;
    if (c.endLine < expectEnd) break;
    if (!c.isDoc) break;
    attached.push(c);
    expectEnd = c.line - 1;
  }
  if (attached.length === 0) return "";
  attached.reverse();
  const combined = attached.map((c) => c.raw).join("\n");
  if (/@(?:file|fileoverview|license|copyright)\b/i.test(combined)) return "";
  for (const line of combined.split(/\r?\n/)) {
    const cleaned = line
      .replace(/^\s*(?:\/\*\*|\/\*!|\/\/\/|\/\/!|\*\/|\*)\s?/, "")
      .replace(/\*\/\s*$/, "")
      .replace(/^@(?:brief|summary)\s+/i, "")
      .trim();
    if (cleaned.length > 0 && !cleaned.startsWith("@") && !cleaned.startsWith("\\")) {
      return cleaned.slice(0, 120);
    }
  }
  return "";
}
