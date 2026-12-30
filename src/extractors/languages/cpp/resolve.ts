/** Cross-file resolver for C++20, Objective-C++, and Metal: compile_commands/CMake includes, modules, shader links, calls, and states. */

import fs from "node:fs";
import path from "node:path";

import { classifyLayer, isPlainObject, realpathClosest, safeRepoBase } from "../../../core/contract.ts";
import { isTestFilePath, matchGlob } from "../../../core/glob.ts";
import { cmpStr } from "../../../core/graph.ts";
import type {
  CallEdge,
  DependencyEdge,
  DoorNode,
  FileInfo,
  JsonObject,
  PrivateImportFact,
  StateAccess,
  StateNode,
} from "../../../core/ir.ts";
import type { BatchExtractionResult } from "../../protocol.ts";
import { isHeaderExt, isImplExt } from "./dialect.ts";
import type { CppParsedFile } from "./parser-types.ts";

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
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

function addSafeRepoDir(repoReal: string, baseDir: string, rawDir: string, out: Set<string>): void {
  const cleaned = rawDir.trim().replace(/^["']|["']$/g, "");
  if (!cleaned) return;
  const abs = path.isAbsolute(cleaned) ? cleaned : path.resolve(baseDir, cleaned);
  try {
    const real = realpathClosest(abs);
    const rel = path.relative(repoReal, real).replaceAll("\\", "/");
    if (rel === ".." || rel.startsWith("../") || path.isAbsolute(rel)) return;
    out.add(rel === "." ? "" : rel.replace(/\/+$/, ""));
  } catch {
    // allow-swallow unreadable or cyclic include directory skipped safely
  }
}

const COMPILE_DB_DIR_RE = /^(?:build|out|cmake-build)(?:[-_].+)?$/i;

function parseCompileCommandsDirs(repoRoot: string, repoReal: string, out: Set<string>): void {
  const cands = new Set<string>([
    "compile_commands.json",
    "build/compile_commands.json",
    "out/compile_commands.json",
    "cmake-build-debug/compile_commands.json",
    "cmake-build-release/compile_commands.json",
  ]);
  try {
    for (const ent of fs.readdirSync(repoRoot, { withFileTypes: true })) {
      if (ent.isDirectory() && COMPILE_DB_DIR_RE.test(ent.name)) {
        cands.add(`${ent.name}/compile_commands.json`);
      }
    }
  } catch {
    // allow-swallow unreadable repo root falls back to standard compile_commands locations
  }
  for (const rel of [...cands].sort(cmpStr)) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(abs, "utf-8"));
      if (!Array.isArray(parsed)) continue;
      for (const entry of parsed) {
        if (!isPlainObject(entry)) continue;
        const dir = typeof entry.directory === "string" ? entry.directory : repoRoot;
        const args = Array.isArray(entry.arguments)
          ? entry.arguments.filter((x): x is string => typeof x === "string")
          : typeof entry.command === "string"
            ? tokenizeShellFlags(entry.command)
            : [];
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!;
          if (a === "-I" || a === "-isystem" || a === "-iquote" || a === "-F") {
            if (args[i + 1]) addSafeRepoDir(repoReal, dir, args[++i]!, out);
          } else if (a.startsWith("-I") && a.length > 2) {
            addSafeRepoDir(repoReal, dir, a.slice(2), out);
          } else if (a.startsWith("-F") && a.length > 2) {
            addSafeRepoDir(repoReal, dir, a.slice(2), out);
          } else if (a.startsWith("-isystem") && a.length > 8) {
            addSafeRepoDir(repoReal, dir, a.slice(8), out);
          }
        }
      }
    } catch {
      // allow-swallow malformed compile_commands.json falls back cleanly to standard roots
    }
  }
}

const CMAKE_INC_BLOCK_RE = /(?:target_)?include_directories\s*\(([^)]*)\)/gi;
const CMAKE_SKIP_KW = new Set(["PUBLIC", "PRIVATE", "INTERFACE", "SYSTEM", "BEFORE", "AFTER", "BEFORE"]);

function parseCMakeIncludeDirs(repoRoot: string, repoReal: string, scanRoots: readonly string[], out: Set<string>): void {
  const dirsToCheck = new Set<string>([repoRoot]);
  for (const r of scanRoots) {
    const abs = safeRepoBase(repoRoot, r);
    if (abs) {
      dirsToCheck.add(abs);
      dirsToCheck.add(path.dirname(abs));
    }
  }
  for (const dir of dirsToCheck) {
    const cmakePath = path.join(dir, "CMakeLists.txt");
    if (!fs.existsSync(cmakePath)) continue;
    try {
      const txt = fs.readFileSync(cmakePath, "utf-8").replace(/#[^\n]*/g, "");
      for (const m of txt.matchAll(CMAKE_INC_BLOCK_RE)) {
        const body = m[1] ?? "";
        const toks = body.split(/\s+/).filter(Boolean);
        // Skip first token if `target_include_directories(targetName ...)`
        const startIdx = m[0].toLowerCase().startsWith("target_") ? 1 : 0;
        for (let i = startIdx; i < toks.length; i++) {
          const raw = toks[i]!.replace(/^["']|["']$/g, "");
          if (!raw || CMAKE_SKIP_KW.has(raw.toUpperCase()) || raw.startsWith("$<")) continue;
          const expanded = raw
            .replace(/\$\{(?:CMAKE_CURRENT_SOURCE_DIR|CMAKE_CURRENT_LIST_DIR)\}/g, dir)
            .replace(/\$\{(?:CMAKE_SOURCE_DIR|PROJECT_SOURCE_DIR)\}/g, repoRoot);
          if (expanded.includes("${")) continue;
          addSafeRepoDir(repoReal, dir, expanded, out);
        }
      }
    } catch {
      // allow-swallow unreadable CMakeLists.txt skipped safely
    }
  }
}

function collectCppIncludeDirs(repoRoot: string, scanRoots: readonly string[]): string[] {
  const repoReal = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  const dirs = new Set<string>(["", "include", "src", "Sources", "shaders", "metal"]);
  for (const r of scanRoots) {
    const norm = r.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
    if (!norm || norm === ".") continue;
    dirs.add(norm);
    const parent = path.posix.dirname(norm);
    if (parent && parent !== ".") {
      dirs.add(parent);
      dirs.add(`${parent}/include`);
    }
    dirs.add(`${norm}/include`);
  }
  parseCompileCommandsDirs(repoRoot, repoReal, dirs);
  parseCMakeIncludeDirs(repoRoot, repoReal, scanRoots, dirs);
  return [...dirs].sort(cmpStr);
}

function closestByDirPrefix(srcRel: string, cands: readonly string[]): string {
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

function resolveIncludeTarget(
  srcRel: string,
  rawInc: string,
  angled: boolean,
  relSet: ReadonlySet<string>,
  includeDirs: readonly string[],
  byBasename: ReadonlyMap<string, readonly string[]>,
): string | null {
  const normInc = rawInc.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!normInc) return null;
  if (!angled) {
    const relCand = path.posix.normalize(path.posix.join(path.posix.dirname(srcRel), normInc));
    if (relSet.has(relCand)) return relCand;
  }
  for (const dir of includeDirs) {
    const cand = dir ? path.posix.normalize(`${dir}/${normInc}`) : path.posix.normalize(normInc);
    if (relSet.has(cand)) return cand;
  }
  if (angled) {
    const relCand = path.posix.normalize(path.posix.join(path.posix.dirname(srcRel), normInc));
    if (relSet.has(relCand)) return relCand;
  }
  // Suffix match ONLY for paths with extension or slash (never match `<vector>` or `<string>` to random files)
  if (normInc.includes(".") || normInc.includes("/")) {
    const base = path.posix.basename(normInc);
    const hits = (byBasename.get(base) ?? []).filter((f) => f === normInc || f.endsWith(`/${normInc}`));
    if (hits.length > 0) return closestByDirPrefix(srcRel, hits);
  }
  return null;
}

function detectPrivateHeaderImport(srcRel: string, dstRel: string, line: number): PrivateImportFact | null {
  if (isTestFilePath(srcRel)) return null;
  const normDst = dstRel.replaceAll("\\", "/");
  const base = path.posix.basename(normDst);
  const segs = normDst.split("/");
  const privDirIdx = segs.findIndex((s) => s === "detail" || s === "internal" || s === "_internal");
  if (privDirIdx > 0) {
    const ownerPrefix = `${segs.slice(0, privDirIdx).join("/")}/`;
    if (!srcRel.startsWith(ownerPrefix)) {
      return { line, module: dstRel, name: base };
    }
  } else if (privDirIdx === 0 && !srcRel.startsWith(`${segs[0]!}/`)) {
    return { line, module: dstRel, name: base };
  }
  if (/(?:_internal|_private)\.[^.]+$/i.test(base) && path.posix.dirname(srcRel) !== path.posix.dirname(normDst)) {
    return { line, module: dstRel, name: base };
  }
  return null;
}

function buildHeaderToImplMap(
  parsedByRel: ReadonlyMap<string, CppParsedFile>,
  directDeps: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const stemOf = (p: string): string => path.posix.basename(p, path.posix.extname(p));
  for (const [implRel, implParsed] of parsedByRel) {
    if (!isImplExt(implRel)) continue;
    const implStem = stemOf(implRel);
    const implDefs = new Set(implParsed.definedSymbols);
    const hdrClosure = new Set<string>();
    const q: string[] = [];
    for (const dep of directDeps.get(implRel) ?? []) {
      if (isHeaderExt(dep) && !hdrClosure.has(dep)) {
        hdrClosure.add(dep);
        q.push(dep);
      }
    }
    for (let head = 0; head < q.length; head += 1) {
      for (const nxt of directDeps.get(q[head]!) ?? []) {
        if (isHeaderExt(nxt) && !hdrClosure.has(nxt)) {
          hdrClosure.add(nxt);
          q.push(nxt);
        }
      }
    }
    for (const dep of hdrClosure) {
      const hdrParsed = parsedByRel.get(dep);
      if (!hdrParsed) continue;
      const stemMatch = stemOf(dep) === implStem;
      const symMatch = hdrParsed.declaredSymbols.some((s) => implDefs.has(s));
      if (stemMatch || symMatch) {
        const s = out.get(dep) ?? new Set<string>();
        s.add(implRel);
        out.set(dep, s);
      }
    }
  }
  return out;
}

function collectTransitiveReachable(
  start: string,
  directDeps: ReadonlyMap<string, ReadonlySet<string>>,
  headerToImpls: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const visited = new Set<string>([start]);
  const q = [start];
  for (let head = 0; head < q.length; head += 1) {
    const cur = q[head]!;
    for (const nxt of directDeps.get(cur) ?? []) {
      if (!visited.has(nxt)) { visited.add(nxt); q.push(nxt); }
      for (const impl of headerToImpls.get(nxt) ?? []) {
        if (!visited.has(impl)) { visited.add(impl); q.push(impl); }
      }
    }
  }
  return visited;
}

function resolveCppCalls(
  relList: readonly string[],
  files: Readonly<Record<string, FileInfo>>,
  parsedByRel: ReadonlyMap<string, CppParsedFile>,
  directDeps: ReadonlyMap<string, ReadonlySet<string>>,
  addSymUse: (targetFile: string, sym: string, callerFile: string) => void,
  callEdges: CallEdge[],
): Map<string, Set<string>> {
  const headerToImpls = buildHeaderToImplMap(parsedByRel, directDeps);
  const fnDefsByFile = new Map<string, Map<string, { readonly name: string; readonly returnType: string; readonly effects: readonly FileInfo["functions"][number]["effects"][number][] }>>();
  for (const rel of relList) {
    const m = new Map<string, { readonly name: string; readonly returnType: string; readonly effects: readonly FileInfo["functions"][number]["effects"][number][] }>();
    for (const fn of files[rel]!.functions) {
      const full = fn.owner ? `${fn.owner}.${fn.name}` : fn.name;
      const entry = { name: full, returnType: fn.returnType, effects: fn.effects };
      m.set(full, entry);
      if (fn.owner) {
        const simpleOwner = fn.owner.split("::").pop()!;
        m.set(`${simpleOwner}.${fn.name}`, entry);
        m.set(`${simpleOwner}::${fn.name}`, entry);
      }
      if (!m.has(fn.name)) m.set(fn.name, entry);
    }
    fnDefsByFile.set(rel, m);
  }

  const reachableByFile = new Map<string, Set<string>>();
  for (const rel of relList) {
    const reachable = collectTransitiveReachable(rel, directDeps, headerToImpls);
    reachableByFile.set(rel, reachable);
    const parsed = parsedByRel.get(rel)!;
    const seenCall = new Set<string>();
    for (const rc of parsed.rawCalls) {
      let target: { readonly file: string; readonly name: string; readonly returnType: string; readonly effects: readonly FileInfo["functions"][number]["effects"][number][] } | null = null;
      const candidates = [rc.callee, rc.callee.replace("::", "."), rc.leaf];
      for (const candFile of reachable) {
        const defs = fnDefsByFile.get(candFile);
        if (!defs) continue;
        for (const c of candidates) {
          const hit = defs.get(c);
          if (hit) { target = { file: candFile, ...hit }; break; }
        }
        if (target) break;
      }
      if (!target || (target.file === rel && target.name === rc.fromFn)) continue;
      const cKey = `${rel}:${rc.fromFn}:${target.file}:${target.name}:${rc.line}`;
      if (seenCall.has(cKey)) continue;
      seenCall.add(cKey);
      if (target.file !== rel) addSymUse(target.file, target.name, rel);
      callEdges.push({
        fromFile: rel,
        fromFn: rc.fromFn,
        toFile: target.file,
        toFn: target.name,
        line: rc.line,
        inLoop: rc.inLoop,
        isAsync: rc.isAsync,
        argTypes: [],
        returnType: target.returnType,
        effects: [...new Set([...rc.effects, ...target.effects])].sort(),
      });
    }
  }
  return reachableByFile;
}

function mergeCppStates(
  relList: readonly string[],
  files: Readonly<Record<string, FileInfo>>,
  parsedByRel: ReadonlyMap<string, CppParsedFile>,
  reachableByFile: ReadonlyMap<string, ReadonlySet<string>>,
): StateNode[] {
  type StateBucket = { readonly node: StateNode; readonly readers: StateAccess[]; readonly writers: StateAccess[]; readonly seen: Set<string> };
  const stateByName = new Map<string, StateBucket>();
  const memberStatesByLeaf = new Map<string, { readonly owner: string; readonly bucket: StateBucket }[]>();
  for (const rel of relList) {
    for (const st of files[rel]!.localStates) {
      if (!stateByName.has(st.name)) {
        const bucket: StateBucket = { node: st, readers: [], writers: [], seen: new Set() };
        stateByName.set(st.name, bucket);
        const sep = st.name.lastIndexOf("::");
        if (sep !== -1) {
          const owner = st.name.slice(0, sep);
          const leaf = st.name.slice(sep + 2);
          if (owner && leaf) {
            (memberStatesByLeaf.get(leaf) ?? memberStatesByLeaf.set(leaf, []).get(leaf)!).push({ owner, bucket });
          }
        }
      }
    }
  }
  const externByFile = new Map<string, Set<string>>();
  for (const rel of relList) externByFile.set(rel, new Set(parsedByRel.get(rel)!.externStates));

  for (const rel of relList) {
    const parsed = parsedByRel.get(rel)!;
    const reachable = reachableByFile.get(rel) ?? new Set([rel]);
    const visibleExterns = new Set<string>();
    for (const f of reachable) for (const ex of externByFile.get(f) ?? []) visibleExterns.add(ex);
    for (const ref of parsed.stateRefs) {
      let bucket = stateByName.get(ref.name);
      if (!bucket) {
        const cands = memberStatesByLeaf.get(ref.name);
        if (cands) {
          const hit = cands.find((c) => ref.fn.includes(`${c.owner}.`) || ref.fn.includes(`${c.owner}::`));
          if (hit) bucket = hit.bucket;
        }
      }
      if (!bucket) continue;
      if (bucket.node.file !== rel && !reachable.has(bucket.node.file) && !visibleExterns.has(ref.name)) continue;
      const ak = `${rel}:${ref.fn}:${ref.line}:${ref.mode}`;
      if (bucket.seen.has(ak)) continue;
      bucket.seen.add(ak);
      const access: StateAccess = { file: rel, fn: ref.fn, line: ref.line, mode: ref.mode };
      if (ref.mode === "write") bucket.writers.push(access);
      else bucket.readers.push(access);
    }
  }
  return [...stateByName.values()]
    .map((b) => ({ ...b.node, readers: b.readers, writers: b.writers }))
    .sort((a, b) => cmpStr(a.id, b.id));
}

function addLoaderParamAlias(map: Map<string, Set<number>>, fnName: string, paramIdx: number): void {
  const add = (key: string): void => {
    const s = map.get(key) ?? map.set(key, new Set()).get(key)!;
    s.add(paramIdx);
  };
  add(fnName);
  const dot = fnName.lastIndexOf(".");
  if (dot !== -1) {
    const owner = fnName.slice(0, dot);
    const leaf = fnName.slice(dot + 1);
    const simpleOwner = owner.split("::").pop()!;
    add(`${simpleOwner}.${leaf}`);
    add(`${simpleOwner}::${leaf}`);
    add(leaf);
  } else {
    const col = fnName.lastIndexOf("::");
    if (col !== -1) add(fnName.slice(col + 2));
  }
}

function resolveWrapperShaderRefs(
  relList: readonly string[],
  parsedByRel: ReadonlyMap<string, CppParsedFile>,
  directDeps: ReadonlyMap<string, ReadonlySet<string>>,
  reachableByFile: ReadonlyMap<string, ReadonlySet<string>>,
  shaderIndex: ReadonlyMap<string, readonly { readonly file: string; readonly stage: string; readonly line: number }[]>,
  emitShaderLink: (fromRel: string, fromFn: string, shaderName: string, line: number, inLoop: boolean) => void,
): void {
  if (shaderIndex.size === 0) return;
  const loadersByFile = new Map<string, Map<string, Set<number>>>();
  const loaderExactFns = new Map<string, Set<string>>();
  const registerLoader = (rel: string, fnName: string, paramIdx: number): boolean => {
    const exactKey = `${fnName}#${paramIdx}`;
    const exact = loaderExactFns.get(rel) ?? loaderExactFns.set(rel, new Set()).get(rel)!;
    if (exact.has(exactKey)) return false;
    exact.add(exactKey);
    const aliases = loadersByFile.get(rel) ?? loadersByFile.set(rel, new Map()).get(rel)!;
    addLoaderParamAlias(aliases, fnName, paramIdx);
    return true;
  };
  for (const rel of relList) {
    for (const dl of parsedByRel.get(rel)!.directShaderLoaders) registerLoader(rel, dl.fn, dl.paramIdx);
  }
  const loaderParamSlotsForCall = (rel: string, callee: string, leaf: string): Set<number> | null => {
    const normCallee = callee.replace("::", ".");
    let merged: Set<number> | null = null;
    for (const candFile of reachableByFile.get(rel) ?? []) {
      const loaders = loadersByFile.get(candFile);
      if (!loaders) continue;
      const hit = loaders.get(callee) ?? loaders.get(normCallee) ?? loaders.get(leaf);
      if (hit) {
        if (!merged) merged = new Set();
        for (const idx of hit) merged.add(idx);
      }
    }
    return merged;
  };
  // Transitive fixed-point discovery of multi-hop shader-loader wrappers using exact parameter-slot flow
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const rel of relList) {
      for (const rc of parsedByRel.get(rel)!.rawCalls) {
        if (!rc.argParamMap || rc.argParamMap.length === 0) continue;
        const reqSlots = loaderParamSlotsForCall(rel, rc.callee, rc.leaf);
        if (!reqSlots) continue;
        for (const [argIdx, outerParamIdx] of rc.argParamMap) {
          if (reqSlots.has(argIdx) && registerLoader(rel, rc.fromFn, outerParamIdx)) changed = true;
        }
      }
    }
    if (!changed) break;
  }

  for (const rel of relList) {
    const parsed = parsedByRel.get(rel)!;
    if (parsed.dialect === "metal") continue;
    let dynSite: { readonly fromFn: string; readonly line: number; readonly inLoop: boolean } | null =
      parsed.dynamicShaderCalls[0] ?? null;
    const exactLoaders = loaderExactFns.get(rel);
    const isLoaderFn = (fnName: string): boolean => {
      if (!exactLoaders) return false;
      for (const k of exactLoaders) if (k.startsWith(`${fnName}#`)) return true;
      return false;
    };
    for (const rc of parsed.rawCalls) {
      const reqSlots = loaderParamSlotsForCall(rel, rc.callee, rc.leaf);
      if (!reqSlots) continue;
      let matchedDirect = false;
      for (const arg of rc.stringArgs ?? []) {
        if (shaderIndex.has(arg)) {
          emitShaderLink(rel, rc.fromFn, arg, rc.line, rc.inLoop);
          matchedDirect = true;
        }
      }
      if (!matchedDirect && !isLoaderFn(rc.fromFn) && !dynSite) {
        dynSite = { fromFn: rc.fromFn, line: rc.line, inLoop: rc.inLoop };
      }
    }
    if (dynSite) {
      let tableHits = 0;
      for (const lit of parsed.fileStringLiterals) {
        if (shaderIndex.has(lit.value)) {
          emitShaderLink(rel, dynSite.fromFn, lit.value, lit.line, dynSite.inLoop);
          tableHits += 1;
        }
      }
      if (tableHits === 0) {
        const relDir = path.posix.dirname(rel);
        for (const dep of directDeps.get(rel) ?? []) {
          if (!isHeaderExt(dep) || path.posix.dirname(dep) !== relDir) continue;
          const depParsed = parsedByRel.get(dep);
          if (!depParsed) continue;
          for (const lit of depParsed.fileStringLiterals) {
            if (shaderIndex.has(lit.value)) {
              emitShaderLink(rel, dynSite.fromFn, lit.value, lit.line, dynSite.inLoop);
            }
          }
        }
      }
    }
  }
}

export function assembleCppBatch(
  repoRoot: string,
  parsedByRel: ReadonlyMap<string, CppParsedFile>,
  contract: JsonObject,
  keepStripped: boolean,
): BatchExtractionResult {
  const scanRoots = Array.isArray(contract.scan_roots)
    ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : ["src"];
  const includeDirs = collectCppIncludeDirs(repoRoot, scanRoots);
  const relList = [...parsedByRel.keys()].sort(cmpStr);
  const relSet = new Set(relList);

  const byBasename = new Map<string, string[]>();
  const modExportToFile = new Map<string, string>();
  const shaderIndex = new Map<string, { readonly file: string; readonly stage: string; readonly line: number }[]>();
  const files: Record<string, FileInfo> = {};
  const layerByRel = new Map<string, string | null>();
  const doors: DoorNode[] = [];
  const entryGlobs = Array.isArray(contract.entry_doors)
    ? contract.entry_doors.filter((g): g is string => typeof g === "string" && g.trim().length > 0)
    : [];

  for (const rel of relList) {
    const parsed = parsedByRel.get(rel)!;
    const layer = classifyLayer(rel, contract);
    layerByRel.set(rel, layer);
    const base = path.posix.basename(rel);
    (byBasename.get(base) ?? byBasename.set(base, []).get(base)!).push(rel);
    for (const m of parsed.moduleExports) modExportToFile.set(m, rel);
    for (const sh of parsed.definedShaders) {
      (shaderIndex.get(sh.name) ?? shaderIndex.set(sh.name, []).get(sh.name)!).push({ file: rel, stage: sh.stage, line: sh.line });
    }
    const cleanInfo: FileInfo = { ...parsed.info, layer };
    if (!keepStripped) delete (cleanInfo as { stripped?: string }).stripped;
    files[rel] = cleanInfo;
    for (const d of parsed.info.doors) doors.push(d);
    if (!isTestFilePath(rel) && entryGlobs.some((g) => matchGlob(rel, g))) {
      doors.push({ id: `entrypoint:${rel}:module`, kind: "entrypoint", file: rel, symbol: "<module>", line: 1, routeOrCommand: rel });
    }
  }

  const edgeMap = new Map<string, { readonly from: string; readonly to: string; readonly symbols: Set<string>; value: boolean }>();
  const directDeps = new Map<string, Set<string>>();
  const usesSets = new Map<string, Set<string>>();
  const usedBySets = new Map<string, Set<string>>();
  const symbolUsedBySets = new Map<string, Set<string>>();

  const addEdge = (from: string, to: string, sym: string, value = true): void => {
    if (from === to) return;
    const key = `${from}\0${to}`;
    let rec = edgeMap.get(key);
    if (!rec) { rec = { from, to, symbols: new Set(), value }; edgeMap.set(key, rec); }
    if (sym) rec.symbols.add(sym);
    if (value) rec.value = true;
    (directDeps.get(from) ?? directDeps.set(from, new Set()).get(from)!).add(to);
    (usesSets.get(from) ?? usesSets.set(from, new Set()).get(from)!).add(to);
    (usedBySets.get(to) ?? usedBySets.set(to, new Set()).get(to)!).add(from);
  };
  const addSymUse = (targetFile: string, sym: string, callerFile: string): void => {
    const k = `${targetFile}:${sym}`;
    (symbolUsedBySets.get(k) ?? symbolUsedBySets.set(k, new Set()).get(k)!).add(callerFile);
  };

  const callEdges: CallEdge[] = [];
  const seenShaderCall = new Set<string>();
  const emitShaderLink = (fromRel: string, fromFn: string, shaderName: string, line: number, inLoop: boolean): void => {
    const hits = shaderIndex.get(shaderName);
    if (!hits || hits.length === 0) return;
    const targetFile = closestByDirPrefix(fromRel, hits.map((h) => h.file));
    addEdge(fromRel, targetFile, shaderName, true);
    addSymUse(targetFile, shaderName, fromRel);
    const key = `${fromRel}:${fromFn}:${targetFile}:${shaderName}:${line}`;
    if (seenShaderCall.has(key)) return;
    seenShaderCall.add(key);
    callEdges.push({ fromFile: fromRel, fromFn, toFile: targetFile, toFn: shaderName, line, inLoop, isAsync: false, argTypes: [], returnType: "metal_shader", effects: [] });
  };

  for (const rel of relList) {
    const parsed = parsedByRel.get(rel)!;
    const privs: PrivateImportFact[] = [...parsed.info.privateImports];
    for (const inc of parsed.includes) {
      const dst = resolveIncludeTarget(rel, inc.raw, inc.angled, relSet, includeDirs, byBasename);
      if (!dst) continue;
      addEdge(rel, dst, path.posix.basename(dst), true);
      const priv = detectPrivateHeaderImport(rel, dst, inc.line);
      if (priv) privs.push(priv);
    }
    if (privs.length > parsed.info.privateImports.length) files[rel] = { ...files[rel]!, privateImports: privs };
    const primaryMod = (parsed.info.module ?? "").split(":")[0] ?? "";
    for (const mi of parsed.moduleImports) {
      const dst = modExportToFile.get(mi.isPartition && primaryMod ? `${primaryMod}${mi.name}` : mi.name) ?? modExportToFile.get(mi.name);
      if (dst) addEdge(rel, dst, mi.name, true);
    }
    for (const shRef of parsed.shaderRefs) {
      emitShaderLink(rel, shRef.fromFn, shRef.shaderFn, shRef.line, shRef.inLoop);
    }
  }

  const reachableByFile = resolveCppCalls(relList, files, parsedByRel, directDeps, addSymUse, callEdges);
  resolveWrapperShaderRefs(relList, parsedByRel, directDeps, reachableByFile, shaderIndex, emitShaderLink);
  const states = mergeCppStates(relList, files, parsedByRel, reachableByFile);
  const edges: DependencyEdge[] = [...edgeMap.values()]
    .map((e) => ({ from: e.from, to: e.to, fromLayer: layerByRel.get(e.from) ?? null, toLayer: layerByRel.get(e.to) ?? null, symbols: [...e.symbols].sort(cmpStr), value: e.value }))
    .sort((a, b) => cmpStr(a.from, b.from) || cmpStr(a.to, b.to));

  const toSortedRec = (m: ReadonlyMap<string, ReadonlySet<string>>): Record<string, string[]> => {
    const rec: Record<string, string[]> = {};
    for (const [k, s] of [...m.entries()].sort((a, b) => cmpStr(a[0], b[0]))) rec[k] = [...s].sort(cmpStr);
    return rec;
  };
  return { files, edges, uses: toSortedRec(usesSets), usedBy: toSortedRec(usedBySets), symbolUsedBy: toSortedRec(symbolUsedBySets), doors, callEdges, states };
}
