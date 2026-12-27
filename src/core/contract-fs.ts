/** Safe repository path resolution, symlink inspection, and deterministic file collection. */

import fs from "node:fs";
import path from "node:path";

import { globHasTraversal, matchGlob, normGlobKey } from "./glob.ts";
import type { JsonObject } from "./ir.ts";

export const DEFAULT_SCAN_ROOTS: readonly string[] = ["src"];
export const DEFAULT_SCAN_EXTENSIONS: readonly string[] = [".ts", ".tsx", ".py"];
export const DEFAULT_SCAN_EXCLUDES: readonly string[] = [
  "**/.build/**", "**/DerivedData/**", "**/.venv/**", "**/__pycache__/**", "**/node_modules/**", "**/dist/**", "**/.claude/**",
];

const GENERIC_COUPLED_RE = /(?:^|\s)(?:#|\/\/)\s*COUPLED:\s*(.*)$/;

export interface ExternalSymlinkHit {
  readonly fromRel: string;
  readonly target: string;
  readonly kind: "file" | "dir" | "broken";
}

function isRelativeEscape(rel: string): boolean {
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || path.isAbsolute(rel);
}

function joinWithoutCollapse(baseAbs: string, segs: readonly string[]): string {
  const joined = segs.join(path.sep);
  return baseAbs.endsWith(path.sep) ? `${baseAbs}${joined}` : `${baseAbs}${path.sep}${joined}`;
}

/** Resolve realpath using POSIX segment-by-segment symlink expansion (no premature lexical `..` collapse; throws ELOOP on loops). */
export function realpathClosest(candPath: string): string {
  const maxHops = 40;
  let hops = 0;
  let root: string;
  let stack: string[];
  let queue: string[];
  if (path.isAbsolute(candPath)) {
    root = path.parse(candPath).root;
    stack = [];
    queue = candPath.slice(root.length).split(/[\\/]+/).filter(Boolean);
  } else {
    const cwdReal = fs.existsSync(process.cwd()) ? fs.realpathSync(process.cwd()) : path.resolve(process.cwd());
    root = path.parse(cwdReal).root;
    stack = cwdReal.slice(root.length).split(/[\\/]+/).filter(Boolean);
    queue = candPath.split(/[\\/]+/).filter(Boolean);
  }
  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    const next = stack.length > 0 ? path.join(root, ...stack, seg) : path.join(root, seg);
    let lst: fs.Stats | null = null;
    try {
      lst = fs.lstatSync(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        stack.push(seg);
        continue;
      }
      throw err;
    }
    if (lst.isSymbolicLink()) {
      hops += 1;
      if (hops > maxHops) {
        const err = new Error(`ELOOP: too many symbolic links encountered for '${candPath}'`) as NodeJS.ErrnoException;
        err.code = "ELOOP";
        throw err;
      }
      const rawLink = fs.readlinkSync(next);
      const linkTarget = rawLink.startsWith("\\\\?\\UNC\\")
        ? `\\\\${rawLink.slice(8)}`
        : rawLink.startsWith("\\\\?\\")
          ? rawLink.slice(4)
          : rawLink;
      if (path.isAbsolute(linkTarget)) {
        root = path.parse(linkTarget).root;
        stack = [];
        queue.unshift(...linkTarget.slice(root.length).split(/[\\/]+/).filter(Boolean));
      } else {
        queue.unshift(...linkTarget.split(/[\\/]+/).filter(Boolean));
      }
      continue;
    }
    stack.push(seg);
  }
  return stack.length > 0 ? path.join(root, ...stack) : root;
}

function walkDirEntriesSorted(
  dirPath: string,
  skipDirs: ReadonlySet<string>,
  shouldSkipDir: ((fullDir: string) => boolean) | undefined,
  onSymlink: (full: string) => void,
  onFile?: (full: string) => void,
  visitedReal: Set<string> = new Set(),
): void {
  try {
    const realDir = fs.realpathSync(dirPath);
    if (visitedReal.has(realDir)) return;
    visitedReal.add(realDir);
  } catch {
    // allow-swallow unreadable dir skipped safely
    return;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    // allow-swallow unreadable directory skipped safely during scan
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const ent of entries) {
    if (ent.isDirectory() && skipDirs.has(ent.name)) continue;
    const full = path.join(dirPath, ent.name);
    if (ent.isSymbolicLink()) {
      onSymlink(full);
      continue;
    }
    if (ent.isDirectory()) {
      if (shouldSkipDir?.(full)) continue;
      walkDirEntriesSorted(full, skipDirs, shouldSkipDir, onSymlink, onFile, visitedReal);
    } else if (onFile && ent.isFile()) {
      onFile(full);
    }
  }
}

function isRecursiveDirExclude(ex: string, relDir: string): boolean {
  if (!relDir) return false;
  const k = normGlobKey(ex);
  if (k === "**") return true;
  if (!k.endsWith("/**")) return false;
  const dirPat = k.slice(0, -3);
  return dirPat ? matchGlob(relDir, dirPat) : true;
}

function isInsideRoot(rootReal: string, candPath: string): boolean {
  let candReal: string;
  try {
    candReal = realpathClosest(candPath);
  } catch {
    // allow-swallow broken/unreadable symlink fails closed as outside root
    return false;
  }
  const rel = path.relative(rootReal, candReal);
  return rel === "" || !isRelativeEscape(rel);
}

function getContractRoots(contract: JsonObject, includeTestRoots = true): string[] {
  const rawRoots = contract.scan_roots ?? DEFAULT_SCAN_ROOTS;
  if (!Array.isArray(rawRoots)) return [];
  const roots = rawRoots.filter((r): r is string => typeof r === "string" && r.trim().length > 0);
  if (includeTestRoots && Array.isArray(contract.test_roots)) {
    for (const tr of contract.test_roots) {
      if (typeof tr === "string" && tr.trim().length > 0 && !roots.includes(tr)) roots.push(tr);
    }
  }
  return roots;
}

/** Walk scan_roots (and test_roots) and report internal directory symlinks (`fromRel -> toDirRel`) respecting scan_excludes and symlinked roots/ancestors. */
export function collectDirSymlinks(repoRoot: string, contract: JsonObject): { readonly fromRel: string; readonly toDirRel: string }[] {
  const rawRoots = getContractRoots(contract, true);
  if (rawRoots.length === 0) return [];
  const rawExcl = contract.scan_excludes ?? DEFAULT_SCAN_EXCLUDES;
  const excludes = Array.isArray(rawExcl) ? rawExcl.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  const rootAbs = path.resolve(repoRoot);
  const rootReal = fs.existsSync(rootAbs) ? fs.realpathSync(rootAbs) : rootAbs;
  const out: { readonly fromRel: string; readonly toDirRel: string }[] = [];
  const seen = new Set<string>();
  const skipDirs = new Set([".git", "node_modules"]);
  const isPrunableDir = (relDir: string): boolean =>
    Boolean(relDir) && excludes.some((ex) => isRecursiveDirExclude(ex, relDir));
  const isExcludedSymlink = (relPath: string): boolean =>
    Boolean(relPath) && excludes.some((ex) => matchGlob(relPath, ex) || isRecursiveDirExclude(ex, relPath));
  const recordDirSymlink = (full: string): void => {
    try {
      if (!fs.statSync(full).isDirectory()) return;
      const targetReal = realpathClosest(full);
      const fromRel = path.relative(rootAbs, full).replaceAll("\\", "/");
      const toDirRel = path.relative(rootReal, targetReal).replaceAll("\\", "/");
      if (fromRel && !isRelativeEscape(fromRel) && !isExcludedSymlink(fromRel) && (toDirRel === "" || !isRelativeEscape(toDirRel)) && !seen.has(fromRel)) {
        seen.add(fromRel);
        out.push({ fromRel, toDirRel });
      }
    } catch {
      // allow-swallow broken/cyclic symlink skipped safely
    }
  };
  const skipFullDir = (fullDir: string): boolean => isPrunableDir(path.relative(rootAbs, fullDir).replaceAll("\\", "/"));
  for (const r of rawRoots) {
    if (typeof r !== "string" || !r.trim()) continue;
    const base = safeRepoBase(rootAbs, r);
    if (!base || !fs.existsSync(base)) continue;
    const relBase = path.relative(rootAbs, base).replaceAll("\\", "/");
    if (relBase && relBase !== "." && !isRelativeEscape(relBase)) {
      const segs = relBase.split("/").filter(Boolean);
      let cur = rootAbs;
      for (const seg of segs) {
        cur = path.join(cur, seg);
        try {
          if (fs.lstatSync(cur).isSymbolicLink()) recordDirSymlink(cur);
        } catch {
          // allow-swallow unreadable intermediate segment skipped
        }
      }
    }
    if (fs.statSync(base).isDirectory()) walkDirEntriesSorted(base, skipDirs, skipFullDir, recordDirSymlink);
  }
  return out;
}

/** Walk scan_roots (and test_roots) and report file, directory, or dangling/cyclic symlinks pointing outside `repoRoot` (respecting `scan_excludes`). */
export function collectExternalSymlinks(repoRoot: string, contract: JsonObject): ExternalSymlinkHit[] {
  const rawRoots = getContractRoots(contract, true);
  if (rawRoots.length === 0) return [];
  const rawExcl = contract.scan_excludes ?? DEFAULT_SCAN_EXCLUDES;
  const excludes = Array.isArray(rawExcl) ? rawExcl.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [];
  const rootAbs = path.resolve(repoRoot);
  const rootReal = fs.existsSync(rootAbs) ? fs.realpathSync(rootAbs) : rootAbs;
  const out: ExternalSymlinkHit[] = [];
  const seen = new Set<string>();
  const skipDirs = new Set([".git", "node_modules"]);
  const isPrunableDir = (relDir: string): boolean =>
    Boolean(relDir) && excludes.some((ex) => isRecursiveDirExclude(ex, relDir));
  const isExcludedSymlink = (relPath: string): boolean =>
    Boolean(relPath) && excludes.some((ex) => matchGlob(relPath, ex) || isRecursiveDirExclude(ex, relPath));
  const recordExternal = (full: string): void => {
    const fromRel = path.relative(rootAbs, full).replaceAll("\\", "/");
    if (!fromRel || isRelativeEscape(fromRel) || isExcludedSymlink(fromRel) || seen.has(fromRel)) return;
    try {
      const targetReal = realpathClosest(full);
      const rel = path.relative(rootReal, targetReal).replaceAll("\\", "/");
      if (rel === "" || !isRelativeEscape(rel)) return;
      let kind: "file" | "dir" | "broken" = "broken";
      try {
        kind = fs.statSync(full).isDirectory() ? "dir" : "file";
      } catch {
        // allow-swallow dangling external symlink recorded with kind "broken"
      }
      seen.add(fromRel);
      out.push({ fromRel, target: targetReal, kind });
    } catch {
      // allow-swallow symlink loop or unreadable target inspected via readlink
      try {
        const rawTarget = fs.readlinkSync(full);
        if (path.isAbsolute(rawTarget) || globHasTraversal(rawTarget)) {
          seen.add(fromRel);
          out.push({ fromRel, target: rawTarget, kind: "broken" });
        }
      } catch {
        // allow-swallow unreadable symlink skipped
      }
    }
  };
  const skipFullDir = (fullDir: string): boolean => isPrunableDir(path.relative(rootAbs, fullDir).replaceAll("\\", "/"));
  for (const r of rawRoots) {
    if (typeof r !== "string" || !r.trim() || r.startsWith("/") || r.startsWith("\\") || path.isAbsolute(r) || globHasTraversal(r)) {
      continue;
    }
    const segs = r.replaceAll("\\", "/").split("/").filter((s) => s.length > 0 && s !== ".");
    let cur = rootAbs;
    let escapedAncestor = false;
    for (const seg of segs) {
      cur = path.join(cur, seg);
      try {
        if (fs.lstatSync(cur).isSymbolicLink()) {
          recordExternal(cur);
          if (!isInsideRoot(rootReal, cur)) {
            escapedAncestor = true;
            break;
          }
        }
      } catch {
        // allow-swallow missing intermediate segment stops traversal
        break;
      }
    }
    if (escapedAncestor) continue;
    const base = safeRepoBase(rootAbs, r);
    if (!base || !fs.existsSync(base)) continue;
    if (fs.statSync(base).isDirectory()) walkDirEntriesSorted(base, skipDirs, skipFullDir, recordExternal);
  }
  return out.sort((a, b) => (a.fromRel < b.fromRel ? -1 : a.fromRel > b.fromRel ? 1 : 0));
}

/** If `relPath` (or any intermediate directory segment inside `repoRoot`) is a symlink, return its repo-relative resolved target. */
export function symlinkTargetRel(repoRoot: string, relPath: string): string | null {
  if (!relPath || relPath.startsWith("/") || relPath.startsWith("\\") || path.isAbsolute(relPath) || globHasTraversal(relPath)) {
    return null;
  }
  const rootAbs = path.resolve(repoRoot);
  const segs = relPath.replaceAll("\\", "/").split("/").filter((s) => s.length > 0 && s !== ".");
  if (segs.length === 0) return null;
  let hasSymlink = false;
  let cur = rootAbs;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        hasSymlink = true;
        break;
      }
    } catch {
      // allow-swallow missing path is not a symlink
      return null;
    }
  }
  if (!hasSymlink) return null;
  const full = joinWithoutCollapse(rootAbs, segs);
  try {
    const rootReal = fs.existsSync(rootAbs) ? fs.realpathSync(rootAbs) : rootAbs;
    const targetReal = realpathClosest(full);
    const rel = path.relative(rootReal, targetReal).replaceAll("\\", "/");
    return rel && !isRelativeEscape(rel) ? rel : null;
  } catch {
    // allow-swallow broken/loop symlink returns null
    return null;
  }
}

export function safeRepoBase(repoRoot: string, rawRel: string): string | null {
  if (!rawRel || rawRel.startsWith("/") || rawRel.startsWith("\\") || path.isAbsolute(rawRel) || globHasTraversal(rawRel)) {
    return null;
  }
  let rootReal: string;
  try {
    rootReal = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);
  } catch {
    // allow-swallow unreadable repo root fails closed as null
    return null;
  }
  const cand = path.resolve(repoRoot, rawRel);
  return isInsideRoot(rootReal, cand) ? cand : null;
}

export function walkRepoFilesSafe(
  rootReal: string,
  dirPath: string,
  out: string[],
  skipDirs: ReadonlySet<string> = new Set([".git", "node_modules"]),
  shouldSkipDir?: (fullDir: string) => boolean,
): void {
  walkDirEntriesSorted(
    dirPath,
    skipDirs,
    shouldSkipDir,
    (full) => {
      if (!isInsideRoot(rootReal, full)) return;
      try {
        if (fs.statSync(full).isFile()) out.push(full);
      } catch {
        // allow-swallow broken/cyclic symlink skipped safely
      }
    },
    (full) => out.push(full),
  );
}

interface GitIgnoreRule {
  readonly baseRel: string;
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly anchored: boolean;
  readonly pattern: string;
}

function parseGitIgnoreRules(filePath: string, baseRel: string): GitIgnoreRule[] {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch {
    // allow-swallow unreadable .gitignore skipped safely
    return [];
  }
  const rules: GitIgnoreRule[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.replace(/(?<!\\)[ \t]+$/, "");
    if (!trimmed || trimmed.startsWith("#")) continue;
    let pat = trimmed;
    let negated = false;
    if (pat.startsWith("!")) {
      negated = true;
      pat = pat.slice(1);
    } else if (pat.startsWith("\\#") || pat.startsWith("\\!")) {
      pat = pat.slice(1);
    }
    if (!pat) continue;
    const dirOnly = pat.endsWith("/");
    if (dirOnly) pat = pat.slice(0, -1);
    if (!pat) continue;
    const anchored = pat.startsWith("/") || pat.includes("/");
    if (pat.startsWith("/")) pat = pat.slice(1);
    if (!pat) continue;
    rules.push({ baseRel, negated, dirOnly, anchored, pattern: pat.replaceAll("\\ ", " ") });
  }
  return rules;
}

function matchesGitIgnoreRule(rule: GitIgnoreRule, relPath: string, isDir: boolean): boolean {
  if (rule.dirOnly && !isDir) return false;
  let sub = relPath;
  if (rule.baseRel) {
    if (relPath === rule.baseRel) return false;
    if (!relPath.startsWith(`${rule.baseRel}/`)) return false;
    sub = relPath.slice(rule.baseRel.length + 1);
  }
  if (!sub) return false;
  if (rule.anchored) return matchGlob(sub, rule.pattern);
  const base = path.posix.basename(sub);
  return matchGlob(base, rule.pattern) || matchGlob(sub, `**/${rule.pattern}`);
}

function createGitIgnoreMatcher(rootReal: string, rootAbs: string): (relPath: string, isDir: boolean) => boolean {
  const dirCache = new Map<string, readonly GitIgnoreRule[]>();
  const loadDirRules = (relDir: string): readonly GitIgnoreRule[] => {
    const cached = dirCache.get(relDir);
    if (cached !== undefined) return cached;
    const out: GitIgnoreRule[] = [];
    if (relDir === "") {
      const infoExclude = path.join(rootAbs, ".git", "info", "exclude");
      if (fs.existsSync(infoExclude) && isInsideRoot(rootReal, infoExclude)) {
        out.push(...parseGitIgnoreRules(infoExclude, ""));
      }
    }
    const giPath = relDir ? path.join(rootAbs, relDir, ".gitignore") : path.join(rootAbs, ".gitignore");
    if (fs.existsSync(giPath) && isInsideRoot(rootReal, giPath)) {
      out.push(...parseGitIgnoreRules(giPath, relDir));
    }
    dirCache.set(relDir, out);
    return out;
  };
  return (relPath: string, isDir: boolean): boolean => {
    const parts = relPath.split("/");
    const dirs: string[] = [""];
    let cur = "";
    for (let i = 0; i < parts.length - 1; i++) {
      cur = cur ? `${cur}/${parts[i]!}` : parts[i]!;
      dirs.push(cur);
    }
    let ignored = false;
    for (const d of dirs) {
      for (const r of loadDirRules(d)) {
        if (matchesGitIgnoreRule(r, relPath, isDir)) ignored = !r.negated;
      }
    }
    return ignored;
  };
}

function walkFilesSorted(
  rootReal: string,
  rootAbs: string,
  dirPath: string,
  excludes: readonly string[],
  out: string[],
  isGitIgnored?: (relPath: string, isDir: boolean) => boolean,
): void {
  const skip = (fullDir: string): boolean => {
    const rel = path.relative(rootAbs, fullDir).replaceAll("\\", "/");
    if (!rel) return false;
    return excludes.some((ex) => isRecursiveDirExclude(ex, rel)) || Boolean(isGitIgnored?.(rel, true));
  };
  walkRepoFilesSafe(rootReal, dirPath, out, new Set([".git"]), skip);
}

export function collectSourceFiles(repoRoot: string, contract: JsonObject): string[] {
  const rawRoots = contract.scan_roots ?? DEFAULT_SCAN_ROOTS;
  const rawExts = contract.scan_extensions ?? DEFAULT_SCAN_EXTENSIONS;
  const rawExcludes = contract.scan_excludes ?? DEFAULT_SCAN_EXCLUDES;
  if (!Array.isArray(rawRoots) || !Array.isArray(rawExts) || !Array.isArray(rawExcludes)) {
    return [];
  }
  const roots = getContractRoots(contract, true);
  const exts = new Set(rawExts.filter((e): e is string => typeof e === "string" && e.trim().length > 0));
  const excludes = rawExcludes.filter((ex): ex is string => typeof ex === "string" && ex.trim().length > 0);
  const rootAbs = path.resolve(repoRoot);
  const rootReal = fs.existsSync(rootAbs) ? fs.realpathSync(rootAbs) : rootAbs;
  const isGitIgnored = createGitIgnoreMatcher(rootReal, rootAbs);
  const found = new Set<string>();

  const consider = (fullPath: string): void => {
    if (!exts.has(path.extname(fullPath))) return;
    const rel = path.relative(rootAbs, fullPath).replaceAll("\\", "/");
    if (!rel || isRelativeEscape(rel)) return;
    if (!excludes.some((ex) => matchGlob(rel, ex)) && !isGitIgnored(rel, false)) found.add(rel);
  };

  for (const r of roots) {
    const base = safeRepoBase(rootAbs, r);
    if (!base || !fs.existsSync(base)) continue;
    const st = fs.statSync(base);
    if (st.isFile()) {
      consider(base);
    } else if (st.isDirectory()) {
      const files: string[] = [];
      walkFilesSorted(rootReal, rootAbs, base, excludes, files, isGitIgnored);
      for (const f of files) consider(f);
    }
  }
  return [...found].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const UNSCANNED_SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "coverage", "vendor", "_vendor",
  "third_party", "third-party", "3rdparty", "extern", "external",
  "docs", "doc", "examples", "example", "benchmarks", "benchmark", "scripts",
  "tests", "test", "__tests__", "venv", ".venv", "env", "__pycache__", "htmlcov", "site-packages",
]);

function dirContainsExtension(
  rootReal: string,
  rootAbs: string,
  dirPath: string,
  exts: ReadonlySet<string>,
  excludes: readonly string[],
  isGitIgnored: (rel: string, isDir: boolean) => boolean,
  maxDepth: number,
  visited = new Set<string>(),
): boolean {
  let real: string;
  try {
    real = fs.realpathSync(dirPath);
    if (visited.has(real)) return false;
    visited.add(real);
  } catch {
    // allow-swallow unreadable directory skipped
    return false;
  }
  const relFromReal = path.relative(rootReal, real);
  if (relFromReal && isRelativeEscape(relFromReal)) return false;
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    // allow-swallow unreadable directory skipped
    return false;
  }
  for (const ent of ents) {
    if (ent.name.startsWith(".") || ent.isSymbolicLink()) continue;
    const full = path.join(dirPath, ent.name);
    const rel = path.relative(rootAbs, full).replaceAll("\\", "/");
    if (!rel || isRelativeEscape(rel)) continue;
    if (ent.isFile() && exts.has(path.extname(ent.name)) && !excludes.some((ex) => matchGlob(rel, ex)) && !isGitIgnored(rel, false)) {
      return true;
    }
    if (
      ent.isDirectory() &&
      maxDepth > 0 &&
      !UNSCANNED_SKIP_DIRS.has(ent.name) &&
      !excludes.some((ex) => isRecursiveDirExclude(ex, rel)) &&
      !isGitIgnored(rel, true) &&
      dirContainsExtension(rootReal, rootAbs, full, exts, excludes, isGitIgnored, maxDepth - 1, visited)
    ) {
      return true;
    }
  }
  return false;
}

/** Detect top-level repo directories containing source files outside `scan_roots` / `test_roots` (non-blocking check notice). */
export function findUnscannedSourceDirs(repoRoot: string, contract: JsonObject): string[] {
  const roots = getContractRoots(contract, true).map((r) => r.replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/\/+$/, ""));
  if (roots.length === 0 || roots.includes(".") || roots.includes("")) return [];
  const rawExts = contract.scan_extensions ?? DEFAULT_SCAN_EXTENSIONS;
  const rawExcludes = contract.scan_excludes ?? DEFAULT_SCAN_EXCLUDES;
  if (!Array.isArray(rawExts) || !Array.isArray(rawExcludes)) return [];
  const exts = new Set(rawExts.filter((e): e is string => typeof e === "string" && e.trim().length > 0));
  if (exts.size === 0) return [];
  const excludes = rawExcludes.filter((ex): ex is string => typeof ex === "string" && ex.trim().length > 0);
  const rootAbs = path.resolve(repoRoot);
  const rootReal = fs.existsSync(rootAbs) ? fs.realpathSync(rootAbs) : rootAbs;
  const isGitIgnored = createGitIgnoreMatcher(rootReal, rootAbs);
  const coveredTop = new Set(roots.map((r) => r.split("/")[0] ?? "").filter(Boolean));
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(rootAbs, { withFileTypes: true });
  } catch {
    // allow-swallow unreadable repo root skipped
    return [];
  }
  const found: string[] = [];
  for (const ent of ents) {
    if (!ent.isDirectory() || ent.isSymbolicLink() || ent.name.startsWith(".")) continue;
    if (UNSCANNED_SKIP_DIRS.has(ent.name) || coveredTop.has(ent.name)) continue;
    if (excludes.some((ex) => isRecursiveDirExclude(ex, ent.name)) || isGitIgnored(ent.name, true)) continue;
    if (dirContainsExtension(rootReal, rootAbs, path.join(rootAbs, ent.name), exts, excludes, isGitIgnored, 4)) {
      found.push(ent.name);
    }
  }
  return found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function stripNonCommentStrings(src: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    const nx = src[i + 1] ?? "";
    if (ch === "#" || (ch === "/" && nx === "/")) {
      const nl = src.indexOf("\n", i);
      const end = nl === -1 ? src.length : nl;
      out.push(src.slice(i, end));
      i = end;
      continue;
    }
    if ((ch === '"' || ch === "'") && nx === ch && (src[i + 2] ?? "") === ch) {
      const q3 = ch.repeat(3);
      out.push("   ");
      i += 3;
      while (i < src.length && src.slice(i, i + 3) !== q3) {
        if (src[i] === "\\" && i + 1 < src.length) { out.push(src[i + 1] === "\n" ? " \n" : "  "); i += 2; continue; }
        out.push(src[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      if (src.slice(i, i + 3) === q3) { out.push("   "); i += 3; }
      continue;
    }
    if (ch === '"' || ch === "`" || (ch === "'" && (i === 0 || !/[A-Za-z0-9_]/.test(src[i - 1]!)))) {
      out.push(" ");
      i += 1;
      while (i < src.length) {
        const c = src[i]!;
        if (c === "\\" && i + 1 < src.length) { out.push(src[i + 1] === "\n" ? " \n" : "  "); i += 2; continue; }
        if (c === "\n" && ch !== "`") { out.push("\n"); i += 1; break; }
        out.push(c === "\n" ? "\n" : " ");
        i += 1;
        if (c === ch) break;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

export function scanExtraCoupledFiles(repoRoot: string, contract: JsonObject): { readonly file: string; readonly line: number; readonly id: string }[] {
  const rawExtra = contract.coupled_extra_globs ?? [];
  if (!Array.isArray(rawExtra)) return [];
  const rootAbs = path.resolve(repoRoot);
  const rootReal = fs.existsSync(rootAbs) ? fs.realpathSync(rootAbs) : rootAbs;
  const seen = new Set<string>();
  const hits: { readonly file: string; readonly line: number; readonly id: string }[] = [];

  for (const g of rawExtra) {
    if (typeof g !== "string" || !g.trim() || g.startsWith("/") || g.startsWith("\\") || path.isAbsolute(g) || globHasTraversal(g)) {
      continue;
    }
    const normG = g.replaceAll("\\", "/");
    const wildIdx = normG.search(/[*?[\]]/);
    let prefix = "";
    if (wildIdx === -1) {
      prefix = normG.replace(/\/+$/, "");
    } else {
      const before = normG.slice(0, wildIdx);
      const lastSlash = before.lastIndexOf("/");
      prefix = lastSlash === -1 ? "" : before.slice(0, lastSlash);
    }
    const base = prefix ? safeRepoBase(rootAbs, prefix) : rootAbs;
    if (!base || !fs.existsSync(base)) continue;
    const st = fs.statSync(base);
    const cands: string[] = [];
    if (st.isFile()) cands.push(base);
    else if (st.isDirectory()) walkRepoFilesSafe(rootReal, base, cands);
    for (const p of cands) {
      if (seen.has(p)) continue;
      const rel = path.relative(rootAbs, p).replaceAll("\\", "/");
      if (!rel || isRelativeEscape(rel) || !matchGlob(rel, g)) continue;
      seen.add(p);
      const lines = stripNonCommentStrings(fs.readFileSync(p, "utf-8")).split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const m = GENERIC_COUPLED_RE.exec(lines[i] ?? "");
        if (m) {
          const cid = (m[1] ?? "").trim().split(/\s+/)[0] ?? "";
          hits.push({ file: rel, line: i + 1, id: cid });
        }
      }
    }
  }
  return hits;
}
