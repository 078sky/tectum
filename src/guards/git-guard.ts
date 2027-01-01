// @capability: guards.git
/** Cross-platform mechanical git-hook, commit-range verifier, and atomic tree-SHA verification stamp guard. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULT_CONTRACT_REL, getHooksConfig, isPlainObject, loadContract, type HooksConfig } from "../core/contract.ts";
import { matchGlob } from "../core/glob.ts";
import { cmpStr } from "../core/graph.ts";
import type { JsonObject } from "../core/ir.ts";
import {
  checkAppendOnlyLedger,
  checkBaselineRatchet,
  checkIsolatedFileCommit,
  checkMergeLedgerPreservation,
  DEFAULT_BASELINE_REL,
} from "../core/ratchet.ts";
import { evaluateContract } from "../engine/gate.ts";
import {
  BASE_REFS,
  canonicalCommonGitDir,
  checkWorkTreeTamper,
  codeGlobsForContract,
  collectBaselineRefCommits,
  currentBranch,
  gitPath,
  gitShowText,
  hasBlob,
  hasHead,
  isProtectedBranch,
  isProtectedRemoteRef,
  loadHooksCfg,
  maximalCommits,
  mergeHooksCfgs,
  resolveSubPrefix,
  runContractRatchetForTarget,
  runGit,
  runGitPaths,
  stripSubPrefix,
  verifyCommitRange,
  ZERO_SHA,
} from "./git-guard-diff.ts";
import { checkStampRecord, persistStampRecord, resolveStampPath } from "./stamp-store.ts";

export { runGit, verifyCommitRange };

const GOVERNANCE_GLOBS = [".tectum/**", ".githooks/**", ".agents/**", ".claude/**", ".cursor/**", ".github/**"] as const;
const CONFIG_RESOLUTION_GLOBS = [
  ".gitignore", "**/.gitignore",
  "tsconfig.json", "tsconfig.*.json", "**/tsconfig.json", "**/tsconfig.*.json",
  "jsconfig.json", "package.json", "**/package.json",
] as const;

function governanceGlobs(contract: JsonObject | null): string[] {
  const globs: string[] = [...GOVERNANCE_GLOBS];
  if (contract) {
    try {
      const cfg = getHooksConfig(contract);
      globs.push(...cfg.appendOnlyFiles, ...cfg.isolatedFiles);
    } catch {
      // allow-swallow invalid hooks config still enforces core governance globs
    }
  }
  return globs;
}

function isScannedPath(relPath: string, contract: JsonObject | null): boolean {
  const norm = relPath.trim().replaceAll("\\", "/");
  if (norm === ".tectum/.cache" || norm.startsWith(".tectum/.cache/") || norm.split("/").some((s) => [".build", ".venv", "__pycache__", "node_modules"].includes(s))) {
    return false;
  }
  // Governance & TS/JS import-resolution config files can NEVER be hidden by scan_excludes!
  if (governanceGlobs(contract).some((g) => matchGlob(norm, g))) return true;
  if (CONFIG_RESOLUTION_GLOBS.some((g) => matchGlob(norm, g))) return true;
  if (contract && Array.isArray(contract.scan_excludes)) {
    const exs = contract.scan_excludes.filter((g): g is string => typeof g === "string" && g.trim().length > 0);
    if (exs.some((ex) => matchGlob(norm, ex))) return false;
  }
  const globs = [...codeGlobsForContract(contract)];
  if (contract && Array.isArray(contract.coupled_extra_globs)) {
    for (const g of contract.coupled_extra_globs) if (typeof g === "string" && g.trim()) globs.push(g);
  }
  if (contract && Array.isArray(contract.manifest_checks)) {
    for (const mc of contract.manifest_checks) if (isPlainObject(mc) && typeof mc.file === "string" && mc.file.trim()) globs.push(mc.file);
  }
  return globs.some((g) => matchGlob(norm, g));
}

export function checkPartialIndexDrift(repo: string, contract: JsonObject | null): string[] {
  const { subPrefix } = resolveSubPrefix(repo);
  const unstagedRes = runGitPaths(repo, ["diff", "--name-only", "-z"]);
  if (unstagedRes.err) return [unstagedRes.err];
  const untrackedRes = runGitPaths(repo, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z"]);
  if (untrackedRes.err) return [untrackedRes.err];
  const dirty = [...new Set([...unstagedRes.paths, ...untrackedRes.paths])]
    .filter((f) => {
      const local = stripSubPrefix(f, subPrefix);
      return local !== null && isScannedPath(local, contract);
    })
    .sort(cmpStr);
  if (dirty.length === 0) return [];
  const preview = dirty.slice(0, 5).join(", ") + (dirty.length > 5 ? " ..." : "");
  return [`partial-index drift on scanned/contract files: ${preview}. Stage (\`git add\`) or stash before committing.`];
}

export function stampFilePath(repo: string, cfg: Pick<HooksConfig, "stampFilename">): string {
  return resolveStampPath(canonicalCommonGitDir(repo), cfg);
}

function scopedStampKey(repo: string, treeSha: string): string {
  const { subPrefix } = resolveSubPrefix(repo);
  return subPrefix ? `${subPrefix}:${treeSha}` : treeSha;
}

export function stampStatus(
  repo: string,
  cfg: Pick<HooksConfig, "stampFilename" | "forbidTaintedStamps">,
  treeSha: string,
  opts: { readonly requiredMode?: string; readonly allowTainted?: boolean } = {},
): { readonly ok: boolean; readonly reason: string } {
  const wtErr = checkWorkTreeTamper(repo);
  if (wtErr) return { ok: false, reason: wtErr };
  let p: string;
  try {
    p = stampFilePath(repo, cfg);
  } catch (exc) {
    return { ok: false, reason: String(exc) };
  }
  return checkStampRecord(p, cfg, scopedStampKey(repo, treeSha), opts);
}

export function stampWrite(
  repo: string,
  opts: { readonly mode?: string; readonly allowStaged?: boolean; readonly taints?: readonly string[] } = {},
): { readonly rc: number; readonly message: string } {
  const wtErr = checkWorkTreeTamper(repo);
  if (wtErr) return { rc: 1, message: `[tectum-guard] ${wtErr}` };
  const mode = opts.mode ?? "base";
  if (mode !== "base" && mode !== "full") return { rc: 2, message: `[tectum-guard] invalid stamp mode '${mode}' (expected 'base' or 'full')` };
  const allowStaged = opts.allowStaged ?? false;
  const { contract, cfg, err } = loadHooksCfg(repo);
  if (err) return { rc: 1, message: `[tectum-guard] ${err}` };
  if (allowStaged) {
    const unstaged = runGitPaths(repo, ["diff", "--name-only", "-z"]);
    if (unstaged.err) return { rc: 1, message: `[tectum-guard] ${unstaged.err}` };
    if (unstaged.paths.length > 0) return { rc: 0, message: `[tectum-guard] skipping stamp: unstaged modifications (${unstaged.paths[0]})` };
  } else {
    const stCp = runGit(repo, ["status", "--porcelain", "-z", "--untracked-files=no"]);
    if (stCp.status !== 0) return { rc: 1, message: `[tectum-guard] git status failed (${stCp.status}, fail-closed): ${stCp.stderr.trim()}` };
    if (stCp.stdout.length > 0) return { rc: 0, message: "[tectum-guard] skipping stamp: uncommitted tracked modifications" };
  }
  const { subPrefix } = resolveSubPrefix(repo);
  const untrackedRes = runGitPaths(repo, ["ls-files", "--others", "--exclude-standard", "--full-name", "-z"]);
  if (untrackedRes.err) return { rc: 1, message: `[tectum-guard] ${untrackedRes.err}` };
  const bad = untrackedRes.paths.find((f) => {
    const local = stripSubPrefix(f, subPrefix);
    return local !== null && isScannedPath(local, contract);
  });
  if (bad) return { rc: 0, message: `[tectum-guard] skipping stamp: untracked scanned file (${bad})` };

  try {
    let treeSha: string;
    let headSha: string;
    if (allowStaged) {
      treeSha = runGit(repo, ["write-tree"], true).stdout.trim();
      const hcp = runGit(repo, ["rev-parse", "HEAD"]);
      headSha = hcp.status === 0 ? hcp.stdout.trim() : ZERO_SHA;
    } else {
      if (!hasHead(repo)) return { rc: 0, message: "[tectum-guard] skipping stamp: repository has no commits yet" };
      treeSha = runGit(repo, ["rev-parse", "HEAD^{tree}"], true).stdout.trim();
      headSha = runGit(repo, ["rev-parse", "HEAD"], true).stdout.trim();
    }
    const cleanTaints = [...new Set((opts.taints ?? []).map((t) => t.trim()).filter(Boolean))].sort(cmpStr);
    const p = stampFilePath(repo, cfg);
    persistStampRecord(p, scopedStampKey(repo, treeSha), headSha, mode, cleanTaints);
    const taintLbl = cleanTaints.length > 0 ? `taints=${JSON.stringify(cleanTaints)}` : "untainted";
    return { rc: 0, message: `[tectum-guard] stamped verified tree ${treeSha.slice(0, 12)} (mode=${mode}, head=${headSha.slice(0, 7)}, ${taintLbl})` };
  } catch (exc) {
    return { rc: 1, message: `[tectum-guard] ${exc instanceof Error ? exc.message : String(exc)}` };
  }
}

function runArchGate(repo: string, requireContract = false, respectGitIgnore = true): string[] {
  const cpath = path.join(repo, DEFAULT_CONTRACT_REL);
  if (!fs.existsSync(cpath)) return requireContract ? [`arch_gate [contract]: ${DEFAULT_CONTRACT_REL} missing after materialization (fail-closed)`] : [];
  let contract: JsonObject;
  try {
    contract = loadContract(repo, cpath);
  } catch (exc) {
    return [`arch_gate [contract]: failed to load ${DEFAULT_CONTRACT_REL} (fail-closed): ${String(exc)}`];
  }
  const res = evaluateContract(repo, contract, { useCache: false, respectGitIgnore });
  return res.ok ? [] : res.violations.slice(0, 20).map((v) => `arch_gate [${v.rule}]: ${v.detail}`);
}

/** Materialize an exact git tree/commit via temporary GIT_INDEX_FILE + `read-tree` + `checkout-index` (immune to `.gitattributes export-ignore` and `tar` hazards). */
function runArchGateOnTreeOrCommit(repo: string, treeish: string): string[] {
  const { subPrefix, contractRel } = resolveSubPrefix(repo);
  if (!hasBlob(repo, treeish, contractRel)) return [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-gate-"));
  try {
    const tmpIndex = path.join(tmp, "tmp.index");
    const exDir = path.join(tmp, "repo");
    fs.mkdirSync(exDir);
    const gitDir = gitPath(repo, "--git-dir");
    const env = { GIT_INDEX_FILE: tmpIndex };
    const rt = runGit(repo, [`--git-dir=${gitDir}`, "read-tree", treeish], false, env);
    if (rt.status !== 0) return [`arch_gate: failed to read-tree ${treeish.slice(0, 7)} (fail-closed): ${rt.stderr.trim()}`];
    const co = runGit(repo, [`--git-dir=${gitDir}`, `--work-tree=${exDir}`, "checkout-index", "-a", "-f"], false, env);
    if (co.status !== 0) return [`arch_gate: failed to checkout-index ${treeish.slice(0, 7)} (fail-closed): ${co.stderr.trim()}`];
    return runArchGate(subPrefix ? path.join(exDir, subPrefix) : exDir, true, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function collectPreCommitBaselines(
  repo: string,
  repoHasHead: boolean,
  contractRel: string,
  protectedBranches: readonly string[],
): {
  readonly contractBaseCommits: string[];
  readonly orphanBaseCommits: string[];
  readonly orphanCfgs: HooksConfig[];
  readonly orphanContracts: JsonObject[];
  readonly orphanErrs: string[];
} {
  const discovered = collectBaselineRefCommits(repo, protectedBranches);
  if (!repoHasHead) {
    const maxOrphans = maximalCommits(repo, discovered.refCommits);
    const withContract = maxOrphans.filter((c) => hasBlob(repo, c, contractRel));
    return {
      contractBaseCommits: withContract,
      orphanBaseCommits: maxOrphans,
      orphanCfgs: discovered.cfgs,
      orphanContracts: discovered.contracts,
      orphanErrs: discovered.errs,
    };
  }
  const mergedCands: string[] = [];
  const orphanCands: string[] = [];
  const orphanCfgs: HooksConfig[] = [];
  const orphanContracts: JsonObject[] = [];
  const orphanErrs: string[] = [];
  for (const refCommit of discovered.refCommits) {
    const cp = runGit(repo, ["merge-base", refCommit, "HEAD"]);
    const mb = cp.stdout.trim();
    if (cp.status === 0 && mb) {
      if (!mergedCands.includes(mb) && hasBlob(repo, mb, contractRel)) mergedCands.push(mb);
    } else if (!orphanCands.includes(refCommit)) {
      orphanCands.push(refCommit);
      const rl = loadHooksCfg(repo, { ref: refCommit });
      if (rl.err) orphanErrs.push(rl.err);
      else {
        orphanCfgs.push(rl.cfg);
        if (rl.contract) orphanContracts.push(rl.contract);
      }
    }
  }
  const maxOrphans = maximalCommits(repo, orphanCands);
  const contractCands = [...mergedCands, ...maxOrphans.filter((c) => hasBlob(repo, c, contractRel))];
  return {
    contractBaseCommits: maximalCommits(repo, contractCands),
    orphanBaseCommits: maxOrphans,
    orphanCfgs,
    orphanContracts,
    orphanErrs,
  };
}

export function cmdPreMergeCommit(repo: string, runGates = true): string[] {
  const wtErr = checkWorkTreeTamper(repo);
  if (wtErr) return [wtErr];
  const stagedL = loadHooksCfg(repo, { staged: true });
  if (stagedL.err) return [stagedL.err];
  const repoHasHead = hasHead(repo);
  const mhFile = path.join(gitPath(repo, "--git-dir"), "MERGE_HEAD");
  const mergeHeads = fs.existsSync(mhFile) ? fs.readFileSync(mhFile, "utf-8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
  const cfgs: HooksConfig[] = [stagedL.cfg];
  let headC: JsonObject | null = null;
  if (repoHasHead) {
    const hl = loadHooksCfg(repo, { ref: "HEAD" });
    if (hl.err) return [hl.err];
    headC = hl.contract;
    cfgs.push(hl.cfg);
  }
  for (const mh of mergeHeads) {
    const ml = loadHooksCfg(repo, { ref: mh });
    if (ml.err) return [ml.err];
    cfgs.push(ml.cfg);
  }
  const cfg = mergeHooksCfgs(cfgs);
  const errors = checkPartialIndexDrift(repo, stagedL.contract ?? headC);
  if (headC && errors.length === 0) errors.push(...checkPartialIndexDrift(repo, headC));
  const { subPrefix, contractRel } = resolveSubPrefix(repo);
  const baselineRel = subPrefix ? `${subPrefix}/${DEFAULT_BASELINE_REL}` : DEFAULT_BASELINE_REL;
  const stagedRes = runGitPaths(repo, ["diff", "--cached", "--name-only", "-z"]);
  if (stagedRes.err) return [...errors, stagedRes.err];
  const staged = stagedRes.paths;
  const newC = gitShowText(repo, `:${contractRel}`);
  const newB = gitShowText(repo, `:${baselineRel}`);
  const seenE = new Set<string>();
  for (const pref of [...(repoHasHead ? ["HEAD"] : []), ...mergeHeads]) {
    if (hasBlob(repo, pref, contractRel) || staged.includes(contractRel)) {
      for (const e of runContractRatchetForTarget(repo, { staged: true }, subPrefix, contractRel, gitShowText(repo, `${pref}:${contractRel}`), newC)) {
        if (!seenE.has(e)) { seenE.add(e); errors.push(e); }
      }
    }
    if (hasBlob(repo, pref, baselineRel) || staged.includes(baselineRel) || newB !== null) {
      for (const e of checkBaselineRatchet(gitShowText(repo, `${pref}:${baselineRel}`), newB, hasBlob(repo, pref, contractRel), baselineRel)) {
        if (!seenE.has(e)) { seenE.add(e); errors.push(e); }
      }
    }
  }
  for (const ledger of cfg.appendOnlyFiles) {
    const lRel = subPrefix ? `${subPrefix}/${ledger}` : ledger;
    if (mergeHeads.length > 0 && repoHasHead) {
      const ptexts: [string, string | null][] = [["HEAD", gitShowText(repo, `HEAD:${lRel}`)], ...mergeHeads.map((mh): [string, string | null] => [`MERGE_HEAD(${mh.slice(0, 7)})`, gitShowText(repo, `${mh}:${lRel}`)])];
      errors.push(...checkMergeLedgerPreservation(ptexts, gitShowText(repo, `:${lRel}`), lRel));
    } else if (staged.includes(lRel) && repoHasHead) {
      errors.push(...checkAppendOnlyLedger(gitShowText(repo, `HEAD:${lRel}`), gitShowText(repo, `:${lRel}`), lRel));
    }
  }
  const treeSha = errors.length === 0 ? runGit(repo, ["write-tree"], true).stdout.trim() : "";
  if (runGates && errors.length === 0 && treeSha) errors.push(...runArchGateOnTreeOrCommit(repo, treeSha));
  const br = currentBranch(repo);
  if (br && isProtectedBranch(br, cfg.protectedBranches) && cfg.requireStampOnProtectedMerge && errors.length === 0) {
    const st = stampStatus(repo, cfg, treeSha);
    if (!st.ok) errors.push(`Merge into '${br}' blocked: tree ${treeSha.slice(0, 12)} failed stamp check (${st.reason}). Run \`tectum git-guard stamp-write --root . --staged\` after \`${cfg.checkCommand}\`.`);
  }
  return errors;
}

export function cmdPreCommit(repo: string, runGates = true): string[] {
  const wtErr = checkWorkTreeTamper(repo);
  if (wtErr) return [wtErr];
  if (fs.existsSync(path.join(gitPath(repo, "--git-dir"), "MERGE_HEAD"))) return cmdPreMergeCommit(repo, runGates);
  const stagedL = loadHooksCfg(repo, { staged: true });
  if (stagedL.err) return [stagedL.err];
  const cfgs: HooksConfig[] = [stagedL.cfg];
  let headC: JsonObject | null = null;
  const repoHasHead = hasHead(repo);
  if (repoHasHead) {
    const hl = loadHooksCfg(repo, { ref: "HEAD" });
    if (hl.err) return [hl.err];
    headC = hl.contract;
    cfgs.push(hl.cfg);
  }
  const { subPrefix, contractRel } = resolveSubPrefix(repo);
  const prelimCfg = mergeHooksCfgs(cfgs);
  const baselines = collectPreCommitBaselines(repo, repoHasHead, contractRel, prelimCfg.protectedBranches);
  if (baselines.orphanErrs.length > 0) return baselines.orphanErrs;
  const cfg = mergeHooksCfgs([...cfgs, ...baselines.orphanCfgs]);

  const br = currentBranch(repo);
  if (br && isProtectedBranch(br, cfg.protectedBranches)) {
    return [`Direct commits to protected branch '${br}' are forbidden. Switch to a feature branch first.`];
  }
  const errors = checkPartialIndexDrift(repo, stagedL.contract ?? headC);
  if (headC && errors.length === 0) errors.push(...checkPartialIndexDrift(repo, headC));
  const stagedRes = runGitPaths(repo, ["diff", "--cached", "--name-only", "-z"]);
  if (stagedRes.err) return [...errors, stagedRes.err];
  const staged = stagedRes.paths;
  const mergedCodeGlobs = [
    ...new Set([
      ...codeGlobsForContract(stagedL.contract),
      ...codeGlobsForContract(headC),
      ...baselines.orphanContracts.flatMap((c) => codeGlobsForContract(c)),
    ]),
  ];
  const localStaged = staged.map((f) => stripSubPrefix(f, subPrefix)).filter((f): f is string => f !== null);
  if (cfg.isolatedFiles.length > 0 && localStaged.length > 0) errors.push(...checkIsolatedFileCommit(localStaged, cfg.isolatedFiles, mergedCodeGlobs));

  const seenE = new Set<string>();
  const addErr = (list: readonly string[]): void => {
    for (const e of list) if (!seenE.has(e)) { seenE.add(e); errors.push(e); }
  };
  const baselineRel = subPrefix ? `${subPrefix}/${DEFAULT_BASELINE_REL}` : DEFAULT_BASELINE_REL;
  const mustCheckContract = staged.includes(contractRel) || baselines.orphanBaseCommits.length > 0;
  if (mustCheckContract) {
    const newC = gitShowText(repo, `:${contractRel}`);
    const oldTexts: (string | null)[] = baselines.contractBaseCommits.length > 0
      ? baselines.contractBaseCommits.map((c) => gitShowText(repo, `${c}:${contractRel}`))
      : repoHasHead
        ? [gitShowText(repo, `HEAD:${contractRel}`)]
        : [null];
    for (const oldC of oldTexts) addErr(runContractRatchetForTarget(repo, { staged: true }, subPrefix, contractRel, oldC, newC));
  }
  const newB = gitShowText(repo, `:${baselineRel}`);
  if (staged.includes(baselineRel) || (baselines.orphanBaseCommits.length > 0 && newB !== null)) {
    const oldBases: readonly [string | null, boolean][] = baselines.contractBaseCommits.length > 0
      ? baselines.contractBaseCommits.map((c) => [gitShowText(repo, `${c}:${baselineRel}`), hasBlob(repo, c, contractRel)])
      : repoHasHead
        ? [[gitShowText(repo, `HEAD:${baselineRel}`), hasBlob(repo, "HEAD", contractRel)]]
        : [[null, false]];
    for (const [oldB, hadC] of oldBases) addErr(checkBaselineRatchet(oldB, newB, hadC, baselineRel));
  }
  for (const ledger of cfg.appendOnlyFiles) {
    const lRel = subPrefix ? `${subPrefix}/${ledger}` : ledger;
    const stagedLedger = gitShowText(repo, `:${lRel}`);
    if (staged.includes(lRel) && repoHasHead) {
      addErr(checkAppendOnlyLedger(gitShowText(repo, `HEAD:${lRel}`), stagedLedger, lRel));
    }
    for (const ob of baselines.orphanBaseCommits) {
      if (hasBlob(repo, ob, lRel)) {
        addErr(checkAppendOnlyLedger(gitShowText(repo, `${ob}:${lRel}`), stagedLedger, lRel));
      }
    }
  }
  const hasScannedStaged = staged.some((f) => {
    const local = stripSubPrefix(f, subPrefix);
    return local !== null && (isScannedPath(local, stagedL.contract) || (headC !== null && isScannedPath(local, headC)));
  });
  if (runGates && errors.length === 0 && hasScannedStaged) {
    const treeSha = runGit(repo, ["write-tree"], true).stdout.trim();
    errors.push(...runArchGateOnTreeOrCommit(repo, treeSha));
  }
  return errors;
}

export function cmdPrePush(repo: string, refLines: readonly string[], runGates = true): string[] {
  const wtErr = checkWorkTreeTamper(repo);
  if (wtErr) return [wtErr];
  const baseCfgs: HooksConfig[] = [];
  const errors: string[] = [];
  if (hasHead(repo)) {
    const hl = loadHooksCfg(repo, { ref: "HEAD" });
    if (hl.err) errors.push(hl.err);
    else baseCfgs.push(hl.cfg);
  }
  for (const ref of BASE_REFS) {
    if (runGit(repo, ["rev-parse", "--verify", `${ref}^{commit}`]).status === 0) {
      const rl = loadHooksCfg(repo, { ref });
      if (rl.err) errors.push(rl.err);
      else baseCfgs.push(rl.cfg);
    }
  }
  const checkedShas = new Set<string>();
  for (const raw of refLines) {
    const parts = raw.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [, localSha = "", remoteRef = "", remoteSha = ""] = parts;
    const refCfgs = [...baseCfgs];
    if (localSha !== ZERO_SHA && runGit(repo, ["rev-parse", "--verify", `${localSha}^{commit}`]).status === 0) {
      const ll = loadHooksCfg(repo, { ref: localSha });
      if (ll.err) errors.push(ll.err);
      else refCfgs.push(ll.cfg);
    }
    if (remoteSha !== ZERO_SHA && runGit(repo, ["rev-parse", "--verify", `${remoteSha}^{commit}`]).status === 0) {
      const rl = loadHooksCfg(repo, { ref: remoteSha });
      if (rl.err) errors.push(rl.err);
      else refCfgs.push(rl.cfg);
    } else if (localSha === ZERO_SHA && remoteRef.startsWith("refs/heads/")) {
      const shortBranch = remoteRef.slice("refs/heads/".length);
      for (const candRef of [`refs/remotes/origin/${shortBranch}`, `refs/heads/${shortBranch}`]) {
        if (runGit(repo, ["rev-parse", "--verify", `${candRef}^{commit}`]).status === 0) {
          const cl = loadHooksCfg(repo, { ref: candRef });
          if (cl.err) errors.push(cl.err);
          else refCfgs.push(cl.cfg);
        }
      }
    }
    const cfg = mergeHooksCfgs(refCfgs);
    if (localSha === ZERO_SHA) {
      if (isProtectedRemoteRef(remoteRef, cfg.protectedBranches)) {
        errors.push(`Deleting protected remote branch ${remoteRef} is strictly forbidden.`);
      }
      continue;
    }
    const baseSha: string | null = remoteSha === ZERO_SHA ? null : remoteSha;
    errors.push(...verifyCommitRange(repo, baseSha, localSha, { extraProtectedBranches: cfg.protectedBranches }));
    if (runGates && !checkedShas.has(localSha)) {
      errors.push(...runArchGateOnTreeOrCommit(repo, localSha));
      checkedShas.add(localSha);
    }
    if (isProtectedRemoteRef(remoteRef, cfg.protectedBranches) && cfg.requireStampOnProtectedPush) {
      const tree = runGit(repo, ["rev-parse", `${localSha}^{tree}`]).stdout.trim();
      const st = tree ? stampStatus(repo, cfg, tree) : { ok: false, reason: "missing tree SHA" };
      if (!st.ok) errors.push(`Push to ${remoteRef} blocked: tree ${tree.slice(0, 12)} failed stamp check (${st.reason}).`);
    }
  }
  return errors;
}
