#!/usr/bin/env node
// @capability: cli.main
/** Unified `tectum` CLI: `check`, `compact`, `area`, `flow`, `catalog`, `init`, `git-guard`, `agent-guard`. */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { CANON_LANG_ALIASES, DEFAULT_CONTRACT_REL, findRepoRoot, getHooksConfig, loadContract, readTectumVersion } from "./core/contract.ts";
import { globHasTraversal } from "./core/glob.ts";
import type { JsonObject } from "./core/ir.ts";
import { buildBaselinePayload, DEFAULT_BASELINE_REL } from "./core/ratchet.ts";
import { buildRepoGraph } from "./engine/build-map.ts";
import { evaluateContract } from "./engine/gate.ts";
import { matchAreaFiles, matchFlowData, renderArea, renderCatalogSummary, renderCompact, renderFlow } from "./engine/views.ts";
import { evaluatePreToolUse } from "./guards/agent-guard.ts";
import {
  cmdPreCommit,
  cmdPreMergeCommit,
  cmdPrePush,
  runGit,
  stampStatus,
  stampWrite,
  verifyCommitRange,
} from "./guards/git-guard.ts";
import { initProject, type TectumLang } from "./templates/scaffold.ts";

const CLI_HELP = [
  "Usage: tectum <command> [options]",
  "",
  "Commands:",
  "  init         Scaffold .tectum/contract.json, .githooks/*, .agents/hooks.json, AGENTS.md",
  "               Options: --lang <typescript|python|cpp|both|a,b> --src-root <path> --no-tests --no-baseline --strict --install-hooks --force --root <dir>",
  "  compact      Render compact architecture & hub map (alias: map)",
  "  area <topic> Render focused area card (matching files, exports, callers)",
  "  flow [q]     Render dataflow map (entry doors, typed call pipelines, loop-I/O, state R/W)",
  "  catalog      Render capability & symbol catalog summary",
  "  check        Evaluate .tectum/contract.json deterministically (exit 0 iff 0 violations)",
  "               Options: --no-baseline",
  "               Shared options: --root <dir> --contract <file> --no-cache --json",
  "  git-guard    Git/CI guard: <pre-commit|pre-merge-commit|pre-push|verify-range|ci-diff|stamp-write|stamp-status>",
  "  agent-guard  PreToolUse hook guard (reads JSON from stdin; --format <auto|claude|cursor>)",
  "",
  "Global flags: -h, --help, -v, --version",
].join("\n");

const GIT_GUARD_HELP = [
  "Usage: tectum git-guard <subcommand> [options]",
  "",
  "Subcommands:",
  "  pre-commit        [--root <dir>] [--no-gates]",
  "  pre-merge-commit  [--root <dir>] [--no-gates]",
  "  pre-push          [--root <dir>] [--no-gates]",
  "  verify-range      [--root <dir>] [--base <sha>] [--head <sha>]",
  "  ci-diff           [--root <dir>] [--base <sha>] [--head <sha>]",
  "  stamp-write       [--root <dir>] [--mode <base|full>] [--staged] [--taint <name>] [--taints <csv>]",
  "  stamp-status      [--root <dir>] [--tree <sha>] [--required-mode <base|full>] [--allow-tainted]",
].join("\n");

const AGENT_GUARD_HELP = [
  "Usage: tectum agent-guard [--format <auto|claude|cursor>]",
  "",
  "Reads a PreToolUse / preToolUse JSON hook payload from stdin and writes a JSON decision to stdout.",
  "",
  "Options:",
  "  --format <auto|claude|cursor>  Decision output schema (default: auto-detect from payload)",
].join("\n");

function hasHelpFlag(args: readonly string[]): boolean {
  return args.includes("-h") || args.includes("--help");
}

function resolveGitRepoRoot(rootOpt?: string): { readonly root: string | null; readonly err: string | null } {
  if (rootOpt) return { root: path.resolve(rootOpt), err: null };
  const cp = runGit(process.cwd(), ["rev-parse", "--show-toplevel"]);
  if (cp.status !== 0 || !cp.stdout.trim()) {
    return { root: null, err: "git-guard must run inside a git repository (or pass --root <path>)" };
  }
  const gitTop = path.resolve(cp.stdout.trim());
  const pkgRoot = findRepoRoot(process.cwd());
  const rel = path.relative(gitTop, pkgRoot).replaceAll("\\", "/");
  if (rel && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel) && fs.existsSync(path.join(pkgRoot, DEFAULT_CONTRACT_REL))) {
    return { root: pkgRoot, err: null };
  }
  return { root: gitTop, err: null };
}

function runGitGuardCli(rawArgs: readonly string[]): number {
  if (hasHelpFlag(rawArgs)) {
    console.log(GIT_GUARD_HELP);
    return 0;
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...rawArgs],
      allowPositionals: true,
      strict: true,
      options: {
        root: { type: "string" },
        "no-gates": { type: "boolean", default: false },
        base: { type: "string" },
        head: { type: "string" },
        mode: { type: "string" },
        staged: { type: "boolean", default: false },
        taint: { type: "string", multiple: true },
        taints: { type: "string", multiple: true },
        tree: { type: "string" },
        "required-mode": { type: "string" },
        "allow-tainted": { type: "boolean", default: false },
      },
    });
  } catch (exc) {
    console.error(`[tectum-guard] invalid arguments: ${String(exc)}`);
    return 2;
  }
  const sub = parsed.positionals[0];
  const v = parsed.values;
  const { root: repoRoot, err: rootErr } = resolveGitRepoRoot(typeof v.root === "string" ? v.root : undefined);
  if (!repoRoot) {
    console.error(`[tectum-guard] ${rootErr}`);
    return 1;
  }
  const runGates = v["no-gates"] !== true;

  if (sub === "pre-commit") {
    const errs = cmdPreCommit(repoRoot, runGates);
    if (errs.length > 0) { for (const e of errs) console.error(`[tectum-guard] ${e}`); return 1; }
    return 0;
  }
  if (sub === "pre-merge-commit") {
    const errs = cmdPreMergeCommit(repoRoot, runGates);
    if (errs.length > 0) { for (const e of errs) console.error(`[tectum-guard] ${e}`); return 1; }
    return 0;
  }
  if (sub === "pre-push") {
    const stdinLines = fs.readFileSync(0, "utf-8").split(/\r?\n/).filter(Boolean);
    const errs = cmdPrePush(repoRoot, stdinLines, runGates);
    if (errs.length > 0) { for (const e of errs) console.error(`[tectum-guard] ${e}`); return 1; }
    return 0;
  }
  if (sub === "verify-range" || sub === "ci-diff") {
    if (typeof v.base === "string" && !v.base.trim()) {
      console.error("[tectum-guard] --base must be a non-empty git ref/SHA (fail-closed)");
      return 2;
    }
    if (typeof v.head === "string" && !v.head.trim()) {
      console.error("[tectum-guard] --head must be a non-empty git ref/SHA (fail-closed)");
      return 2;
    }
    const baseSha = typeof v.base === "string" ? v.base.trim() : null;
    const headSha = typeof v.head === "string" ? v.head.trim() : "HEAD";
    const errs = verifyCommitRange(repoRoot, baseSha, headSha);
    if (errs.length > 0) { for (const e of errs) console.error(`[tectum-guard] ${e}`); return 1; }
    return 0;
  }
  if (sub === "stamp-write") {
    const mode = typeof v.mode === "string" ? v.mode : "base";
    const allowStaged = v.staged === true;
    const singleTaints = Array.isArray(v.taint) ? v.taint.filter((x): x is string => typeof x === "string") : [];
    const csvTaints = Array.isArray(v.taints)
      ? v.taints.filter((x): x is string => typeof x === "string").flatMap((s) => s.split(","))
      : [];
    const taints = [...singleTaints, ...csvTaints].map((s) => s.trim()).filter(Boolean);
    const { rc, message } = stampWrite(repoRoot, { mode, allowStaged, taints });
    console.log(message);
    return rc;
  }
  if (sub === "stamp-status") {
    let tree = typeof v.tree === "string" ? v.tree.trim() : "";
    if (!tree) {
      const tp = runGit(repoRoot, ["rev-parse", "HEAD^{tree}"]);
      if (tp.status === 0 && tp.stdout.trim()) tree = tp.stdout.trim();
    }
    let cfg = getHooksConfig(null);
    const cpath = path.join(repoRoot, DEFAULT_CONTRACT_REL);
    if (fs.existsSync(cpath)) {
      try {
        cfg = getHooksConfig(loadContract(repoRoot, cpath));
      } catch (exc) {
        console.error(`[tectum-guard] ${String(exc)}`);
        return 1;
      }
    }
    const reqMode = typeof v["required-mode"] === "string" ? v["required-mode"] : "base";
    const allowTainted = v["allow-tainted"] === true ? true : undefined;
    const st = stampStatus(repoRoot, cfg, tree, {
      requiredMode: reqMode,
      ...(allowTainted !== undefined ? { allowTainted } : {}),
    });
    console.log(JSON.stringify(st));
    return st.ok ? 0 : 1;
  }
  console.error("Usage: tectum git-guard <pre-commit|pre-merge-commit|pre-push|verify-range|ci-diff|stamp-write|stamp-status>");
  return 2;
}

function runAgentGuardCli(rest: readonly string[]): number {
  if (hasHelpFlag(rest)) {
    console.log(AGENT_GUARD_HELP);
    return 0;
  }
  let format: "auto" | "claude" | "cursor" = "auto";
  try {
    const parsed = parseArgs({
      args: [...rest],
      allowPositionals: false,
      strict: true,
      options: { format: { type: "string" } },
    });
    if (typeof parsed.values.format === "string") {
      const f = parsed.values.format.trim().toLowerCase();
      if (f === "auto" || f === "claude" || f === "cursor") {
        format = f;
      } else {
        console.error(`Invalid --format '${parsed.values.format}' (expected 'auto', 'claude', or 'cursor')`);
        return 2;
      }
    }
  } catch (exc) {
    console.error(`Invalid agent-guard arguments: ${String(exc)}`);
    return 2;
  }
  const claudeHookOut = (decision: "allow" | "deny", reason?: string): Record<string, unknown> => ({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      ...(reason ? { permissionDecisionReason: reason } : {}),
    },
  });
  const failClosed = (reason: string): void => {
    console.log(
      JSON.stringify(
        format === "cursor"
          ? { decision: "deny", reason, permission: "deny", user_message: reason, agent_message: reason, ...claudeHookOut("deny", reason) }
          : claudeHookOut("deny", reason),
      ),
    );
  };
  let raw: string;
  try {
    raw = fs.readFileSync(0, "utf-8");
  } catch (exc) {
    failClosed(`failed to read PreToolUse stdin (fail-closed): ${exc instanceof Error ? exc.message : String(exc)}`);
    return 0;
  }
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    // allow-swallow malformed JSON fails closed with deny
    failClosed("invalid JSON PreToolUse payload (fail-closed)");
    return 0;
  }
  try {
    const res = evaluatePreToolUse(payload, { format });
    const useCursor = format === "cursor" || (format === "auto" && typeof res.permission === "string");
    console.log(JSON.stringify(useCursor ? res : claudeHookOut(res.decision, res.reason)));
  } catch (exc) {
    failClosed(`internal guard error (fail-closed): ${exc instanceof Error ? exc.message : String(exc)}`);
  }
  return 0;
}

function runInitCli(rest: readonly string[]): number {
  if (hasHelpFlag(rest)) {
    console.log("Usage: tectum init [--lang <typescript|python|cpp|both|a,b>] [--src-root <path>] [--no-tests] [--no-baseline] [--strict] [--install-hooks] [--force] [--root <dir>]");
    return 0;
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...rest],
      allowPositionals: false,
      strict: true,
      options: {
        root: { type: "string" },
        lang: { type: "string" },
        "src-root": { type: "string" },
        "no-tests": { type: "boolean", default: false },
        "no-baseline": { type: "boolean", default: false },
        strict: { type: "boolean", default: false },
        "install-hooks": { type: "boolean", default: false },
        force: { type: "boolean", default: false },
      },
    });
  } catch (exc) {
    console.error(`Invalid init arguments: ${String(exc)}`);
    return 2;
  }
  const v = parsed.values;
  const repoRoot = typeof v.root === "string" ? path.resolve(v.root) : findRepoRoot();
  let lang: TectumLang | "both" | TectumLang[] | undefined;
  if (typeof v.lang === "string") {
    const rawLang = v.lang.trim().toLowerCase();
    if (rawLang === "both") lang = "both";
    else {
      const parts = rawLang.split(",").map((s) => s.trim()).filter(Boolean);
      const resolved = [...new Set(parts.map((p) => (Object.hasOwn(CANON_LANG_ALIASES, p) ? CANON_LANG_ALIASES[p] : undefined)))];
      if (resolved.length === 0 || resolved.some((x) => x !== "typescript" && x !== "python" && x !== "cpp")) {
        console.error(`Unsupported --lang '${v.lang}' (expected 'typescript', 'python', 'cpp', 'both', or comma-separated list)`);
        return 2;
      }
      const typed = resolved as TectumLang[];
      lang = typed.length === 1 ? typed[0]! : typed;
    }
  }
  let srcRoot: string | undefined;
  if (typeof v["src-root"] === "string") {
    const rawClean = v["src-root"].trim().replaceAll("\\", "/").replace(/\/+$/, "");
    const cleaned = rawClean === "." ? "." : rawClean.replace(/^(?:\.\/)+/, "");
    if (!cleaned || cleaned.startsWith("/") || path.isAbsolute(cleaned) || globHasTraversal(cleaned)) {
      console.error(`Invalid --src-root '${v["src-root"]}' (must be a repo-relative path without '..')`);
      return 2;
    }
    srcRoot = cleaned;
  }
  let res: ReturnType<typeof initProject>;
  try {
    res = initProject(repoRoot, {
      ...(lang ? { lang } : {}),
      ...(srcRoot ? { srcRoot } : {}),
      includeTests: v["no-tests"] !== true,
      strict: v.strict === true,
      force: v.force === true,
    });
  } catch (exc) {
    console.error(`tectum init failed: ${exc instanceof Error ? exc.message : String(exc)}`);
    return 1;
  }
  const trInfo = res.testRoots.length > 0 ? `, test_roots=${JSON.stringify(res.testRoots)}` : "";
  console.log(`Initialized Tectum (${res.lang}) in ${repoRoot} (scan_roots=${JSON.stringify(res.scanRoots)}${trInfo}): created=${JSON.stringify(res.created)} skipped=${JSON.stringify(res.skipped)}`);
  if (res.entryDoors.length > 0) console.log(`Detected entrypoint candidate(s): ${res.entryDoors.join(", ")}`);
  if (v["no-baseline"] !== true && (res.created.includes(DEFAULT_CONTRACT_REL) || v.force === true)) {
    const cPath = path.join(repoRoot, DEFAULT_CONTRACT_REL);
    const stagePath = `${cPath}.init`;
    const isFreshContract = res.created.includes(DEFAULT_CONTRACT_REL);
    try {
      const contract = loadContract(repoRoot);
      // Stage contract aside during baseline scan so an OOM/SIGKILL crash never leaves an unbaselined fail-closed contract.
      if (isFreshContract) fs.renameSync(cPath, stagePath);
      const gate = evaluateContract(repoRoot, contract, { useCache: true, useBaseline: false });
      const nonSccViolations = gate.truncatedSccs?.length
        ? gate.violations.filter((vv) => !(vv.rule === "cycle" && vv.detail.includes("exceeded max_cycles_per_scc=")))
        : gate.violations;
      const payload = buildBaselinePayload(nonSccViolations, gate.truncatedSccs);
      const total = Object.values(payload.violations).reduce((a, b) => a + b, 0) + Object.keys(payload.sccs ?? {}).length;
      const bPath = path.join(repoRoot, DEFAULT_BASELINE_REL);
      if (total > 0) {
        fs.writeFileSync(bPath, `${JSON.stringify(payload, null, 2)}\n`, "utf-8");
        console.log(`Recorded brownfield baseline: ${total} pre-existing violation(s) in ${DEFAULT_BASELINE_REL} (ratchet-only; new regressions fail closed).`);
      } else if (v.force === true && fs.existsSync(bPath)) {
        fs.rmSync(bPath, { force: true });
      }
      if (gate.advisories?.length) {
        for (const adv of gate.advisories) console.log(`Advisory [${adv.kind}]: ${adv.detail}`);
      }
      if (isFreshContract && fs.existsSync(stagePath)) fs.renameSync(stagePath, cPath);
    } catch (exc) {
      if (isFreshContract && fs.existsSync(stagePath) && !fs.existsSync(cPath)) fs.renameSync(stagePath, cPath);
      console.error(`Warning: brownfield baseline skipped (${exc instanceof Error ? exc.message : String(exc)})`);
    }
  }
  if (v["install-hooks"] === true) {
    const cp = runGit(repoRoot, ["config", "core.hooksPath", ".githooks"]);
    if (cp.status !== 0) {
      console.error(`Failed to activate git hooks: ${cp.stderr.trim() || "not a git repository"}`);
      return 1;
    }
    console.log("Activated git hooks: core.hooksPath = .githooks");
  } else {
    console.log("Activate hooks with: git config core.hooksPath .githooks (or pass --install-hooks)");
  }
  return 0;
}

function runGraphCli(cmd: string, rest: readonly string[]): number {
  if (hasHelpFlag(rest)) {
    const argHint = cmd === "area" ? " <topic...>" : cmd === "flow" ? " [target...]" : "";
    const extraHint = cmd === "check" ? " [--no-baseline]" : "";
    console.log(`Usage: tectum ${cmd}${argHint} [--root <dir>] [--contract <file>] [--no-cache]${extraHint} [--json]`);
    return 0;
  }
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: [...rest],
      allowPositionals: cmd === "area" || cmd === "flow",
      strict: true,
      options: {
        root: { type: "string" },
        contract: { type: "string" },
        "no-cache": { type: "boolean", default: false },
        ...(cmd === "check" ? { "no-baseline": { type: "boolean", default: false } } : {}),
        json: { type: "boolean", default: false },
      },
    });
  } catch (exc) {
    console.error(`Invalid arguments for '${cmd}': ${String(exc)}`);
    return 2;
  }

  const v = parsed.values;
  const repoRoot = typeof v.root === "string" ? path.resolve(v.root) : findRepoRoot();
  const contractPath = typeof v.contract === "string" ? v.contract : undefined;
  const resolvedContractPath = contractPath ?? path.join(repoRoot, DEFAULT_CONTRACT_REL);
  if (!fs.existsSync(resolvedContractPath)) {
    console.error(`Contract not found at ${resolvedContractPath}. Run 'npx tectum init' first.`);
    return 1;
  }
  let contract: JsonObject;
  try {
    contract = loadContract(repoRoot, contractPath);
  } catch (exc) {
    if ((exc as NodeJS.ErrnoException).code === "ENOENT") {
      console.error(`Contract not found at ${resolvedContractPath}. Run 'npx tectum init' first.`);
    } else {
      console.error(`Failed to load contract at ${resolvedContractPath}: ${exc instanceof Error ? exc.message : String(exc)}`);
    }
    return 1;
  }
  const useCache = v["no-cache"] !== true;
  const asJson = v.json === true;

  try {
    if (cmd === "check") {
      const res = evaluateContract(repoRoot, contract, { useCache, useBaseline: v["no-baseline"] !== true });
      const bCount = res.baselinedViolations ?? 0;
      const bTag = bCount > 0 ? ` (${bCount} baselined legacy)` : "";
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        const vioLbl = bCount > 0 ? `0 new violations${bTag}` : "0 violations";
        console.log(
          `tectum check PASS — ${res.filesChecked} files, ${res.edgesChecked} edges, ${res.capabilitiesChecked} capabilities, ${res.coupledWires} coupled wires, ${vioLbl} (debt=${JSON.stringify(res.debtCounts)}; ${res.allowedCycles} allowed cycle(s)).`,
        );
        if (res.unscannedSourceDirs?.length) console.log(`Note: unscanned top-level source dir(s) outside scan_roots: ${res.unscannedSourceDirs.join(", ")}`);
        if (res.advisories?.length) for (const adv of res.advisories) console.log(`Advisory [${adv.kind}]: ${adv.detail}`);
      } else {
        console.error(`tectum check FAIL — ${res.violations.length} ${bCount > 0 ? "new " : ""}violation(s)${bTag}:`);
        for (const vio of res.violations) console.error(`  [${vio.rule}] ${vio.detail}`);
        if (res.unscannedSourceDirs?.length) console.error(`Note: unscanned top-level source dir(s) outside scan_roots: ${res.unscannedSourceDirs.join(", ")}`);
        if (res.advisories?.length) for (const adv of res.advisories) console.error(`Advisory [${adv.kind}]: ${adv.detail}`);
      }
      return res.ok ? 0 : 1;
    }

    if (cmd === "area") {
      const topics = parsed.positionals.map((p) => p.trim()).filter(Boolean);
      if (topics.length === 0) { console.error("Usage: tectum area <topic...>"); return 2; }
      const graph = buildRepoGraph(repoRoot, contract, { useCache });
      if (asJson) {
        if (topics.length === 1) {
          const topic = topics[0]!;
          console.log(JSON.stringify({ topic, files: matchAreaFiles(graph, topic) }, null, 2));
        } else {
          console.log(JSON.stringify({ topics: topics.map((topic) => ({ topic, files: matchAreaFiles(graph, topic) })) }, null, 2));
        }
        return 0;
      }
      const nonEmptyCount = topics.length >= 3 ? Math.max(1, topics.filter((t) => matchAreaFiles(graph, t).length > 0).length) : topics.length;
      const seenFullFiles = topics.length > 1 ? new Set<string>() : undefined;
      const areaOpts = nonEmptyCount >= 3
        ? { cardsBudget: Math.max(1000, Math.floor(3800 / nonEmptyCount)), importersBudget: Math.max(550, Math.floor(2000 / nonEmptyCount)), ...(seenFullFiles ? { seenFullFiles } : {}) }
        : (seenFullFiles ? { seenFullFiles } : {});
      process.stdout.write(topics.map((t) => renderArea(graph, t, areaOpts)).join("\n"));
      return 0;
    }

    const graph = buildRepoGraph(repoRoot, contract, { useCache });
    if (cmd === "flow") {
      const targets = parsed.positionals.map((p) => p.trim()).filter(Boolean);
      if (asJson) {
        if (targets.length <= 1) {
          console.log(JSON.stringify(matchFlowData(graph, targets[0]), null, 2));
        } else {
          console.log(JSON.stringify({ targets: targets.map((target) => matchFlowData(graph, target)) }, null, 2));
        }
        return 0;
      }
      process.stdout.write(targets.length === 0 ? renderFlow(graph) : targets.map((t) => renderFlow(graph, t)).join("\n"));
      return 0;
    }
    if (asJson) {
      console.log(JSON.stringify(graph, null, 2));
      return 0;
    }
    if (cmd === "compact" || cmd === "map") {
      process.stdout.write(renderCompact(graph, contract));
      return 0;
    }
    process.stdout.write(renderCatalogSummary(graph));
    return 0;
  } catch (exc) {
    console.error(`tectum ${cmd} failed: ${exc instanceof Error ? exc.message : String(exc)}`);
    return 1;
  }
}

export function runCli(argv: readonly string[]): number {
  const cmd = argv[0];
  const rest = argv.slice(1);
  if (cmd === "-v" || cmd === "--version") {
    console.log(`tectum ${readTectumVersion()}`);
    return 0;
  }
  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(CLI_HELP);
    return 0;
  }
  if (cmd === "agent-guard") return runAgentGuardCli(rest);
  if (cmd === "git-guard") {
    try {
      return runGitGuardCli(rest);
    } catch (exc) {
      console.error(`[tectum-guard] ${exc instanceof Error ? exc.message : String(exc)}`);
      return 1;
    }
  }
  if (cmd === "init") return runInitCli(rest);
  if (!["check", "compact", "map", "catalog", "area", "flow"].includes(cmd)) {
    console.error(`Unknown command '${cmd}'. Run 'tectum --help' for usage.`);
    return 2;
  }
  return runGraphCli(cmd, rest);
}

function isInvokedAsMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  const realOrAbs = (p: string): string => {
    try {
      return fs.realpathSync(p);
    } catch {
      // allow-swallow nonexistent path falls back to lexical path.resolve
      return path.resolve(p);
    }
  };
  return realOrAbs(fileURLToPath(import.meta.url)) === realOrAbs(entry);
}

if (isInvokedAsMain()) {
  process.stdout.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
    throw err;
  });
  process.exitCode = runCli(process.argv.slice(2));
}
