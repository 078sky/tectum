/** Hygiene, control-flow nesting, silent-catch, resource lifecycle, and shingle hashing for C++20/ObjC++/Metal function bodies. */

import crypto from "node:crypto";

import type { SilentExceptFact, UnclosedResourceFact } from "../../../core/ir.ts";
import { CPP_CONTROL_KEYWORDS, METAL_ADDR_SPACES, METAL_STAGE_QUALIFIERS } from "./dialect.ts";
import type { CppToken } from "./lexer.ts";

const SHINGLE_PRESERVED_KW = new Set([
  ...CPP_CONTROL_KEYWORDS,
  ...METAL_STAGE_QUALIFIERS,
  ...METAL_ADDR_SPACES,
  "const",
  "constexpr",
  "auto",
  "nullptr",
  "true",
  "false",
  "this",
  "self",
  "super",
  "nil",
  "YES",
  "NO",
  "struct",
  "class",
  "enum",
  "using",
  "namespace",
  "template",
  "typename",
]);

const NESTING_KW = new Set(["if", "for", "while", "do", "switch", "try", "catch", "@try", "@catch", "@autoreleasepool", "@synchronized"]);
const LOOP_KW = new Set(["for", "while", "do"]);
const BROAD_CATCH_TYPES = new Set(["...", "exception", "NSException", "id", "std::exception"]);
const CALL_NON_FUNC_KW = new Set([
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

const RESOURCE_SPECS: readonly { readonly opener: string; readonly closers: readonly string[]; readonly label: string }[] = [
  { opener: "fopen", closers: ["fclose"], label: "fopen" },
  { opener: "dlopen", closers: ["dlclose"], label: "dlopen" },
  { opener: "computeCommandEncoderWithDescriptor", closers: ["endEncoding"], label: "MTLComputeCommandEncoder" },
  { opener: "computeCommandEncoder", closers: ["endEncoding"], label: "MTLComputeCommandEncoder" },
  { opener: "renderCommandEncoderWithDescriptor", closers: ["endEncoding"], label: "MTLRenderCommandEncoder" },
  { opener: "renderCommandEncoder", closers: ["endEncoding"], label: "MTLRenderCommandEncoder" },
  { opener: "blitCommandEncoderWithDescriptor", closers: ["endEncoding"], label: "MTLBlitCommandEncoder" },
  { opener: "blitCommandEncoder", closers: ["endEncoding"], label: "MTLBlitCommandEncoder" },
  { opener: "commandBuffer", closers: ["commit", "enqueue"], label: "MTLCommandBuffer" },
  { opener: "commandBufferWithUnretainedReferences", closers: ["commit", "enqueue"], label: "MTLCommandBuffer" },
];
const RESOURCE_BY_OPENER = new Map(RESOURCE_SPECS.map((s) => [s.opener, s]));

export const CPP_PERSONAL_PATH_RE =
  /(?:\/Users\/(?!(?:foo|bar|user|test|example|demo)\/)[A-Za-z0-9._-]+\/|\/home\/(?!(?:project|node|app|user|foo|bar|test|example|demo|agent|op|runner|ubuntu)\/)[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\(?!(?:foo|bar|user|test|example|demo|runneradmin)\\)[A-Za-z0-9._-]+\\|\/(?:tmp|var\/tmp)\/(?!(?:test|demo|example|foo|bar))[A-Za-z0-9._-]+)/;

export function findMatchingDelim(tokens: readonly CppToken[], openIdx: number, openCh: string, closeCh: string, endIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i <= endIdx; i++) {
    const t = tokens[i]!;
    if (t.kind === "punct") {
      if (t.text === openCh) depth += 1;
      else if (t.text === closeCh) {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

export interface PpIfFrame {
  readonly entry: number;
  readonly isIfZero: boolean;
  readonly branches: number[];
  sawElse: boolean;
}

export function stepPreprocessorIfStack(
  ppText: string,
  depth: number,
  ifStack: PpIfFrame[],
): { readonly depth: number; readonly split: boolean } {
  const m = /^#\s*(ifdef|ifndef|if|elif|else|endif)\b(.*)/.exec(ppText);
  if (!m) return { depth, split: false };
  const dir = m[1]!;
  const rest = (m[2] ?? "").trim();
  if (dir === "if" || dir === "ifdef" || dir === "ifndef") {
    ifStack.push({ entry: depth, isIfZero: dir === "if" && /^0\b/.test(rest), branches: [], sawElse: false });
    return { depth, split: false };
  }
  if (dir === "elif" || dir === "else") {
    const top = ifStack[ifStack.length - 1];
    if (!top) return { depth, split: false };
    if (!(top.isIfZero && !top.sawElse)) top.branches.push(depth);
    top.sawElse = true;
    return { depth: top.entry, split: false };
  }
  const top = ifStack.pop();
  if (!top) return { depth, split: false };
  if (!(top.isIfZero && !top.sawElse)) top.branches.push(depth);
  const split = new Set(top.branches).size > 1;
  const nextDepth = top.branches.length > 0 ? Math.max(0, ...top.branches) : top.entry;
  return { depth: nextDepth, split };
}

export function findMatchingBrace(tokens: readonly CppToken[], openIdx: number, endIdx = tokens.length - 1): number {
  let depth = 0;
  const ifStack: PpIfFrame[] = [];
  for (let i = openIdx; i <= endIdx; i++) {
    const t = tokens[i]!;
    if (t.kind === "pp") {
      depth = stepPreprocessorIfStack(t.text, depth, ifStack).depth;
      continue;
    }
    if (t.kind === "punct") {
      if (t.text === "{") depth += 1;
      else if (t.text === "}") {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return -1;
}

export function findMatchingParen(tokens: readonly CppToken[], openIdx: number, endIdx = tokens.length - 1): number {
  return findMatchingDelim(tokens, openIdx, "(", ")", endIdx);
}

export function findMatchingAngle(tokens: readonly CppToken[], openIdx: number, endIdx = tokens.length - 1): number {
  let depth = 0;
  for (let i = openIdx; i <= endIdx; i++) {
    const t = tokens[i]!;
    if (t.kind !== "punct") continue;
    if (t.text === ";") return -1;
    if (t.text === "(" || t.text === "[") {
      const m = findMatchingDelim(tokens, i, t.text, t.text === "(" ? ")" : "]", endIdx);
      if (m === -1) return -1;
      i = m;
      continue;
    }
    if (t.text === "<") depth += 1;
    else if (t.text === ">") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Advance past C++ constructor member-initializer lists (`: a(1), b{2}`) and C++20 trailing `requires` clauses to locate `{` or `;`. */
export function findFunctionBodyOrSemi(
  tokens: readonly CppToken[],
  afterCloseParen: number,
  endIdx: number,
): { readonly bodyOpen: number; readonly stmtEnd: number } {
  let i = afterCloseParen;
  let inInitList = false;
  while (i <= endIdx) {
    const t = tokens[i]!;
    if (t.kind === "pp") {
      i += 1;
      continue;
    }
    if (t.text === ";") return { bodyOpen: -1, stmtEnd: i };
    if (t.text === ":" && !inInitList) {
      inInitList = true;
      i += 1;
      continue;
    }
    if (t.text === "requires" && !inInitList) {
      // Skip C++20 trailing `requires` clause (including nested `requires(T x) { ... }`)
      i += 1;
      while (i <= endIdx && tokens[i]!.text !== ";" && tokens[i]!.text !== "{") {
        if (tokens[i]!.text === "(") {
          const cp = findMatchingParen(tokens, i, endIdx);
          i = cp === -1 ? i + 1 : cp + 1;
          continue;
        }
        if (tokens[i]!.text === "requires") {
          i += 1;
          if (i <= endIdx && tokens[i]!.text === "(") {
            const cp = findMatchingParen(tokens, i, endIdx);
            if (cp !== -1) i = cp + 1;
          }
          if (i <= endIdx && tokens[i]!.text === "{") {
            const cb = findMatchingBrace(tokens, i, endIdx);
            if (cb !== -1) i = cb + 1;
          }
          continue;
        }
        i += 1;
      }
      continue;
    }
    if (t.text === "(") {
      const cp = findMatchingParen(tokens, i, endIdx);
      i = cp === -1 ? i + 1 : cp + 1;
      continue;
    }
    if (t.text === "{") {
      if (inInitList) {
        // Check if `{` belongs to a member brace-initializer (`m_buf{nullptr}`) vs the constructor body `{ ... }`
        const prev = i > afterCloseParen ? tokens[i - 1] : undefined;
        const isMemberBraceInit = prev !== undefined && (prev.kind === "ident" || prev.text === ">");
        if (isMemberBraceInit) {
          const cb = findMatchingBrace(tokens, i, endIdx);
          if (cb !== -1) {
            i = cb + 1;
            continue;
          }
        }
      }
      const cb = findMatchingBrace(tokens, i, endIdx);
      return { bodyOpen: i, stmtEnd: cb === -1 ? endIdx : cb };
    }
    i += 1;
  }
  return { bodyOpen: -1, stmtEnd: endIdx };
}

export function computeCppShingles(tokens: readonly CppToken[], start: number, end: number, k = 8): string[] {
  const norm: string[] = [];
  for (let i = start; i <= end; i++) {
    const t = tokens[i]!;
    if (t.kind === "pp") continue;
    if (t.kind === "punct" && t.text === "::" && i + 1 <= end && tokens[i + 1]!.kind === "ident") {
      let j = i + 1;
      while (j + 2 <= end && tokens[j + 1]!.text === "::" && tokens[j + 2]!.kind === "ident") j += 2;
      const leaf = tokens[j]!.text;
      norm.push(SHINGLE_PRESERVED_KW.has(leaf) ? leaf : "ID");
      i = j;
      continue;
    }
    if (t.kind === "ident") {
      let j = i;
      while (j + 2 <= end && tokens[j + 1]!.text === "::" && tokens[j + 2]!.kind === "ident") j += 2;
      const leaf = tokens[j]!.text;
      norm.push(SHINGLE_PRESERVED_KW.has(leaf) ? leaf : "ID");
      i = j;
      continue;
    }
    if (t.kind === "number") norm.push("NUM");
    else if (t.kind === "string") norm.push("STR");
    else if (t.kind === "char") norm.push("CHAR");
    else norm.push(t.text);
  }
  if (norm.length < k) return [];
  const out: string[] = [];
  for (let i = 0; i <= norm.length - k; i++) {
    out.push(crypto.createHash("sha1").update(norm.slice(i, i + k).join("|")).digest("hex").slice(0, 12));
  }
  return out;
}

export interface LocalStaticVar {
  readonly name: string;
  readonly type: string;
  readonly line: number;
}

/** Scan function body for non-const/non-constexpr function-local `static` or `thread_local` mutable variables. */
export function scanLocalMutableStatics(
  tokens: readonly CppToken[],
  bodyStart: number,
  bodyEnd: number,
): LocalStaticVar[] {
  const out: LocalStaticVar[] = [];
  let parenDepth = 0;
  let atStmtStart = true;
  for (let i = bodyStart + 1; i < bodyEnd; i++) {
    const t = tokens[i]!;
    if (t.kind === "pp") continue;
    if (t.kind === "punct") {
      if (t.text === "(") { parenDepth += 1; atStmtStart = false; continue; }
      if (t.text === ")") { parenDepth = Math.max(0, parenDepth - 1); continue; }
      if (parenDepth === 0 && (t.text === ";" || t.text === "{" || t.text === "}")) {
        atStmtStart = true;
        continue;
      }
      atStmtStart = false;
      continue;
    }
    if (parenDepth > 0 || !atStmtStart) {
      atStmtStart = false;
      continue;
    }
    if (t.kind === "ident" && (t.text === "static" || t.text === "thread_local")) {
      let j = i;
      let isConst = false;
      while (j < bodyEnd && tokens[j]!.kind === "ident" && (tokens[j]!.text === "static" || tokens[j]!.text === "thread_local" || tokens[j]!.text === "inline" || tokens[j]!.text === "const" || tokens[j]!.text === "constexpr" || tokens[j]!.text === "consteval" || tokens[j]!.text === "volatile")) {
        if (tokens[j]!.text === "const" || tokens[j]!.text === "constexpr" || tokens[j]!.text === "consteval") isConst = true;
        j += 1;
      }
      let semi = j;
      let aD = 0;
      let pD = 0;
      let bD = 0;
      let initIdx = -1;
      while (semi < bodyEnd) {
        const tx = tokens[semi]!.text;
        if (tx === "<") aD += 1;
        else if (tx === ">") aD = Math.max(0, aD - 1);
        else if (tx === "(") {
          if (aD === 0 && pD === 0 && bD === 0 && initIdx === -1) initIdx = semi;
          pD += 1;
        } else if (tx === ")") pD = Math.max(0, pD - 1);
        else if (tx === "{") {
          if (aD === 0 && pD === 0 && bD === 0 && initIdx === -1) initIdx = semi;
          bD += 1;
        } else if (tx === "}") bD = Math.max(0, bD - 1);
        else if (tx === "=" && aD === 0 && pD === 0 && bD === 0 && initIdx === -1) initIdx = semi;
        else if (tx === ";" && aD === 0 && pD === 0 && bD === 0) break;
        semi += 1;
      }
      if (!isConst && semi < bodyEnd && tokens[semi]!.text === ";") {
        let declEnd = initIdx !== -1 ? initIdx - 1 : semi - 1;
        while (declEnd >= j && tokens[declEnd]!.text === "]") {
          let bd = 0;
          while (declEnd >= j) {
            if (tokens[declEnd]!.text === "]") bd += 1;
            else if (tokens[declEnd]!.text === "[") { bd -= 1; if (bd === 0) break; }
            declEnd -= 1;
          }
          declEnd -= 1;
        }
        if (declEnd > j && tokens[declEnd]!.kind === "ident") {
          const name = tokens[declEnd]!.text;
          const typeStr = tokens.slice(j, declEnd).map((x) => x.text).join(" ").replace(/\s*::\s*/g, "::").replace(/\s*<\s*/g, "<").replace(/\s*>\s*/g, ">").replace(/\s*([*&])\s*/g, "$1").trim();
          if (typeStr && !name.startsWith("__") && !typeStr.startsWith("const ")) {
            out.push({ name, type: typeStr, line: t.line });
          }
        }
      }
      i = semi;
      atStmtStart = true;
      continue;
    }
    atStmtStart = false;
  }
  return out;
}

export function recordControlNesting(
  tokens: readonly CppToken[],
  bodyStart: number,
  bodyEnd: number,
): { readonly maxNesting: number; readonly loopDepthAt: Map<number, number>; readonly bodyStmts: number } {
  let maxNesting = 0;
  let bodyStmts = 0;
  const loopDepthAt = new Map<number, number>();
  const braceKinds: { readonly isCtrl: boolean; readonly isLoop: boolean }[] = [];
  let ctrlDepth = 0;
  let loopDepth = 0;
  let parenDepth = 0;
  let pendingCtrl = false;
  let pendingLoop = false;
  let pendingHeaderOpen = false;

  for (let i = bodyStart + 1; i < bodyEnd; i++) {
    const t = tokens[i]!;
    loopDepthAt.set(i, loopDepth + (pendingLoop && !pendingHeaderOpen && parenDepth === 0 ? 1 : 0));
    if (t.kind === "punct") {
      if (t.text === "(") {
        parenDepth += 1;
        if (pendingHeaderOpen && parenDepth === 1) pendingHeaderOpen = false;
      } else if (t.text === ")") {
        parenDepth = Math.max(0, parenDepth - 1);
      } else if (t.text === ";") {
        if (parenDepth === 0) {
          bodyStmts += 1;
          pendingCtrl = false;
          pendingLoop = false;
          pendingHeaderOpen = false;
        }
      } else if (t.text === "{") {
        const enterCtrl = parenDepth === 0 && pendingCtrl;
        const enterLoop = parenDepth === 0 && pendingLoop;
        braceKinds.push({ isCtrl: enterCtrl, isLoop: enterLoop });
        if (enterCtrl) {
          ctrlDepth += 1;
          if (ctrlDepth > maxNesting) maxNesting = ctrlDepth;
        }
        if (enterLoop) loopDepth += 1;
        if (parenDepth === 0) {
          pendingCtrl = false;
          pendingLoop = false;
          pendingHeaderOpen = false;
        }
      } else if (t.text === "}") {
        const popped = braceKinds.pop();
        if (popped?.isCtrl) ctrlDepth = Math.max(0, ctrlDepth - 1);
        if (popped?.isLoop) loopDepth = Math.max(0, loopDepth - 1);
      }
      continue;
    }
    if (parenDepth === 0 && (t.kind === "ident" || t.kind === "objc_kw") && NESTING_KW.has(t.text)) {
      const isElseIf = t.text === "if" && i > bodyStart + 1 && tokens[i - 1]!.text === "else";
      if (!isElseIf) {
        bodyStmts += 1;
        pendingCtrl = true;
        if (LOOP_KW.has(t.text)) {
          pendingLoop = true;
          pendingHeaderOpen = t.text !== "do";
        }
      }
      if (ctrlDepth + (isElseIf ? 0 : 1) > maxNesting) maxNesting = ctrlDepth + (isElseIf ? 0 : 1);
    } else if (parenDepth === 0 && t.kind === "ident" && (t.text === "return" || t.text === "co_return" || t.text === "throw" || t.text === "break" || t.text === "continue")) {
      bodyStmts += 1;
    }
  }
  return { maxNesting, loopDepthAt, bodyStmts };
}

function isSilentCatchBody(tokens: readonly CppToken[], openBrace: number, closeBrace: number): string | null {
  const inner: CppToken[] = [];
  for (let i = openBrace + 1; i < closeBrace; i++) {
    if (tokens[i]!.kind !== "pp") inner.push(tokens[i]!);
  }
  if (inner.length === 0) return "{}";
  const joined = inner.map((t) => t.text).join(" ");
  if (/^(?:\(\s*void\s*\)\s*[A-Za-z_]\w*\s*;|static_cast\s*<\s*void\s*>\s*\(\s*[A-Za-z_]\w*\s*\)\s*;|return(?:\s+(?:nullptr|NULL|nil|0|false|true|\{\s*\}))?\s*;|continue\s*;|break\s*;)+$/.test(joined)) {
    return joined.slice(0, 60);
  }
  return null;
}

export function detectSilentCatchAt(
  tokens: readonly CppToken[],
  idx: number,
  bodyEnd: number,
  swallowSpans: readonly [number, number][],
): SilentExceptFact | null {
  const tk = tokens[idx]!;
  if (tk.text !== "catch" && tk.text !== "@catch") return null;
  const openP = idx + 1 <= bodyEnd && tokens[idx + 1]!.text === "(" ? idx + 1 : -1;
  if (openP === -1) return null;
  const closeP = findMatchingParen(tokens, openP, bodyEnd);
  if (closeP === -1) return null;
  const openB = closeP + 1 <= bodyEnd && tokens[closeP + 1]!.text === "{" ? closeP + 1 : -1;
  if (openB === -1) return null;
  const closeB = findMatchingBrace(tokens, openB, bodyEnd);
  if (closeB === -1) return null;

  const handlerToks = tokens.slice(openP + 1, closeP).map((t) => t.text);
  const handlerStr = handlerToks.join(" ");
  const isBroad = handlerToks.includes("...") || handlerToks.some((x) => BROAD_CATCH_TYPES.has(x)) || handlerStr.includes("std :: exception");
  if (!isBroad) return null;

  const silentBody = isSilentCatchBody(tokens, openB, closeB);
  if (silentBody === null) return null;
  if (swallowSpans.some(([s, e]) => s <= tokens[closeB]!.endLine && e >= tk.line)) return null;
  return { line: tk.line, handler: `${tk.text}(${handlerStr.replace(/\s*::\s*/g, "::")})`, body: silentBody };
}

export function scanResourceTracker(
  tokens: readonly CppToken[],
  bodyStart: number,
  bodyEnd: number,
  fnName: string,
  closerNames: ReadonlySet<string>,
): { readonly unclosed: UnclosedResourceFact[]; readonly acquired: string[] } {
  const returnedIds = new Set<string>();
  const passedOutIds = new Set<string>();
  const smartWrappedLines = new Set<number>();

  for (let i = bodyStart + 1; i < bodyEnd; i++) {
    const tk = tokens[i]!;
    if (tk.kind === "ident" && (tk.text === "return" || tk.text === "co_return")) {
      for (let j = i + 1; j < bodyEnd && tokens[j]!.text !== ";"; j++) {
        if (tokens[j]!.kind === "ident") returnedIds.add(tokens[j]!.text);
      }
    }
    if (tk.kind === "ident" && (tk.text === "unique_ptr" || tk.text === "shared_ptr" || tk.text === "scoped_refptr" || tk.text === "CFAutoRelease")) {
      smartWrappedLines.add(tk.line);
    }
    if (tk.kind === "punct" && tk.text === "(" && i > bodyStart + 1) {
      const prev = tokens[i - 1]!;
      if (prev.kind === "ident" && !CALL_NON_FUNC_KW.has(prev.text) && !RESOURCE_BY_OPENER.has(prev.text)) {
        const closeP = findMatchingParen(tokens, i, bodyEnd);
        if (closeP !== -1) {
          for (let j = i + 1; j < closeP; j++) {
            if (tokens[j]!.kind === "ident") passedOutIds.add(tokens[j]!.text);
          }
        }
      }
    }
  }

  const unclosed: UnclosedResourceFact[] = [];
  const acquired: string[] = [];
  const seenOpen = new Set<string>();

  for (let i = bodyStart + 1; i < bodyEnd; i++) {
    const tk = tokens[i]!;
    if (tk.kind !== "ident") continue;
    const spec = RESOURCE_BY_OPENER.get(tk.text);
    if (!spec) continue;
    const next = tokens[i + 1];
    if (!next || (next.text !== "(" && next.text !== ":" && next.text !== "]")) continue;
    if (smartWrappedLines.has(tk.line)) continue;

    let boundVar: string | null = null;
    let isDirectlyReturned = false;
    let isMemberAssigned = false;
    let nestP = 0;
    let nestB = 0;
    for (let b = i - 1; b > bodyStart && b >= i - 128; b--) {
      const bt = tokens[b]!;
      if (bt.text === ")") { nestP += 1; continue; }
      if (bt.text === "(") { if (nestP > 0) { nestP -= 1; continue; } }
      if (bt.text === "]") { nestB += 1; continue; }
      if (bt.text === "[") { if (nestB > 0) { nestB -= 1; continue; } }
      if (bt.text === ";" || bt.text === "{" || bt.text === "}") break;
      if (nestP > 0 || nestB > 0) continue;
      if (bt.kind === "ident" && (bt.text === "return" || bt.text === "co_return")) {
        isDirectlyReturned = true;
        break;
      }
      if (bt.text === "=" && b > bodyStart + 1 && tokens[b - 1]!.kind === "ident") {
        boundVar = tokens[b - 1]!.text;
        if (b >= 3 && (tokens[b - 2]!.text === "." || tokens[b - 2]!.text === "->")) isMemberAssigned = true;
        if (boundVar.startsWith("_") || boundVar.startsWith("m_") || boundVar.endsWith("_")) isMemberAssigned = true;
        break;
      }
    }
    if (isMemberAssigned) {
      if (!acquired.includes(spec.label)) acquired.push(spec.label);
      continue;
    }
    if (isDirectlyReturned) continue;
    if (boundVar && (returnedIds.has(boundVar) || passedOutIds.has(boundVar))) continue;
    if (spec.closers.some((c) => closerNames.has(c))) continue;
    const dedupKey = `${spec.label}:${tk.line}`;
    if (!seenOpen.has(dedupKey)) {
      seenOpen.add(dedupKey);
      unclosed.push({ line: tk.line, function: fnName, resource: spec.label });
    }
  }
  return { unclosed, acquired };
}

export function isObjcMessageOpen(tokens: readonly CppToken[], idx: number, endIdx: number): number {
  const t = tokens[idx]!;
  if (t.kind !== "punct" || t.text !== "[") return -1;
  const prev = idx > 0 ? tokens[idx - 1] : undefined;
  const next = idx + 1 <= endIdx ? tokens[idx + 1] : undefined;
  if (!next || next.text === "]") return -1;
  if (prev && (prev.kind === "ident" || prev.kind === "number" || prev.kind === "string" || prev.text === "]" || prev.text === "@")) {
    return -1;
  }
  if (prev?.text === ")") {
    let d = 1;
    let openP = idx - 2;
    while (openP >= 0 && d > 0) {
      if (tokens[openP]!.text === ")") d += 1;
      else if (tokens[openP]!.text === "(") d -= 1;
      if (d > 0) openP -= 1;
    }
    const beforeP = openP > 0 ? tokens[openP - 1] : undefined;
    if (openP < 0 || (beforeP && (beforeP.kind === "ident" || beforeP.text === ")" || beforeP.text === "]" || beforeP.text === ">"))) {
      return -1;
    }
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

export function parseObjcMessageSend(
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

export function findRangeForCloseParen(
  tokens: readonly CppToken[],
  identIdx: number,
  bodyStart: number,
  bodyEnd: number,
): number {
  let k = identIdx - 1;
  let ad = 0;
  while (k > bodyStart) {
    const tx = tokens[k]!.text;
    if (tx === ">") ad += 1;
    else if (tx === "<") ad = Math.max(0, ad - 1);
    else if (ad === 0) {
      if (tx === "(") {
        if (k > bodyStart && tokens[k - 1]!.text === "for") {
          return findMatchingDelim(tokens, k, "(", ")", bodyEnd);
        }
        return -1;
      }
      if (tx === ";" || tx === "{" || tx === "}" || tx === ")" || tx === "," || tx === ":") return -1;
    }
    k -= 1;
  }
  return -1;
}

export function findInitExprEnd(tokens: readonly CppToken[], start: number, bodyEnd: number): number {
  let pD = 0;
  let bD = 0;
  let brD = 0;
  for (let k = start; k < bodyEnd; k++) {
    const tx = tokens[k]!.text;
    if (tx === "(") pD += 1;
    else if (tx === ")") {
      if (pD === 0) return k - 1;
      pD -= 1;
    } else if (tx === "[") bD += 1;
    else if (tx === "]") bD = Math.max(0, bD - 1);
    else if (tx === "{") brD += 1;
    else if (tx === "}") brD = Math.max(0, brD - 1);
    else if (pD === 0 && bD === 0 && brD === 0 && (tx === ";" || tx === ",")) return k - 1;
  }
  return bodyEnd - 1;
}
