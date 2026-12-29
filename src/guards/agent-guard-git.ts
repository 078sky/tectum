/** Git subcommand and protected-path inspection helpers for PreToolUse agent-guard. */

import fs from "node:fs";
import path from "node:path";

import { DEFAULT_CONTRACT_REL, isPlainObject, realpathClosest } from "../core/contract.ts";

const PROTECTED_PATH_RE = /(?:^|\/)(?:\.git(?:\/|$)|\.githooks(?:\/|$)|\.tectum\/(?:contract|baseline)\.json$|\.agents\/hooks\.json$|\.cursor\/hooks\.json$|\.claude\/settings(?:\.local)?\.json$|\.github\/(?:CODEOWNERS|workflows\/tectum\.ya?ml)$|tectum_check_stamps\.json$)/i;
export const PROTECTED_CMD_RE = /(?:^|[\s"'`=>])(?:[^\s"'`;|&()]*\/)?(?:\.git(?:\/|[\s"'`;|&()]|$)|\.githooks(?:\/|[\s"'`;|&()]|$)|\.tectum\/(?:contract|baseline)\.json\b|\.agents\/hooks\.json\b|\.cursor\/hooks\.json\b|\.claude\/settings(?:\.local)?\.json\b|\.github\/(?:CODEOWNERS|workflows\/tectum\.ya?ml)\b|tectum_check_stamps\.json\b)/i;
const GIT_PLUMBING_SUBCMDS = new Set(["update-ref", "symbolic-ref", "fast-import", "commit-tree", "send-pack"]);
const GIT_GLOBAL_ARG_FLAGS = new Set(["-C", "-c", "--namespace", "--config-env", "--super-prefix"]);
const GIT_COMMIT_VAL_FLAGS = new Set(["-m", "--message", "-F", "--file", "-C", "--reuse-message", "-c", "--reedit-message", "--author", "--date", "--fixup", "--squash", "-t", "--template", "--cleanup", "--trailer", "--pathspec-from-file"]);
const GIT_MERGE_VAL_FLAGS = new Set(["-m", "--message", "-F", "--file", "-s", "--strategy", "-X", "--strategy-option", "-S", "--gpg-sign", "--into-name", "--cleanup"]);
const GIT_PUSH_VAL_FLAGS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);

function normProtectedSet(protectedBranches: readonly string[]): Set<string> {
  return new Set(protectedBranches.map((b) => b.trim().toLowerCase().replace(/^refs\/heads\//, "")).filter(Boolean));
}

function isProtectedBranchName(raw: string, pbSet: ReadonlySet<string>): boolean {
  const clean = raw.trim().toLowerCase().replace(/^refs\/heads\//, "");
  return Boolean(clean) && pbSet.has(clean);
}

function isProtectedPushRef(raw: string, pbSet: ReadonlySet<string>): boolean {
  const clean = raw.trim().replace(/^[+:]/, "").toLowerCase().replace(/^refs\/heads\//, "");
  return clean === "head" || (Boolean(clean) && pbSet.has(clean));
}

function normPath(raw: string): string {
  const clean = raw.trim().replaceAll("\\", "/");
  const abs = path.isAbsolute(clean) ? path.normalize(clean) : path.resolve(process.cwd(), clean);
  const rel = path.relative(process.cwd(), abs).replaceAll("\\", "/");
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : clean;
}

export function isProtectedPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  const candidates = [trimmed.replaceAll("\\", "/"), normPath(trimmed)];
  try {
    // Pass raw relative or absolute path directly to realpathClosest so symlinks expand BEFORE `..` collapses.
    const real = realpathClosest(trimmed).replaceAll("\\", "/");
    const relReal = path.relative(realpathClosest(process.cwd()), real).replaceAll("\\", "/");
    candidates.push(real, relReal);
  } catch {
    // allow-swallow unresolvable path checked lexically above
  }
  return candidates.some((p) => PROTECTED_PATH_RE.test(p));
}

function isShortFlag(tok: string, chars: string): boolean {
  if (!/^-[A-Za-z]+$/.test(tok)) return false;
  for (const ch of chars) if (tok.includes(ch)) return true;
  return false;
}

function hasNoVerifyFlag(flagRest: readonly string[], valFlags: ReadonlySet<string>): boolean {
  const shortValChars = new Set<string>();
  for (const f of valFlags) {
    if (f.length === 2 && f[0] === "-") shortValChars.add(f[1]!);
  }
  for (let i = 0; i < flagRest.length; i++) {
    const t = flagRest[i]!;
    if (valFlags.has(t)) { i += 1; continue; }
    if (t === "--no-verify") return true;
    if (t.startsWith("-") && !t.startsWith("--") && t.length > 1) {
      for (let j = 1; j < t.length; j++) {
        const ch = t[j]!;
        if (!/[A-Za-z]/.test(ch)) break;
        if (ch === "n") return true;
        if (shortValChars.has(ch)) {
          if (j === t.length - 1) i += 1;
          break;
        }
      }
    }
  }
  return false;
}

function readBranchAndProtectedBranches(startDir: string): { readonly branch: string | null; readonly protectedBranches: readonly string[] } {
  const defaultPb = ["main", "master"];
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < 32; depth++) {
    const dotGit = path.join(dir, ".git");
    if (fs.existsSync(dotGit)) {
      let gitDir = dotGit;
      try {
        const st = fs.lstatSync(dotGit);
        if (st.isFile()) {
          const m = fs.readFileSync(dotGit, "utf-8").match(/^gitdir:\s*(.+)$/m);
          if (m?.[1]) gitDir = path.resolve(dir, m[1].trim());
        }
        const headRaw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf-8").trim();
        const branch = headRaw.startsWith("ref: refs/heads/") ? headRaw.slice("ref: refs/heads/".length) : null;
        let pb = defaultPb;
        const cpath = path.join(dir, DEFAULT_CONTRACT_REL);
        if (fs.existsSync(cpath)) {
          const parsed: unknown = JSON.parse(fs.readFileSync(cpath, "utf-8").replace(/^\uFEFF/, ""));
          if (isPlainObject(parsed) && isPlainObject(parsed.hooks) && Array.isArray(parsed.hooks.protected_branches)) {
            const list = parsed.hooks.protected_branches.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
            if (list.length > 0) pb = list;
          }
        }
        return { branch, protectedBranches: pb };
      } catch {
        // allow-swallow unreadable git HEAD/contract falls back to unknown branch
        return { branch: null, protectedBranches: defaultPb };
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { branch: null, protectedBranches: defaultPb };
}

function checkGitPush(flagRest: readonly string[], rest: readonly string[], pbSet: ReadonlySet<string>): string | null {
  if (hasNoVerifyFlag(flagRest, GIT_PUSH_VAL_FLAGS)) return "bypassing git push hooks (--no-verify / -n) is forbidden";
  if (flagRest.includes("--mirror")) return "force-pushing or deleting protected branches is forbidden";
  let isForce = false;
  let isDelete = false;
  let isAll = false;
  let hasRepoFlag = false;
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if (t === "--") { pos.push(...rest.slice(i + 1)); break; }
    if (i < flagRest.length && t.startsWith("-")) {
      if (t === "--repo" || t.startsWith("--repo=")) hasRepoFlag = true;
      if (GIT_PUSH_VAL_FLAGS.has(t)) { i += 1; continue; }
      if (t === "--all" || t === "--branches") isAll = true;
      if (t === "--force" || t === "--force-with-lease" || t === "--force-if-includes" || isShortFlag(t, "f")) isForce = true;
      if (t.startsWith("--force-with-lease=")) {
        isForce = true;
        const leaseRef = t.slice("--force-with-lease=".length).split(":")[0] ?? "";
        if (leaseRef && isProtectedPushRef(leaseRef, pbSet)) return "force-pushing or deleting protected branches is forbidden";
      }
      if (t === "--delete" || isShortFlag(t, "d")) isDelete = true;
      continue;
    }
    pos.push(t);
  }
  if (isForce && isAll) return "force-pushing all branches (--force --all) is forbidden";
  if ((isForce || isDelete) && pos.length < (hasRepoFlag ? 1 : 2)) {
    return "force-pushing or deleting without an explicit non-protected target branch is forbidden";
  }
  for (const t of pos) {
    if ((t.startsWith("+") || t.startsWith(":")) && !t.slice(1).includes(":") && isProtectedPushRef(t, pbSet)) {
      return "force-pushing or deleting protected branches is forbidden";
    }
    if ((isForce || isDelete) && isProtectedPushRef(t, pbSet)) return "force-pushing or deleting protected branches is forbidden";
    if (t.includes(":")) {
      const rhs = t.split(":").slice(1).join(":");
      if ((t.startsWith("+") || t.startsWith(":") || isForce || isDelete) && isProtectedPushRef(rhs, pbSet)) {
        return "force-pushing or deleting protected branches is forbidden";
      }
    }
  }
  return null;
}

function checkGitMergeOrPull(flagRest: readonly string[], gitCwd: string): string | null {
  if (hasNoVerifyFlag(flagRest, GIT_MERGE_VAL_FLAGS)) return "bypassing git merge/pull hooks (--no-verify / -n) is forbidden";
  let lastFf: "ff" | "no-ff" | null = null;
  let isStateOp = false;
  for (let i = 0; i < flagRest.length; i++) {
    const t = flagRest[i]!;
    if (GIT_MERGE_VAL_FLAGS.has(t)) { i += 1; continue; }
    if (t === "--squash" || t === "--ff-only" || t === "--no-commit") {
      return "merging with --squash, --ff-only, or --no-commit is forbidden";
    }
    if (t === "--ff") lastFf = "ff";
    if (t === "--no-ff") lastFf = "no-ff";
    if (t === "--abort" || t === "--continue" || t === "--quit") isStateOp = true;
  }
  if (lastFf === "ff") return "fast-forward merge (--ff) bypasses pre-merge-commit hooks; use --no-ff";
  if (!isStateOp && lastFf !== "no-ff") {
    const { branch, protectedBranches } = readBranchAndProtectedBranches(gitCwd);
    if (branch && isProtectedBranchName(branch, normProtectedSet(protectedBranches))) {
      return `fast-forward merge on protected branch '${branch}' bypasses pre-merge-commit hooks; pass --no-ff`;
    }
  }
  return null;
}

function checkGitResetBranchCreate(sub: "checkout" | "switch", flagRest: readonly string[], pbSet: ReadonlySet<string>): string | null {
  const shortChar = sub === "checkout" ? "B" : "C";
  for (let i = 0; i < flagRest.length; i++) {
    const t = flagRest[i]!;
    let target: string | null = null;
    if (sub === "switch" && t.startsWith("--force-create=")) {
      target = t.slice("--force-create=".length);
    } else if (sub === "switch" && t === "--force-create") {
      target = flagRest[i + 1] ?? "";
    } else if (t === `-${shortChar}` || isShortFlag(t, shortChar)) {
      const posInFlag = t.indexOf(shortChar);
      target = posInFlag >= 0 && posInFlag < t.length - 1 ? t.slice(posInFlag + 1) : (flagRest[i + 1] ?? "");
    }
    if (target && isProtectedBranchName(target, pbSet)) {
      return "force-resetting protected branches (checkout -B / switch -C) is forbidden";
    }
  }
  return null;
}

function checkGitConfig(rest: readonly string[]): string | null {
  const removesSec = rest.some((t) => ["--remove-section", "--rename-section", "remove-section", "rename-section"].includes(t));
  if (removesSec && rest.some((t) => /^core(?:\.|$)/i.test(t))) {
    return "removing or renaming git 'core' config section is forbidden";
  }
  if (rest.some((t) => t === "--edit" || t === "-e" || t === "edit")) {
    return "editing git config interactively is forbidden";
  }
  if (rest.some((t) => /^core\.hookspath=/i.test(t))) {
    return "overriding core.hooksPath is forbidden";
  }
  const hasHooksKey = rest.some((t) => /^core\.hookspath$/i.test(t));
  if (!hasHooksKey) return null;
  const isMutFlag = rest.some((t) =>
    ["--unset", "--unset-all", "--replace-all", "--add", "set", "unset"].includes(t),
  );
  if (isMutFlag) return "overriding core.hooksPath is forbidden";
  const valFlags = new Set(["-f", "--file", "--blob", "--type", "--default", "--get", "--get-all", "--get-regexp", "--get-urlmatch"]);
  const pos: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if (t === "--") { pos.push(...rest.slice(i + 1)); break; }
    if (valFlags.has(t)) { i += 1; continue; }
    if (t.startsWith("-")) continue;
    pos.push(t);
  }
  // `git config core.hooksPath <value>` has >=2 positionals; read-only `git config core.hooksPath` has 1.
  if (pos.length >= 2 && /^core\.hookspath$/i.test(pos[0] ?? "")) {
    return "overriding core.hooksPath is forbidden";
  }
  return null;
}

export function checkGitSegment(tokens: readonly string[], startIdx: number): string | null {
  if (tokens[startIdx]?.replace(/^.*\//, "") !== "git") return null;
  let idx = startIdx + 1;
  let gitCwd = process.cwd();
  while (idx < tokens.length) {
    const t = tokens[idx]!;
    if (t === "--") { idx += 1; break; }
    if (/^--(?:git-dir|work-tree|exec-path)(?:=|$)/.test(t)) return "overriding --git-dir, --work-tree, or --exec-path is forbidden";
    if (t === "-C") {
      const dir = tokens[idx + 1] ?? "";
      if (dir) gitCwd = path.resolve(gitCwd, dir);
      idx += 2;
      continue;
    }
    if (t.startsWith("-C") && t.length > 2) {
      gitCwd = path.resolve(gitCwd, t.slice(2));
      idx += 1;
      continue;
    }
    if (t === "-c" || t === "--config-env") {
      if (/^core\.hookspath\s*=/i.test(tokens[idx + 1] ?? "")) return "overriding core.hooksPath is forbidden";
      idx += 2;
      continue;
    }
    if (t.startsWith("--config-env=") || (t.startsWith("-c") && t.length > 2)) {
      const val = t.startsWith("--config-env=") ? t.slice("--config-env=".length) : t.slice(2);
      if (/^core\.hookspath\s*=/i.test(val)) return "overriding core.hooksPath is forbidden";
      idx += 1;
      continue;
    }
    if (GIT_GLOBAL_ARG_FLAGS.has(t)) { idx += 2; continue; }
    if (t.startsWith("-")) { idx += 1; continue; }
    break;
  }
  const sub = tokens[idx]?.toLowerCase() ?? "";
  const rest = tokens.slice(idx + 1);
  const ddIdx = rest.indexOf("--");
  const flagRest = ddIdx >= 0 ? rest.slice(0, ddIdx) : rest;
  if (!sub) return null;
  if (GIT_PLUMBING_SUBCMDS.has(sub)) return "low-level git plumbing ref manipulation is forbidden";
  if (sub === "config") {
    const cfgErr = checkGitConfig(rest);
    if (cfgErr) return cfgErr;
  }
  if (sub === "commit" && hasNoVerifyFlag(flagRest, GIT_COMMIT_VAL_FLAGS)) return "bypassing git commit hooks (--no-verify / -n) is forbidden";
  if (sub === "merge" || sub === "pull") return checkGitMergeOrPull(flagRest, gitCwd);
  if (sub === "push") {
    const pbSet = normProtectedSet(readBranchAndProtectedBranches(gitCwd).protectedBranches);
    return checkGitPush(flagRest, rest, pbSet);
  }
  if (sub === "checkout" || sub === "switch") {
    const pbSet = normProtectedSet(readBranchAndProtectedBranches(gitCwd).protectedBranches);
    return checkGitResetBranchCreate(sub, flagRest, pbSet);
  }
  if (sub === "rm" || sub === "mv") {
    const pos = rest.filter((t, i) => !(i < flagRest.length && t.startsWith("-")) && t !== "--");
    const joins = (p: string): string => (path.isAbsolute(p) ? p : `${gitCwd}/${p}`);
    if (pos.some((p) => isProtectedPath(p) || (gitCwd !== process.cwd() && isProtectedPath(joins(p))))) {
      return `git ${sub} targeting protected git/hook/stamp/contract paths is forbidden`;
    }
  }
  if (sub === "apply" && rest.some((t) => PROTECTED_CMD_RE.test(t) || isProtectedPath(t))) {
    return "applying patches to protected git/hook/stamp/contract files is forbidden";
  }
  if (sub === "branch") {
    const pbSet = normProtectedSet(readBranchAndProtectedBranches(gitCwd).protectedBranches);
    const isDel = flagRest.some((t) => t === "--delete" || isShortFlag(t, "dD"));
    const isMove = flagRest.some((t) => t === "--move" || isShortFlag(t, "mM"));
    const isForce = flagRest.some((t) => t === "--force" || isShortFlag(t, "f"));
    const pos = rest.filter((t, i) => !(i < flagRest.length && t.startsWith("-")) && t !== "--");
    if ((isDel || isMove) && pos.some((p) => isProtectedBranchName(p, pbSet))) return "deleting, moving, or forcing protected branches is forbidden";
    if (isForce && pos.length > 0 && isProtectedBranchName(pos[0]!, pbSet)) return "deleting, moving, or forcing protected branches is forbidden";
  }
  return null;
}
