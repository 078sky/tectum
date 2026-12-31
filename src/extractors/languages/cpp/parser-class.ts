/** C++20/Metal struct, class, union, enum, and class-body member/method parser. */

import { formatSignatureCompact } from "../../../core/glob.ts";
import { analyzeCppFunctionBody } from "./body-analysis.ts";
import { cleanCppReturnType, CPP_POST_TYPE_QUALIFIERS, CPP_STORAGE_AND_QUALIFIERS } from "./dialect.ts";
import { type CppToken, findDoxygenBefore } from "./lexer.ts";
import { collapseCppType, hasGpuStageOrAttr, parseCppParamList, skipCppAttributes } from "./parser-objc.ts";
import {
  handlePreprocessorToken,
  type ParseAccum,
  qualName,
  recordBodyOutput,
  type ScopeCtx,
  skipCppOperatorName,
  skipTemplatePrefix,
} from "./parser-types.ts";
import {
  findFunctionBodyOrSemi,
  findMatchingAngle,
  findMatchingBrace,
  findMatchingParen,
  parsePpCondDirective,
  skipDeadIfZeroBranch,
  skipToMatchingEndif,
} from "./pp-balance.ts";

const CLEANUP_METHOD_NAME_RE = /^(?:~|close|dispose|destroy|cleanup|shutdown|release|disconnect|stop|end|reset)$/i;

interface ClassMeta {
  readonly typeName: string;
  readonly simpleName: string;
  readonly qualParts: readonly string[];
  readonly ownerKey: string;
  readonly kind: "class" | "struct" | "union";
  readonly declLine: number;
  readonly ownerPublic: boolean;
  readonly scope: ScopeCtx;
  readonly fieldPrefix?: string;
}

interface ClassBodySummary {
  readonly methodNames: string[];
  readonly hasCleanup: boolean;
  readonly ctorAcquired: string[];
  readonly propCount: number;
  readonly allConstProps: boolean;
}

function recordClassMethod(
  tokens: readonly CppToken[],
  stmtStart: number,
  openP: number,
  closeP: number,
  bodyOpen: number,
  stmtEnd: number,
  quals: readonly string[],
  attrs: readonly string[],
  isDestructor: boolean,
  access: "public" | "private" | "internal",
  meta: ClassMeta,
  acc: ParseAccum,
  out: { methodNames: string[]; hasCleanup: boolean; ctorAcquired: string[] },
): void {
  let mName = "";
  let nameIdx = openP - 1;
  if (nameIdx >= stmtStart && tokens[nameIdx]!.text === ">") {
    let k = nameIdx - 1;
    let ad = 1;
    while (k >= stmtStart && ad > 0) {
      if (tokens[k]!.text === ">") ad += 1;
      else if (tokens[k]!.text === "<") ad -= 1;
      k -= 1;
    }
    nameIdx = k;
  }
  let opIdx = -1;
  for (let k = stmtStart; k < openP; k++) {
    if (tokens[k]!.text === "operator") {
      opIdx = k;
      break;
    }
  }
  if (opIdx !== -1) mName = `operator${tokens.slice(opIdx + 1, openP).map((x) => x.text).join("")}`;
  else if (nameIdx >= stmtStart && tokens[nameIdx]!.kind === "ident") {
    mName = isDestructor ? `~${tokens[nameIdx]!.text}` : tokens[nameIdx]!.text;
  }
  if (!mName) return;
  if (bodyOpen === -1) {
    for (let k = closeP + 1; k + 1 <= stmtEnd; k++) {
      if (tokens[k]!.text === "=" && tokens[k + 1]!.text === "delete") return;
    }
  }

  const isCtor = mName === meta.simpleName;
  const isDtor = mName === `~${meta.simpleName}` || isDestructor;
  if (isDtor || CLEANUP_METHOD_NAME_RE.test(mName)) out.hasCleanup = true;
  if (!isCtor && !isDtor && mName !== "operator=") out.methodNames.push(mName);
  const ownerKey = meta.ownerKey;
  acc.declaredSymbols.add(`${ownerKey}.${mName}`);
  if (ownerKey !== meta.simpleName) acc.declaredSymbols.add(`${meta.simpleName}.${mName}`);

  const params = parseCppParamList(tokens, openP, closeP);
  const retType = isCtor || isDtor ? "void" : cleanCppReturnType(collapseCppType(tokens, stmtStart, Math.max(stmtStart - 1, nameIdx - 1)) || "void");
  const sigStr = formatSignatureCompact(params.map((p) => `${p.name}: ${p.type}`).join(", "), ` -> ${retType}`, { maxLen: 240 });
  const mLine = tokens[stmtStart]!.line;
  const effAccess = meta.scope.inAnonNs ? "private" : access;
  if (effAccess === "public" && meta.ownerPublic) {
    acc.publicDecls.push({ kind: "method", name: `${meta.typeName}.${mName}`, sig: sigStr, access: "public", enclosingNonPublic: false, line: mLine });
  }
  if (bodyOpen === -1) return;

  const body = analyzeCppFunctionBody(tokens, bodyOpen, stmtEnd, {
    fnName: `${meta.typeName}.${mName}`,
    ownerType: meta.typeName,
    isTestFile: acc.isTestFile,
    swallowSpans: acc.swallowSpans,
    fileConstStrings: acc.fileConstStrings,
    params,
  });
  recordBodyOutput(acc, body);
  if (isCtor) {
    for (const res of body.acquiredResources) out.ctorAcquired.push(res);
  }
  acc.definedSymbols.add(`${ownerKey}.${mName}`);
  if (ownerKey !== meta.simpleName) acc.definedSymbols.add(`${meta.simpleName}.${mName}`);
  acc.functions.push({
    name: mName,
    owner: meta.typeName,
    ownerPublic: meta.ownerPublic,
    topLevel: false,
    access: effAccess,
    kind: isCtor ? "constructor" : isDtor ? "destructor" : quals.includes("static") ? "staticmethod" : "method",
    sig: sigStr,
    paramTypes: params.map((p) => p.type),
    returnType: retType,
    doc: findDoxygenBefore(acc.comments, mLine),
    line: mLine,
    endLine: tokens[stmtEnd]!.endLine,
    loc: Math.max(1, tokens[stmtEnd]!.endLine - mLine + 1),
    effectiveLoc: body.bodyLoc,
    bodyLoc: body.bodyLoc,
    bodyStmts: body.bodyStmts,
    paramCount: params.length,
    maxNesting: body.maxNesting,
    gpuJit: hasGpuStageOrAttr(quals, attrs),
    untypedDictSlots: [],
    tokenShingles: body.tokenShingles,
    calls: body.calls,
    effects: body.effects,
  });
}

function splitTopLevelCommas(tokens: readonly CppToken[], start: number, end: number): [number, number][] {
  const segs: [number, number][] = [];
  let segStart = start;
  let pD = 0;
  let aD = 0;
  let bD = 0;
  let brD = 0;
  for (let k = start; k <= end; k++) {
    const tx = tokens[k]!.text;
    if (tx === "(") pD += 1;
    else if (tx === ")") pD = Math.max(0, pD - 1);
    else if (tx === "<") aD += 1;
    else if (tx === ">") aD = Math.max(0, aD - 1);
    else if (tx === "[") bD += 1;
    else if (tx === "]") bD = Math.max(0, bD - 1);
    else if (tx === "{") brD += 1;
    else if (tx === "}") brD = Math.max(0, brD - 1);
    else if (tx === "," && pD === 0 && aD === 0 && bD === 0 && brD === 0) {
      if (segStart <= k - 1) segs.push([segStart, k - 1]);
      segStart = k + 1;
    }
  }
  if (segStart <= end) segs.push([segStart, end]);
  return segs;
}

function extractDeclaratorNameAndArrays(
  tokens: readonly CppToken[],
  segStart: number,
  segEnd: number,
): { readonly nameIdx: number; readonly arraySuffix: string } {
  let scanEnd = segEnd;
  let pD = 0;
  let aD = 0;
  let bD = 0;
  for (let k = segStart; k <= segEnd; k++) {
    const tx = tokens[k]!.text;
    if (tx === "(") pD += 1;
    else if (tx === ")") pD = Math.max(0, pD - 1);
    else if (tx === "<") aD += 1;
    else if (tx === ">") aD = Math.max(0, aD - 1);
    else if (tx === "[") bD += 1;
    else if (tx === "]") bD = Math.max(0, bD - 1);
    else if (pD === 0 && aD === 0 && bD === 0 && (tx === "=" || tx === "{" || tx === ":")) {
      scanEnd = k - 1;
      break;
    }
  }
  let nameIdx = -1;
  for (let k = scanEnd; k >= segStart; k--) {
    if (tokens[k]!.text === "]") {
      let bd = 0;
      while (k >= segStart) {
        if (tokens[k]!.text === "]") bd += 1;
        else if (tokens[k]!.text === "[") {
          bd -= 1;
          if (bd === 0) break;
        }
        k -= 1;
      }
      continue;
    }
    if (tokens[k]!.text === ">") {
      let ad = 0;
      while (k >= segStart) {
        if (tokens[k]!.text === ">") ad += 1;
        else if (tokens[k]!.text === "<") {
          ad -= 1;
          if (ad === 0) break;
        }
        k -= 1;
      }
      continue;
    }
    if (tokens[k]!.kind === "ident" && !CPP_POST_TYPE_QUALIFIERS.has(tokens[k]!.text)) {
      nameIdx = k;
      break;
    }
  }
  let arraySuffix = "";
  if (nameIdx !== -1 && nameIdx + 1 <= scanEnd && tokens[nameIdx + 1]!.text === "[") {
    let ai = nameIdx + 1;
    while (ai <= scanEnd && tokens[ai]!.text === "[") {
      let bd = 0;
      const dimStart = ai;
      while (ai <= scanEnd) {
        if (tokens[ai]!.text === "[") bd += 1;
        else if (tokens[ai]!.text === "]") {
          bd -= 1;
          if (bd === 0) {
            arraySuffix += tokens.slice(dimStart, ai + 1).map((x) => x.text).join("");
            ai += 1;
            break;
          }
        }
        ai += 1;
      }
      if (bd !== 0) break;
    }
  }
  return { nameIdx, arraySuffix };
}

function recordClassField(
  tokens: readonly CppToken[],
  stmtStart: number,
  stmtEnd: number,
  quals: readonly string[],
  access: "public" | "private" | "internal",
  meta: ClassMeta,
  acc: ParseAccum,
  counts: { propCount: number; constPropCount: number },
): void {
  const segs = splitTopLevelCommas(tokens, stmtStart, stmtEnd - 1);
  if (segs.length === 0) return;
  const first = extractDeclaratorNameAndArrays(tokens, segs[0]![0], segs[0]![1]);
  if (first.nameIdx <= stmtStart) return;
  const firstBaseType = collapseCppType(tokens, stmtStart, first.nameIdx - 1) || "unknown";
  const sharedBaseRoot = firstBaseType.replace(/[*&\s]+$/, "") || firstBaseType;
  const isStatic = quals.includes("static");
  const line = tokens[stmtStart]!.line;

  for (let si = 0; si < segs.length; si++) {
    const [segStart, segEnd] = segs[si]!;
    const decl = si === 0 ? first : extractDeclaratorNameAndArrays(tokens, segStart, segEnd);
    if (decl.nameIdx < segStart || (si === 0 && decl.nameIdx <= stmtStart)) continue;
    const rawFname = tokens[decl.nameIdx]!.text;
    const fname = meta.fieldPrefix ? `${meta.fieldPrefix}${rawFname}` : rawFname;
    let baseType = firstBaseType;
    if (si > 0) {
      let ptrSfx = "";
      for (let k = segStart; k < decl.nameIdx; k++) {
        if (tokens[k]!.text === "*" || tokens[k]!.text === "&") ptrSfx += tokens[k]!.text;
      }
      baseType = `${sharedBaseRoot}${ptrSfx}`;
    }
    const ftype = decl.arraySuffix ? `${baseType}${decl.arraySuffix}` : baseType;
    const isConst = quals.includes("const") || quals.includes("constexpr") || ftype.startsWith("const ");
    if (!isStatic) {
      counts.propCount += 1;
      if (isConst) counts.constPropCount += 1;
    }
    acc.typeStoredProps.push({
      name: fname,
      mut: isConst ? "const" : "var",
      type: ftype,
      optional: ftype.includes("optional<") || ftype.includes("nullable"),
      ownerType: meta.typeName,
      ownerLine: meta.declLine,
      static: isStatic,
      fileScope: false,
      inLocalType: false,
      untypedDictField: false,
      line,
    });
    if (access === "public" && meta.ownerPublic && !meta.scope.inAnonNs) {
      acc.publicDecls.push({ kind: "property", name: `${meta.typeName}.${fname}`, sig: ftype, access: "public", enclosingNonPublic: false, line });
    }
  }
}

function parseClassBody(
  tokens: readonly CppToken[],
  openBrace: number,
  closeBrace: number,
  meta: ClassMeta,
  acc: ParseAccum,
): ClassBodySummary {
  let access: "public" | "private" | "internal" = meta.kind === "class" ? "private" : "public";
  const out = { methodNames: [] as string[], hasCleanup: false, ctorAcquired: [] as string[] };
  const counts = { propCount: 0, constPropCount: 0 };

  let i = openBrace + 1;
  let ppDepth = 0;
  while (i < closeBrace) {
    const t = tokens[i]!;
    if (t.kind === "pp") {
      const ppKind = parsePpCondDirective(t.text);
      if (ppKind === "if") ppDepth += 1;
      else if (ppKind === "if0") {
        const target = skipDeadIfZeroBranch(tokens, i, closeBrace - 1);
        if (target.landedOn === "else" || target.landedOn === "elif") ppDepth += 1;
        i = target.index + 1;
        continue;
      } else if ((ppKind === "else" || ppKind === "elif") && ppDepth === 0) {
        i = skipToMatchingEndif(tokens, i, closeBrace - 1) + 1;
        continue;
      } else if (ppKind === "endif" && ppDepth > 0) ppDepth -= 1;
      handlePreprocessorToken(t, acc, false);
      i += 1;
      continue;
    }
    if (t.text === ";") { i += 1; continue; }
    if ((t.text === "public" || t.text === "protected" || t.text === "private") && i + 1 < closeBrace && tokens[i + 1]!.text === ":") {
      access = t.text === "public" ? "public" : "private";
      i += 2;
      continue;
    }
    const afterAttr = skipCppAttributes(tokens, i, closeBrace - 1);
    i = skipTemplatePrefix(tokens, afterAttr.next, closeBrace - 1);
    if (i >= closeBrace) break;

    if (tokens[i]!.text === "struct" || tokens[i]!.text === "class" || tokens[i]!.text === "union") {
      if ((tokens[i]!.text === "struct" || tokens[i]!.text === "union") && i + 1 < closeBrace && tokens[i + 1]!.text === "{") {
        const cb = findMatchingBrace(tokens, i + 1, closeBrace - 1);
        if (cb !== -1) {
          let semi = cb + 1;
          let memberName = "";
          while (semi < closeBrace && tokens[semi]!.text !== ";") {
            if (!memberName && tokens[semi]!.kind === "ident") memberName = tokens[semi]!.text;
            semi += 1;
          }
          const subPrefix = memberName ? `${meta.fieldPrefix ?? ""}${memberName}.` : (meta.fieldPrefix ?? "");
          const sub = parseClassBody(tokens, i + 1, cb, { ...meta, fieldPrefix: subPrefix }, acc);
          counts.propCount += sub.propCount;
          if (sub.allConstProps) counts.constPropCount += sub.propCount;
          i = semi + 1;
          continue;
        }
      }
      const nextIdx = parseCppTypeDecl(tokens, i, closeBrace - 1, { ...meta.scope, namespaces: [...meta.scope.namespaces, ...meta.qualParts], inClass: true }, acc);
      if (nextIdx >= i) { i = nextIdx + 1; continue; }
    }
    if (tokens[i]!.text === "enum") {
      const nextIdx = parseCppEnumDecl(tokens, i, closeBrace - 1, { ...meta.scope, namespaces: [...meta.scope.namespaces, ...meta.qualParts], inClass: true }, acc);
      if (nextIdx >= i) { i = nextIdx + 1; continue; }
    }
    if (tokens[i]!.text === "using" || tokens[i]!.text === "typedef" || tokens[i]!.text === "friend" || tokens[i]!.text === "static_assert") {
      while (i < closeBrace && tokens[i]!.text !== ";") {
        if (tokens[i]!.text === "{") {
          const cb = findMatchingBrace(tokens, i, closeBrace - 1);
          if (cb !== -1) i = cb;
        }
        i += 1;
      }
      i += 1;
      continue;
    }

    const stmtStart = i;
    const quals: string[] = [];
    let isDestructor = false;
    let openP = -1;
    let closeP = -1;
    let eqSeen = false;
    let stmtEnd = -1;

    for (let j = stmtStart; j < closeBrace; j++) {
      const cur = tokens[j]!;
      if (cur.kind === "ident" && cur.text === "operator" && openP === -1 && !eqSeen) {
        j = skipCppOperatorName(tokens, j, closeBrace - 1);
        continue;
      }
      if (cur.text === "=" && openP === -1) eqSeen = true;
      if (cur.text === "(" && openP === -1 && !eqSeen) {
        openP = j;
        closeP = findMatchingParen(tokens, j, closeBrace - 1);
        break;
      }
      if (cur.text === "{") {
        const cb = findMatchingBrace(tokens, j, closeBrace - 1);
        if (cb !== -1) j = cb;
        continue;
      }
      if (cur.text === ";") { stmtEnd = j; break; }
      if (cur.text === "~" && openP === -1) isDestructor = true;
      if (openP === -1 && cur.kind === "ident" && CPP_STORAGE_AND_QUALIFIERS.has(cur.text)) quals.push(cur.text);
    }

    if (openP !== -1 && closeP !== -1) {
      const located = findFunctionBodyOrSemi(tokens, closeP + 1, closeBrace - 1);
      stmtEnd = located.stmtEnd;
      recordClassMethod(tokens, stmtStart, openP, closeP, located.bodyOpen, stmtEnd, quals, afterAttr.attrs, isDestructor, access, meta, acc, out);
    } else if (stmtEnd !== -1) {
      recordClassField(tokens, stmtStart, stmtEnd, quals, access, meta, acc, counts);
    } else {
      break;
    }
    i = stmtEnd + 1;
  }

  return { ...out, propCount: counts.propCount, allConstProps: counts.propCount > 0 && counts.propCount === counts.constPropCount };
}

export function parseCppTypeDecl(
  tokens: readonly CppToken[],
  startIdx: number,
  endIdx: number,
  scope: ScopeCtx,
  acc: ParseAccum,
): number {
  const kw = tokens[startIdx]!.text as "struct" | "class" | "union";
  const declLine = tokens[startIdx]!.line;
  let i = skipCppAttributes(tokens, startIdx + 1, endIdx).next;
  if (i + 1 <= endIdx && tokens[i]!.kind === "ident" && tokens[i + 1]!.kind === "ident" && tokens[i + 1]!.text !== "final" && tokens[i + 1]!.text !== "alignas") {
    i += 1;
  }
  if (i > endIdx || tokens[i]!.kind !== "ident") return -1;
  const qualParts = [tokens[i]!.text];
  i += 1;
  while (i + 1 <= endIdx && tokens[i]!.text === "::" && tokens[i + 1]!.kind === "ident") {
    qualParts.push(tokens[i + 1]!.text);
    i += 2;
  }
  const simpleName = qualParts[qualParts.length - 1]!;
  const qualPrefix = qualParts.slice(0, -1);
  const ownerKey = qualParts.length >= 2 ? `${qualParts[qualParts.length - 2]}::${simpleName}` : simpleName;
  if (i <= endIdx && tokens[i]!.text === "<") {
    const ca = findMatchingAngle(tokens, i, endIdx);
    if (ca !== -1) i = ca + 1;
  }
  if (i <= endIdx && tokens[i]!.text === "final") i += 1;
  if (i > endIdx || tokens[i]!.text === ";") return Math.min(i, endIdx);

  const bases: string[] = [];
  if (tokens[i]!.text === ":") {
    i += 1;
    while (i <= endIdx && tokens[i]!.text !== "{" && tokens[i]!.text !== ";") {
      if (tokens[i]!.text === "<") {
        const ca = findMatchingAngle(tokens, i, endIdx);
        if (ca !== -1) { i = ca + 1; continue; }
      }
      if (tokens[i]!.kind === "ident" && tokens[i]!.text !== "public" && tokens[i]!.text !== "private" && tokens[i]!.text !== "protected" && tokens[i]!.text !== "virtual") {
        let baseNm = tokens[i]!.text;
        while (i + 2 <= endIdx && tokens[i + 1]!.text === "::" && tokens[i + 2]!.kind === "ident") {
          baseNm += `::${tokens[i + 2]!.text}`;
          i += 2;
        }
        bases.push(baseNm);
      }
      i += 1;
    }
  }
  if (i > endIdx || tokens[i]!.text !== "{") return -1;
  const closeB = findMatchingBrace(tokens, i, endIdx);
  if (closeB === -1) return -1;

  const fullName = qualName([...scope.namespaces, ...qualPrefix], simpleName);
  const access: "public" | "private" = scope.inAnonNs ? "private" : "public";
  const bodyRes = parseClassBody(
    tokens,
    i,
    closeB,
    { typeName: fullName, simpleName, qualParts, ownerKey, kind: kw, declLine, ownerPublic: access === "public", scope },
    acc,
  );
  if (!acc.seenTypeKeys.has(fullName)) {
    acc.seenTypeKeys.add(fullName);
    acc.types.push({
      name: fullName,
      simpleName,
      kind: kw,
      access,
      bases,
      isDataModel: bodyRes.propCount > 0 && bodyRes.methodNames.length <= 2,
      isFrozenModel: bodyRes.allConstProps,
      local: false,
      topLevel: !scope.inClass && qualPrefix.length === 0,
      doc: findDoxygenBefore(acc.comments, declLine),
      line: declLine,
      endLine: tokens[closeB]!.endLine,
      methodNames: bodyRes.methodNames,
    });
    if (access === "public") {
      acc.publicDecls.push({ kind: kw, name: fullName, sig: bases.length > 0 ? `: ${bases.join(", ")}` : "", access: "public", enclosingNonPublic: false, line: declLine });
    }
  }
  acc.declaredSymbols.add(ownerKey);
  if (ownerKey !== simpleName) acc.declaredSymbols.add(simpleName);
  if (bodyRes.ctorAcquired.length > 0 && !bodyRes.hasCleanup) {
    acc.missingCtxManagers.push({ line: declLine, className: fullName, resources: bodyRes.ctorAcquired });
  }
  return closeB + 1 <= endIdx && tokens[closeB + 1]!.text === ";" ? closeB + 1 : closeB;
}

export function parseCppEnumDecl(tokens: readonly CppToken[], startIdx: number, endIdx: number, scope: ScopeCtx, acc: ParseAccum): number {
  const declLine = tokens[startIdx]!.line;
  let i = startIdx + 1;
  if (i <= endIdx && (tokens[i]!.text === "class" || tokens[i]!.text === "struct")) i += 1;
  if (i > endIdx || tokens[i]!.kind !== "ident") return -1;
  const simpleName = tokens[i]!.text;
  i += 1;
  while (i <= endIdx && tokens[i]!.text !== "{" && tokens[i]!.text !== ";") i += 1;
  if (i > endIdx || tokens[i]!.text === ";") return Math.min(i, endIdx);
  const closeB = findMatchingBrace(tokens, i, endIdx);
  if (closeB === -1) return -1;
  const fullName = qualName(scope.namespaces, simpleName);
  const access: "public" | "private" = scope.inAnonNs ? "private" : "public";
  if (!acc.seenTypeKeys.has(fullName)) {
    acc.seenTypeKeys.add(fullName);
    acc.types.push({
      name: fullName,
      simpleName,
      kind: "enum",
      access,
      bases: [],
      isDataModel: true,
      isFrozenModel: true,
      local: false,
      topLevel: !scope.inClass,
      doc: findDoxygenBefore(acc.comments, declLine),
      line: declLine,
      endLine: tokens[closeB]!.endLine,
      methodNames: [],
    });
    if (access === "public") {
      acc.publicDecls.push({ kind: "enum", name: fullName, sig: "", access: "public", enclosingNonPublic: false, line: declLine });
    }
  }
  return closeB + 1 <= endIdx && tokens[closeB + 1]!.text === ";" ? closeB + 1 : closeB;
}
