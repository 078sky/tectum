/** Top-level recursive-descent parser for C++20, Objective-C++, and Metal Shading Language files. */

import { formatSignatureCompact, isTestFilePath } from "../../../core/glob.ts";
import { emptyFileInfo, type FileInfo } from "../../../core/ir.ts";
import { analyzeCppFunctionBody } from "./body-analysis.ts";
import {
  cleanCppReturnType,
  CPP_CONTROL_KEYWORDS,
  CPP_POST_TYPE_QUALIFIERS,
  CPP_STORAGE_AND_QUALIFIERS,
  detectCppDialect,
  isHeaderExt,
  METAL_STAGE_QUALIFIERS,
  moduleAndPackageCpp,
} from "./dialect.ts";
import {
  applyMaskRanges,
  type CppToken,
  extractCppCommentFacts,
  findDoxygenBefore,
  lexCppSource,
} from "./lexer.ts";
import { parseCppEnumDecl, parseCppTypeDecl } from "./parser-class.ts";
import {
  collapseCppType,
  hasGpuStageOrAttr,
  type ObjcParseSink,
  parseCppParamList,
  parseObjcBlock,
  skipCppAttributes,
} from "./parser-objc.ts";
import {
  addConstantFact,
  checkCppBraceBalance,
  classifyStateKind,
  type CppParsedFile,
  handlePreprocessorToken,
  type ParseAccum,
  parseCppModuleDirective,
  prescanConstantsAndExterns,
  qualName,
  recordBodyOutput,
  type ScopeCtx,
  skipCppOperatorName,
  skipTemplatePrefix,
} from "./parser-types.ts";
import {
  findFunctionBodyOrSemi,
  findMatchingBrace,
  findMatchingParen,
  parsePpCondDirective,
  skipDeadIfZeroBranch,
} from "./pp-balance.ts";

function extractFnNameAndOwner(
  tokens: readonly CppToken[],
  stmtStart: number,
  openP: number,
): { readonly fnSimple: string; readonly owner: string | null; readonly nameStart: number } {
  let nameEnd = openP - 1;
  if (nameEnd >= stmtStart && tokens[nameEnd]!.text === ">") {
    let k = nameEnd - 1;
    let ad = 1;
    while (k >= stmtStart && ad > 0) {
      if (tokens[k]!.text === ">") ad += 1;
      else if (tokens[k]!.text === "<") ad -= 1;
      k -= 1;
    }
    nameEnd = k;
  }
  let fnSimple = "";
  let owner: string | null = null;
  let nameStart = nameEnd;

  let opIdx = -1;
  for (let k = stmtStart; k < openP; k++) {
    if (tokens[k]!.text === "operator") {
      opIdx = k;
      break;
    }
  }
  if (opIdx !== -1) {
    fnSimple = `operator${tokens.slice(opIdx + 1, openP).map((x) => x.text).join("")}`;
    nameStart = opIdx;
  } else if (nameEnd >= stmtStart && tokens[nameEnd]!.kind === "ident") {
    const isDtor = nameEnd > stmtStart && tokens[nameEnd - 1]!.text === "~";
    fnSimple = isDtor ? `~${tokens[nameEnd]!.text}` : tokens[nameEnd]!.text;
    nameStart = isDtor ? nameEnd - 1 : nameEnd;
  }
  if (nameStart >= stmtStart + 2 && tokens[nameStart - 1]!.text === "::") {
    let q = nameStart - 2;
    if (q >= stmtStart && tokens[q]!.text === ">") {
      let ad = 1;
      q -= 1;
      while (q >= stmtStart && ad > 0) {
        if (tokens[q]!.text === ">") ad += 1;
        else if (tokens[q]!.text === "<") ad -= 1;
        q -= 1;
      }
    }
    if (q >= stmtStart && tokens[q]!.kind === "ident") {
      const ownerParts = [tokens[q]!.text];
      while (q >= stmtStart + 2 && tokens[q - 1]!.text === "::" && tokens[q - 2]!.kind === "ident") {
        q -= 2;
        ownerParts.unshift(tokens[q]!.text);
      }
      owner = ownerParts.join("::");
      nameStart = q;
    }
  }
  return { fnSimple, owner, nameStart };
}

function recordCppCallable(
  tokens: readonly CppToken[],
  stmtStart: number,
  openP: number,
  closeP: number,
  bodyOpen: number,
  stmtEnd: number,
  quals: readonly string[],
  leadingAttrs: readonly string[],
  scope: ScopeCtx,
  acc: ParseAccum,
): void {
  const { fnSimple, owner, nameStart } = extractFnNameAndOwner(tokens, stmtStart, openP);
  if (!fnSimple || CPP_CONTROL_KEYWORDS.has(fnSimple)) return;

  const params = parseCppParamList(tokens, openP, closeP);
  let retType = "";
  const tailEnd = bodyOpen !== -1 ? bodyOpen : stmtEnd;
  for (let k = closeP + 1; k < tailEnd; k++) {
    if (tokens[k]!.text === "->") {
      let re = k + 1;
      while (re < tailEnd && !["requires", "noexcept", "override", "final"].includes(tokens[re]!.text)) re += 1;
      retType = collapseCppType(tokens, k + 1, re - 1);
      break;
    }
  }
  if (!retType) retType = cleanCppReturnType(collapseCppType(tokens, stmtStart, nameStart - 1) || "void");
  else retType = cleanCppReturnType(retType);

  const fullOwner = owner ? qualName(scope.namespaces, owner) : null;
  const displayName = fullOwner ? `${fullOwner}.${fnSimple}` : qualName(scope.namespaces, fnSimple);
  const sigStr = formatSignatureCompact(params.map((p) => `${p.name}: ${p.type}`).join(", "), ` -> ${retType}`, { maxLen: 260 });
  const line = tokens[stmtStart]!.line;
  const access: "public" | "private" = scope.inAnonNs || quals.includes("static") ? "private" : "public";
  const isGpu = hasGpuStageOrAttr(quals, leadingAttrs);
  const gpuStage = quals.find((q) => METAL_STAGE_QUALIFIERS.has(q)) ?? (isGpu ? "visible" : "");

  const ownerParts = owner ? owner.split("::").filter(Boolean) : [];
  const ownerSymKey = ownerParts.length >= 2
    ? `${ownerParts[ownerParts.length - 2]}::${ownerParts[ownerParts.length - 1]}`
    : (ownerParts[0] ?? null);
  acc.declaredSymbols.add(ownerSymKey ? `${ownerSymKey}.${fnSimple}` : fnSimple);

  if (bodyOpen === -1) {
    if (access === "public") {
      acc.publicDecls.push({ kind: owner ? "method" : "function", name: displayName, sig: sigStr, access: "public", enclosingNonPublic: false, line });
    }
    return;
  }

  acc.definedSymbols.add(ownerSymKey ? `${ownerSymKey}.${fnSimple}` : fnSimple);
  if (ownerParts.length >= 2) acc.definedSymbols.add(`${ownerParts[ownerParts.length - 2]}.${fnSimple}`);
  if (isGpu && gpuStage) acc.definedShaders.push({ name: fnSimple, stage: gpuStage, line });

  const body = analyzeCppFunctionBody(tokens, bodyOpen, stmtEnd, {
    fnName: displayName,
    ownerType: fullOwner,
    isTestFile: acc.isTestFile,
    swallowSpans: acc.swallowSpans,
    fileConstStrings: acc.fileConstStrings,
    params,
  });
  recordBodyOutput(acc, body);

  const endLine = tokens[stmtEnd]!.endLine;
  if (fullOwner === null && scope.namespaces.length > 0) {
    acc.fnQualNames[`${fnSimple}@${line}`] = displayName;
  }
  acc.functions.push({
    name: fnSimple,
    owner: fullOwner,
    ownerPublic: !scope.inAnonNs,
    topLevel: fullOwner === null && !scope.inClass,
    access,
    kind: isGpu ? `metal_${gpuStage}` : fullOwner ? "method" : "function",
    sig: sigStr,
    paramTypes: params.map((p) => p.type),
    returnType: retType,
    doc: findDoxygenBefore(acc.comments, line),
    line,
    endLine,
    loc: Math.max(1, endLine - line + 1),
    effectiveLoc: body.bodyLoc,
    bodyLoc: body.bodyLoc,
    bodyStmts: body.bodyStmts,
    paramCount: params.length,
    maxNesting: body.maxNesting,
    gpuJit: isGpu,
    untypedDictSlots: [],
    tokenShingles: body.tokenShingles,
    calls: body.calls,
    effects: body.effects,
  });
  if (access === "public") {
    acc.publicDecls.push({ kind: fullOwner ? "method" : "function", name: displayName, sig: sigStr, access: "public", enclosingNonPublic: false, line });
  }
  if (!acc.isTestFile && (fnSimple === "main" || (scope.inExternC && access === "public"))) {
    acc.doors.push({
      id: `entrypoint:${acc.relPath}:${fnSimple}:${line}`,
      kind: "entrypoint",
      file: acc.relPath,
      symbol: fnSimple,
      line,
      endLine,
      routeOrCommand: scope.inExternC && fnSimple !== "main" ? `extern "C" ${fnSimple}` : fnSimple,
    });
  }
  if (/^(?:instance|shared|sharedInstance|getInstance|defaultInstance)$/i.test(fnSimple) && retType.includes("&")) {
    const sName = fullOwner ? `${fullOwner}.${fnSimple}` : fnSimple;
    acc.localStates.push({
      id: `${acc.relPath}:${sName}`,
      name: sName,
      file: acc.relPath,
      line,
      kind: "singleton",
      type: retType.replace(/[&\s]+$/g, ""),
      readers: [],
      writers: [],
    });
  }
}

const LITERAL_EXPR_OPS = new Set(["(", ")", "+", "-", "*", "/", "<<", ">>", "|", "&", "^"]);

function extractConstRhsLiteral(
  tokens: readonly CppToken[],
  rhsStart: number,
  rhsEnd: number,
): { readonly rawVal: string; readonly isString: boolean } | null {
  if (rhsStart > rhsEnd) return null;
  if (rhsStart === rhsEnd) {
    const t = tokens[rhsStart]!;
    if (t.kind === "string") return { rawVal: t.text, isString: true };
    if (t.kind === "number" || t.text === "true" || t.text === "false") return { rawVal: t.text, isString: false };
    return null;
  }
  if (rhsStart + 1 === rhsEnd && (tokens[rhsStart]!.text === "-" || tokens[rhsStart]!.text === "+") && tokens[rhsEnd]!.kind === "number") {
    return { rawVal: `${tokens[rhsStart]!.text}${tokens[rhsEnd]!.text}`, isString: false };
  }
  let hasNum = false;
  const parts: string[] = [];
  for (let i = rhsStart; i <= rhsEnd; i++) {
    const tk = tokens[i]!;
    if (tk.kind === "number") { hasNum = true; parts.push(tk.text); }
    else if (tk.kind === "punct" && LITERAL_EXPR_OPS.has(tk.text)) parts.push(tk.text);
    else return null;
  }
  return hasNum ? { rawVal: parts.join(" "), isString: false } : null;
}

function recordCppVarOrConst(
  tokens: readonly CppToken[],
  stmtStart: number,
  stmtEnd: number,
  eqIdx: number,
  quals: readonly string[],
  scope: ScopeCtx,
  acc: ParseAccum,
): void {
  const declEnd = eqIdx !== -1 ? eqIdx - 1 : stmtEnd - 1;
  let nameIdx = -1;
  for (let k = declEnd; k >= stmtStart; k--) {
    if (tokens[k]!.text === "]") {
      let bd = 0;
      while (k >= stmtStart) {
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
      while (k >= stmtStart) {
        if (tokens[k]!.text === ">") ad += 1;
        else if (tokens[k]!.text === "<") { ad -= 1; if (ad === 0) break; }
        k -= 1;
      }
      continue;
    }
    if (tokens[k]!.kind === "ident" && !CPP_POST_TYPE_QUALIFIERS.has(tokens[k]!.text)) {
      nameIdx = k;
      break;
    }
  }
  if (nameIdx <= stmtStart) return;
  let typeEndIdx = nameIdx - 1;
  const qualVarParts = [tokens[nameIdx]!.text];
  while (typeEndIdx >= stmtStart + 1 && tokens[typeEndIdx]!.text === "::" && tokens[typeEndIdx - 1]!.kind === "ident") {
    qualVarParts.unshift(tokens[typeEndIdx - 1]!.text);
    typeEndIdx -= 2;
  }
  const varName = qualVarParts.join("::");
  const varType = collapseCppType(tokens, stmtStart, typeEndIdx) || "unknown";
  const line = tokens[stmtStart]!.line;
  const isConst = quals.includes("const") || quals.includes("constexpr") || quals.includes("consteval") || varType.startsWith("const ");
  const isExtern = quals.includes("extern");

  if (isConst && eqIdx !== -1 && eqIdx + 1 < stmtEnd) {
    const lit = extractConstRhsLiteral(tokens, eqIdx + 1, stmtEnd - 1);
    if (lit) {
      const isPublic = !scope.inAnonNs && !quals.includes("static") && (acc.dialect !== "metal" || isHeaderExt(acc.relPath));
      addConstantFact(acc, varName, lit.rawVal, line, lit.isString, isPublic);
    }
  } else if (!isConst && !isExtern && !varName.startsWith("__") && acc.dialect !== "metal") {
    acc.localStates.push({
      id: `${acc.relPath}:${varName}`,
      name: varName,
      file: acc.relPath,
      line,
      kind: classifyStateKind(varName, varType),
      type: varType,
      readers: [],
      writers: [],
    });
    acc.typeStoredProps.push({
      name: varName,
      mut: "var",
      type: varType,
      optional: varType.includes("optional<") || varType.includes("nullable"),
      ownerType: null,
      ownerLine: null,
      static: quals.includes("static"),
      fileScope: true,
      inLocalType: false,
      untypedDictField: false,
      line,
    });
  }
}

function parseCppCallableOrVar(
  tokens: readonly CppToken[],
  stmtStart: number,
  endIdx: number,
  leadingAttrs: readonly string[],
  scope: ScopeCtx,
  acc: ParseAccum,
): number {
  const quals: string[] = [];
  let openP = -1;
  let closeP = -1;
  let eqIdx = -1;
  let stmtEnd = -1;

  for (let j = stmtStart; j <= endIdx; j++) {
    const cur = tokens[j]!;
    if (cur.kind === "pp") continue;
    if (cur.kind === "ident" && cur.text === "operator" && openP === -1 && eqIdx === -1) {
      j = skipCppOperatorName(tokens, j, endIdx);
      continue;
    }
    if (cur.text === "=" && openP === -1 && eqIdx === -1) eqIdx = j;
    if (cur.text === "(" && openP === -1 && eqIdx === -1) {
      openP = j;
      closeP = findMatchingParen(tokens, j, endIdx);
      break;
    }
    if (cur.text === "{") {
      const cb = findMatchingBrace(tokens, j, endIdx);
      if (cb !== -1) j = cb;
      continue;
    }
    if (cur.text === ";") { stmtEnd = j; break; }
    if (openP === -1 && eqIdx === -1 && cur.kind === "ident" && CPP_STORAGE_AND_QUALIFIERS.has(cur.text)) {
      quals.push(cur.text);
    }
  }

  if (openP !== -1 && closeP !== -1) {
    const located = findFunctionBodyOrSemi(tokens, closeP + 1, endIdx);
    recordCppCallable(tokens, stmtStart, openP, closeP, located.bodyOpen, located.stmtEnd, quals, leadingAttrs, scope, acc);
    return located.stmtEnd;
  }
  if (stmtEnd === -1) return endIdx;
  recordCppVarOrConst(tokens, stmtStart, stmtEnd, eqIdx, quals, scope, acc);
  return stmtEnd;
}

function tryConsumeMetalKernelMacro(
  tokens: readonly CppToken[],
  idx: number,
  endIdx: number,
  acc: ParseAccum,
): number {
  const t = tokens[idx]!;
  if (acc.dialect !== "metal" || t.kind !== "ident" || !acc.metalKernelMacros.has(t.text)) return -1;
  if (idx + 1 > endIdx || tokens[idx + 1]!.text !== "(") return -1;
  const closeP = findMatchingParen(tokens, idx + 1, endIdx);
  if (closeP === -1) return -1;
  const spec = acc.metalKernelMacros.get(t.text)!;
  const args: CppToken[][] = [[]];
  let depth = 0;
  for (let k = idx + 2; k < closeP; k++) {
    const tk = tokens[k]!;
    if (tk.text === "(" || tk.text === "[" || tk.text === "<") depth += 1;
    else if (tk.text === ")" || tk.text === "]" || tk.text === ">") depth = Math.max(0, depth - 1);
    else if (tk.text === "," && depth === 0) { args.push([]); continue; }
    args[args.length - 1]!.push(tk);
  }
  const nameTok = args[spec.nameParamIdx]?.[0];
  if (nameTok && (nameTok.kind === "ident" || nameTok.kind === "string")) {
    const shName = nameTok.kind === "string" ? nameTok.text.replace(/^"|"$/g, "") : nameTok.text;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(shName)) {
      acc.definedShaders.push({ name: shName, stage: spec.stage, line: t.line });
      acc.publicDecls.push({ kind: "function", name: shName, sig: "() -> metal_shader", access: "public", enclosingNonPublic: false, line: t.line });
    }
  }
  return closeP + 1 <= endIdx && tokens[closeP + 1]!.text === ";" ? closeP + 2 : closeP + 1;
}

function tryConsumeConceptOrAlias(
  tokens: readonly CppToken[],
  i: number,
  endIdx: number,
  scope: ScopeCtx,
  acc: ParseAccum,
): number {
  const cur = tokens[i]!;
  if (cur.text === "concept" && i + 1 <= endIdx && tokens[i + 1]!.kind === "ident") {
    const cname = tokens[i + 1]!.text;
    let semi = i + 2;
    while (semi <= endIdx && tokens[semi]!.text !== ";") {
      if (tokens[semi]!.text === "{") { const cb = findMatchingBrace(tokens, semi, endIdx); if (cb !== -1) semi = cb; }
      semi += 1;
    }
    const fullName = qualName(scope.namespaces, cname);
    acc.types.push({ name: fullName, simpleName: cname, kind: "concept", access: scope.inAnonNs ? "private" : "public", bases: [], isDataModel: false, isFrozenModel: false, local: false, topLevel: !scope.inClass, doc: findDoxygenBefore(acc.comments, cur.line), line: cur.line, endLine: tokens[Math.min(semi, endIdx)]!.endLine, methodNames: [] });
    if (!scope.inAnonNs) acc.publicDecls.push({ kind: "concept", name: fullName, sig: "", access: "public", enclosingNonPublic: false, line: cur.line });
    return semi + 1;
  }
  if (cur.text === "using") {
    let semi = i + 1;
    while (semi <= endIdx && tokens[semi]!.text !== ";") semi += 1;
    if (i + 2 < semi && tokens[i + 1]!.kind === "ident" && tokens[i + 1]!.text !== "namespace" && tokens[i + 2]!.text === "=") {
      const aliasName = tokens[i + 1]!.text;
      const fullName = qualName(scope.namespaces, aliasName);
      if (!acc.seenTypeKeys.has(fullName)) {
        acc.seenTypeKeys.add(fullName);
        acc.types.push({ name: fullName, simpleName: aliasName, kind: "type", access: scope.inAnonNs ? "private" : "public", bases: [], isDataModel: false, isFrozenModel: false, local: false, topLevel: !scope.inClass, doc: findDoxygenBefore(acc.comments, cur.line), line: cur.line, endLine: tokens[Math.min(semi, endIdx)]!.endLine, methodNames: [] });
        if (!scope.inAnonNs) acc.publicDecls.push({ kind: "type", name: fullName, sig: collapseCppType(tokens, i + 3, semi - 1), access: "public", enclosingNonPublic: false, line: cur.line });
      }
    }
    return semi + 1;
  }
  if (cur.text === "typedef" || cur.text === "static_assert") {
    let semi = i;
    while (semi <= endIdx && tokens[semi]!.text !== ";") {
      if (tokens[semi]!.text === "{") { const cb = findMatchingBrace(tokens, semi, endIdx); if (cb !== -1) semi = cb; }
      semi += 1;
    }
    return semi + 1;
  }
  return -1;
}

function walkCppScope(tokens: readonly CppToken[], startIdx: number, endIdx: number, scope: ScopeCtx, acc: ParseAccum): void {
  const objcSink: ObjcParseSink = {
    relPath: acc.relPath,
    isTestFile: acc.isTestFile,
    comments: acc.comments,
    swallowSpans: acc.swallowSpans,
    fileConstStrings: acc.fileConstStrings,
    types: acc.types,
    typeStoredProps: acc.typeStoredProps,
    publicDecls: acc.publicDecls,
    functions: acc.functions,
    localStates: acc.localStates,
    declaredSymbols: acc.declaredSymbols,
    onBody: (b) => recordBodyOutput(acc, b),
  };

  let i = startIdx;
  while (i <= endIdx) {
    const t = tokens[i]!;
    if (t.kind === "pp") {
      if (parsePpCondDirective(t.text) === "if0") {
        i = skipDeadIfZeroBranch(tokens, i, endIdx).index + 1;
        continue;
      }
      handlePreprocessorToken(t, acc, false);
      i += 1;
      continue;
    }
    if (t.text === ";" || t.text === "NS_ASSUME_NONNULL_BEGIN" || t.text === "NS_ASSUME_NONNULL_END") { i += 1; continue; }
    const macroNext = tryConsumeMetalKernelMacro(tokens, i, endIdx, acc);
    if (macroNext !== -1) { i = macroNext; continue; }
    if (t.kind === "objc_kw" && t.text === "@import") {
      let j = i + 1;
      const parts: string[] = [];
      while (j <= endIdx && tokens[j]!.text !== ";") {
        if (tokens[j]!.kind === "ident") parts.push(tokens[j]!.text);
        j += 1;
      }
      if (parts.length > 0) {
        acc.imports.push({ module: parts.join("."), topModule: parts[0]!, asname: "", names: [], aliases: [], level: 0, typeOnly: false, line: t.line });
      }
      i = j + 1;
      continue;
    }
    if (t.kind === "objc_kw" && t.text === "@class") {
      while (i <= endIdx && tokens[i]!.text !== ";") i += 1;
      i += 1;
      continue;
    }
    if (t.kind === "objc_kw" && (t.text === "@interface" || t.text === "@protocol" || t.text === "@implementation")) {
      const res = parseObjcBlock(tokens, i, endIdx, objcSink);
      if (res.missingEnd && !acc.parseError) acc.parseError = `SyntaxError: Missing @end for ${t.text} at line ${t.line}`;
      i = res.nextIdx + 1;
      continue;
    }
    if (t.text === "module" || t.text === "import" || (t.text === "export" && (tokens[i + 1]?.text === "module" || tokens[i + 1]?.text === "import"))) {
      const modEnd = parseCppModuleDirective(tokens, i, endIdx, acc);
      if (modEnd !== -1) { i = modEnd + 1; continue; }
    }
    if (t.text === "extern" && i + 1 <= endIdx && tokens[i + 1]!.kind === "string") {
      if (i + 2 <= endIdx && tokens[i + 2]!.text === "{") {
        const cb = findMatchingBrace(tokens, i + 2, endIdx);
        if (cb !== -1) { walkCppScope(tokens, i + 3, cb - 1, { ...scope, inExternC: true }, acc); i = cb + 1; continue; }
      }
      i = parseCppCallableOrVar(tokens, i + 2, endIdx, [], { ...scope, inExternC: true }, acc) + 1;
      continue;
    }
    if (t.text === "namespace" || (t.text === "inline" && tokens[i + 1]?.text === "namespace")) {
      let j = t.text === "inline" ? i + 2 : i + 1;
      const segs: string[] = [];
      while (j <= endIdx && tokens[j]!.text !== "{" && tokens[j]!.text !== "=" && tokens[j]!.text !== ";") {
        if (tokens[j]!.kind === "ident") segs.push(tokens[j]!.text);
        j += 1;
      }
      if (j <= endIdx && tokens[j]!.text === "{") {
        const cb = findMatchingBrace(tokens, j, endIdx);
        if (cb !== -1) {
          walkCppScope(tokens, j + 1, cb - 1, { namespaces: segs.length > 0 ? [...scope.namespaces, ...segs] : scope.namespaces, inAnonNs: scope.inAnonNs || segs.length === 0, inExternC: scope.inExternC }, acc);
          i = cb + 1;
          continue;
        }
      }
      while (j <= endIdx && tokens[j]!.text !== ";") j += 1;
      i = j + 1;
      continue;
    }
    if (t.text === "export" && i + 1 <= endIdx && tokens[i + 1]!.text === "{") {
      const cb = findMatchingBrace(tokens, i + 1, endIdx);
      if (cb !== -1) { walkCppScope(tokens, i + 2, cb - 1, scope, acc); i = cb + 1; continue; }
    }

    const attr1 = skipCppAttributes(tokens, i, endIdx);
    i = attr1.next;
    if (i > endIdx) break;
    if (tokens[i]!.text === "export") i += 1;
    i = skipTemplatePrefix(tokens, i, endIdx);
    if (i > endIdx) break;
    const attr2 = skipCppAttributes(tokens, i, endIdx);
    i = attr2.next;
    const allAttrs = [...attr1.attrs, ...attr2.attrs];
    const allHostNames = [...attr1.hostNames, ...attr2.hostNames];
    if (allHostNames.length > 0) {
      const hLine = tokens[Math.min(i, endIdx)]!.line;
      for (const hn of allHostNames) {
        acc.definedShaders.push({ name: hn, stage: "kernel", line: hLine });
        acc.publicDecls.push({ kind: "function", name: hn, sig: "() -> metal_shader", access: "public", enclosingNonPublic: false, line: hLine });
      }
    }
    if (i > endIdx) break;

    const cur = tokens[i]!;
    const aliasNext = tryConsumeConceptOrAlias(tokens, i, endIdx, scope, acc);
    if (aliasNext !== -1) { i = aliasNext; continue; }
    if (cur.text === "struct" || cur.text === "class" || cur.text === "union") {
      const nextIdx = parseCppTypeDecl(tokens, i, endIdx, scope, acc);
      if (nextIdx >= i) { i = nextIdx + 1; continue; }
    }
    if (cur.text === "enum") {
      const nextIdx = parseCppEnumDecl(tokens, i, endIdx, scope, acc);
      if (nextIdx >= i) { i = nextIdx + 1; continue; }
    }
    i = Math.max(i + 1, parseCppCallableOrVar(tokens, i, endIdx, allAttrs, scope, acc) + 1);
  }
}

function makeErrorParsed(
  relPath: string,
  loc: number,
  stripped: string | undefined,
  dialect: ReturnType<typeof detectCppDialect>,
  parseError: string,
): CppParsedFile {
  const mp = moduleAndPackageCpp(relPath);
  const info: FileInfo = { ...emptyFileInfo(relPath, loc, stripped ?? "", dialect), parseError };
  if (stripped === undefined) delete (info as { stripped?: string }).stripped;
  info.module = mp.module;
  info.packageName = mp.packageName;
  return {
    info, dialect, includes: [], moduleExports: [], moduleImports: [], rawCalls: [],
    shaderRefs: [], directShaderLoaders: [], dynamicShaderCalls: [], fileStringLiterals: [], definedShaders: [], stateRefs: [], externStates: [], declaredSymbols: [], definedSymbols: [],
  };
}

export function parseCppFile(src: string, relPath: string, keepStripped = false): CppParsedFile {
  const dialect = detectCppDialect(relPath, src);
  const lexed = lexCppSource(src);
  const stripped = keepStripped ? applyMaskRanges(src, lexed.maskRanges) : undefined;
  if (lexed.parseError) return makeErrorParsed(relPath, lexed.loc, stripped, dialect, lexed.parseError);

  const braceErr = checkCppBraceBalance(lexed.tokens);
  if (braceErr) return makeErrorParsed(relPath, lexed.loc, stripped, dialect, braceErr);

  const cmtFacts = extractCppCommentFacts(lexed.comments);
  const acc: ParseAccum = {
    relPath, isTestFile: isTestFilePath(relPath), dialect, comments: lexed.comments, swallowSpans: cmtFacts.swallowSpans,
    fileConstStrings: new Map(), imports: [], includes: [], moduleExports: [], moduleImports: [], types: [], seenTypeKeys: new Set(),
    typeStoredProps: [], publicDecls: [], functions: [], publicConstants: [], highEntropyConstants: [], silentExcepts: [],
    inlineImports: [], hardcodedUserPaths: [], unclosedResources: [], missingCtxManagers: [], doors: [], localStates: [],
    rawCalls: [], shaderRefs: [], directShaderLoaders: [], dynamicShaderCalls: [], fileStringLiterals: [], definedShaders: [], metalKernelMacros: new Map(), stateRefs: [], externStates: new Set(), declaredSymbols: new Set(), definedSymbols: new Set(),
    fnQualNames: {}, explicitModule: null, parseError: null,
  };

  prescanConstantsAndExterns(lexed.tokens, acc);
  walkCppScope(lexed.tokens, 0, lexed.tokens.length - 1, { namespaces: [], inAnonNs: false, inExternC: false }, acc);

  const mp = moduleAndPackageCpp(relPath);
  const info: FileInfo = {
    ...emptyFileInfo(relPath, lexed.loc, stripped ?? "", dialect),
    parseError: acc.parseError, capabilities: cmtFacts.capabilities, coupled: cmtFacts.coupled, imports: acc.imports,
    types: acc.types, typeStoredProps: acc.typeStoredProps, publicDecls: acc.publicDecls, functions: acc.functions,
    silentExcepts: acc.silentExcepts, inlineImports: acc.inlineImports, publicConstants: acc.publicConstants,
    highEntropyConstants: acc.highEntropyConstants, missingCtxManagers: acc.missingCtxManagers,
    unclosedResources: acc.unclosedResources, hardcodedUserPaths: acc.hardcodedUserPaths, doors: acc.doors, localStates: acc.localStates,
  };
  if (stripped === undefined) delete (info as { stripped?: string }).stripped;
  info.module = acc.explicitModule ?? mp.module;
  info.packageName = mp.packageName;

  return {
    info, dialect, includes: acc.includes, moduleExports: acc.moduleExports, moduleImports: acc.moduleImports,
    rawCalls: acc.rawCalls, shaderRefs: acc.shaderRefs, directShaderLoaders: acc.directShaderLoaders,
    dynamicShaderCalls: acc.dynamicShaderCalls, fileStringLiterals: acc.fileStringLiterals,
    definedShaders: acc.definedShaders, stateRefs: acc.stateRefs,
    externStates: [...acc.externStates], declaredSymbols: [...acc.declaredSymbols], definedSymbols: [...acc.definedSymbols],
    ...(Object.keys(acc.fnQualNames).length > 0 ? { fnQualNames: acc.fnQualNames } : {}),
  };
}
