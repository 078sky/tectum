/** Compilation-database (`compile_commands.json`) and CMake include-directory discovery + include path resolution. */

import fs from "node:fs";
import path from "node:path";

import { isPlainObject, realpathClosest, safeRepoBase } from "../../../core/contract.ts";
import { isTestFilePath } from "../../../core/glob.ts";
import { cmpStr } from "../../../core/graph.ts";
import type { PrivateImportFact } from "../../../core/ir.ts";

export interface CompileDbContext {
  readonly includeDirsAbs: readonly string[];
  readonly includeDirsRel: readonly string[];
  readonly commonDefines: readonly string[];
  readonly compileArgsByFile: Readonly<Record<string, readonly string[]>>;
  readonly configFiles: readonly string[];
}

function tokenizeShellFlags(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < cmd.length) { cur += cmd[++i]!; continue; }
      if (ch === quote) quote = "";
      else cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) { cur += cmd[++i]!; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) { if (cur) { out.push(cur); cur = ""; } continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function cleanClangFlags(rawArgs: readonly string[], entryFile: string, entryDir: string): string[] {
  const out: string[] = [];
  let skipNext = false;
  for (let i = 1; i < rawArgs.length; i++) {
    const tok = rawArgs[i]!;
    if (skipNext) { skipNext = false; continue; }
    if (tok === "-o" || tok === "-MF" || tok === "-MT" || tok === "-MQ" || tok === "-MJ" || tok === "-index-store-path") { skipNext = true; continue; }
    if (tok === "-c" || tok === "-MD" || tok === "-MMD" || tok === "-MP" || tok === entryFile) continue;
    if (tok.startsWith("-fsanitize") || tok.startsWith("-O") || tok.startsWith("-g")) continue;
    if ((tok === "-I" || tok === "-isystem" || tok === "-iquote" || tok === "-F") && rawArgs[i + 1]) {
      const rawDir = rawArgs[++i]!;
      out.push(tok, path.isAbsolute(rawDir) ? rawDir : path.resolve(entryDir, rawDir));
      continue;
    }
    if (tok.startsWith("-I") && tok.length > 2) {
      const rawDir = tok.slice(2);
      out.push("-I", path.isAbsolute(rawDir) ? rawDir : path.resolve(entryDir, rawDir));
      continue;
    }
    out.push(tok);
  }
  return out;
}

const COMPILE_DB_DIR_RE = /^(?:build|out|cmake-build)(?:[-_].+)?$/i;
const CMAKE_INC_BLOCK_RE = /(?:target_)?include_directories\s*\(([^)]*)\)/gi;
const CMAKE_SKIP_KW = new Set(["PUBLIC", "PRIVATE", "INTERFACE", "SYSTEM", "BEFORE", "AFTER"]);

export function collectCompileDbContext(repoRoot: string, scanRoots: readonly string[]): CompileDbContext {
  const repoReal = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const dirsRel = new Set<string>(["", "include", "src", "Sources", "shaders", "metal"]);
  const dirsAbs = new Set<string>([repoReal]);
  const compileArgsByFile: Record<string, string[]> = {};
  const defineVals = new Map<string, Set<string>>();
  const configFiles: string[] = [];

  const addDir = (baseDir: string, rawDir: string): void => {
    const cleaned = rawDir.trim().replace(/^["']|["']$/g, "");
    if (!cleaned) return;
    const abs = path.isAbsolute(cleaned) ? cleaned : path.resolve(baseDir, cleaned);
    try {
      const real = realpathClosest(abs);
      const rel = path.relative(repoReal, real).replaceAll("\\", "/");
      if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return;
      dirsRel.add(rel === "." ? "" : rel.replace(/\/+$/, ""));
      if (fs.existsSync(real)) dirsAbs.add(real);
    } catch {
      // allow-swallow unreadable include directory skipped safely
    }
  };

  for (const r of scanRoots) {
    const norm = r.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (!norm || norm === ".") continue;
    addDir(repoReal, norm);
    addDir(repoReal, `${norm}/include`);
    const parent = path.posix.dirname(norm);
    if (parent && parent !== ".") { addDir(repoReal, parent); addDir(repoReal, `${parent}/include`); }
  }

  const ccCands = new Set<string>([
    "compile_commands.json", "build/compile_commands.json", "out/compile_commands.json",
    "cmake-build-debug/compile_commands.json", "cmake-build-release/compile_commands.json",
  ]);
  try {
    for (const ent of fs.readdirSync(repoRoot, { withFileTypes: true })) {
      if (ent.isDirectory() && COMPILE_DB_DIR_RE.test(ent.name)) ccCands.add(`${ent.name}/compile_commands.json`);
    }
  } catch {
    // allow-swallow unreadable repo root falls back to standard compile_commands locations
  }

  for (const rel of [...ccCands].sort(cmpStr)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    configFiles.push(abs);
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(abs, "utf-8"));
      if (!Array.isArray(parsed)) continue;
      for (const entry of parsed) {
        if (!isPlainObject(entry)) continue;
        const dir = typeof entry.directory === "string" ? entry.directory : repoReal;
        const rawArgs = Array.isArray(entry.arguments)
          ? entry.arguments.filter((x): x is string => typeof x === "string")
          : typeof entry.command === "string" ? tokenizeShellFlags(entry.command) : [];
        const entryFile = typeof entry.file === "string" ? entry.file : "";
        if (entryFile && rawArgs.length > 1) {
          const absF = path.isAbsolute(entryFile) ? entryFile : path.resolve(dir, entryFile);
          compileArgsByFile[absF] = cleanClangFlags(rawArgs, entryFile, dir);
        }
        for (let i = 0; i < rawArgs.length; i++) {
          const a = rawArgs[i]!;
          if ((a === "-I" || a === "-isystem" || a === "-iquote" || a === "-F") && rawArgs[i + 1]) addDir(dir, rawArgs[++i]!);
          else if (a.startsWith("-I") && a.length > 2) addDir(dir, a.slice(2));
          else if (a.startsWith("-isystem") && a.length > 8) addDir(dir, a.slice(8));
          else if (a === "-D" && rawArgs[i + 1]) {
            const def = rawArgs[++i]!;
            const dk = def.split("=")[0] ?? def;
            (defineVals.get(dk) ?? defineVals.set(dk, new Set()).get(dk)!).add(`-D${def}`);
          } else if (a.startsWith("-D") && a.length > 2) {
            const dk = a.slice(2).split("=")[0] ?? a.slice(2);
            (defineVals.get(dk) ?? defineVals.set(dk, new Set()).get(dk)!).add(a);
          }
        }
      }
    } catch {
      // allow-swallow malformed compile_commands.json falls back cleanly
    }
  }

  const cmakeDirs = new Set<string>([repoRoot]);
  for (const r of scanRoots) {
    const abs = safeRepoBase(repoRoot, r);
    if (abs) { cmakeDirs.add(abs); cmakeDirs.add(path.dirname(abs)); }
  }
  for (const dir of cmakeDirs) {
    const cmakePath = path.join(dir, "CMakeLists.txt");
    if (!fs.existsSync(cmakePath)) continue;
    configFiles.push(cmakePath);
    try {
      const txt = fs.readFileSync(cmakePath, "utf-8").replace(/#[^\n]*/g, "");
      for (const m of txt.matchAll(CMAKE_INC_BLOCK_RE)) {
        const toks = (m[1] ?? "").split(/\s+/).filter(Boolean);
        const startIdx = m[0].toLowerCase().startsWith("target_") ? 1 : 0;
        for (let i = startIdx; i < toks.length; i++) {
          const raw = toks[i]!.replace(/^["']|["']$/g, "");
          if (!raw || CMAKE_SKIP_KW.has(raw.toUpperCase()) || raw.startsWith("$<")) continue;
          const expanded = raw
            .replace(/\$\{(?:CMAKE_CURRENT_SOURCE_DIR|CMAKE_CURRENT_LIST_DIR)\}/g, dir)
            .replace(/\$\{(?:CMAKE_SOURCE_DIR|PROJECT_SOURCE_DIR)\}/g, repoRoot);
          if (!expanded.includes("${")) addDir(dir, expanded);
        }
      }
    } catch {
      // allow-swallow unreadable CMakeLists.txt skipped safely
    }
  }

  for (const rel of dirsRel) {
    const cand = rel ? path.join(repoReal, rel) : repoReal;
    if (fs.existsSync(cand)) dirsAbs.add(cand);
  }
  const commonDefines: string[] = [];
  for (const vals of defineVals.values()) {
    if (vals.size === 1) commonDefines.push([...vals][0]!);
  }
  return {
    includeDirsAbs: [...dirsAbs].sort(cmpStr),
    includeDirsRel: [...dirsRel].sort(cmpStr),
    commonDefines: commonDefines.sort(cmpStr),
    compileArgsByFile,
    configFiles: [...new Set(configFiles)].sort(cmpStr),
  };
}

export function closestByDirPrefix(srcRel: string, cands: readonly string[]): string {
  if (cands.length === 1) return cands[0]!;
  const srcParts = path.posix.dirname(srcRel).split("/");
  let best = cands[0]!;
  let bestScore = -1;
  for (const c of cands) {
    const cp = path.posix.dirname(c).split("/");
    let k = 0;
    while (k < srcParts.length && k < cp.length && srcParts[k] === cp[k]) k += 1;
    if (k > bestScore) { bestScore = k; best = c; }
  }
  return best;
}

export function resolveIncludeTarget(
  repoReal: string,
  srcRel: string,
  rawInc: string,
  angled: boolean,
  resolvedAbs: string | undefined,
  relSet: ReadonlySet<string>,
  includeDirsRel: readonly string[],
  byBasename: ReadonlyMap<string, readonly string[]>,
): string | null {
  if (resolvedAbs) {
    try {
      const rel = path.relative(repoReal, realpathClosest(resolvedAbs)).replaceAll("\\", "/");
      if (relSet.has(rel)) return rel;
    } catch {
      // allow-swallow fallback to include dir resolution
    }
  }
  const normInc = rawInc.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normInc) return null;
  if (!angled) {
    const relCand = path.posix.normalize(path.posix.join(path.posix.dirname(srcRel), normInc));
    if (relSet.has(relCand)) return relCand;
  }
  for (const dir of includeDirsRel) {
    const cand = dir ? path.posix.normalize(`${dir}/${normInc}`) : path.posix.normalize(normInc);
    if (relSet.has(cand)) return cand;
  }
  if (angled) {
    const relCand = path.posix.normalize(path.posix.join(path.posix.dirname(srcRel), normInc));
    if (relSet.has(relCand)) return relCand;
  }
  if (normInc.includes(".") || normInc.includes("/")) {
    const hits = (byBasename.get(path.posix.basename(normInc)) ?? []).filter((f) => f === normInc || f.endsWith(`/${normInc}`));
    if (hits.length > 0) return closestByDirPrefix(srcRel, hits);
  }
  return null;
}

export function detectPrivateHeaderImport(srcRel: string, dstRel: string, line: number): PrivateImportFact | null {
  if (isTestFilePath(srcRel)) return null;
  const normDst = dstRel.replaceAll("\\", "/");
  const base = path.posix.basename(normDst);
  const segs = normDst.split("/");
  const privIdx = segs.findIndex((s) => s === "detail" || s === "internal" || s === "_internal");
  if (privIdx > 0 && !srcRel.startsWith(`${segs.slice(0, privIdx).join("/")}/`)) return { line, module: dstRel, name: base };
  if (privIdx === 0 && !srcRel.startsWith(`${segs[0]!}/`)) return { line, module: dstRel, name: base };
  if (/(?:_internal|_private)\.[^.]+$/i.test(base) && path.posix.dirname(srcRel) !== path.posix.dirname(normDst)) {
    return { line, module: dstRel, name: base };
  }
  return null;
}
