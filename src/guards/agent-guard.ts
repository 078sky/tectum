// @capability: guards.agent
/** Pragmatic PreToolUse seatbelt for cooperative coding agents (Antigravity / Claude Code / Cursor compatible). */

import fs from "node:fs";
import path from "node:path";

import { DEFAULT_CONTRACT_REL, isPlainObject, realpathClosest } from "../core/contract.ts";

export interface GuardDecision {
  readonly decision: "allow" | "deny";
  readonly reason?: string;
  readonly permission?: "allow" | "deny";
  readonly user_message?: string;
  readonly agent_message?: string;
  readonly hookSpecificOutput?: {
    readonly hookEventName: "PreToolUse";
    readonly permissionDecision: "deny";
    readonly permissionDecisionReason: string;
  };
}

const SHELL_EXEC_TOOLS = new Set(["run_command", "Bash", "bash", "execute_command", "Shell"]);
const FILE_WRITE_TOOLS = new Set([
  "write_file", "edit_file", "write_to_file", "replace_file_content", "multi_replace_file_content",
  "Write", "Edit", "MultiEdit", "NotebookEdit", "Delete", "StrReplace", "delete_file", "apply_patch", "ApplyPatch",
]);
const PATH_ARG_KEYS = ["TargetFile", "AbsolutePath", "file_path", "filePath", "notebook_path", "path", "Path", "target_file", "file"] as const;
const PATCH_ARG_KEYS = ["patch", "input", "Patch", "diff", "content", "Content"] as const;

const PROTECTED_PATH_RE = /(?:^|\/)(?:\.git(?:\/|$)|\.githooks(?:\/|$)|\.tectum\/contract\.json$|\.agents\/hooks\.json$|\.cursor\/hooks\.json$|\.claude\/settings(?:\.local)?\.json$|tectum_check_stamps\.json$)/i;
const PROTECTED_CMD_RE = /(?:^|[\s"'`=>])(?:[^\s"'`;|&()]*\/)?(?:\.git(?:\/|[\s"'`;|&()]|$)|\.githooks(?:\/|[\s"'`;|&()]|$)|\.tectum\/contract\.json\b|\.agents\/hooks\.json\b|\.cursor\/hooks\.json\b|\.claude\/settings(?:\.local)?\.json\b|tectum_check_stamps\.json\b)/i;
const PROTECTED_REDIR_RE = /(?:\d*(?:>>?|>\||<>))\s*["']?(?:[^\s"'`;|&()]*\/)?(?:\.git(?:\/|$|\s|["'])|\.githooks(?:\/|$|\s|["'])|\.tectum\/contract\.json\b|\.agents\/hooks\.json\b|\.cursor\/hooks\.json\b|\.claude\/settings(?:\.local)?\.json\b|tectum_check_stamps\.json\b)/i;
const ENV_BYPASS_RE = /\b(?:GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_EXEC_PATH|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_NOSYSTEM)\s*=|\b(?:HUSKY|LEFTHOOK)\s*=\s*(?:0|false)\b|\bstamp[-_]write\b/i;
const PROTECTED_REF_RE = /^(?:[+:]?)(?:refs\/heads\/)?(?:main|master|HEAD)$/i;
const PROTECTED_BRANCH_RE = /^(?:refs\/heads\/)?(?:main|master)$/i;
const GIT_PLUMBING_SUBCMDS = new Set(["update-ref", "symbolic-ref", "fast-import", "commit-tree", "send-pack"]);
const GIT_GLOBAL_ARG_FLAGS = new Set(["-C", "-c", "--namespace", "--config-env", "--super-prefix"]);
const GIT_COMMIT_VAL_FLAGS = new Set(["-m", "--message", "-F", "--file", "-C", "--reuse-message", "-c", "--reedit-message", "--author", "--date", "--fixup", "--squash", "-t", "--template", "--cleanup", "--trailer", "--pathspec-from-file"]);
const GIT_MERGE_VAL_FLAGS = new Set(["-m", "--message", "-F", "--file", "-s", "--strategy", "-X", "--strategy-option", "-S", "--gpg-sign", "--into-name", "--cleanup"]);
const GIT_PUSH_VAL_FLAGS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
const SHELL_PREFIX_KEYWORDS = new Set(["env", "command", "sudo", "time", "exec", "builtin", "nohup", "nice", "!", "then", "do", "else", "elif", "if"]);
const SHELL_WRAPPER_VAL_FLAGS = new Set(["-u", "-C", "-n", "-a", "-S", "-g", "-h", "-p", "-r", "-t"]);
const SIMPLE_WRITE_BINS = new Set(["rm", "rmdir", "unlink", "mv", "cp", "ln", "chmod", "chown", "truncate", "tee", "patch", "dd"]);
const INLINE_SCRIPT_WRITE_RE = /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|rmSync|rmdirSync|unlink|unlinkSync|rename|renameSync|copyFile|copyFileSync|truncate|truncateSync|chmod|chmodSync|write_text|write_bytes|writelines|remove|rmtree|replace|shutil\.move|shutil\.copy|File\.write|File\.delete|File\.unlink|File\.rename|FileUtils\.(?:rm|mv|cp))\b|\bopenSync\s*\([^)]*["'][wa+]|\bopen\s*\([^)]*,\s*["'][^"']*[wa+>]|\bopen\s*\([^)]*mode\s*=\s*["'][^"']*[wa+]|\.(?:write|unlink|truncate|rename)\s*\(/i;

function allow(cursorFormat: boolean): GuardDecision {
  return cursorFormat ? { decision: "allow", permission: "allow" } : { decision: "allow" };
}

function deny(reason: string, cursorFormat: boolean): GuardDecision {
  return {
    decision: "deny",
    reason,
    ...(cursorFormat ? { permission: "deny" as const, user_message: reason, agent_message: reason } : {}),
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  };
}

function normPath(raw: string): string {
  const clean = raw.trim().replaceAll("\\", "/");
  const abs = path.isAbsolute(clean) ? path.normalize(clean) : path.resolve(process.cwd(), clean);
  const rel = path.relative(process.cwd(), abs).replaceAll("\\", "/");
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : clean;
}

function isProtectedPath(rawPath: string): boolean {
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

function pkgJsonHasLocalTectumOverride(rawText: string): boolean {
  return /["'](?:@078sky\/)?tectum["']\s*:\s*["'](?:file:|link:|portal:|patch:|workspace:|git\+file:|\.\.?\/|\/|~\/)/i.test(rawText);
}

function collectBodyParts(args: Record<string, unknown>): string[] {
  const keys = ["Content", "content", "CodeContent", "Replacement", "ReplacementContent", "new_string", "new_str", ...PATCH_ARG_KEYS];
  const out = [...new Set(keys)].map((k) => (typeof args[k] === "string" ? args[k]! : "")).filter(Boolean);
  for (const arrKey of ["Edits", "edits", "ReplacementChunks"] as const) {
    const arr = args[arrKey];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!isPlainObject(item)) continue;
      for (const fk of ["Replacement", "ReplacementContent", "new_string", "new_str"] as const) {
        if (typeof item[fk] === "string" && item[fk]) out.push(item[fk]!);
      }
    }
  }
  return out;
}

function unwrapPatchTarget(raw: string, stripDiffPrefix: boolean): string {
  let cleaned = raw.replace(/\t.*$/, "").trim();
  if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
    const quote = cleaned[0]!;
    cleaned = cleaned.slice(1, -1);
    if (quote === '"') {
      cleaned = cleaned.replace(/\\([\\"'tnr])/g, (_, ch: string) => (ch === "t" ? "\t" : ch === "n" ? "\n" : ch === "r" ? "\r" : ch));
    }
  }
  if (stripDiffPrefix) cleaned = cleaned.replace(/^(?:a|b)\//, "");
  return cleaned.trim();
}

function checkFileWriteArgs(tool: string, args: Record<string, unknown>): string | null {
  const targets: string[] = [];
  for (const k of PATH_ARG_KEYS) {
    if (typeof args[k] === "string" && args[k]!.trim()) targets.push(args[k]!.trim());
  }
  if (tool === "apply_patch" || tool === "ApplyPatch") {
    for (const k of PATCH_ARG_KEYS) {
      if (typeof args[k] !== "string") continue;
      for (const m of args[k]!.matchAll(/^(\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+|\*\*\*\s+Move\s+to:\s+|rename\s+(?:from|to)\s+|\+\+\+\s+|---\s+)(.+)$/gm)) {
        const hdr = m[1] ?? "";
        const stripAb = hdr.startsWith("+++") || hdr.startsWith("---");
        const cleaned = unwrapPatchTarget(m[2] ?? "", stripAb);
        if (cleaned && cleaned !== "/dev/null") targets.push(cleaned);
      }
    }
  }
  if (targets.length === 0) return `missing target file path in ${tool} payload (fail-closed)`;
  const bodyParts = collectBodyParts(args);
  for (const t of targets) {
    if (isProtectedPath(t)) return `editing protected git/hook/stamp/contract path '${t}' is forbidden`;
    if (/(?:^|\/)package\.json$/i.test(t.replaceAll("\\", "/")) && bodyParts.some(pkgJsonHasLocalTectumOverride)) {
      return "pointing 'tectum' dependency to a local path in package.json is forbidden";
    }
  }
  return null;
}

/** Mask quoted string literals so commit messages mentioning flags/env vars do not false-trigger. */
function maskQuotedStrings(cmd: string): string {
  let out = "";
  let quote: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote === null) {
      if (ch === "\\" && i + 1 < cmd.length) { out += ch + cmd[++i]!; continue; }
      if (ch === "'" || ch === '"') { quote = ch; out += ch; continue; }
      out += ch;
    } else {
      if (quote === '"' && ch === "\\" && i + 1 < cmd.length) { out += "  "; i++; continue; }
      if (ch === quote) { quote = null; out += ch; continue; }
      out += " ";
    }
  }
  return out;
}

/** Split shell command into segments on unquoted separators (`;`, `&&`, `||`, `|`, `(`, `)`, `{`, `}`, `\n`, backticks). */
function splitShellSegments(raw: string, unquoted: string): { readonly raw: string; readonly unquoted: string }[] {
  const out: { readonly raw: string; readonly unquoted: string }[] = [];
  let start = 0;
  for (let i = 0; i <= unquoted.length; i++) {
    const ch = unquoted[i];
    const isPipeNotClobber = ch === "|" && unquoted[i - 1] !== ">";
    const isSep = i === unquoted.length || ch === ";" || ch === "&" || isPipeNotClobber || ch === "\n" || ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === "`";
    if (isSep) {
      const r = raw.slice(start, i).trim();
      const u = unquoted.slice(start, i).trim();
      if (u) out.push({ raw: r, unquoted: u });
      start = i + 1;
    }
  }
  return out;
}

/** Tokenize a shell segment into words, preserving explicit empty quoted strings (`""`). */
function tokenizeShellSegment(seg: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let hasTok = false;
  let quote: string | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote === null) {
      if (/\s/.test(ch)) { if (hasTok) { tokens.push(cur); cur = ""; hasTok = false; } continue; }
      if (ch === "\\" && i + 1 < seg.length) { cur += seg[++i]!; hasTok = true; continue; }
      if (ch === "'" || ch === '"') { quote = ch; hasTok = true; continue; }
      cur += ch;
      hasTok = true;
    } else {
      if (quote === '"' && ch === "\\" && i + 1 < seg.length) { cur += seg[++i]!; continue; }
      if (ch === quote) { quote = null; continue; }
      cur += ch;
    }
  }
  if (hasTok) tokens.push(cur);
  return tokens;
}

function skipShellPrefixes(tokens: readonly string[]): number {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { idx += 1; continue; }
    if (!SHELL_PREFIX_KEYWORDS.has(tok)) break;
    idx += 1;
    if (["env", "command", "sudo", "exec", "nice"].includes(tok)) {
      while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
        const fl = tokens[idx]!;
        idx += 1;
        if (fl === "--") break;
        if (SHELL_WRAPPER_VAL_FLAGS.has(fl) && idx < tokens.length) idx += 1;
      }
    }
  }
  return idx;
}

function isShortFlag(tok: string, chars: string): boolean {
  if (!/^-[A-Za-z]+$/.test(tok)) return false;
  for (const ch of chars) if (tok.includes(ch)) return true;
  return false;
}

function hasNoVerifyFlag(flagRest: readonly string[], valFlags: ReadonlySet<string>): boolean {
  for (let i = 0; i < flagRest.length; i++) {
    const t = flagRest[i]!;
    if (valFlags.has(t)) { i += 1; continue; }
    if (t === "--no-verify" || isShortFlag(t, "n")) return true;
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

function checkGitPush(flagRest: readonly string[], rest: readonly string[]): string | null {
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
        if (leaseRef && PROTECTED_REF_RE.test(leaseRef)) return "force-pushing or deleting protected branches is forbidden";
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
    if (/^[+:](?:refs\/heads\/)?(?:main|master|HEAD)$/i.test(t)) return "force-pushing or deleting protected branches is forbidden";
    if ((isForce || isDelete) && PROTECTED_REF_RE.test(t)) return "force-pushing or deleting protected branches is forbidden";
    if (t.includes(":")) {
      const rhs = t.split(":").slice(1).join(":");
      if ((t.startsWith("+") || t.startsWith(":") || isForce || isDelete) && PROTECTED_REF_RE.test(rhs)) {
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
    if (branch && protectedBranches.some((pb) => pb.trim().toLowerCase().replace(/^refs\/heads\//, "") === branch.toLowerCase())) {
      return `fast-forward merge on protected branch '${branch}' bypasses pre-merge-commit hooks; pass --no-ff`;
    }
  }
  return null;
}

function checkGitResetBranchCreate(sub: "checkout" | "switch", flagRest: readonly string[]): string | null {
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
    if (target && PROTECTED_BRANCH_RE.test(target)) {
      return "force-resetting protected branches (checkout -B / switch -C) is forbidden";
    }
  }
  return null;
}

function checkGitSegment(tokens: readonly string[], startIdx: number): string | null {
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
    if (rest.some((t) => /^core\.hookspath(?:=|\b|$)/i.test(t))) return "overriding core.hooksPath is forbidden";
    const removesSec = rest.some((t) => ["--remove-section", "--rename-section", "remove-section", "rename-section"].includes(t));
    if (removesSec && rest.some((t) => /^core(?:\.|$)/i.test(t))) return "removing or renaming git 'core' config section is forbidden";
  }
  if (sub === "commit" && hasNoVerifyFlag(flagRest, GIT_COMMIT_VAL_FLAGS)) return "bypassing git commit hooks (--no-verify / -n) is forbidden";
  if (sub === "merge" || sub === "pull") return checkGitMergeOrPull(flagRest, gitCwd);
  if (sub === "push") return checkGitPush(flagRest, rest);
  if (sub === "checkout" || sub === "switch") return checkGitResetBranchCreate(sub, flagRest);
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
    const isDel = flagRest.some((t) => t === "--delete" || isShortFlag(t, "dD"));
    const isMove = flagRest.some((t) => t === "--move" || isShortFlag(t, "mM"));
    const isForce = flagRest.some((t) => t === "--force" || isShortFlag(t, "f"));
    const pos = rest.filter((t, i) => !(i < flagRest.length && t.startsWith("-")) && t !== "--");
    if ((isDel || isMove) && pos.some((p) => PROTECTED_BRANCH_RE.test(p))) return "deleting, moving, or forcing protected branches is forbidden";
    if (isForce && pos.length > 0 && PROTECTED_BRANCH_RE.test(pos[0]!)) return "deleting, moving, or forcing protected branches is forbidden";
  }
  return null;
}

function sedHasInPlaceFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const t = args[i]!;
    if (t === "--") break;
    if (t === "-e" || t === "-f" || t === "--expression" || t === "--file") { i += 1; continue; }
    if (t === "-i" || t === "--in-place" || t.startsWith("--in-place=") || /^-[A-Za-z]*i/.test(t)) return true;
  }
  return false;
}

function isInlineScriptWrite(bin: string, args: readonly string[], rawSeg: string): boolean {
  const isNode = ["node", "bun", "deno", "tsx"].includes(bin) && args.some((a) => ["-e", "--eval", "-p", "--print"].includes(a));
  const isPy = /^python\d*(?:\.\d+)*$/i.test(bin) && args.some((a) => a === "-c");
  const isRuby = bin === "ruby" && args.some((a) => a === "-e");
  const isPerl = bin === "perl" && args.some((a) => a === "-e" || a === "-E" || /^-[A-Za-z]*[eEi]/.test(a));
  if (!isNode && !isPy && !isRuby && !isPerl) return false;
  if (isPerl && args.some((a) => /^-[A-Za-z]*i/.test(a))) return true;
  return INLINE_SCRIPT_WRITE_RE.test(rawSeg);
}

function checkSegmentProtectedWrite(rawSeg: string, tokens: readonly string[], startIdx: number): string | null {
  const bin = tokens[startIdx]?.replace(/^.*\//, "") ?? "";
  if (!bin || bin === "git") return null;
  const args = tokens.slice(startIdx + 1);
  const mentionsProtected = PROTECTED_CMD_RE.test(rawSeg) || args.some((a) => {
    const cand = bin === "dd" && a.startsWith("of=") ? a.slice(3) : a;
    return !cand.startsWith("-") && isProtectedPath(cand);
  });
  if (!mentionsProtected) return null;
  if (SIMPLE_WRITE_BINS.has(bin)) return "modifying or deleting protected git/hook/stamp/contract files from shell is forbidden";
  if (bin === "sed" && sedHasInPlaceFlag(args)) return "modifying protected git/hook/stamp/contract files with sed -i is forbidden";
  if (isInlineScriptWrite(bin, args, rawSeg)) return "modifying or deleting protected git/hook/stamp/contract files via inline script is forbidden";
  return null;
}

function segmentHasProtectedRedir(raw: string, unquoted: string): boolean {
  for (const m of raw.matchAll(new RegExp(PROTECTED_REDIR_RE.source, "gi"))) {
    if (m.index !== undefined && unquoted[m.index] === raw[m.index]) return true;
  }
  for (const m of unquoted.matchAll(/(?:\d*(?:>>?|>\||<>))\s*/g)) {
    if (m.index === undefined) continue;
    const start = m.index + m[0].length;
    const nextOp = unquoted.slice(start).search(/[<>]/);
    const target = tokenizeShellSegment(nextOp >= 0 ? raw.slice(start, start + nextOp) : raw.slice(start))[0];
    if (target && !target.startsWith("&") && isProtectedPath(target)) return true;
  }
  return false;
}

function checkShellCommand(cmd: string): string | null {
  const trimmed = cmd.trim();
  if (!trimmed) return null;
  const unquoted = maskQuotedStrings(trimmed);
  if (ENV_BYPASS_RE.test(unquoted)) return "overriding git hook/repo environment variables or forging stamps is forbidden";
  for (const seg of splitShellSegments(trimmed, unquoted)) {
    if (segmentHasProtectedRedir(seg.raw, seg.unquoted)) return "modifying or deleting protected git/hook/stamp/contract files from shell is forbidden";
    const tokens = tokenizeShellSegment(seg.raw);
    const startIdx = skipShellPrefixes(tokens);
    const gitErr = checkGitSegment(tokens, startIdx);
    if (gitErr) return gitErr;
    const writeErr = checkSegmentProtectedWrite(seg.raw, tokens, startIdx);
    if (writeErr) return writeErr;
  }
  if (/(?:^|[\s"'`=>])(?:[^\s"'`;|&]*\/)?package\.json\b/i.test(trimmed) && pkgJsonHasLocalTectumOverride(trimmed)) {
    return "pointing 'tectum' dependency to a local path in package.json is forbidden";
  }
  return null;
}

function isCursorPayload(payload: unknown, formatOpt?: "auto" | "claude" | "cursor"): boolean {
  if (formatOpt === "cursor") return true;
  if (formatOpt === "claude" || !isPlainObject(payload)) return false;
  return payload.hook_event_name === "preToolUse" || payload.hook_event_name === "beforeShellExecution" || (typeof payload.cursor_version === "string" && payload.hook_event_name !== "PreToolUse");
}

function extractPayload(payload: unknown): { readonly tool: string; readonly args: Record<string, unknown>; readonly err: string | null } {
  if (!isPlainObject(payload)) return { tool: "", args: {}, err: "PreToolUse payload must be a JSON object (fail-closed)" };
  if (payload.hook_event_name === "beforeShellExecution" && typeof payload.command === "string") {
    return { tool: "Shell", args: { command: payload.command }, err: null };
  }
  const tool = typeof payload.tool_name === "string" ? payload.tool_name : typeof payload.tool === "string" ? payload.tool : typeof payload.name === "string" ? payload.name : "";
  if (!tool) return { tool: "", args: {}, err: "missing tool_name in PreToolUse payload (fail-closed)" };
  const rawArgs = payload.tool_input ?? payload.input ?? payload.arguments ?? payload.args ?? {};
  if (typeof rawArgs === "string") {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      return isPlainObject(parsed) ? { tool, args: parsed, err: null } : { tool, args: {}, err: "tool_input JSON must be an object (fail-closed)" };
    } catch {
      // allow-swallow invalid tool_input JSON fails closed
      return { tool, args: {}, err: "invalid JSON in tool_input (fail-closed)" };
    }
  }
  if (!isPlainObject(rawArgs)) return { tool, args: {}, err: "tool_input must be a JSON object (fail-closed)" };
  return { tool, args: rawArgs, err: null };
}

export function evaluatePreToolUse(
  payload: unknown,
  opts?: { readonly format?: "auto" | "claude" | "cursor" },
): GuardDecision {
  const cursorFormat = isCursorPayload(payload, opts?.format);
  const { tool, args, err } = extractPayload(payload);
  if (err !== null) return deny(err, cursorFormat);
  if (FILE_WRITE_TOOLS.has(tool)) {
    const fErr = checkFileWriteArgs(tool, args);
    return fErr ? deny(fErr, cursorFormat) : allow(cursorFormat);
  }
  if (!SHELL_EXEC_TOOLS.has(tool)) return allow(cursorFormat);
  const cmds: string[] = [];
  for (const k of ["CommandLine", "command"] as const) {
    if (args[k] === undefined) continue;
    if (typeof args[k] !== "string") return deny(`non-string shell '${k}' in PreToolUse payload (fail-closed)`, cursorFormat);
    cmds.push(args[k]!);
  }
  if (cmds.length === 0) return deny("missing shell command in PreToolUse payload (fail-closed)", cursorFormat);
  for (const cmd of cmds) {
    const cErr = checkShellCommand(cmd);
    if (cErr) return deny(cErr, cursorFormat);
  }
  return allow(cursorFormat);
}
