/** Low-level git execution, worktree tamper validation, and commit-range diff verification for `git-guard`. */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { DEFAULT_CONTRACT_REL, filterPathsByContractScan, getHooksConfig, isPlainObject, loadContract, type HooksConfig } from "../core/contract.ts";
import type { JsonObject } from "../core/ir.ts";
import { checkAppendOnlyLedger, checkBaselineRatchet, checkContractRatchet, checkIsolatedFileCommit, checkMergeLedgerPreservation, DEFAULT_BASELINE_REL } from "../core/ratchet.ts";

export const ZERO_SHA = "0".repeat(40);
export const BASE_REFS = ["origin/main", "main", "origin/master", "master"] as const;

function baseRefsFor(protectedBranches: readonly string[] = []): string[] {
  const refs: string[] = [...BASE_REFS];
  for (const raw of protectedBranches) {
    const b = raw.trim().replace(/^refs\/heads\//i, "");
    if (!b) continue;
    for (const cand of [`origin/${b}`, b]) if (!refs.includes(cand)) refs.push(cand);
  }
  return refs;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_COMMON_DIR;
  return env;
}

function gitBin(): string {
  const macGit = "/Library/Developer/CommandLineTools/usr/bin/git";
  return fs.existsSync(macGit) ? macGit : "git";
}

function realOrAbs(p: string): string {
  return fs.existsSync(p) ? fs.realpathSync(p) : path.resolve(p);
}

export function runGit(
  repo: string,
  args: readonly string[],
  check = false,
  extraEnv?: Readonly<Record<string, string>>,
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env };
  if (!extraEnv || !("GIT_WORK_TREE" in extraEnv)) delete baseEnv.GIT_WORK_TREE;
  if (!extraEnv || !("GIT_DIR" in extraEnv)) delete baseEnv.GIT_DIR;
  if (!extraEnv || !("GIT_COMMON_DIR" in extraEnv)) delete baseEnv.GIT_COMMON_DIR;
  if (baseEnv.GIT_INDEX_FILE && !path.isAbsolute(baseEnv.GIT_INDEX_FILE) && (!extraEnv || !("GIT_INDEX_FILE" in extraEnv))) {
    baseEnv.GIT_INDEX_FILE = path.resolve(process.cwd(), baseEnv.GIT_INDEX_FILE);
  }
  const cp = spawnSync(
    gitBin(),
    ["-c", "core.quotePath=false", "-c", "diff.relative=false", "-c", "diff.renames=false", "-c", "core.symlinks=true", ...args],
    {
      cwd: repo,
      encoding: "utf-8",
      maxBuffer: 32 * 1024 * 1024,
      env: extraEnv ? { ...baseEnv, ...extraEnv } : baseEnv,
    },
  );
  const status = cp.status ?? 1;
  if (check && status !== 0) throw new Error(`git ${args.join(" ")} failed (${status}): ${cp.stderr}`);
  return { status, stdout: cp.stdout ?? "", stderr: cp.stderr ?? "" };
}

export function runGitPaths(repo: string, args: readonly string[]): { readonly paths: string[]; readonly err: string | null } {
  const cp = runGit(repo, args);
  if (cp.status !== 0) {
    return { paths: [], err: `git ${args.join(" ")} failed (${cp.status}, fail-closed): ${cp.stderr.trim()}` };
  }
  return { paths: cp.stdout.split("\0").filter(Boolean), err: null };
}

export function gitPath(repo: string, flag: string): string {
  const raw = runGit(repo, ["rev-parse", flag], true).stdout.trim();
  return path.isAbsolute(raw) ? raw : path.resolve(repo, raw);
}

export function gitShowText(repo: string, spec: string): string | null {
  const cp = runGit(repo, ["show", spec]);
  return cp.status === 0 ? cp.stdout : null;
}

export function hasBlob(repo: string, sha: string, rel: string): boolean {
  return runGit(repo, ["cat-file", "-e", `${sha}:${rel}`]).status === 0;
}

export function currentBranch(repo: string): string | null {
  const cp = runGit(repo, ["symbolic-ref", "--short", "HEAD"]);
  if (cp.status === 0 && cp.stdout.trim()) return cp.stdout.trim();
  try {
    const gd = gitPath(repo, "--git-dir");
    for (const rel of ["rebase-merge/head-name", "rebase-apply/head-name"] as const) {
      const f = path.join(gd, rel);
      if (!fs.existsSync(f)) continue;
      const raw = fs.readFileSync(f, "utf-8").trim();
      if (raw && raw !== "detached HEAD") {
        return raw.startsWith("refs/heads/") ? raw.slice("refs/heads/".length) : raw;
      }
    }
  } catch {
    // allow-swallow unreadable rebase state falls back to detached HEAD
  }
  return null;
}

export function hasHead(repo: string): boolean {
  return runGit(repo, ["rev-parse", "--verify", "HEAD"]).status === 0;
}

function normBranchLower(raw: string): string {
  const s = raw.trim().toLowerCase();
  return s.startsWith("refs/heads/") ? s.slice("refs/heads/".length) : s;
}

export function isProtectedBranch(branch: string, protectedBranches: readonly string[]): boolean {
  const nb = normBranchLower(branch);
  return protectedBranches.some((pb) => normBranchLower(pb) === nb);
}

export function isProtectedRemoteRef(remoteRef: string, protectedBranches: readonly string[]): boolean {
  const low = remoteRef.trim().toLowerCase();
  return protectedBranches.some((pb) => low === `refs/heads/${normBranchLower(pb)}`);
}

function parseContractRaw(raw: string | null): { readonly contract: JsonObject | null; readonly err: string | null } {
  if (raw === null) return { contract: null, err: null };
  try {
    const data: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!isPlainObject(data)) return { contract: null, err: `${DEFAULT_CONTRACT_REL} root must be a JSON object (fail-closed)` };
    return { contract: data, err: null };
  } catch (exc) {
    return { contract: null, err: `${DEFAULT_CONTRACT_REL} is invalid JSON (fail-closed): ${String(exc)}` };
  }
}

export function resolveSubPrefix(repo: string): { readonly gitTop: string; readonly subPrefix: string; readonly contractRel: string } {
  const topRaw = runGit(repo, ["rev-parse", "--show-toplevel"]);
  const absRepo = path.resolve(repo);
  const pkgReal = fs.existsSync(absRepo) ? fs.realpathSync(absRepo) : absRepo;
  const topTrim = topRaw.status === 0 ? topRaw.stdout.trim() : "";
  const gitTop = topTrim && fs.existsSync(topTrim) ? fs.realpathSync(topTrim) : pkgReal;
  const rel = path.relative(gitTop, pkgReal).replaceAll("\\", "/");
  const subPrefix = rel && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : "";
  const contractRel = subPrefix ? `${subPrefix}/${DEFAULT_CONTRACT_REL}` : DEFAULT_CONTRACT_REL;
  return { gitTop, subPrefix, contractRel };
}

export function stripSubPrefix(gitRel: string, subPrefix: string): string | null {
  if (!subPrefix) return gitRel;
  return gitRel.startsWith(`${subPrefix}/`) ? gitRel.slice(subPrefix.length + 1) : null;
}

export function runContractRatchetForTarget(
  repo: string,
  source: { readonly staged: true } | { readonly commit: string },
  subPrefix: string,
  contractRel: string,
  oldC: string | null,
  newC: string | null,
): string[] {
  const oldP = parseContractRaw(oldC).contract;
  const newP = parseContractRaw(newC).contract;
  const needFiles =
    oldP !== null &&
    newP !== null &&
    ((isPlainObject(oldP.hygiene) && oldP.hygiene.forbid_empty_layers === true) ||
      (isPlainObject(newP.hygiene) && newP.hygiene.forbid_empty_layers === true));
  if (!needFiles) return checkContractRatchet(oldC, newC, contractRel);
  const res = "staged" in source
    ? runGitPaths(repo, ["ls-files", "--cached", "--full-name", "-z"])
    : runGitPaths(repo, ["ls-tree", "-r", "--name-only", "--full-tree", "-z", source.commit]);
  if (res.err) return checkContractRatchet(oldC, newC, contractRel);
  const localPaths = res.paths.map((f) => stripSubPrefix(f, subPrefix)).filter((f): f is string => f !== null);
  return checkContractRatchet(oldC, newC, contractRel, { currentFiles: filterPathsByContractScan(localPaths, oldP, { useDefaults: true }) });
}

export function loadHooksCfg(
  repo: string,
  opts: { readonly ref?: string; readonly staged?: boolean } = {},
): { readonly contract: JsonObject | null; readonly cfg: HooksConfig; readonly err: string | null } {
  const def = getHooksConfig(null);
  const { contractRel } = resolveSubPrefix(repo);
  if (opts.staged || opts.ref !== undefined) {
    const raw = gitShowText(repo, opts.staged ? `:${contractRel}` : `${opts.ref}:${contractRel}`);
    const { contract, err } = parseContractRaw(raw);
    if (err) return { contract: null, cfg: def, err };
    try {
      return { contract, cfg: getHooksConfig(contract), err: null };
    } catch (exc) {
      return { contract: null, cfg: def, err: `${contractRel} invalid hooks config (fail-closed): ${String(exc)}` };
    }
  }
  const cpath = path.join(repo, DEFAULT_CONTRACT_REL);
  if (!fs.existsSync(cpath)) return { contract: null, cfg: def, err: null };
  try {
    const contract = loadContract(repo, cpath);
    return { contract, cfg: getHooksConfig(contract), err: null };
  } catch (exc) {
    return { contract: null, cfg: def, err: `${contractRel} failed to load (fail-closed): ${String(exc)}` };
  }
}

export function mergeHooksCfgs(cfgs: readonly HooksConfig[]): HooksConfig {
  const base = getHooksConfig(null);
  const union = (pick: (c: HooksConfig) => readonly string[]): string[] => {
    const out: string[] = [];
    for (const c of cfgs) for (const item of pick(c)) if (!out.includes(item)) out.push(item);
    return out;
  };
  const pb = union((c) => c.protectedBranches);
  const ao = union((c) => c.appendOnlyFiles);
  const iso = union((c) => c.isolatedFiles);
  return {
    protectedBranches: pb.length > 0 ? pb : base.protectedBranches,
    appendOnlyFiles: ao,
    isolatedFiles: iso,
    stampFilename: cfgs.find((c) => c.stampFilename && c.stampFilename !== base.stampFilename)?.stampFilename ?? base.stampFilename,
    requireStampOnProtectedMerge: cfgs.some((c) => c.requireStampOnProtectedMerge),
    requireStampOnProtectedPush: cfgs.some((c) => c.requireStampOnProtectedPush),
    forbidTaintedStamps: cfgs.length > 0 ? cfgs.some((c) => c.forbidTaintedStamps) : true,
    checkCommand: cfgs.find((c) => c.checkCommand && c.checkCommand !== base.checkCommand)?.checkCommand ?? base.checkCommand,
  };
}

function normScanRootGlob(root: string): string {
  const cleaned = root.trim().replaceAll("\\", "/").replace(/^(?:\/+|\.\/)+/, "").replace(/\/+$/g, "");
  return !cleaned || cleaned === "." ? "**" : `${cleaned}/**`;
}

export function codeGlobsForContract(contract: JsonObject | null): string[] {
  if (!contract || !Array.isArray(contract.scan_roots)) return [];
  return contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0).map(normScanRootGlob);
}

function canonicalGitRevParseDir(repo: string, flag: "--git-common-dir" | "--git-dir"): string {
  const cleanEnv = cleanGitEnv();
  let cp = spawnSync(gitBin(), ["-C", repo, "rev-parse", "--path-format=absolute", flag], { encoding: "utf-8", env: cleanEnv });
  if ((cp.status ?? 1) !== 0 || !(cp.stdout ?? "").trim()) {
    cp = spawnSync(gitBin(), ["-C", repo, "rev-parse", flag], { encoding: "utf-8", env: cleanEnv });
  }
  const raw = (cp.stdout ?? "").trim();
  if ((cp.status ?? 1) !== 0 || !raw) return "";
  const resolved = path.isAbsolute(raw) ? raw : path.resolve(repo, raw);
  return realOrAbs(resolved);
}

export function canonicalCommonGitDir(repo: string): string {
  return canonicalGitRevParseDir(repo, "--git-common-dir");
}

function canonicalGitTop(repo: string): string {
  const cp = spawnSync(gitBin(), ["-C", repo, "rev-parse", "--show-toplevel"], { encoding: "utf-8", env: cleanGitEnv() });
  const raw = (cp.stdout ?? "").trim();
  if ((cp.status ?? 1) !== 0 || !raw || !fs.existsSync(raw)) return "";
  return fs.realpathSync(raw);
}

function envPathMatchesTarget(rawOverride: string, repo: string, gitTop: string, target: string): boolean {
  if (path.isAbsolute(rawOverride)) return realOrAbs(rawOverride) === target;
  const bases = gitTop && gitTop !== path.resolve(repo) ? [repo, gitTop] : [repo];
  return bases.some((b) => realOrAbs(path.resolve(b, rawOverride)) === target);
}

export function checkWorkTreeTamper(repo: string): string | null {
  const gitTop = canonicalGitTop(repo);
  const commonOverride = process.env.GIT_COMMON_DIR;
  if (commonOverride) {
    try {
      const canon = canonicalCommonGitDir(repo);
      if (!canon || !envPathMatchesTarget(commonOverride, repo, gitTop, canon)) {
        return `GIT_COMMON_DIR override '${commonOverride}' does not match repository common git dir (fail-closed)`;
      }
    } catch {
      // allow-swallow invalid path fails closed
      return `GIT_COMMON_DIR override '${commonOverride}' is invalid (fail-closed)`;
    }
  }
  const gdOverride = process.env.GIT_DIR;
  if (gdOverride) {
    try {
      const ownGd = canonicalGitRevParseDir(repo, "--git-dir");
      if (!ownGd || !envPathMatchesTarget(gdOverride, repo, gitTop, ownGd)) {
        return `GIT_DIR override '${gdOverride}' does not match repository git dir (fail-closed)`;
      }
    } catch {
      // allow-swallow invalid path fails closed
      return `GIT_DIR override '${gdOverride}' is invalid (fail-closed)`;
    }
  }
  const wt = process.env.GIT_WORK_TREE;
  if (!wt) return null;
  if (!gitTop) {
    return `GIT_WORK_TREE override '${wt}' could not be verified against a valid repository worktree (fail-closed)`;
  }
  try {
    if (envPathMatchesTarget(wt, repo, gitTop, gitTop)) return null;
    return `GIT_WORK_TREE override '${wt}' does not match repository worktree (fail-closed)`;
  } catch {
    // allow-swallow invalid path fails closed
    return `GIT_WORK_TREE override '${wt}' is invalid (fail-closed)`;
  }
}

export function maximalCommits(repo: string, commits: readonly string[]): string[] {
  const uniq = [...new Set(commits)];
  return uniq.filter((a) => !uniq.some((b) => a !== b && runGit(repo, ["merge-base", "--is-ancestor", a, b]).status === 0));
}

export function collectBaselineRefCommits(
  repo: string,
  initialProtectedBranches: readonly string[] = [],
): {
  readonly refCommits: string[];
  readonly cfgs: HooksConfig[];
  readonly contracts: JsonObject[];
  readonly errs: string[];
} {
  const queue = baseRefsFor(initialProtectedBranches);
  const visitedRefs = new Set<string>();
  const refCommits: string[] = [];
  const cfgs: HooksConfig[] = [];
  const contracts: JsonObject[] = [];
  const errs: string[] = [];
  while (queue.length > 0) {
    const ref = queue.shift()!;
    if (visitedRefs.has(ref)) continue;
    visitedRefs.add(ref);
    const cp = runGit(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
    const sha = cp.stdout.trim();
    if (cp.status !== 0 || !sha) continue;
    if (refCommits.includes(sha)) continue;
    refCommits.push(sha);
    const rl = loadHooksCfg(repo, { ref: sha });
    if (rl.err) errs.push(rl.err);
    else {
      cfgs.push(rl.cfg);
      if (rl.contract) contracts.push(rl.contract);
      for (const extraRef of baseRefsFor(rl.cfg.protectedBranches)) {
        if (!visitedRefs.has(extraRef)) queue.push(extraRef);
      }
    }
  }
  return { refCommits, cfgs, contracts, errs };
}

function pushUniqueErrors(target: string[], seen: Set<string>, items: readonly string[]): void {
  for (const e of items) if (!seen.has(e)) { seen.add(e); target.push(e); }
}

function checkBaselineAgainstHead(
  repo: string,
  baseCommit: string,
  headCommit: string,
  contractRel: string,
  subPrefix: string,
  cfg: HooksConfig,
  requireCheckWithoutDiff: boolean,
  errors: string[],
  seen: Set<string>,
): void {
  const netRes = runGitPaths(repo, ["diff", "--name-only", "-z", baseCommit, headCommit]);
  if (netRes.err) { pushUniqueErrors(errors, seen, [netRes.err]); return; }
  const netChanged = new Set(netRes.paths);
  const baselineRel = subPrefix ? `${subPrefix}/${DEFAULT_BASELINE_REL}` : DEFAULT_BASELINE_REL;
  if (netChanged.has(contractRel) || (requireCheckWithoutDiff && (hasBlob(repo, baseCommit, contractRel) || hasBlob(repo, headCommit, contractRel)))) {
    pushUniqueErrors(errors, seen, runContractRatchetForTarget(repo, { commit: headCommit }, subPrefix, contractRel, gitShowText(repo, `${baseCommit}:${contractRel}`), gitShowText(repo, `${headCommit}:${contractRel}`)));
  }
  if (netChanged.has(baselineRel) || (requireCheckWithoutDiff && (hasBlob(repo, baseCommit, baselineRel) || hasBlob(repo, headCommit, baselineRel)))) {
    pushUniqueErrors(errors, seen, checkBaselineRatchet(gitShowText(repo, `${baseCommit}:${baselineRel}`), gitShowText(repo, `${headCommit}:${baselineRel}`), hasBlob(repo, baseCommit, contractRel), baselineRel));
  }
  for (const ledger of cfg.appendOnlyFiles) {
    const lRel = subPrefix ? `${subPrefix}/${ledger}` : ledger;
    if (netChanged.has(lRel) || (requireCheckWithoutDiff && hasBlob(repo, baseCommit, lRel))) {
      pushUniqueErrors(errors, seen, checkAppendOnlyLedger(gitShowText(repo, `${baseCommit}:${lRel}`), gitShowText(repo, `${headCommit}:${lRel}`), lRel));
    }
  }
}

function verifyWalkedCommits(
  repo: string,
  commits: readonly string[],
  contractRel: string,
  subPrefix: string,
  cfg: HooksConfig,
  codeGlobs: readonly string[],
  hasEffectiveBase: boolean,
  errors: string[],
  seen: Set<string>,
): void {
  for (const sha of commits) {
    const pCp = runGit(repo, ["rev-list", "--parents", "-n", "1", sha]);
    if (pCp.status !== 0) {
      pushUniqueErrors(errors, seen, [`[${sha.slice(0, 7)}] git rev-list --parents failed (fail-closed): ${pCp.stderr.trim()}`]);
      continue;
    }
    const parents = pCp.stdout.trim().split(/\s+/).slice(1);
    if (parents.length > 1) {
      const touched = new Set<string>();
      for (const p of parents) {
        const dRes = runGitPaths(repo, ["diff", "--name-only", "-z", `${p}..${sha}`]);
        if (dRes.err) { pushUniqueErrors(errors, seen, [`[${sha.slice(0, 7)}] ${dRes.err}`]); continue; }
        for (const f of dRes.paths) touched.add(f);
      }
      const baselineRel = subPrefix ? `${subPrefix}/${DEFAULT_BASELINE_REL}` : DEFAULT_BASELINE_REL;
      if (touched.has(contractRel)) {
        const shaC = gitShowText(repo, `${sha}:${contractRel}`);
        for (const p of parents) {
          pushUniqueErrors(errors, seen, runContractRatchetForTarget(repo, { commit: sha }, subPrefix, contractRel, gitShowText(repo, `${p}:${contractRel}`), shaC).map((e) => `[${sha.slice(0, 7)} vs ${p.slice(0, 7)}] ${e}`));
        }
      }
      if (touched.has(baselineRel)) {
        const shaB = gitShowText(repo, `${sha}:${baselineRel}`);
        for (const p of parents) {
          pushUniqueErrors(errors, seen, checkBaselineRatchet(gitShowText(repo, `${p}:${baselineRel}`), shaB, hasBlob(repo, p, contractRel), baselineRel).map((e) => `[${sha.slice(0, 7)} vs ${p.slice(0, 7)}] ${e}`));
        }
      }
      for (const ledger of cfg.appendOnlyFiles) {
        const lRel = subPrefix ? `${subPrefix}/${ledger}` : ledger;
        if (touched.has(lRel)) {
          const ptexts: [string, string | null][] = parents.map((p) => [`parent ${p.slice(0, 7)}`, gitShowText(repo, `${p}:${lRel}`)]);
          pushUniqueErrors(errors, seen, checkMergeLedgerPreservation(ptexts, gitShowText(repo, `${sha}:${lRel}`), lRel).map((e) => `[${sha.slice(0, 7)}] ${e}`));
        }
      }
    } else {
      const parent = parents[0] ?? null;
      const cRes = runGitPaths(repo, parent ? ["diff", "--name-only", "-z", `${parent}..${sha}`] : ["diff-tree", "--no-commit-id", "--name-only", "-r", "--root", "-z", sha]);
      if (cRes.err) { pushUniqueErrors(errors, seen, [`[${sha.slice(0, 7)}] ${cRes.err}`]); continue; }
      const changed = cRes.paths;
      const localChanged = changed.map((f) => stripSubPrefix(f, subPrefix)).filter((f): f is string => f !== null);
      if (cfg.isolatedFiles.length > 0 && localChanged.length > 0) {
        pushUniqueErrors(errors, seen, checkIsolatedFileCommit(localChanged, cfg.isolatedFiles, codeGlobs).map((e) => `[${sha.slice(0, 7)}] ${e}`));
      }
      if (parent) {
        for (const ledger of cfg.appendOnlyFiles) {
          const lRel = subPrefix ? `${subPrefix}/${ledger}` : ledger;
          if (changed.includes(lRel)) {
            pushUniqueErrors(errors, seen, checkAppendOnlyLedger(gitShowText(repo, `${parent}:${lRel}`), gitShowText(repo, `${sha}:${lRel}`), lRel).map((e) => `[${sha.slice(0, 7)}] ${e}`));
          }
        }
        const baselineRel = subPrefix ? `${subPrefix}/${DEFAULT_BASELINE_REL}` : DEFAULT_BASELINE_REL;
        if (!hasEffectiveBase && changed.includes(contractRel)) {
          pushUniqueErrors(errors, seen, runContractRatchetForTarget(repo, { commit: sha }, subPrefix, contractRel, gitShowText(repo, `${parent}:${contractRel}`), gitShowText(repo, `${sha}:${contractRel}`)).map((e) => `[${sha.slice(0, 7)}] ${e}`));
        }
        if (!hasEffectiveBase && changed.includes(baselineRel)) {
          pushUniqueErrors(errors, seen, checkBaselineRatchet(gitShowText(repo, `${parent}:${baselineRel}`), gitShowText(repo, `${sha}:${baselineRel}`), hasBlob(repo, parent, contractRel), baselineRel).map((e) => `[${sha.slice(0, 7)}] ${e}`));
        }
      }
    }
  }
}

export function verifyCommitRange(
  repo: string,
  baseSha: string | null,
  headSha: string,
  opts: { readonly extraProtectedBranches?: readonly string[] } = {},
): string[] {
  const { subPrefix, contractRel } = resolveSubPrefix(repo);
  const headCp = runGit(repo, ["rev-parse", "--verify", `${headSha}^{commit}`]);
  const headCommit = headCp.stdout.trim();
  if (headCp.status !== 0 || !headCommit) return [`invalid or unreachable head_sha '${headSha}' (fail-closed)`];
  const headL = loadHooksCfg(repo, { ref: headCommit });
  const errors: string[] = [];
  const seen = new Set<string>();
  if (headL.err) pushUniqueErrors(errors, seen, [headL.err]);
  const hasExplicitBase = Boolean(baseSha && baseSha !== ZERO_SHA);
  const cfgs: HooksConfig[] = [headL.cfg];
  const contracts: (JsonObject | null)[] = [headL.contract];

  let commits: string[];
  let hasEffectiveBase = false;
  if (hasExplicitBase && baseSha) {
    const baseCp = runGit(repo, ["rev-parse", "--verify", `${baseSha}^{commit}`]);
    const baseCommit = baseCp.stdout.trim();
    if (baseCp.status !== 0 || !baseCommit) return [`invalid or unreachable base_sha '${baseSha}' (fail-closed)`];
    const baseL = loadHooksCfg(repo, { ref: baseCommit });
    if (baseL.err) pushUniqueErrors(errors, seen, [baseL.err]);
    cfgs.push(baseL.cfg);
    contracts.push(baseL.contract);
    const cfg = mergeHooksCfgs(cfgs);
    const codeGlobs = [...new Set(contracts.flatMap((c) => codeGlobsForContract(c)))];
    const isAnc = runGit(repo, ["merge-base", "--is-ancestor", baseCommit, headCommit]).status === 0;
    const mb = isAnc ? baseCommit : runGit(repo, ["merge-base", baseCommit, headCommit]).stdout.trim();
    const revArgs = mb ? ["rev-list", "--reverse", `${mb}..${headCommit}`] : ["rev-list", "--reverse", headCommit];
    commits = runGit(repo, revArgs, true).stdout.split(/\r?\n/).filter(Boolean);
    checkBaselineAgainstHead(repo, baseCommit, headCommit, contractRel, subPrefix, cfg, !isAnc, errors, seen);
    verifyWalkedCommits(repo, commits, contractRel, subPrefix, cfg, codeGlobs, true, errors, seen);
    return errors;
  }

  const discovered = collectBaselineRefCommits(repo, [...headL.cfg.protectedBranches, ...(opts.extraProtectedBranches ?? [])]);
  pushUniqueErrors(errors, seen, discovered.errs);
  const strictlyOlderBases: string[] = [];
  const orphanBaselines: string[] = [];
  for (const refCommit of discovered.refCommits) {
    const mbCp = runGit(repo, ["merge-base", refCommit, headCommit]);
    const mb = mbCp.stdout.trim();
    if (mbCp.status === 0 && mb) {
      if (mb !== headCommit && !strictlyOlderBases.includes(mb)) strictlyOlderBases.push(mb);
    } else if (!orphanBaselines.includes(refCommit)) {
      orphanBaselines.push(refCommit);
    }
  }
  const activeBases = [...new Set([...strictlyOlderBases, ...orphanBaselines])];
  for (const b of activeBases) {
    const bl = loadHooksCfg(repo, { ref: b });
    if (bl.err) pushUniqueErrors(errors, seen, [bl.err]);
    else {
      cfgs.push(bl.cfg);
      contracts.push(bl.contract);
    }
  }
  if (strictlyOlderBases.length === 0 && orphanBaselines.length === 0) {
    cfgs.push(...discovered.cfgs);
    contracts.push(...discovered.contracts);
  }
  const cfg = mergeHooksCfgs(cfgs);
  const codeGlobs = [...new Set(contracts.flatMap((c) => codeGlobsForContract(c)))];

  if (strictlyOlderBases.length > 0) {
    hasEffectiveBase = true;
    const maxOlder = maximalCommits(repo, strictlyOlderBases);
    for (const b of maxOlder) {
      checkBaselineAgainstHead(repo, b, headCommit, contractRel, subPrefix, cfg, false, errors, seen);
    }
    for (const ob of maximalCommits(repo, orphanBaselines)) {
      checkBaselineAgainstHead(repo, ob, headCommit, contractRel, subPrefix, cfg, true, errors, seen);
    }
    commits = runGit(repo, ["rev-list", "--reverse", headCommit, "--not", ...maxOlder], true).stdout.split(/\r?\n/).filter(Boolean);
  } else {
    for (const ob of maximalCommits(repo, orphanBaselines)) {
      checkBaselineAgainstHead(repo, ob, headCommit, contractRel, subPrefix, cfg, true, errors, seen);
    }
    commits = runGit(repo, ["rev-list", "--reverse", headCommit], true).stdout.split(/\r?\n/).filter(Boolean);
  }

  verifyWalkedCommits(repo, commits, contractRel, subPrefix, cfg, codeGlobs, hasEffectiveBase, errors, seen);
  return errors;
}
