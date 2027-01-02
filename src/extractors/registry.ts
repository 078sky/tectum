// @capability: extractors.registry
/** Registry of built-in language extractors and contract-driven extractor selection. */

import { CANON_LANG_ALIASES } from "../core/contract.ts";
import type { JsonObject } from "../core/ir.ts";
import { createCppExtractor } from "./languages/cpp/index.ts";
import { createPythonExtractor } from "./languages/python/index.ts";
import { createTypeScriptExtractor } from "./languages/typescript/index.ts";
import type { LanguageExtractor } from "./protocol.ts";

export function builtinExtractors(): LanguageExtractor[] {
  return [createTypeScriptExtractor(), createPythonExtractor(), createCppExtractor()];
}

export function extractorByExtension(extractors: readonly LanguageExtractor[] = builtinExtractors()): Map<string, LanguageExtractor> {
  const out = new Map<string, LanguageExtractor>();
  for (const ex of extractors) {
    for (const ext of ex.extensions) out.set(ext, ex);
  }
  return out;
}

export function extractorsForContract(
  contract: JsonObject,
  extractors: readonly LanguageExtractor[] = builtinExtractors(),
): LanguageExtractor[] {
  const rawLangs = contract.languages;
  if (Array.isArray(rawLangs)) {
    const wanted = new Set(
      rawLangs
        .filter((x): x is string => typeof x === "string")
        .map((x) => {
          const low = x.trim().toLowerCase();
          return Object.hasOwn(CANON_LANG_ALIASES, low) ? (CANON_LANG_ALIASES[low] ?? low) : low;
        }),
    );
    if (wanted.size > 0) return extractors.filter((ex) => wanted.has(ex.name));
  }
  const rawExts = contract.scan_extensions;
  if (Array.isArray(rawExts)) {
    const exts = new Set(rawExts.filter((x): x is string => typeof x === "string"));
    const hits = extractors.filter((ex) => ex.extensions.some((e) => exts.has(e)));
    if (hits.length > 0) return hits;
  }
  return [...extractors];
}
