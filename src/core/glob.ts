// @capability: core.glob-match
/** Pure POSIX `**` glob matcher, path normalization, canonical type names, and compact signatures. */

import path from "node:path";

const IDENT_SPLIT_RE = /\p{Lu}+(?=\p{Lu}[\p{Ll}\p{Nd}]|$)|\p{Lu}?[\p{Ll}\p{Nd}\p{Mn}\p{Mc}]+|[\p{Lo}\p{Lm}\p{Lt}\p{Nl}\p{Mn}\p{Mc}]+/gu;
const IDENT_PART_RE = /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u;
const NUM_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;
const GLOB_CACHE = new Map<string, RegExp>();

const CANON_TYPE_ALIASES: Readonly<Record<string, string>> = {
  str: "str",
  string: "str",
  substring: "str",
  int: "int",
  int8: "int",
  int16: "int",
  int32: "int",
  int64: "int",
  bigint: "int",
  uint: "int",
  uint8: "int",
  uint16: "int",
  uint32: "int",
  uint64: "int",
  usize: "int",
  isize: "int",
  float: "float",
  double: "float",
  float32: "float",
  float64: "float",
  timeinterval: "float",
  number: "float",
  bool: "bool",
  boolean: "bool",
  bytes: "bytes",
  bytearray: "bytes",
  data: "bytes",
  uint8array: "bytes",
  buffer: "bytes",
  list: "list",
  array: "list",
  sequence: "list",
  tuple: "list",
  readonlyarray: "list",
  dict: "dict",
  dictionary: "dict",
  mapping: "dict",
  record: "dict",
  map: "dict",
  set: "set",
  frozenset: "set",
  any: "",
  object: "",
  unknown: "",
  "<inferred>": "",
};

const TEST_FILE_SUFFIXES = [
  "_test.py",
  "_selftest.py",
  ".test.ts",
  ".test.tsx",
  ".spec.ts",
  ".spec.tsx",
  "-test.ts",
  "-test.tsx",
  ".test.js",
  ".test.jsx",
  ".spec.js",
  ".spec.jsx",
  "-test.js",
  "-test.jsx",
  ".test.mts",
  ".spec.mts",
  "-test.mts",
  ".test.cts",
  ".spec.cts",
  "-test.cts",
  ".test.mjs",
  ".spec.mjs",
  "-test.mjs",
  ".test.cjs",
  ".spec.cjs",
  "-test.cjs",
] as const;

export function escapeRegex(text: string): string {
  return text.replace(REGEX_META_RE, "\\$&");
}

function escapeRegexChar(ch: string): string {
  return escapeRegex(ch);
}

export function splitIdentifierWords(name: string): string[] {
  return name.match(IDENT_SPLIT_RE) ?? [];
}

export function globHasTraversal(glob: string): boolean {
  return glob.trim().replaceAll("\\", "/").split("/").includes("..");
}

export function normGlobKey(glob: string): string {
  const parts = glob
    .trim()
    .replaceAll("\\", "/")
    .split("/")
    .filter((p) => p.length > 0 && p !== ".")
    // Preserve `**` only as a whole path segment; collapse consecutive `*` within a segment to prevent ReDoS.
    .map((p) => (p === "**" ? "**" : p.replace(/\*{2,}/g, "*")));
  // Collapse consecutive `**` segments to prevent exponential regex backtracking (ReDoS).
  const collapsed: string[] = [];
  for (const p of parts) {
    if (p === "**" && collapsed[collapsed.length - 1] === "**") continue;
    collapsed.push(p);
  }
  return collapsed.join("/");
}

export function globStaticPrefix(glob: string, allowTraversal = false): string {
  if (!allowTraversal && globHasTraversal(glob)) {
    return "";
  }
  const key = normGlobKey(glob);
  const idx = key.search(/[*?[\]]/);
  return idx === -1 ? key : key.slice(0, idx);
}

export function matchGlob(relPath: string, pattern: string): boolean {
  const normPath = relPath.replaceAll("\\", "/");
  const normPat = normGlobKey(pattern);
  let cre = GLOB_CACHE.get(normPat);
  if (cre === undefined) {
    let i = 0;
    const n = normPat.length;
    const parts: string[] = ["^"];
    while (i < n) {
      if ((i === 0 || normPat[i - 1] === "/") && normPat.slice(i, i + 3) === "**/") {
        parts.push("(?:.*/)?");
        i += 3;
      } else if (normPat.slice(i, i + 3) === "/**") {
        if (i + 3 === n) {
          parts.push("(?:/.*)?");
          i += 3;
        } else if (normPat[i + 3] === "/") {
          parts.push("(?:/|/.+/)");
          i += 4;
        } else {
          parts.push("/.*");
          i += 3;
        }
      } else if (normPat.slice(i, i + 2) === "**") {
        parts.push(".*");
        i += 2;
      } else if (normPat[i] === "*") {
        parts.push("[^/]*");
        i += 1;
      } else if (normPat[i] === "?") {
        parts.push("[^/]");
        i += 1;
      } else {
        parts.push(escapeRegexChar(normPat[i] ?? ""));
        i += 1;
      }
    }
    parts.push("$");
    cre = new RegExp(parts.join(""));
    GLOB_CACHE.set(normPat, cre);
  }
  return cre.test(normPath);
}

export function normalizeBoundaryRoot(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  const s = raw.trim().replaceAll("\\", "/");
  if (!s) {
    return "";
  }
  const norm = path.posix.normalize(s).replace(/^\/+|\/+$/g, "");
  if (!norm || norm === "." || norm === ".." || norm.startsWith("../")) {
    return "";
  }
  return norm;
}

function splitTopLevelUnion(s: string): string[] {
  const arms: string[] = [];
  let cur = "";
  let depth = 0;
  let quote = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < s.length) {
        cur += s[++i]!;
        continue;
      }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
    } else if ("([{<".includes(ch)) {
      depth += 1;
      cur += ch;
    } else if (")]}>".includes(ch)) {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "|" && depth === 0) {
      arms.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  arms.push(cur.trim());
  return arms.filter(Boolean);
}

function wrapsEntireString(s: string, openW: string, closeW: string): boolean {
  if (!s.startsWith(openW) || !s.endsWith(closeW) || s.length <= openW.length + closeW.length) {
    return false;
  }
  const openCh = openW[openW.length - 1]!;
  const closeCh = closeW[0]!;
  let depth = 1;
  for (let i = openW.length; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i === s.length - 1;
    }
  }
  return false;
}

export function normalizeScalarType(rawTy: string): string {
  let s = rawTy.trim();
  const wrappers: readonly [string, string][] = [
    ["Optional<", ">"],
    ["Optional[", "]"],
    ["typing.Optional[", "]"],
    ["Readonly<", ">"],
  ];
  for (let pass = 0; pass < 4; pass++) {
    const before = s;
    while (s.endsWith("?") || s.endsWith("!")) {
      s = s.slice(0, -1).trim();
    }
    if (s.includes("|")) {
      const parts = splitTopLevelUnion(s).filter(
        (p) => p !== "None" && p !== "NoneType" && p !== "null" && p !== "undefined",
      );
      if (parts.length === 1 && parts[0] !== undefined) {
        s = parts[0];
      }
    }
    for (const [openW, closeW] of wrappers) {
      if (wrapsEntireString(s, openW, closeW)) {
        s = s.slice(openW.length, -closeW.length).trim();
      }
    }
    if (s === before) break;
  }
  if (s.includes(".") && s.split(".").every((part) => IDENT_PART_RE.test(part))) {
    const segs = s.split(".");
    s = segs[segs.length - 1] ?? s;
  }
  return s;
}

export function canonicalFieldType(rawTy: string): string {
  const s = normalizeScalarType(rawTy);
  if (!s || s === "<inferred>") {
    return "";
  }
  const arms = splitTopLevelUnion(s).filter(
    (p) => p !== "None" && p !== "NoneType" && p !== "null" && p !== "undefined",
  );
  if (arms.length === 0) {
    return "";
  }
  if (arms.every((a) => a.length >= 2 && a[0] === a[a.length - 1] && (a[0] === "'" || a[0] === '"'))) {
    return "str";
  }
  if (arms.every((a) => a === "true" || a === "false" || a === "True" || a === "False")) {
    return "bool";
  }
  if (arms.every((a) => NUM_LITERAL_RE.test(a))) {
    return "float";
  }
  if (arms.length > 1) {
    const canonArms = [...new Set(arms.map((a) => canonicalFieldType(a)).filter(Boolean))].sort();
    return canonArms.join(" | ");
  }
  const single = arms[0]!;
  if (single.endsWith("[]")) {
    return "list";
  }
  if (single.startsWith("[") && single.endsWith("]")) {
    return single.includes(":") ? "dict" : "list";
  }
  const idx = single.search(/[[<]/);
  let base = (idx === -1 ? single : single.slice(0, idx)).trim().toLowerCase();
  if (base.includes(".")) {
    base = base.slice(base.lastIndexOf(".") + 1);
  }
  return Object.hasOwn(CANON_TYPE_ALIASES, base) ? (CANON_TYPE_ALIASES[base] ?? base) : base;
}

export function isTestFilePath(relPath: string): boolean {
  const parts = relPath.replaceAll("\\", "/").split("/");
  if (parts.slice(0, -1).some((d) => d === "__tests__" || d === "tests" || d === "test" || d === "__mocks__" || d === "__fixtures__")) {
    return true;
  }
  const fname = parts[parts.length - 1] ?? "";
  return (
    fname.startsWith("test_") ||
    fname === "conftest.py" ||
    TEST_FILE_SUFFIXES.some((sfx) => fname.endsWith(sfx))
  );
}

function stripParamTypeAnnotations(paramsStr: string, defaultSep = "="): string {
  const segs: string[] = [];
  let cur = "";
  let depth = 0;
  let quote = "";
  for (let i = 0; i < paramsStr.length; i++) {
    const ch = paramsStr[i]!;
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < paramsStr.length) { cur += paramsStr[++i]!; continue; }
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
    } else if (ch === "=" && paramsStr[i + 1] === ">") {
      cur += "=>";
      i += 1;
    } else if ("([{<".includes(ch)) {
      depth += 1;
      cur += ch;
    } else if (")]}>".includes(ch)) {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      segs.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) segs.push(cur.trim());

  const out: string[] = [];
  for (const seg of segs) {
    if (!seg) continue;
    let colonI = -1;
    let eqI = -1;
    let d = 0;
    let q = "";
    for (let idx = 0; idx < seg.length; idx++) {
      const ch = seg[idx] ?? "";
      if (q) {
        if (ch === "\\" && idx + 1 < seg.length) { idx += 1; continue; }
        if (ch === q) q = "";
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") q = ch;
      else if (ch === "=" && seg[idx + 1] === ">") {
        idx += 1; // skip `=>` arrow token without treating `=` as default or `>` as bracket close
      } else if ("([{<".includes(ch)) d += 1;
      else if (")]}>".includes(ch)) d = Math.max(0, d - 1);
      else if (d === 0) {
        if (ch === ":" && colonI === -1 && eqI === -1) colonI = idx;
        else if (ch === "=" && eqI === -1) eqI = idx;
      }
    }
    if (colonI !== -1) {
      const namePart = seg.slice(0, colonI).trimEnd();
      const defaultPart = eqI !== -1 ? `${defaultSep}${seg.slice(eqI + 1).trim()}` : "";
      out.push(`${namePart}${defaultPart}`);
    } else {
      out.push(seg);
    }
  }
  return out.join(", ");
}

export function formatSignatureCompact(
  paramsStr: string,
  retStr: string,
  opts: { readonly defaultSep?: string; readonly maxLen?: number } = {},
): string {
  const defaultSep = opts.defaultSep ?? "=";
  const maxLen = opts.maxLen ?? 120;
  const full = `(${paramsStr})${retStr}`;
  if (full.length <= maxLen) return full;
  const stripped = stripParamTypeAnnotations(paramsStr, defaultSep);
  const compact = `(${stripped})${retStr}`;
  if (compact.length <= maxLen) return compact;
  const src = stripped.length < paramsStr.length ? stripped : paramsStr;
  const budget = maxLen - retStr.length - 7;
  if (budget <= 8) return `(...)${retStr}`.slice(0, maxLen);
  let cut = src.slice(0, budget).trimEnd();
  const lastComma = cut.lastIndexOf(",");
  if (lastComma !== -1) cut = cut.slice(0, lastComma).trimEnd();
  return `(${cut}, ...)${retStr}`;
}

/** Strip quoted string literals and static backtick template chunks from a TS signature while preserving `${...}` type interpolations. */
export function stripTsSignatureLiterals(sig: string): string {
  let out = "";
  let i = 0;
  const n = sig.length;
  const tplBraceStack: number[] = [];
  const consumeTemplateChunk = (): void => {
    out += " ";
    while (i < n) {
      const ch = sig[i]!;
      if (ch === "\\" && i + 1 < n) { i += 2; continue; }
      if (ch === "`") { i += 1; return; }
      if (ch === "$" && sig[i + 1] === "{") {
        out += "${";
        i += 2;
        tplBraceStack.push(1);
        return;
      }
      i += 1;
    }
  };
  while (i < n) {
    const ch = sig[i]!;
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      out += " ";
      while (i < n) {
        if (sig[i] === "\\" && i + 1 < n) { i += 2; continue; }
        if (sig[i] === q) { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === "`") { i += 1; consumeTemplateChunk(); continue; }
    if (tplBraceStack.length > 0) {
      if (ch === "{") tplBraceStack[tplBraceStack.length - 1]! += 1;
      else if (ch === "}") {
        tplBraceStack[tplBraceStack.length - 1]! -= 1;
        if (tplBraceStack[tplBraceStack.length - 1] === 0) {
          tplBraceStack.pop();
          out += "}";
          i += 1;
          consumeTemplateChunk();
          continue;
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}
