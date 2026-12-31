/** Shared parsed-file interfaces, accumulator types, brace checker, and preprocessor/module parsers for C++20/ObjC++/Metal. */

import crypto from "node:crypto";

import type {
  DoorNode,
  FileInfo,
  FunctionFact,
  HardcodedUserPathFact,
  HighEntropyConstFact,
  ImportFact,
  InlineImportFact,
  MissingCtxManagerFact,
  PublicConstantFact,
  PublicDeclFact,
  SilentExceptFact,
  StateNode,
  StoredPropFact,
  TypeFact,
  UnclosedResourceFact,
} from "../../../core/ir.ts";
import type { RawStateRef } from "../../protocol.ts";
import type { BodyAnalysisResult, CppDirectShaderLoader, CppDynamicShaderCall, CppRawCall, CppRawShaderRef } from "./body-analysis.ts";
import { CPP_PERSONAL_PATH_RE } from "./body-hygiene.ts";
import { type CppDialect, CPP_PRIMITIVE_TYPES, CPP_STORAGE_AND_QUALIFIERS, isHeaderExt } from "./dialect.ts";
import { type CppComment, type CppToken, decodeCppStringLiteral } from "./lexer.ts";
import { findMatchingAngle, findMatchingParen, type PpIfFrame, stepPreprocessorIfStack } from "./pp-balance.ts";

interface CppRawInclude {
  readonly raw: string;
  readonly angled: boolean;
  readonly isObjcImport: boolean;
  readonly line: number;
}

interface CppRawModuleImport {
  readonly name: string;
  readonly isPartition: boolean;
  readonly line: number;
}

interface CppDefinedShader {
  readonly name: string;
  readonly stage: string;
  readonly line: number;
}

interface CppFileStringLiteral {
  readonly value: string;
  readonly line: number;
}

export interface CppParsedFile {
  readonly info: FileInfo;
  readonly dialect: CppDialect;
  readonly includes: readonly CppRawInclude[];
  readonly moduleExports: readonly string[];
  readonly moduleImports: readonly CppRawModuleImport[];
  readonly rawCalls: readonly CppRawCall[];
  readonly shaderRefs: readonly CppRawShaderRef[];
  readonly directShaderLoaders: readonly CppDirectShaderLoader[];
  readonly dynamicShaderCalls: readonly CppDynamicShaderCall[];
  readonly fileStringLiterals: readonly CppFileStringLiteral[];
  readonly definedShaders: readonly CppDefinedShader[];
  readonly stateRefs: readonly RawStateRef[];
  readonly externStates: readonly string[];
  readonly declaredSymbols: readonly string[];
  readonly definedSymbols: readonly string[];
  readonly fnQualNames?: Readonly<Record<string, string>>;
}

export interface ScopeCtx {
  readonly namespaces: readonly string[];
  readonly inAnonNs: boolean;
  readonly inExternC: boolean;
  readonly inClass?: boolean;
}

export interface ParseAccum {
  readonly relPath: string;
  readonly isTestFile: boolean;
  readonly dialect: CppDialect;
  readonly comments: readonly CppComment[];
  readonly swallowSpans: readonly [number, number][];
  readonly fileConstStrings: Map<string, string>;
  readonly imports: ImportFact[];
  readonly includes: CppRawInclude[];
  readonly moduleExports: string[];
  readonly moduleImports: CppRawModuleImport[];
  readonly types: TypeFact[];
  readonly seenTypeKeys: Set<string>;
  readonly typeStoredProps: StoredPropFact[];
  readonly publicDecls: PublicDeclFact[];
  readonly functions: FunctionFact[];
  readonly publicConstants: PublicConstantFact[];
  readonly highEntropyConstants: HighEntropyConstFact[];
  readonly silentExcepts: SilentExceptFact[];
  readonly inlineImports: InlineImportFact[];
  readonly hardcodedUserPaths: HardcodedUserPathFact[];
  readonly unclosedResources: UnclosedResourceFact[];
  readonly missingCtxManagers: MissingCtxManagerFact[];
  readonly doors: DoorNode[];
  readonly localStates: StateNode[];
  readonly rawCalls: CppRawCall[];
  readonly shaderRefs: CppRawShaderRef[];
  readonly directShaderLoaders: CppDirectShaderLoader[];
  readonly dynamicShaderCalls: CppDynamicShaderCall[];
  readonly fileStringLiterals: CppFileStringLiteral[];
  readonly definedShaders: CppDefinedShader[];
  readonly metalKernelMacros: Map<string, { readonly nameParamIdx: number; readonly stage: string }>;
  readonly stateRefs: RawStateRef[];
  readonly externStates: Set<string>;
  readonly declaredSymbols: Set<string>;
  readonly definedSymbols: Set<string>;
  readonly fnQualNames: Record<string, string>;
  explicitModule: string | null;
  parseError: string | null;
}

const CONST_NAME_RE = /^(?:[A-Z][A-Z0-9_]{2,}|k[A-Z][A-Za-z0-9_]{3,})$/;

function normalizeCppConstVal(val: string, isString: boolean): string {
  if (isString) return val;
  return val
    .replace(/\b(0[xXbB][0-9a-fA-F']+|\d[\d']*(?:\.[\d']*)?(?:[eE][+-]?\d+)?)[uUlLfF]+\b/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export function qualName(ns: readonly string[], name: string): string {
  return ns.length > 0 ? `${ns.join("::")}::${name}` : name;
}

export function classifyStateKind(name: string, typeStr: string): StateNode["kind"] {
  const low = `${name} ${typeStr}`.toLowerCase();
  if (low.includes("cache")) return "cache";
  if (low.includes("store") || low.includes("registry") || low.includes("pool")) return "store";
  if (low.includes("singleton") || low.includes("instance") || low.includes("shared")) return "singleton";
  return "global_var";
}

export function checkCppBraceBalance(tokens: readonly CppToken[]): string | null {
  let depth = 0;
  let sawConditionalSplit = false;
  const ifStack: PpIfFrame[] = [];
  for (const t of tokens) {
    if (t.kind === "pp") {
      const stepped = stepPreprocessorIfStack(t.text, depth, ifStack);
      depth = stepped.depth;
      if (stepped.split) sawConditionalSplit = true;
      continue;
    }
    if (t.kind === "punct") {
      if (t.text === "{") depth += 1;
      else if (t.text === "}") {
        depth -= 1;
        if (depth < 0 && !sawConditionalSplit && ifStack.length === 0) {
          return `SyntaxError: Unmatched '}' at line ${t.line}`;
        }
      }
    }
  }
  if (depth !== 0 && !sawConditionalSplit) {
    return `SyntaxError: Unbalanced braces (unclosed '{', depth=${depth})`;
  }
  return null;
}

export function addConstantFact(
  acc: ParseAccum,
  name: string,
  rawVal: string,
  line: number,
  isString: boolean,
  isPublic = true,
): void {
  const val = isString ? decodeCppStringLiteral(rawVal) : rawVal.trim();
  if (isString) acc.fileConstStrings.set(name, val);
  if (isString && !acc.isTestFile) {
    const pm = CPP_PERSONAL_PATH_RE.exec(val);
    if (pm?.[0]) acc.hardcodedUserPaths.push({ line, sample: pm[0].slice(0, 80) });
  }
  if (!CONST_NAME_RE.test(name)) return;
  const norm = normalizeCppConstVal(val, isString);
  const hash = crypto.createHash("sha1").update(norm).digest("hex").slice(0, 12);
  if (isPublic) {
    acc.publicConstants.push({ name, value: val.slice(0, 120), valueHash: hash, line });
  }
  if (isString && val.length >= 16 && /[A-Za-z]/.test(val) && /\d/.test(val)) {
    acc.highEntropyConstants.push({ name, value: val.slice(0, 120), valueKey: hash, line });
  }
}

/** Advance past `operator <op-tokens>` so `=` in `operator=` / `operator==` is never mistaken for a variable initializer. */
export function skipCppOperatorName(tokens: readonly CppToken[], opIdx: number, endIdx: number): number {
  let j = opIdx + 1;
  if (j <= endIdx && tokens[j]!.text === "(" && j + 1 <= endIdx && tokens[j + 1]!.text === ")") return j + 1;
  if (j <= endIdx && tokens[j]!.text === "[" && j + 1 <= endIdx && tokens[j + 1]!.text === "]") return j + 1;
  while (j <= endIdx && tokens[j]!.text !== "(" && tokens[j]!.text !== ";" && tokens[j]!.text !== "{") j += 1;
  return j - 1;
}

const FILE_IDENT_LIT_RE = /^[A-Za-z_][A-Za-z0-9_]{2,}$/;

export function prescanConstantsAndExterns(tokens: readonly CppToken[], acc: ParseAccum): void {
  let braceDepth = 0;
  const seenFileLits = new Set<string>();
  const collectLits = acc.dialect !== "metal";
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (collectLits && t.kind === "string") {
      const val = decodeCppStringLiteral(t.text).trim();
      if (FILE_IDENT_LIT_RE.test(val) && !seenFileLits.has(val)) {
        seenFileLits.add(val);
        acc.fileStringLiterals.push({ value: val, line: t.line });
      }
    }
    if (t.kind === "punct") {
      if (t.text === "{") braceDepth += 1;
      else if (t.text === "}") braceDepth = Math.max(0, braceDepth - 1);
      continue;
    }
    if (t.kind === "pp") {
      const dm = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)[ \t]+(.+)$/.exec(t.text);
      if (dm?.[1] && dm[2] && /^(?:@|u8|u|U|L)?"[^"]*"$/.test(dm[2].trim())) {
        acc.fileConstStrings.set(dm[1], decodeCppStringLiteral(dm[2].trim()));
      }
      continue;
    }
    if (braceDepth > 2) continue;
    if (t.kind === "ident" && (t.text === "constexpr" || t.text === "const")) {
      let j = i + 1;
      while (j < tokens.length && tokens[j]!.text !== ";" && tokens[j]!.text !== "{" && tokens[j]!.text !== "=") j += 1;
      if (j < tokens.length && tokens[j]!.text === "=" && j > i + 1 && tokens[j - 1]!.kind === "ident" && tokens[j + 1]?.kind === "string") {
        acc.fileConstStrings.set(tokens[j - 1]!.text, decodeCppStringLiteral(tokens[j + 1]!.text));
      }
    }
    if (t.kind === "ident" && t.text === "extern" && tokens[i + 1]?.kind !== "string") {
      let j = i + 1;
      while (j < tokens.length && tokens[j]!.text !== ";" && tokens[j]!.text !== "(" && tokens[j]!.text !== "{") j += 1;
      if (j < tokens.length && tokens[j]!.text === ";" && j > i + 1 && tokens[j - 1]!.kind === "ident") {
        const nm = tokens[j - 1]!.text;
        if (!CPP_STORAGE_AND_QUALIFIERS.has(nm) && !CPP_PRIMITIVE_TYPES.has(nm)) acc.externStates.add(nm);
      }
    }
  }
}

export function recordBodyOutput(acc: ParseAccum, body: BodyAnalysisResult): void {
  for (const rc of body.rawCalls) acc.rawCalls.push(rc);
  for (const sr of body.shaderRefs) acc.shaderRefs.push(sr);
  for (const dl of body.directShaderLoaders) acc.directShaderLoaders.push(dl);
  for (const ds of body.dynamicShaderCalls) acc.dynamicShaderCalls.push(ds);
  for (const st of body.stateRefs) acc.stateRefs.push(st);
  for (const se of body.silentExcepts) acc.silentExcepts.push(se);
  for (const ii of body.inlineImports) {
    acc.inlineImports.push(ii);
    acc.includes.push({ raw: ii.module, angled: false, isObjcImport: false, line: ii.line });
    acc.imports.push({
      module: ii.module,
      topModule: ii.module.split("/")[0] ?? ii.module,
      asname: "",
      names: [],
      aliases: [],
      level: 0,
      typeOnly: false,
      local: true,
      line: ii.line,
    });
  }
  for (const hp of body.hardcodedUserPaths) acc.hardcodedUserPaths.push(hp);
  for (const ur of body.unclosedResources) acc.unclosedResources.push(ur);
  if (acc.dialect !== "metal") {
    for (const ls of body.localStatics) {
      const scopedName = `${body.fnName}::${ls.name}`;
      acc.typeStoredProps.push({
        name: ls.name,
        mut: "var",
        type: ls.type,
        optional: ls.type.includes("optional<") || ls.type.includes("nullable"),
        ownerType: null,
        ownerLine: null,
        static: true,
        fileScope: true,
        inLocalType: false,
        untypedDictField: false,
        line: ls.line,
      });
      acc.localStates.push({
        id: `${acc.relPath}:${scopedName}`,
        name: scopedName,
        file: acc.relPath,
        line: ls.line,
        kind: classifyStateKind(ls.name, ls.type),
        type: ls.type,
        readers: [],
        writers: [],
      });
      acc.stateRefs.push({ fn: body.fnName, name: scopedName, line: ls.line, mode: "write" });
    }
  }
}

export function handlePreprocessorToken(tok: CppToken, acc: ParseAccum, inFunction: boolean): void {
  const incM = /^#\s*(include|import)\s*([<"])([^>"]+)[>"]/i.exec(tok.text);
  if (incM?.[2] && incM[3]) {
    const raw = incM[3].trim();
    acc.includes.push({ raw, angled: incM[2] === "<", isObjcImport: incM[1]!.toLowerCase() === "import", line: tok.line });
    acc.imports.push({
      module: raw,
      topModule: raw.split("/")[0] ?? raw,
      asname: "",
      names: [],
      aliases: [],
      level: 0,
      typeOnly: false,
      local: inFunction,
      line: tok.line,
    });
    return;
  }
  if (acc.dialect === "metal") {
    const km = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)\(([^)]+)\)\s+(.+)$/.exec(tok.text);
    if (km?.[1] && km[2] && km[3]) {
      const mParams = km[2].split(",").map((s) => s.trim());
      const body = km[3];
      const stageM = /(?:\[\[\s*)?\b(kernel|vertex|fragment|mesh|object)\b(?:\s*\]\])?\s+(?:[A-Za-z_][A-Za-z0-9_<>:*&\s]*?\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(body);
      const hostM = /\[\[\s*host_name\s*\(\s*#?\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*\]\]/.exec(body);
      const nameParam = stageM?.[2] ?? hostM?.[1] ?? "";
      const nameParamIdx = nameParam ? mParams.indexOf(nameParam) : -1;
      if (nameParamIdx !== -1) {
        acc.metalKernelMacros.set(km[1], { nameParamIdx, stage: stageM?.[1] ?? "kernel" });
        return;
      }
    }
  }
  const defM = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)[ \t]+(.+)$/.exec(tok.text);
  if (defM?.[1] && defM[2]) {
    const rhs = defM[2].trim();
    const isPub = acc.dialect !== "metal" || isHeaderExt(acc.relPath);
    if (/^(?:@|u8|u|U|L)?"[^"]*"$/.test(rhs)) {
      addConstantFact(acc, defM[1], rhs, tok.line, true, isPub);
    } else if (/^[+-]?(?:0[xXbB][0-9a-fA-F']+|[\d']+(?:\.[\d']+)?(?:[eE][+-]?\d+)?[uUlLfF]*|true|false)$/.test(rhs)) {
      addConstantFact(acc, defM[1], rhs, tok.line, false, isPub);
    }
  }
}

export function parseCppModuleDirective(tokens: readonly CppToken[], startIdx: number, endIdx: number, acc: ParseAccum): number {
  let i = startIdx;
  let isExport = false;
  if (tokens[i]!.text === "export") {
    isExport = true;
    i += 1;
  }
  const kw = tokens[i]?.text;
  if (kw !== "module" && kw !== "import") return -1;
  const line = tokens[startIdx]!.line;
  let semi = i + 1;
  while (semi <= endIdx && tokens[semi]!.text !== ";" && tokens[semi]!.text !== "{") semi += 1;
  if (semi > endIdx || tokens[semi]!.text !== ";") return -1;
  const specToks = tokens.slice(i + 1, semi);
  if (kw === "module") {
    if (specToks.length === 0) return semi;
    const modName = specToks.map((x) => x.text).join("").replace(/\s+/g, "");
    if (isExport) {
      acc.moduleExports.push(modName);
      acc.explicitModule = modName;
    } else {
      acc.explicitModule = modName;
      acc.moduleImports.push({ name: modName, isPartition: false, line });
    }
    return semi;
  }
  if (specToks.length === 1 && specToks[0]!.kind === "string") {
    const raw = decodeCppStringLiteral(specToks[0]!.text);
    acc.includes.push({ raw, angled: false, isObjcImport: false, line });
    acc.imports.push({ module: raw, topModule: raw.split("/")[0] ?? raw, asname: "", names: [], aliases: [], level: 0, typeOnly: false, line });
    return semi;
  }
  if (specToks.length >= 3 && specToks[0]!.text === "<" && specToks[specToks.length - 1]!.text === ">") {
    const raw = specToks.slice(1, -1).map((x) => x.text).join("");
    acc.includes.push({ raw, angled: true, isObjcImport: false, line });
    acc.imports.push({ module: raw, topModule: raw.split("/")[0] ?? raw, asname: "", names: [], aliases: [], level: 0, typeOnly: false, line });
    return semi;
  }
  const modName = specToks.map((x) => x.text).join("").replace(/\s+/g, "");
  if (modName) {
    acc.moduleImports.push({ name: modName, isPartition: modName.startsWith(":"), line });
    acc.imports.push({ module: modName, topModule: modName.replace(/^:/, "").split(/[.:]/)[0] ?? modName, asname: "", names: [], aliases: [], level: 0, typeOnly: false, line });
  }
  return semi;
}

const POST_TEMPLATE_STOP = new Set([
  "class", "struct", "union", "concept", "using", "void", "auto", "static", "inline",
  "constexpr", "consteval", "virtual", "friend", "extern", "kernel", "vertex", "fragment", "mesh", "object",
]);

export function skipTemplatePrefix(tokens: readonly CppToken[], startIdx: number, endIdx: number): number {
  if (tokens[startIdx]?.text !== "template") return startIdx;
  let i = startIdx + 1;
  if (i <= endIdx && tokens[i]!.text === "<") {
    const ca = findMatchingAngle(tokens, i, endIdx);
    if (ca === -1) return startIdx + 1;
    i = ca + 1;
  }
  if (i <= endIdx && tokens[i]!.text === "requires") {
    i += 1;
    while (i <= endIdx) {
      const tk = tokens[i]!;
      if (tk.text === "(") {
        const cp = findMatchingParen(tokens, i, endIdx);
        i = cp === -1 ? i + 1 : cp + 1;
        continue;
      }
      if (tk.text === "<") {
        const ca = findMatchingAngle(tokens, i, endIdx);
        i = ca === -1 ? i + 1 : ca + 1;
        continue;
      }
      if (POST_TEMPLATE_STOP.has(tk.text) || tk.text === ";" || tk.text === "{") break;
      if (tk.kind === "ident" && i + 1 <= endIdx && (tokens[i + 1]!.kind === "ident" || tokens[i + 1]!.text === "*" || tokens[i + 1]!.text === "&")) break;
      i += 1;
    }
  }
  return i;
}
