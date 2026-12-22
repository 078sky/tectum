/** TypeScript comment extraction, comment/string masking, and directive scanning (`@capability`, `COUPLED`, `allow-swallow`, `@ts-ignore`). */

import ts from "typescript";

import type { CapabilityTag, CoupledTag, UntypedAnyFact } from "../../../core/ir.ts";
import { astDepthExceeds } from "./ast-utils.ts";

const CAP_RE = /@capability:\s*([A-Za-z0-9._-]+)/g;
const COUPLED_RE = /COUPLED:\s*([^\n*]+)/g;
const TS_IGNORE_RE = /^[ \t/*]*(@ts-(?:ignore|nocheck|expect-error))\b/m;
const TS_IGNORE_REASON_RE = /reason:\s*\S/i;

/** Collect ALL real comment ranges from a parsed `ts.SourceFile` iteratively (safe across JSDoc-at-EOF, regexes, templates, JSX, and deep ASTs). */
function collectTsCommentRanges(sf: ts.SourceFile): ts.CommentRange[] {
  const seen = new Set<string>();
  const out: ts.CommentRange[] = [];
  const addRanges = (ranges: ts.CommentRange[] | undefined): void => {
    if (!ranges) return;
    for (const r of ranges) {
      const k = `${r.pos}:${r.end}`;
      if (!seen.has(k)) {
        seen.add(k);
        out.push(r);
      }
    }
  };
  const stack: ts.Node[] = [sf];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (
      node.kind === ts.SyntaxKind.JSDoc ||
      node.kind === ts.SyntaxKind.JsxText ||
      node.kind === ts.SyntaxKind.JsxTextAllWhiteSpaces
    ) {
      continue;
    }
    const children = node.getChildren(sf);
    if (children.length === 0 || children.every((c) => c.kind === ts.SyntaxKind.JSDoc)) {
      if (node.kind === ts.SyntaxKind.SyntaxList) continue;
      if (node.pos < node.getStart(sf)) {
        addRanges(ts.getTrailingCommentRanges(sf.text, node.pos));
        addRanges(ts.getLeadingCommentRanges(sf.text, node.pos));
      }
      continue;
    }
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]!);
    }
  }
  return out.sort((a, b) => a.pos - b.pos);
}

/** Mask comments and string/template/regex/JSX-text literals via parsed TypeScript AST (exact UTF-16 offsets, preserving newlines). */
export function stripTsCommentsAndStrings(src: string, relPath = "file.ts"): string {
  const scriptKind = relPath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : relPath.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : relPath.endsWith(".js") || relPath.endsWith(".mjs") || relPath.endsWith(".cjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  let sf: ts.SourceFile;
  try {
    sf = ts.createSourceFile(relPath, src, ts.ScriptTarget.ESNext, true, scriptKind);
    if (astDepthExceeds(sf)) return src;
  } catch (err) {
    if (err instanceof RangeError) return src;
    throw err;
  }
  const ranges: [number, number][] = collectTsCommentRanges(sf).map((r) => [r.pos, r.end]);
  const stack: ts.Node[] = [sf];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isRegularExpressionLiteral(node) ||
      ts.isJsxText(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      ranges.push([node.getStart(sf), node.getEnd()]);
    }
    ts.forEachChild(node, (child) => {
      stack.push(child);
    });
  }

  if (ranges.length === 0) return src;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [rawS, rawE] of ranges) {
    const s = Math.max(0, Math.min(src.length, rawS));
    const e = Math.max(s, Math.min(src.length, rawE));
    if (s === e) continue;
    const prev = merged[merged.length - 1];
    if (prev && s <= prev[1]) {
      if (e > prev[1]) prev[1] = e;
    } else {
      merged.push([s, e]);
    }
  }
  const chunks: string[] = [];
  let cursor = 0;
  for (const [s, e] of merged) {
    if (s > cursor) chunks.push(src.slice(cursor, s));
    chunks.push(src.slice(s, e).replace(/[^\r\n]/g, " "));
    cursor = e;
  }
  if (cursor < src.length) chunks.push(src.slice(cursor));
  return chunks.join("");
}

export function extractCommentFacts(sf: ts.SourceFile): {
  readonly capabilities: CapabilityTag[];
  readonly coupled: CoupledTag[];
  readonly swallowSpans: [number, number][];
  readonly ignoreAnys: UntypedAnyFact[];
} {
  const capabilities: CapabilityTag[] = [];
  const coupled: CoupledTag[] = [];
  const swallowSpans: [number, number][] = [];
  const ignoreAnys: UntypedAnyFact[] = [];
  const commentEntries = collectTsCommentRanges(sf).map((r) => {
    const startLc = sf.getLineAndCharacterOfPosition(r.pos);
    const endLc = sf.getLineAndCharacterOfPosition(r.end);
    const lineStart = sf.getPositionOfLineAndCharacter(startLc.line, 0);
    const isStandalone = /^[ \t]*$/.test(sf.text.slice(lineStart, r.pos));
    return {
      raw: sf.text.slice(r.pos, r.end),
      sl: startLc.line + 1,
      el: endLc.line + 1,
      isStandalone,
    };
  });
  // Standalone `allow-swallow` blocks extend only forward through contiguous standalone comment lines (+1 line below);
  // inline/trailing comments on code lines never absorb neighbors or bleed onto the next line.
  let swallowStart = -1;
  let swallowEnd = -1;
  const flushSwallowBlock = (): void => {
    if (swallowStart !== -1) swallowSpans.push([swallowStart, swallowEnd + 1]);
    swallowStart = -1;
    swallowEnd = -1;
  };
  for (const { raw, sl, el, isStandalone } of commentEntries) {
    const hasSwallowKw = raw.toLowerCase().includes("allow-swallow");
    if (hasSwallowKw) {
      if (!isStandalone) {
        flushSwallowBlock();
        swallowSpans.push([sl, el]);
      } else if (swallowStart !== -1 && sl <= swallowEnd + 1) {
        swallowEnd = Math.max(swallowEnd, el);
      } else {
        flushSwallowBlock();
        swallowStart = sl;
        swallowEnd = el;
      }
    } else if (isStandalone && swallowStart !== -1 && sl <= swallowEnd + 1) {
      swallowEnd = Math.max(swallowEnd, el);
    } else {
      flushSwallowBlock();
    }
    for (const m of raw.matchAll(CAP_RE)) if (m[1]) capabilities.push({ id: m[1].trim(), line: sl });
    for (const m of raw.matchAll(COUPLED_RE)) {
      const parts = (m[1] ?? "").trim().split(/\s+/);
      if (parts[0]) coupled.push({ id: parts[0], line: sl, note: parts.slice(1).join(" ").slice(0, 120) });
    }
    const im = TS_IGNORE_RE.exec(raw);
    if (im?.[1] && !TS_IGNORE_REASON_RE.test(raw)) {
      ignoreAnys.push({ line: sl + raw.slice(0, im.index).split("\n").length - 1, kind: im[1] });
    }
  }
  flushSwallowBlock();
  return { capabilities, coupled, swallowSpans, ignoreAnys };
}
