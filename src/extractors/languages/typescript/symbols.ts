/** Clean TypeScript/JavaScript AST fact extractor: imports, types, functions, namespaces, public API, constants, and hygiene. */

import ts from "typescript";

import { formatSignatureCompact, isTestFilePath } from "../../../core/glob.ts";
import { emptyFileInfo, type FileInfo, type FunctionFact, type HardcodedUserPathFact, type HighEntropyConstFact, type ImportFact, type InlineImportFact, type MissingCtxManagerFact, type PrivateImportFact, type PublicConstantFact, type PublicDeclFact, type SilentExceptFact, type StoredPropFact, type TypeFact, type UnclosedResourceFact, type UntypedAnyFact } from "../../../core/ir.ts";
import { astShingles, collapseWs, collectFileIdentRefs, computeTsExactBodyHash, countSourceLines, extractZodFields, hasMod, isAnyTypeNode, isLiteralConstExpr, isMemberPrivate, isMutableCtorExpr, isPureTypeSymbol, isRegexConstExpr, isShallowWrapCall, jsdocSummary, lineOf, scanBodyMetrics, stripImportQualifiers, stripQuotes, typeParamsSig, unwrapExprAll, unwrapFnWrapperCall } from "./ast-utils.ts";
import { collectTsCallsAndRefs } from "./calls.ts";
import { collectTsModuleExports, handleCommonJsExportStmt, isModuleExportsExpr } from "./cjs-exports.ts";
import { extractCommentFacts, stripTsCommentsAndStrings } from "./comments.ts";
import { collectCloserNames, findAcquiredResourcesInCtor, scanMutationsAndHygiene } from "./hygiene.ts";
import { getTsParseError, propNameLiteralKey } from "./program.ts";

const UPPER_CONST_RE = /^[A-Z][A-Z0-9_]{2,}$/;
const UPPER_ANY_CONST_RE = /^_?[A-Z][A-Z0-9_]{2,}$/;
const REGEX_NAME_SUFFIX_RE = /_(?:RE|REGEX|PATTERN)$/;
const CLEANUP_METHOD_RE = /^(?:close|dispose|destroy|cleanup|shutdown|disconnect|stop|disable|end|\[Symbol\.(?:async)?dispose\])/i;

interface NamespaceCtx {
  readonly prefix: string;
  readonly exported: boolean;
  readonly isAmbient: boolean;
}

interface FileAccum {
  readonly rel: string;
  readonly sf: ts.SourceFile;
  readonly checker: ts.TypeChecker | undefined;
  readonly swallowSpans: readonly [number, number][];
  readonly localExportedNames: ReadonlySet<string>;
  readonly imports: ImportFact[];
  readonly inlineImports: InlineImportFact[];
  readonly privateImports: PrivateImportFact[];
  readonly types: TypeFact[];
  readonly typeStoredProps: StoredPropFact[];
  readonly publicDecls: PublicDeclFact[];
  readonly functions: FunctionFact[];
  readonly silentExcepts: SilentExceptFact[];
  readonly publicConstants: PublicConstantFact[];
  readonly regexConstants: PublicConstantFact[];
  readonly highEntropyConstants: HighEntropyConstFact[];
  readonly hardcodedUserPaths: HardcodedUserPathFact[];
  readonly untypedAnyUsages: UntypedAnyFact[];
  readonly unclosedResources: UnclosedResourceFact[];
  readonly missingCtxManagers: MissingCtxManagerFact[];
  readonly mutatedNames: Set<string>;
  readonly overloadDocs: Map<string, string>;
  readonly cjsExportAliases: Set<string>;
  identRefs?: { readonly valueIds: Set<string>; readonly typeIds: Set<string> };
}

function checkerTypeSig(acc: FileAccum, node: ts.Node): string {
  if (!acc.checker || isTestFilePath(acc.rel)) return "";
  const ty = acc.checker.getTypeAtLocation(node);
  if ((ty as ts.Type & { intrinsicName?: string }).intrinsicName === "error") return "";
  const s = stripImportQualifiers(collapseWs(acc.checker.typeToString(ty, node, ts.TypeFormatFlags.None)));
  return s.length > 160 ? `${s.slice(0, 157)}...` : s;
}

function checkerReturnTypeSig(acc: FileAccum, fnNode: ts.SignatureDeclaration): string {
  if (!acc.checker || isTestFilePath(acc.rel)) return "";
  const sig = acc.checker.getSignatureFromDeclaration(fnNode);
  if (!sig) return "";
  const ret = sig.getReturnType();
  if ((ret as ts.Type & { intrinsicName?: string }).intrinsicName === "error") return "";
  const s = stripImportQualifiers(collapseWs(acc.checker.typeToString(ret, fnNode, ts.TypeFormatFlags.None)));
  return s.length > 160 ? `${s.slice(0, 157)}...` : s;
}

function isImportBindingSemanticallyTypeOnly(acc: FileAccum, idNode: ts.Identifier): boolean {
  if (isPureTypeSymbol(acc.checker, idNode)) return true;
  if (!acc.identRefs) acc.identRefs = collectFileIdentRefs(acc.sf);
  return acc.identRefs.typeIds.has(idNode.text) && !acc.identRefs.valueIds.has(idNode.text);
}

function isExported(node: ts.Node): boolean {
  return hasMod(node, ts.SyntaxKind.ExportKeyword);
}

function hasAmbientAncestor(node: ts.Node, sf: ts.SourceFile): boolean {
  if (sf.isDeclarationFile) return true;
  for (let p: ts.Node | undefined = node; p; p = p.parent) {
    if (hasMod(p, ts.SyntaxKind.DeclareKeyword)) return true;
  }
  return false;
}

function collectLocalExportedNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) names.add((el.propertyName ?? el.name).text);
    } else if (ts.isExportAssignment(st)) {
      const rawUnw = unwrapExprAll(st.expression);
      const sw = isShallowWrapCall(rawUnw);
      const unw = sw ? unwrapExprAll(sw) : rawUnw;
      if (ts.isIdentifier(unw)) names.add(unw.text);
    } else if (ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const lhs = unwrapExprAll(st.expression.left);
      const rhs = unwrapExprAll(st.expression.right);
      if (isModuleExportsExpr(lhs)) {
        if (ts.isIdentifier(rhs)) names.add(rhs.text);
        else if (ts.isObjectLiteralExpression(rhs)) {
          for (const prop of rhs.properties) {
            if (ts.isShorthandPropertyAssignment(prop)) names.add(prop.name.text);
            else if (ts.isPropertyAssignment(prop) && ts.isIdentifier(unwrapExprAll(prop.initializer))) {
              names.add((unwrapExprAll(prop.initializer) as ts.Identifier).text);
            }
          }
        }
      } else if (ts.isPropertyAccessExpression(lhs) && isModuleExportsExpr(lhs.expression) && ts.isIdentifier(rhs)) {
        names.add(rhs.text);
      }
    }
  }
  return names;
}

interface RecordFnMeta {
  readonly name: string;
  readonly owner: string | null;
  readonly ownerPublic: boolean;
  readonly access: "public" | "private" | "internal";
  readonly kind: string;
  readonly topLevel: boolean;
  readonly declLine: number;
  readonly docNode: ts.Node;
  readonly isAmbient?: boolean;
  readonly isAccessor?: boolean;
  readonly firstParamFallbackType?: string;
}

function recordFn(
  acc: FileAccum,
  fnNode: ts.SignatureDeclaration & { readonly body?: ts.ConciseBody },
  meta: RecordFnMeta,
): void {
  const { name, owner, ownerPublic, access, kind, topLevel, declLine, docNode, isAmbient, isAccessor, firstParamFallbackType } = meta;
  const { sf } = acc;
  const okKey = `${owner ?? ""}\0${name}`;
  const ownDoc = jsdocSummary(docNode, sf);
  const ambient = Boolean(isAmbient) || hasAmbientAncestor(fnNode as ts.Node, sf);
  const isOverloadSig = !fnNode.body && !hasMod(fnNode as ts.Node, ts.SyntaxKind.AbstractKeyword) && !ambient;
  if (isOverloadSig) {
    if (ownDoc && !acc.overloadDocs.has(okKey)) acc.overloadDocs.set(okKey, ownDoc);
    return;
  }
  const doc = ownDoc || acc.overloadDocs.get(okKey) || "";
  const paramTypes: string[] = [];
  const untypedSlots: string[] = [];
  const paramStrs: string[] = [];
  fnNode.parameters.forEach((p, idx) => {
    const pn = collapseWs(p.name.getText(sf));
    const explicitType = p.type ? collapseWs(p.type.getText(sf)) : (idx === 0 && firstParamFallbackType ? firstParamFallbackType : "");
    const pty = explicitType || "unknown";
    paramTypes.push(pty);
    paramStrs.push(explicitType ? `${pn}: ${explicitType}` : pn);
    if (isAnyTypeNode(p.type)) untypedSlots.push(pn);
  });
  const retTy = fnNode.type ? collapseWs(fnNode.type.getText(sf)) : (access === "public" || topLevel ? (checkerReturnTypeSig(acc, fnNode) || "unknown") : "unknown");
  if (isAnyTypeNode(fnNode.type)) untypedSlots.push("return");
  const tp = typeParamsSig(fnNode.typeParameters, sf);
  const sig = `${tp}${formatSignatureCompact(paramStrs.join(", "), ` -> ${retTy}`, { maxLen: 260 })}`;
  const endLine = lineOf(sf, fnNode.getEnd());
  const loc = Math.max(1, endLine - declLine + 1);
  const metrics = fnNode.body ? scanBodyMetrics(fnNode.body, sf) : { bodyLoc: 1, bodyStmts: 0, maxNesting: 0, calls: [] };
  const shingles = fnNode.body && !isTestFilePath(acc.rel) && metrics.bodyStmts >= 3 ? astShingles(fnNode.body, sf) : [];
  const exactBodyHash = fnNode.body && !isTestFilePath(acc.rel) && loc >= 6 && metrics.bodyStmts >= 3 ? computeTsExactBodyHash(fnNode.body, sf) : undefined;
  const hasCustomDecorator = Boolean(ts.canHaveDecorators(docNode) && (ts.getDecorators(docNode)?.length ?? 0) > 0);
  acc.functions.push({
    name, owner, ownerPublic, topLevel, access, kind, sig, paramTypes, returnType: retTy,
    doc, line: declLine, endLine, loc, effectiveLoc: loc,
    bodyLoc: metrics.bodyLoc, bodyStmts: metrics.bodyStmts, paramCount: fnNode.parameters.length,
    maxNesting: metrics.maxNesting, gpuJit: false,
    ...(hasCustomDecorator ? { hasCustomDecorator: true } : {}),
    ...(isAccessor ? { isAccessor: true } : {}),
    untypedDictSlots: untypedSlots, tokenShingles: shingles,
    ...(exactBodyHash ? { exactBodyHash } : {}),
    calls: metrics.calls, effects: [],
  });
  if (access === "public") {
    acc.publicDecls.push({ kind, name: owner ? `${owner}.${name}` : name, sig: `${name}${sig}`, access: "public", enclosingNonPublic: Boolean(owner && !ownerPublic), line: declLine });
  }
}

function handleImportOrExport(acc: FileAccum, st: ts.ImportDeclaration | ts.ExportDeclaration, sl: number): void {
  const { sf } = acc;
  if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
    const spec = st.moduleSpecifier.text;
    const names: string[] = [], aliases: string[] = [];
    let asname = "";
    const ic = st.importClause;
    let typeOnly = Boolean(ic?.isTypeOnly);
    const valNodes: ts.Identifier[] = [];
    if (ic?.name) {
      names.push("default");
      aliases.push(ic.name.text);
      asname = ic.name.text;
      if (!typeOnly) valNodes.push(ic.name);
    }
    if (ic?.namedBindings) {
      if (ts.isNamespaceImport(ic.namedBindings)) {
        names.push("*");
        aliases.push(ic.namedBindings.name.text);
        asname = ic.namedBindings.name.text;
        if (!typeOnly) valNodes.push(ic.namedBindings.name);
      } else {
        const valEls = ic.namedBindings.elements.filter((e) => !e.isTypeOnly);
        for (const el of ic.namedBindings.elements) {
          const orig = (el.propertyName ?? el.name).text;
          names.push(orig);
          aliases.push(el.name.text);
          if (orig.startsWith("_") && orig !== "_" && !orig.startsWith("__")) {
            acc.privateImports.push({ line: sl, module: spec, name: orig });
          }
          if (!typeOnly && !el.isTypeOnly) valNodes.push(el.name);
        }
        if (!typeOnly && ic.namedBindings.elements.length > 0 && valEls.length === 0 && !ic.name) {
          acc.imports.push({ module: spec, topModule: spec.startsWith(".") ? "" : (spec.split("/")[0] ?? ""), asname, names, aliases, level: 0, typeOnly: true, line: sl });
          return;
        }
      }
    }
    if (!typeOnly && valNodes.length > 0 && valNodes.every((idNode) => isImportBindingSemanticallyTypeOnly(acc, idNode))) {
      typeOnly = true;
    }
    acc.imports.push({ module: spec, topModule: spec.startsWith(".") ? "" : (spec.split("/")[0] ?? ""), asname, names, aliases, level: 0, typeOnly, line: sl });
    return;
  }
  if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
    const existingPublic = new Set(acc.publicDecls.map((d) => d.name));
    for (const el of st.exportClause.elements) {
      if (!st.isTypeOnly && !el.isTypeOnly && (el.propertyName || !existingPublic.has(el.name.text))) {
        const ty = checkerTypeSig(acc, el.name);
        acc.publicDecls.push({ kind: "export", name: el.name.text, sig: ty ? `export ${el.name.text}: ${ty}` : `export ${el.name.text}`, access: "public", enclosingNonPublic: false, line: sl });
      }
    }
    return;
  }
  if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier)) {
    const spec = st.moduleSpecifier.text;
    const names: string[] = [], aliases: string[] = [];
    let asname = "";
    let typeOnly = Boolean(st.isTypeOnly);
    if (st.exportClause && ts.isNamedExports(st.exportClause)) {
      const els = st.exportClause.elements;
      if (!typeOnly && els.length > 0 && els.every((e) => e.isTypeOnly || isPureTypeSymbol(acc.checker, e.name))) typeOnly = true;
      for (const el of els) {
        const orig = (el.propertyName ?? el.name).text;
        names.push(orig);
        aliases.push(el.name.text);
        if (!st.isTypeOnly && !el.isTypeOnly) {
          acc.publicDecls.push({ kind: "reexport", name: el.name.text, sig: `export { ${orig} as ${el.name.text} } from "${spec}"`, access: "public", enclosingNonPublic: false, line: sl });
        }
      }
    } else if (st.exportClause && ts.isNamespaceExport(st.exportClause)) {
      const nsName = st.exportClause.name.text;
      asname = nsName;
      names.push("*");
      aliases.push(nsName);
      if (!st.isTypeOnly) {
        acc.publicDecls.push({ kind: "reexport", name: nsName, sig: collapseWs(st.getText(sf)), access: "public", enclosingNonPublic: false, line: sl });
      }
    } else {
      names.push("*");
      aliases.push("*");
      if (!st.isTypeOnly) {
        acc.publicDecls.push({ kind: "reexport", name: "*", sig: collapseWs(st.getText(sf)), access: "public", enclosingNonPublic: false, line: sl });
      }
    }
    acc.imports.push({ module: spec, topModule: spec.startsWith(".") ? "" : (spec.split("/")[0] ?? ""), asname, names, aliases, level: 0, typeOnly, line: sl });
  }
}

function handleClassLike(acc: FileAccum, cls: ts.ClassLikeDeclaration, exp: boolean, sl: number, fallbackName?: string, nsCtx?: NamespaceCtx): void {
  const { sf } = acc;
  const rawName = cls.name?.text ?? fallbackName ?? "default";
  const cname = nsCtx ? `${nsCtx.prefix}.${rawName}` : rawName;
  const isAmbient = Boolean(nsCtx?.isAmbient) || hasAmbientAncestor(cls, sf);
  const bases: string[] = [];
  for (const hc of cls.heritageClauses ?? []) for (const t of hc.types) bases.push(collapseWs(t.getText(sf)));
  const mnames: string[] = [];
  const props: StoredPropFact[] = [];
  let hasCleanup = false;
  const acquired: string[] = [];
  const clsClosers = collectCloserNames(cls);
  for (const mem of cls.members) {
    const ml = lineOf(sf, mem.getStart(sf));
    if (ts.isPropertyDeclaration(mem)) {
      const pname = propNameLiteralKey(mem.name, sf, acc.checker) ?? stripQuotes(mem.name.getText(sf));
      const fnInit = mem.initializer ? unwrapExprAll(mem.initializer) : null;
      if (fnInit && (ts.isArrowFunction(fnInit) || ts.isFunctionExpression(fnInit))) {
        if (!mnames.includes(pname)) mnames.push(pname);
        if (CLEANUP_METHOD_RE.test(pname.replace(/^_+/, ""))) hasCleanup = true;
        const priv = isMemberPrivate(mem, pname);
        recordFn(acc, fnInit, { name: pname, owner: cname, ownerPublic: exp, access: exp && !priv ? "public" : "private", kind: "method", topLevel: false, declLine: ml, docNode: mem, isAmbient });
        continue;
      }
      const isStatic = hasMod(mem, ts.SyntaxKind.StaticKeyword);
      const isRo = hasMod(mem, ts.SyntaxKind.ReadonlyKeyword);
      const isMut = !isRo || isMutableCtorExpr(mem.initializer);
      const pty = mem.type ? collapseWs(mem.type.getText(sf)) : "<inferred>";
      props.push({ name: pname, mut: isMut ? "var" : "let", type: pty, optional: Boolean(mem.questionToken), ownerType: cname, ownerLine: sl, static: isStatic, fileScope: false, inLocalType: false, untypedDictField: isAnyTypeNode(mem.type), line: ml });
      if (exp && !isMemberPrivate(mem, pname)) {
        acc.publicDecls.push({ kind: "property", name: `${cname}.${pname}`, sig: `${isStatic ? "static " : ""}${pname}: ${pty}`, access: "public", enclosingNonPublic: false, line: ml });
      }
    } else if (ts.isMethodDeclaration(mem) || ts.isGetAccessorDeclaration(mem) || ts.isSetAccessorDeclaration(mem)) {
      const mn = stripQuotes(mem.name.getText(sf));
      if (!mnames.includes(mn)) mnames.push(mn);
      if (CLEANUP_METHOD_RE.test(mn.replace(/^_+/, ""))) hasCleanup = true;
      const priv = isMemberPrivate(mem, mn);
      const isAccessor = ts.isGetAccessorDeclaration(mem) || ts.isSetAccessorDeclaration(mem);
      recordFn(acc, mem, { name: mn, owner: cname, ownerPublic: exp, access: exp && !priv ? "public" : "private", kind: "method", topLevel: false, declLine: ml, docNode: mem, isAmbient, ...(isAccessor ? { isAccessor: true } : {}) });
    } else if (ts.isConstructorDeclaration(mem)) {
      for (const p of mem.parameters) {
        if (ts.isParameterPropertyDeclaration(p, mem) && ts.isIdentifier(p.name)) {
          const isRo = hasMod(p, ts.SyntaxKind.ReadonlyKeyword);
          props.push({ name: p.name.text, mut: isRo ? "let" : "var", type: p.type ? collapseWs(p.type.getText(sf)) : "<inferred>", optional: Boolean(p.questionToken), ownerType: cname, ownerLine: sl, static: false, fileScope: false, inLocalType: false, untypedDictField: isAnyTypeNode(p.type), line: lineOf(sf, p.getStart(sf)) });
        }
      }
      if (mem.body) {
        for (const r of findAcquiredResourcesInCtor(mem.body, clsClosers, sf)) {
          if (!acquired.includes(r)) acquired.push(r);
        }
      }
    }
  }
  if (acquired.length > 0 && !hasCleanup) acc.missingCtxManagers.push({ line: sl, className: cname, resources: acquired });
  acc.typeStoredProps.push(...props);
  const instProps = props.filter((p) => !p.static);
  const isModel = instProps.length > 0 && mnames.length === 0;
  const isFrozen = isModel && instProps.every((p) => p.mut !== "var");
  acc.types.push({ name: cname, simpleName: rawName, kind: "class", access: exp ? "public" : "private", bases, isDataModel: isModel, isFrozenModel: isFrozen, local: false, topLevel: true, doc: jsdocSummary(cls, sf), line: sl, endLine: lineOf(sf, cls.getEnd()), methodNames: mnames });
  if (exp) {
    const hdr = bases.length > 0 ? `class ${cname}${typeParamsSig(cls.typeParameters, sf)} extends ${bases.join(", ")}` : `class ${cname}${typeParamsSig(cls.typeParameters, sf)}`;
    acc.publicDecls.push({ kind: "class", name: cname, sig: hdr, access: "public", enclosingNonPublic: Boolean(nsCtx && !nsCtx.exported), line: sl });
  }
}

function handleInterfaceDecl(acc: FileAccum, st: ts.InterfaceDeclaration, exp: boolean, sl: number, nsCtx?: NamespaceCtx): void {
  const { sf } = acc;
  const rawName = st.name.text;
  const iname = nsCtx ? `${nsCtx.prefix}.${rawName}` : rawName;
  const bases: string[] = [];
  for (const hc of st.heritageClauses ?? []) for (const t of hc.types) bases.push(collapseWs(t.getText(sf)));
  const mnames: string[] = [], props: StoredPropFact[] = [];
  for (const mem of st.members) {
    const ml = lineOf(sf, mem.getStart(sf));
    if (ts.isPropertySignature(mem)) {
      const pn = stripQuotes(mem.name.getText(sf));
      const pty = mem.type ? collapseWs(mem.type.getText(sf)) : "unknown";
      props.push({ name: pn, mut: hasMod(mem, ts.SyntaxKind.ReadonlyKeyword) ? "const" : "var", type: pty, optional: Boolean(mem.questionToken), ownerType: iname, ownerLine: sl, static: false, fileScope: false, inLocalType: false, untypedDictField: isAnyTypeNode(mem.type), line: ml });
      if (exp) acc.publicDecls.push({ kind: "property", name: `${iname}.${pn}`, sig: `${pn}: ${pty}`, access: "public", enclosingNonPublic: false, line: ml });
    } else if (ts.isMethodSignature(mem)) {
      const mn = stripQuotes(mem.name.getText(sf));
      mnames.push(mn);
      if (exp) {
        const rawSig = collapseWs(mem.getText(sf));
        acc.publicDecls.push({ kind: "method", name: `${iname}.${mn}`, sig: rawSig.length > 260 ? `${rawSig.slice(0, 257)}...` : rawSig, access: "public", enclosingNonPublic: false, line: ml });
      }
    }
  }
  acc.typeStoredProps.push(...props);
  const isModel = props.length > 0 && mnames.length === 0;
  acc.types.push({ name: iname, simpleName: rawName, kind: "interface", access: exp ? "public" : "private", bases, isDataModel: isModel, isFrozenModel: isModel && props.every((p) => p.mut !== "var"), local: false, topLevel: true, doc: jsdocSummary(st, sf), line: sl, endLine: lineOf(sf, st.getEnd()), methodNames: mnames });
  if (exp) acc.publicDecls.push({ kind: "interface", name: iname, sig: `interface ${iname}${typeParamsSig(st.typeParameters, sf)}${bases.length ? ` extends ${bases.join(", ")}` : ""}`, access: "public", enclosingNonPublic: Boolean(nsCtx && !nsCtx.exported), line: sl });
}

function handleTypeAliasDecl(acc: FileAccum, st: ts.TypeAliasDeclaration, exp: boolean, sl: number, nsCtx?: NamespaceCtx): void {
  const { sf } = acc;
  const rawName = st.name.text;
  const tname = nsCtx ? `${nsCtx.prefix}.${rawName}` : rawName;
  const rhs = collapseWs(st.type.getText(sf));
  const props: StoredPropFact[] = [];
  const mnames: string[] = [];
  const litNode = ts.isTypeLiteralNode(st.type)
    ? st.type
    : ts.isTypeReferenceNode(st.type) && ts.isIdentifier(st.type.typeName) && st.type.typeName.text === "Readonly" && st.type.typeArguments?.[0] && ts.isTypeLiteralNode(st.type.typeArguments[0])
      ? st.type.typeArguments[0]
      : null;
  const wrappedRo = litNode !== null && litNode !== st.type;
  if (litNode) {
    for (const mem of litNode.members) {
      if (ts.isPropertySignature(mem)) {
        const pn = stripQuotes(mem.name.getText(sf));
        props.push({ name: pn, mut: wrappedRo || hasMod(mem, ts.SyntaxKind.ReadonlyKeyword) ? "const" : "var", type: mem.type ? collapseWs(mem.type.getText(sf)) : "unknown", optional: Boolean(mem.questionToken), ownerType: tname, ownerLine: sl, static: false, fileScope: false, inLocalType: false, untypedDictField: isAnyTypeNode(mem.type), line: lineOf(sf, mem.getStart(sf)) });
      } else if (ts.isMethodSignature(mem)) {
        mnames.push(stripQuotes(mem.name.getText(sf)));
      }
    }
  }
  acc.typeStoredProps.push(...props);
  const isModel = props.length > 0 && mnames.length === 0;
  acc.types.push({ name: tname, simpleName: rawName, kind: "type", access: exp ? "public" : "private", bases: [], isDataModel: isModel, isFrozenModel: isModel && props.every((p) => p.mut !== "var"), local: false, topLevel: true, doc: jsdocSummary(st, sf), line: sl, endLine: lineOf(sf, st.getEnd()), methodNames: mnames });
  if (exp) {
    const rawSig = `type ${tname}${typeParamsSig(st.typeParameters, sf)} = ${rhs}`;
    acc.publicDecls.push({ kind: "type", name: tname, sig: rawSig.length > 300 ? `${rawSig.slice(0, 297)}...` : rawSig, access: "public", enclosingNonPublic: Boolean(nsCtx && !nsCtx.exported), line: sl });
  }
}

function extractReactFcPropsType(typeNode: ts.TypeNode | undefined, sf: ts.SourceFile): string | undefined {
  if (!typeNode || !ts.isTypeReferenceNode(typeNode) || !typeNode.typeArguments?.length) return undefined;
  const tn = typeNode.typeName;
  const rightName = ts.isIdentifier(tn) ? tn.text : ts.isQualifiedName(tn) ? tn.right.text : "";
  if (rightName === "FC" || rightName === "FunctionComponent" || rightName === "VFC" || rightName === "VoidFunctionComponent") {
    return collapseWs(typeNode.typeArguments[0]!.getText(sf));
  }
  return undefined;
}

function handleVarStmt(acc: FileAccum, st: ts.VariableStatement, stmtExp: boolean, nsCtx?: NamespaceCtx): void {
  const { sf } = acc;
  const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
  for (const d of st.declarationList.declarations) {
    if (!ts.isIdentifier(d.name)) continue;
    const rawName = d.name.text;
    const vname = nsCtx ? `${nsCtx.prefix}.${rawName}` : rawName;
    const declExp = nsCtx ? stmtExp : (stmtExp || acc.localExportedNames.has(rawName));
    const dline = lineOf(sf, d.getStart(sf));
    const init = d.initializer;
    if (init) {
      if (!nsCtx && isModuleExportsExpr(init)) acc.cjsExportAliases.add(rawName);
      const zodProps = extractZodFields(init, vname, dline, sf);
      if (zodProps && zodProps.length > 0) {
        acc.typeStoredProps.push(...zodProps);
        acc.types.push({ name: vname, simpleName: rawName, kind: "schema", access: declExp ? "public" : "private", bases: [], isDataModel: true, isFrozenModel: true, local: false, topLevel: true, doc: jsdocSummary(st, sf), line: dline, endLine: lineOf(sf, d.getEnd()), methodNames: [] });
        if (declExp) acc.publicDecls.push({ kind: "const", name: vname, sig: `const ${vname}: ${d.type ? collapseWs(d.type.getText(sf)) : (checkerTypeSig(acc, d.name) || "ZodObject")}`, access: "public", enclosingNonPublic: Boolean(nsCtx && !nsCtx.exported), line: dline });
        continue;
      }
      const rawUnw = unwrapExprAll(init);
      const sw = isShallowWrapCall(rawUnw);
      const unw = sw ? unwrapExprAll(sw) : rawUnw;
      const fnNode = ts.isArrowFunction(unw) || ts.isFunctionExpression(unw) ? unw : (declExp ? unwrapFnWrapperCall(rawUnw) : null);
      if (fnNode) {
        const fcProps = extractReactFcPropsType(d.type, sf);
        recordFn(acc, fnNode, { name: rawName, owner: nsCtx ? nsCtx.prefix : null, ownerPublic: Boolean(nsCtx?.exported), access: declExp ? "public" : "private", kind: "function", topLevel: true, declLine: dline, docNode: st, isAmbient: nsCtx?.isAmbient, ...(fcProps ? { firstParamFallbackType: fcProps } : {}) });
        continue;
      }
      if (ts.isClassExpression(unw)) { handleClassLike(acc, unw, declExp, dline, rawName, nsCtx); continue; }
      if (!nsCtx && isConst && UPPER_ANY_CONST_RE.test(rawName) && (isRegexConstExpr(init) || (REGEX_NAME_SUFFIX_RE.test(rawName) && (ts.isStringLiteral(rawUnw) || ts.isNoSubstitutionTemplateLiteral(rawUnw))))) {
        const rawRx = collapseWs(init.getText(sf));
        acc.regexConstants.push({ name: vname, value: rawRx, valueHash: rawRx, line: dline });
      }
      if (isConst && UPPER_CONST_RE.test(rawName) && isLiteralConstExpr(init)) {
        const rawVal = collapseWs(init.getText(sf));
        if (declExp) acc.publicConstants.push({ name: vname, value: rawVal, valueHash: rawVal, line: dline });
        if ((ts.isStringLiteral(rawUnw) || ts.isNoSubstitutionTemplateLiteral(rawUnw)) && rawUnw.text.length >= 16) {
          acc.highEntropyConstants.push({ name: vname, value: rawUnw.text, valueKey: `str:${rawUnw.text}`, line: dline });
        }
      }
    }
    const isMut = !isConst || acc.mutatedNames.has(rawName) || (isMutableCtorExpr(init) && !(isConst && UPPER_CONST_RE.test(rawName) && init && ts.isNewExpression(unwrapExprAll(init)) && ((unwrapExprAll(init) as ts.NewExpression).arguments?.length ?? 0) > 0));
    if (isMut) {
      acc.typeStoredProps.push({ name: vname, mut: "var", type: d.type ? collapseWs(d.type.getText(sf)) : "<inferred>", optional: false, ownerType: null, ownerLine: null, static: false, fileScope: true, inLocalType: false, untypedDictField: isAnyTypeNode(d.type), line: dline });
    }
    if (declExp) {
      const ty = d.type ? collapseWs(d.type.getText(sf)) : checkerTypeSig(acc, d.name);
      acc.publicDecls.push({ kind: isConst ? "const" : "var", name: vname, sig: ty ? `${isConst ? "const" : "let"} ${vname}: ${ty}` : `${isConst ? "const" : "let"} ${vname}`, access: "public", enclosingNonPublic: Boolean(nsCtx && !nsCtx.exported), line: dline });
    }
  }
}

function handleTopStmt(acc: FileAccum, st: ts.Statement, nsCtx?: NamespaceCtx): void {
  const { sf } = acc;
  const sl = lineOf(sf, st.getStart(sf));
  const rawExp = isExported(st);
  const effectiveExp = (name?: string): boolean => {
    if (nsCtx) return nsCtx.exported && rawExp;
    return rawExp || Boolean(name && acc.localExportedNames.has(name));
  };
  if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) { handleImportOrExport(acc, st, sl); return; }
  if (ts.isModuleDeclaration(st)) {
    const parts: string[] = [stripQuotes(st.name.getText(sf))];
    let body: ts.ModuleBody | undefined = st.body;
    while (body && ts.isModuleDeclaration(body)) {
      parts.push(stripQuotes(body.name.getText(sf)));
      body = body.body;
    }
    const localNs = parts.join(".");
    const fullNs = nsCtx ? `${nsCtx.prefix}.${localNs}` : localNs;
    const nsExp = effectiveExp(ts.isIdentifier(st.name) ? st.name.text : undefined);
    const nsAmbient = Boolean(nsCtx?.isAmbient) || hasMod(st, ts.SyntaxKind.DeclareKeyword);
    acc.types.push({ name: fullNs, simpleName: parts[parts.length - 1] ?? localNs, kind: "namespace", access: nsExp ? "public" : "private", bases: [], isDataModel: false, isFrozenModel: false, local: false, topLevel: true, doc: jsdocSummary(st, sf), line: sl, endLine: lineOf(sf, st.getEnd()), methodNames: [] });
    if (nsExp) acc.publicDecls.push({ kind: "namespace", name: fullNs, sig: `namespace ${fullNs}`, access: "public", enclosingNonPublic: Boolean(nsCtx && !nsCtx.exported), line: sl });
    if (body && ts.isModuleBlock(body)) {
      const innerCtx: NamespaceCtx = { prefix: fullNs, exported: nsExp, isAmbient: nsAmbient };
      for (const inner of body.statements) handleTopStmt(acc, inner, innerCtx);
    }
    return;
  }
  if (ts.isInterfaceDeclaration(st)) { handleInterfaceDecl(acc, st, effectiveExp(st.name.text), sl, nsCtx); return; }
  if (ts.isTypeAliasDeclaration(st)) { handleTypeAliasDecl(acc, st, effectiveExp(st.name.text), sl, nsCtx); return; }
  if (ts.isEnumDeclaration(st)) {
    const rawName = st.name.text;
    const ename = nsCtx ? `${nsCtx.prefix}.${rawName}` : rawName;
    const exp = effectiveExp(rawName);
    acc.types.push({ name: ename, simpleName: rawName, kind: "enum", access: exp ? "public" : "private", bases: [], isDataModel: true, isFrozenModel: true, local: false, topLevel: true, doc: jsdocSummary(st, sf), line: sl, endLine: lineOf(sf, st.getEnd()), methodNames: [] });
    if (exp) acc.publicDecls.push({ kind: "enum", name: ename, sig: `enum ${ename}`, access: "public", enclosingNonPublic: Boolean(nsCtx && !nsCtx.exported), line: sl });
    return;
  }
  if (ts.isClassDeclaration(st)) { handleClassLike(acc, st, effectiveExp(st.name?.text), sl, undefined, nsCtx); return; }
  if (ts.isFunctionDeclaration(st) && (st.name || rawExp)) {
    const fnName = st.name ? st.name.text : "default";
    const exp = effectiveExp(st.name?.text);
    recordFn(acc, st, { name: fnName, owner: nsCtx ? nsCtx.prefix : null, ownerPublic: Boolean(nsCtx?.exported), access: exp ? "public" : "private", kind: "function", topLevel: true, declLine: sl, docNode: st, isAmbient: nsCtx?.isAmbient });
    return;
  }
  if (ts.isVariableStatement(st)) { handleVarStmt(acc, st, nsCtx ? (nsCtx.exported && rawExp) : rawExp, nsCtx); return; }
  if (!nsCtx && ts.isExpressionStatement(st)) {
    handleCommonJsExportStmt(acc, {
      recordPublicFn: (fnNode, name, line, docNode) => recordFn(acc, fnNode, { name, owner: null, ownerPublic: false, access: "public", kind: "function", topLevel: true, declLine: line, docNode }),
      recordPublicClass: (cls, line, name) => handleClassLike(acc, cls, true, line, name),
    }, st, sl);
    return;
  }
  if (ts.isExportAssignment(st)) {
    const rawUnw = unwrapExprAll(st.expression);
    const sw = isShallowWrapCall(rawUnw);
    const unw = sw ? unwrapExprAll(sw) : rawUnw;
    const fnNode = ts.isArrowFunction(unw) || ts.isFunctionExpression(unw) ? unw : unwrapFnWrapperCall(rawUnw);
    if (fnNode) {
      recordFn(acc, fnNode, { name: "default", owner: null, ownerPublic: false, access: "public", kind: "function", topLevel: true, declLine: sl, docNode: st });
    } else if (ts.isClassExpression(unw)) {
      handleClassLike(acc, unw, true, sl, "default");
    } else {
      if (isMutableCtorExpr(st.expression)) {
        acc.typeStoredProps.push({ name: "default", mut: "var", type: "<inferred>", optional: false, ownerType: null, ownerLine: null, static: false, fileScope: true, inLocalType: false, untypedDictField: false, line: sl });
      }
      if (ts.isIdentifier(unw) && !st.isExportEquals) {
        const ty = checkerTypeSig(acc, unw);
        acc.publicDecls.push({ kind: "export", name: "default", sig: ty ? `export default ${unw.text}: ${ty}` : `export default ${unw.text}`, access: "public", enclosingNonPublic: false, line: sl });
      }
    }
  }
}

export function extractTsFileFacts(
  sf: ts.SourceFile,
  relPath: string,
  checker?: ts.TypeChecker,
  opts: { readonly keepStripped?: boolean } = {},
): FileInfo {
  const src = sf.text;
  const loc = countSourceLines(src);
  const parseError = getTsParseError(sf);
  const { capabilities, coupled, swallowSpans, ignoreAnys } = extractCommentFacts(sf);
  const stripped = opts.keepStripped ? stripTsCommentsAndStrings(src, relPath) : undefined;
  const base = emptyFileInfo(relPath, loc, stripped ?? "", "typescript");
  if (parseError) {
    return { ...base, parseError, capabilities, coupled, ...(opts.keepStripped ? { stripped } : {}) };
  }
  const acc: FileAccum = {
    rel: relPath, sf, checker, swallowSpans, localExportedNames: collectLocalExportedNames(sf),
    imports: [], inlineImports: [], privateImports: [], types: [], typeStoredProps: [],
    publicDecls: [], functions: [], silentExcepts: [], publicConstants: [], regexConstants: [], highEntropyConstants: [],
    hardcodedUserPaths: [], untypedAnyUsages: [...ignoreAnys], unclosedResources: [], missingCtxManagers: [],
    mutatedNames: new Set(), overloadDocs: new Map(), cjsExportAliases: new Set(),
  };
  scanMutationsAndHygiene(acc);
  for (const st of sf.statements) handleTopStmt(acc, st);
  const { moduleDefinedNames, hasDynamicExports } = collectTsModuleExports(sf);
  const tsCalls = isTestFilePath(relPath) ? null : collectTsCallsAndRefs(sf, acc.imports);
  return {
    ...base,
    capabilities, coupled,
    imports: acc.imports, inlineImports: acc.inlineImports, privateImports: acc.privateImports,
    types: acc.types, typeStoredProps: acc.typeStoredProps, publicDecls: acc.publicDecls,
    functions: acc.functions, silentExcepts: acc.silentExcepts, publicConstants: acc.publicConstants,
    highEntropyConstants: acc.highEntropyConstants, hardcodedUserPaths: acc.hardcodedUserPaths,
    untypedAnyUsages: acc.untypedAnyUsages, unclosedResources: acc.unclosedResources,
    missingCtxManagers: acc.missingCtxManagers,
    moduleDefinedNames,
    ...(hasDynamicExports ? { hasDynamicExports: true } : {}),
    ...(acc.regexConstants.length > 0 ? { regexConstants: acc.regexConstants } : {}),
    ...(tsCalls
      ? {
          fnSigs: tsCalls.fnSigs,
          callSites: tsCalls.callSites,
          ...(tsCalls.localFnRefs.length > 0 ? { localFnRefs: tsCalls.localFnRefs } : {}),
          ...(tsCalls.mainLocalFnRefs.length > 0 ? { mainLocalFnRefs: tsCalls.mainLocalFnRefs } : {}),
          ...(tsCalls.nonCallFnRefs.length > 0 ? { nonCallFnRefs: tsCalls.nonCallFnRefs } : {}),
          ...(tsCalls.mainNonCallFnRefs.length > 0 ? { mainNonCallFnRefs: tsCalls.mainNonCallFnRefs } : {}),
          ...(tsCalls.memberRefs.length > 0 ? { memberRefs: tsCalls.memberRefs } : {}),
          ...(tsCalls.mainMemberRefs.length > 0 ? { mainMemberRefs: tsCalls.mainMemberRefs } : {}),
          ...(Object.keys(tsCalls.fnLocalRefs).length > 0 ? { fnLocalRefs: tsCalls.fnLocalRefs } : {}),
          ...(Object.keys(tsCalls.fnNonCallRefs).length > 0 ? { fnNonCallRefs: tsCalls.fnNonCallRefs } : {}),
          ...(Object.keys(tsCalls.fnMemberRefs).length > 0 ? { fnMemberRefs: tsCalls.fnMemberRefs } : {}),
          ...(Object.keys(tsCalls.fnSubscriptKeys).length > 0 ? { fnSubscriptKeys: tsCalls.fnSubscriptKeys } : {}),
          ...(Object.keys(tsCalls.fnTypeRefs).length > 0 ? { fnTypeRefs: tsCalls.fnTypeRefs } : {}),
          ...(tsCalls.serializerScopes.length > 0 ? { serializerScopes: tsCalls.serializerScopes } : {}),
          ...(tsCalls.defaultExportFn ? { defaultExportFn: tsCalls.defaultExportFn } : {}),
          ...(tsCalls.localExportAliases ? { localExportAliases: tsCalls.localExportAliases } : {}),
        }
      : {}),
    ...(opts.keepStripped ? { stripped } : {}),
  };
}
