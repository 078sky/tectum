/** Delimiter matching and preprocessor `#if/#elif/#else/#endif` branch-balancing helpers for C++20/ObjC++/Metal. */

import type { CppToken } from "./lexer.ts";

export type PpCondKind = "if" | "if0" | "elif" | "else" | "endif";

function isDeadZeroExpr(rawRest: string): boolean {
  const noComments = rawRest.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/, "").trim();
  return /^\(?\s*0[uUlL]*\s*\)?$/.test(noComments);
}

export function parsePpCondDirective(ppText: string): PpCondKind | null {
  const m = /^#\s*(ifdef|ifndef|if|elif|else|endif)\b(.*)/.exec(ppText);
  if (!m) return null;
  const dir = m[1]!;
  const rest = (m[2] ?? "").trim();
  if (dir === "if") return isDeadZeroExpr(rest) ? "if0" : "if";
  if (dir === "ifdef" || dir === "ifndef") return "if";
  if (dir === "elif") return "elif";
  if (dir === "else") return "else";
  return "endif";
}

/** Starting at an `#else` or `#elif` token, advance to its matching `#endif` (handling nested `#if..#endif`). */
export function skipToMatchingEndif(tokens: readonly CppToken[], startIdx: number, endIdx: number): number {
  let nest = 0;
  for (let i = startIdx + 1; i <= endIdx; i++) {
    const t = tokens[i]!;
    if (t.kind !== "pp") continue;
    const kind = parsePpCondDirective(t.text);
    if (kind === "if" || kind === "if0") nest += 1;
    else if (kind === "endif") {
      if (nest === 0) return i;
      nest -= 1;
    }
  }
  return endIdx;
}

/** Starting at an `#if 0` token, advance to the matching `#else`, `#elif`, or `#endif` at the same nesting level. */
export function skipDeadIfZeroBranch(
  tokens: readonly CppToken[],
  startIdx: number,
  endIdx: number,
): { readonly index: number; readonly landedOn: "else" | "elif" | "endif" | "eof" } {
  let nest = 0;
  for (let i = startIdx + 1; i <= endIdx; i++) {
    const t = tokens[i]!;
    if (t.kind !== "pp") continue;
    const kind = parsePpCondDirective(t.text);
    if (kind === "if" || kind === "if0") nest += 1;
    else if (kind === "endif") {
      if (nest === 0) return { index: i, landedOn: "endif" };
      nest -= 1;
    } else if (nest === 0 && (kind === "else" || kind === "elif")) {
      return { index: i, landedOn: kind };
    }
  }
  return { index: endIdx, landedOn: "eof" };
}

/** Collect skipped token indices and line count inside inactive `#if 0` blocks or unmatched `#else/#elif..#endif` split-header branches within `[start, end]`. */
export function collectSkippedPpRegion(
  tokens: readonly CppToken[],
  start: number,
  end: number,
  bodyStartLine: number,
  bodyEndLine: number,
): { readonly skipped: Set<number>; readonly skippedLines: number } {
  const skipped = new Set<number>();
  let skippedLines = 0;
  const addSpan = (sLine: number, eLine: number): void => {
    const lo = Math.max(sLine, bodyStartLine + 1);
    const hi = Math.min(eLine, bodyEndLine - 1);
    if (hi >= lo) skippedLines += hi - lo + 1;
  };
  let ppDepth = 0;
  for (let i = start; i <= end; i++) {
    const t = tokens[i]!;
    if (t.kind !== "pp") continue;
    const kind = parsePpCondDirective(t.text);
    if (kind === "if") {
      ppDepth += 1;
    } else if (kind === "if0") {
      const target = skipDeadIfZeroBranch(tokens, i, end);
      const hasAlt = target.landedOn === "else" || target.landedOn === "elif";
      const markEnd = hasAlt ? target.index - 1 : target.index;
      for (let k = i; k <= markEnd; k++) skipped.add(k);
      addSpan(t.line, hasAlt ? tokens[target.index]!.line - 1 : tokens[target.index]!.endLine);
      if (hasAlt) ppDepth += 1;
      i = target.index;
    } else if (kind === "else" || kind === "elif") {
      if (ppDepth === 0) {
        const endIfIdx = skipToMatchingEndif(tokens, i, end);
        for (let k = i; k <= endIfIdx; k++) skipped.add(k);
        addSpan(t.line, tokens[endIfIdx]!.endLine);
        i = endIfIdx;
      }
    } else if (kind === "endif") {
      if (ppDepth > 0) ppDepth -= 1;
    }
  }
  return { skipped, skippedLines };
}

export function findMatchingDelim(
  tokens: readonly CppToken[],
  openIdx: number,
  openCh: string,
  closeCh: string,
  endIdx: number,
): number {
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
  const kind = parsePpCondDirective(ppText);
  if (!kind) return { depth, split: false };
  if (kind === "if" || kind === "if0") {
    ifStack.push({ entry: depth, isIfZero: kind === "if0", branches: [], sawElse: false });
    return { depth, split: false };
  }
  if (kind === "elif" || kind === "else") {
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
      const kind = parsePpCondDirective(t.text);
      if (kind === "if0") {
        const target = skipDeadIfZeroBranch(tokens, i, endIdx);
        if (target.landedOn === "else" || target.landedOn === "elif") {
          ifStack.push({ entry: depth, isIfZero: false, branches: [], sawElse: true });
        }
        i = target.index;
        continue;
      }
      if ((kind === "else" || kind === "elif") && ifStack.length === 0) {
        // Unmatched `#else`/`#elif` inside an already-open brace belongs to an alternative split-header branch.
        i = skipToMatchingEndif(tokens, i, endIdx);
        continue;
      }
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

/** Locate the first top-level ternary `?` in `[start, end]`, or `-1` if none exists. */
export function findTopLevelTernaryQuestion(tokens: readonly CppToken[], start: number, end: number): number {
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
    else if (tx === "?" && pD === 0 && bD === 0 && brD === 0) return i;
  }
  return -1;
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

/** Advance past C++ constructor member-initializer lists (`: a(1), b{2}`), trailing `requires` clauses, and split `#else..#endif` headers to locate `{` or `;`. */
export function findFunctionBodyOrSemi(
  tokens: readonly CppToken[],
  afterCloseParen: number,
  endIdx: number,
): { readonly bodyOpen: number; readonly stmtEnd: number } {
  let i = afterCloseParen;
  let inInitList = false;
  let ppDepth = 0;
  while (i <= endIdx) {
    const t = tokens[i]!;
    if (t.kind === "pp") {
      const kind = parsePpCondDirective(t.text);
      if (kind === "if") ppDepth += 1;
      else if (kind === "if0") {
        const target = skipDeadIfZeroBranch(tokens, i, endIdx);
        if (target.landedOn === "else" || target.landedOn === "elif") ppDepth += 1;
        i = target.index + 1;
        continue;
      } else if ((kind === "else" || kind === "elif") && ppDepth === 0) {
        i = skipToMatchingEndif(tokens, i, endIdx) + 1;
        continue;
      } else if (kind === "endif" && ppDepth > 0) ppDepth -= 1;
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
