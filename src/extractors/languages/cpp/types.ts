/** Structured payload types emitted by `clang-bridge.py` for C++20, Objective-C++, and Metal files. */

import type { EffectTag, FileInfo, StateNode } from "../../../core/ir.ts";
import type { RawStateRef } from "../../protocol.ts";
import type { CppDialect } from "./dialect.ts";

interface ClangRawInclude {
  readonly raw: string;
  readonly angled: boolean;
  readonly isObjcImport: boolean;
  readonly line: number;
  readonly resolvedAbs?: string;
}

interface ClangRawModuleImport {
  readonly name: string;
  readonly isPartition: boolean;
  readonly line: number;
}

export interface ClangRawCall {
  readonly fromFn: string;
  readonly fromOwner?: string | null;
  readonly callKind: "free" | "member" | "scoped" | "objc";
  readonly callee: string;
  readonly leaf: string;
  readonly receiver: string;
  readonly receiverType?: string;
  readonly targetUsr?: string;
  readonly targetFile?: string;
  readonly targetOwner?: string | null;
  readonly targetName?: string;
  readonly inSystemHeader?: boolean;
  readonly argCount: number;
  readonly line: number;
  readonly inLoop: boolean;
  readonly isAsync: boolean;
  readonly effects: readonly EffectTag[];
  readonly stringArgs?: readonly string[];
  readonly argParamMap?: readonly [number, number][];
  readonly falsePosIndices?: readonly number[];
  readonly isRef?: boolean;
}

interface ClangRawShaderRef {
  readonly fromFn: string;
  readonly shaderFn: string;
  readonly line: number;
  readonly inLoop: boolean;
}

interface ClangDirectShaderLoader {
  readonly fn: string;
  readonly paramIdx: number;
}

interface ClangDynamicShaderCall {
  readonly fromFn: string;
  readonly line: number;
  readonly inLoop: boolean;
}

interface ClangDefinedShader {
  readonly name: string;
  readonly stage: string;
  readonly line: number;
}

interface ClangFileStringLiteral {
  readonly value: string;
  readonly line: number;
}

export interface ClangStateNode extends StateNode {
  readonly usr?: string;
  readonly internal?: boolean;
}

export interface ClangParsedFile {
  readonly info: FileInfo;
  readonly dialect: CppDialect;
  readonly includes: readonly ClangRawInclude[];
  readonly moduleExports: readonly string[];
  readonly moduleImports: readonly ClangRawModuleImport[];
  readonly rawCalls: readonly ClangRawCall[];
  readonly shaderRefs: readonly ClangRawShaderRef[];
  readonly directShaderLoaders: readonly ClangDirectShaderLoader[];
  readonly dynamicShaderCalls: readonly ClangDynamicShaderCall[];
  readonly fileStringLiterals: readonly ClangFileStringLiteral[];
  readonly definedShaders: readonly ClangDefinedShader[];
  readonly stateRefs: readonly RawStateRef[];
  readonly stateMeta: readonly { readonly usr: string; readonly internal: boolean }[];
  readonly includedHeaders: readonly string[];
  readonly externStates: readonly string[];
  readonly declaredSymbols: readonly string[];
  readonly definedSymbols: readonly string[];
  readonly fnQualNames: Readonly<Record<string, string>>;
  readonly fnUsrs: Readonly<Record<string, string>>;
}
