// @capability: guards.agent
/** Pragmatic PreToolUse seatbelt for cooperative coding agents (Antigravity / Claude Code / Cursor compatible). */

import { isPlainObject } from "../core/contract.ts";
import { checkGitSegment, isProtectedPath, PROTECTED_CMD_RE } from "./agent-guard-git.ts";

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

const PROTECTED_REDIR_RE = /(?:\d*(?:>>?|>\||<>))\s*["']?(?:[^\s"'`;|&()]*\/)?(?:\.git(?:\/|$|\s|["'])|\.githooks(?:\/|$|\s|["'])|\.tectum\/(?:contract|baseline)\.json\b|\.agents\/hooks\.json\b|\.cursor\/hooks\.json\b|\.claude\/settings(?:\.local)?\.json\b|tectum_check_stamps\.json\b)/i;
const ENV_BYPASS_RE = /\b(?:GIT_DIR|GIT_COMMON_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_EXEC_PATH|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_CONFIG_NOSYSTEM)\s*=|\b(?:HUSKY|LEFTHOOK)\s*=\s*(?:0|false)\b|\bstamp[-_]write\b/i;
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

const INTERP_BIN_RE = /\b(?:python\d*(?:\.\d+)*|node|bun|deno|tsx|ruby|perl)\b/i;

function hasProtectedHeredocWrite(trimmed: string, unquoted: string): boolean {
  if (!/(?:<<|<<<)/.test(unquoted) || !INTERP_BIN_RE.test(unquoted)) return false;
  // 1. Check same-segment here-strings (`python3 - <<< "..."`) scoped strictly to that segment.
  for (const seg of splitShellSegments(trimmed, unquoted)) {
    if (seg.unquoted.includes("<<<") && INTERP_BIN_RE.test(seg.unquoted) && PROTECTED_CMD_RE.test(seg.raw) && INLINE_SCRIPT_WRITE_RE.test(seg.raw)) {
      return true;
    }
  }
  // 2. Check multi-line heredocs (`python3 - <<'E'\n...\nE`) scoped strictly to each heredoc body
  //    so benign edits chained with a later read-only `cat .githooks/*` never false-trigger (#46).
  const rawLines = trimmed.split("\n");
  const unqLines = unquoted.split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    const uline = unqLines[i] ?? "";
    if (!INTERP_BIN_RE.test(uline) || !uline.includes("<<")) continue;
    const rawLine = rawLines[i] ?? "";
    const dm = rawLine.match(/<<-?\s*(?:['"\\])?([A-Za-z_][A-Za-z0-9_]*)(?:['"])?/);
    if (!dm?.[1]) continue;
    const delim = dm[1];
    const bodyLines: string[] = [];
    let j = i + 1;
    while (j < rawLines.length) {
      if (rawLines[j]!.trim() === delim) break;
      bodyLines.push(rawLines[j]!);
      j += 1;
    }
    const body = bodyLines.join("\n");
    if (PROTECTED_CMD_RE.test(body) && INLINE_SCRIPT_WRITE_RE.test(body)) return true;
    i = j;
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
  if (hasProtectedHeredocWrite(trimmed, unquoted)) {
    return "modifying or deleting protected git/hook/stamp/contract files via heredoc inline script is forbidden";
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
