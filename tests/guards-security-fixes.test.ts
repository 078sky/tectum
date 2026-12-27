import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { evaluatePreToolUse } from "../src/guards/agent-guard.ts";
import {
  checkPartialIndexDrift,
  cmdPreCommit,
  cmdPreMergeCommit,
  cmdPrePush,
  runGit,
  stampStatus,
  stampWrite,
  verifyCommitRange,
} from "../src/guards/git-guard.ts";
import { persistStampRecord } from "../src/guards/stamp-store.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");
const ZERO_SHA = "0".repeat(40);

function makeBaseContract(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 2,
    languages: ["typescript"],
    scan_roots: ["src"],
    scan_extensions: [".ts"],
    layers: [
      { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
      { id: "L1_App", rank: 1, globs: ["src/app/**"], allow: ["L0_Core"] },
    ],
    hygiene: { max_function_loc: 100, max_file_loc: 700 },
    hooks: {
      protected_branches: ["main", "master"],
      append_only_files: ["docs/ledger.jsonl"],
      isolated_files: [],
      stamp_filename: "tectum_check_stamps.json",
      forbid_tainted_stamps: true,
    },
    ...extra,
  };
}

function initGitRepo(dir: string, branch = "main"): void {
  runGit(dir, ["init", "-b", branch], true);
  runGit(dir, ["config", "user.name", "Test"], true);
  runGit(dir, ["config", "user.email", "test@local"], true);
}

function writeJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
}

function withEnv(overrides: Record<string, string | undefined>, fn: () => void): void {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("git-guard: git mv rename bypass and -z special filename quoting are blocked", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard01-"));
  try {
    initGitRepo(tmp);
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({
      hooks: {
        protected_branches: ["main", "master"],
        append_only_files: ["docs/ledger.jsonl"],
        isolated_files: ["docs/iso.md"],
      },
    }));
    fs.mkdirSync(path.join(tmp, "src/core"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/app"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/core/a.ts"), "export const A = 1;\n");
    fs.writeFileSync(path.join(tmp, "src/app/secret.ts"), "export const S = 2;\n");
    fs.writeFileSync(path.join(tmp, "docs/ledger.jsonl"), '{"id":1}\n{"id":2}\n');
    fs.writeFileSync(path.join(tmp, "docs/iso.md"), "spec\n");
    runGit(tmp, ["add", "-A"], true);
    runGit(tmp, ["commit", "-m", "init"], true);
    const baseSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();

    // 1a. git mv .tectum/contract.json docs/moved.json must be caught by pre-commit, verifyCommitRange, and pre-push
    runGit(tmp, ["checkout", "-b", "feat/mv-contract"], true);
    runGit(tmp, ["mv", ".tectum/contract.json", "docs/moved.json"], true);
    const mvContractPre = cmdPreCommit(tmp, false);
    assert.ok(mvContractPre.some((e) => e.includes(".tectum/contract.json") && /deleted|removed/i.test(e)), JSON.stringify(mvContractPre));
    runGit(tmp, ["commit", "--no-verify", "-m", "move contract"], true);
    const mvContractSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();
    const mvContractRange = verifyCommitRange(tmp, baseSha, mvContractSha);
    assert.ok(mvContractRange.some((e) => e.includes(".tectum/contract.json")), JSON.stringify(mvContractRange));
    const mvContractPush = cmdPrePush(tmp, [`refs/heads/feat/mv-contract ${mvContractSha} refs/heads/feat/mv-contract ${ZERO_SHA}`], false);
    assert.ok(mvContractPush.some((e) => e.includes(".tectum/contract.json")), JSON.stringify(mvContractPush));

    // 1b. git mv append-only ledger must be caught
    runGit(tmp, ["checkout", "-b", "feat/mv-ledger", baseSha], true);
    runGit(tmp, ["mv", "docs/ledger.jsonl", "docs/old.jsonl"], true);
    const mvLedgerPre = cmdPreCommit(tmp, false);
    assert.ok(mvLedgerPre.some((e) => e.includes("docs/ledger.jsonl") && e.includes("deleted")), JSON.stringify(mvLedgerPre));

    // 1c. git mv isolated file alongside code must be caught
    runGit(tmp, ["reset", "--hard", baseSha], true);
    runGit(tmp, ["mv", "docs/iso.md", "docs/iso-old.md"], true);
    fs.writeFileSync(path.join(tmp, "src/core/a.ts"), "export const A = 2;\n");
    runGit(tmp, ["add", "src/core/a.ts"], true);
    const mvIsoPre = cmdPreCommit(tmp, false);
    assert.ok(mvIsoPre.some((e) => e.includes("docs/iso.md") && e.includes("same commit as code")), JSON.stringify(mvIsoPre));

    // 1d. Filenames with `"` and `\` (normally C-quoted by git without `-z`) must not bypass drift or arch gate
    runGit(tmp, ["reset", "--hard", baseSha], true);
    const trickyRel = 'src/core/foo"bar.ts';
    fs.writeFileSync(path.join(tmp, trickyRel), 'import { S } from "../app/secret";\nexport const BAD = S;\n');
    const driftErrs = checkPartialIndexDrift(tmp, makeBaseContract());
    assert.ok(driftErrs.some((e) => e.includes(trickyRel)), JSON.stringify(driftErrs));
    runGit(tmp, ["add", trickyRel], true);
    const gateErrs = cmdPreCommit(tmp, true);
    assert.ok(gateErrs.some((e) => e.includes("arch_gate [layer_edge]")), JSON.stringify(gateErrs));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("git-guard: orphan branch cannot bypass contract ratchet or append-only ledger in pre-commit, pre-push, or verifyCommitRange", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard02-"));
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard02-fresh-"));
  try {
    initGitRepo(tmp);
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({ hygiene: { max_function_loc: 50, max_file_loc: 200 } }));
    fs.mkdirSync(path.join(tmp, "src/core"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/core/a.ts"), "export const A = 1;\n");
    fs.writeFileSync(path.join(tmp, "docs/ledger.jsonl"), '{"id":1}\n{"id":2}\n');
    runGit(tmp, ["add", "-A"], true);
    runGit(tmp, ["commit", "-m", "init"], true);

    // 2a. Unborn orphan branch weakening contract & truncating ledger
    runGit(tmp, ["checkout", "--orphan", "evil-orphan"], true);
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({
      hygiene: { max_function_loc: 9999, max_file_loc: 9999 },
      hooks: { protected_branches: ["main", "master"], append_only_files: [] },
    }));
    fs.writeFileSync(path.join(tmp, "docs/ledger.jsonl"), "");
    runGit(tmp, ["add", "-A"], true);
    const preErrs = cmdPreCommit(tmp, false);
    assert.ok(preErrs.some((e) => e.includes("max_function_loc") || e.includes("max_file_loc")), JSON.stringify(preErrs));
    assert.ok(preErrs.some((e) => e.includes("docs/ledger.jsonl") && e.includes("deleted")), JSON.stringify(preErrs));

    // 2b. Unborn orphan branch deleting contract & ledger completely (not even staged)
    runGit(tmp, ["rm", "--cached", ".tectum/contract.json", "docs/ledger.jsonl"], true);
    fs.rmSync(path.join(tmp, ".tectum/contract.json"));
    fs.rmSync(path.join(tmp, "docs/ledger.jsonl"));
    const delPreErrs = cmdPreCommit(tmp, false);
    assert.ok(delPreErrs.some((e) => e.includes(".tectum/contract.json")), JSON.stringify(delPreErrs));
    assert.ok(delPreErrs.some((e) => e.includes("docs/ledger.jsonl")), JSON.stringify(delPreErrs));

    // 2c. Committed orphan branch caught by verifyCommitRange(repo, null, orphanSha) & cmdPrePush
    runGit(tmp, ["commit", "--no-verify", "-m", "evil orphan root"], true);
    const orphanSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();
    const rangeErrs = verifyCommitRange(tmp, null, orphanSha);
    assert.ok(rangeErrs.some((e) => e.includes(".tectum/contract.json")), JSON.stringify(rangeErrs));
    assert.ok(rangeErrs.some((e) => e.includes("docs/ledger.jsonl")), JSON.stringify(rangeErrs));
    const pushErrs = cmdPrePush(tmp, [`refs/heads/evil-orphan ${orphanSha} refs/heads/evil-orphan ${ZERO_SHA}`], false);
    assert.ok(pushErrs.some((e) => e.includes(".tectum/contract.json")), JSON.stringify(pushErrs));
    assert.ok(pushErrs.some((e) => e.includes("docs/ledger.jsonl")), JSON.stringify(pushErrs));

    // 2d. Second commit on committed orphan branch still blocked by pre-commit
    fs.writeFileSync(path.join(tmp, "src/core/a.ts"), "export const A = 2;\n");
    runGit(tmp, ["add", "src/core/a.ts"], true);
    const secondCommitErrs = cmdPreCommit(tmp, false);
    assert.ok(secondCommitErrs.some((e) => e.includes(".tectum/contract.json")), JSON.stringify(secondCommitErrs));

    // 2e. Brand-new repo with no baseline refs passes initial commit on feature branch
    initGitRepo(fresh, "feat/init");
    writeJson(path.join(fresh, ".tectum/contract.json"), makeBaseContract());
    fs.mkdirSync(path.join(fresh, "src/core"), { recursive: true });
    fs.writeFileSync(path.join(fresh, "src/core/a.ts"), "export const A = 1;\n");
    runGit(fresh, ["add", "-A"], true);
    assert.deepEqual(cmdPreCommit(fresh, true), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(fresh, { recursive: true, force: true });
  }
});

test("git-guard: cmdPrePush checks all baselines, closes mb===head fail-open, and verifyCommitRange promotes mb", () => {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard03-bare-"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard03-repo-"));
  try {
    runGit(bare, ["init", "--bare", "-b", "main"], true);
    initGitRepo(tmp);
    runGit(tmp, ["remote", "add", "origin", bare], true);
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({
      hygiene: { max_function_loc: 100, max_file_loc: 700 },
      hooks: { protected_branches: ["main", "master"], append_only_files: ["docs/ledger.jsonl"], isolated_files: ["docs/iso.md"] },
    }));
    fs.mkdirSync(path.join(tmp, "src/core"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/core/a.ts"), "export const A = 1;\n");
    fs.writeFileSync(path.join(tmp, "docs/ledger.jsonl"), '{"id":1}\n');
    fs.writeFileSync(path.join(tmp, "docs/iso.md"), "v1\n");
    runGit(tmp, ["add", "-A"], true);
    runGit(tmp, ["commit", "-m", "c1"], true);
    runGit(tmp, ["push", "-u", "origin", "main"], true);
    const c1 = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();

    // 3a. Local main tightens 100 -> 50 (unpushed, so origin/main stays at 100); branch weakens back 50 -> 100
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({
      hygiene: { max_function_loc: 50, max_file_loc: 700 },
      hooks: { protected_branches: ["main", "master"], append_only_files: ["docs/ledger.jsonl"], isolated_files: ["docs/iso.md"] },
    }));
    runGit(tmp, ["add", ".tectum/contract.json"], true);
    runGit(tmp, ["commit", "-m", "tighten main to 50"], true);
    const c2 = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();

    runGit(tmp, ["checkout", "-b", "feat/weaken"], true);
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({
      hygiene: { max_function_loc: 100, max_file_loc: 700 },
      hooks: { protected_branches: ["main", "master"], append_only_files: ["docs/ledger.jsonl"], isolated_files: ["docs/iso.md"] },
    }));
    runGit(tmp, ["add", ".tectum/contract.json"], true);
    runGit(tmp, ["commit", "--no-verify", "-m", "weaken back to 100"], true);
    const c3 = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();
    const pushStaleErrs = cmdPrePush(tmp, [`refs/heads/feat/weaken ${c3} refs/heads/feat/weaken ${ZERO_SHA}`], false);
    assert.ok(pushStaleErrs.some((e) => e.includes("max_function_loc")), JSON.stringify(pushStaleErrs));

    // 3c-1. Intermediate tighten-then-partial-relax (700 -> 600 -> 650, net tighter than 700) must NOT false-block
    runGit(tmp, ["checkout", "-b", "feat/net-tighter", c2], true);
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({
      hygiene: { max_function_loc: 50, max_file_loc: 600 },
      hooks: { protected_branches: ["main", "master"], append_only_files: ["docs/ledger.jsonl"], isolated_files: ["docs/iso.md"] },
    }));
    runGit(tmp, ["add", ".tectum/contract.json"], true);
    runGit(tmp, ["commit", "-m", "tighten 700->600"], true);
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({
      hygiene: { max_function_loc: 50, max_file_loc: 650 },
      hooks: { protected_branches: ["main", "master"], append_only_files: ["docs/ledger.jsonl"], isolated_files: ["docs/iso.md"] },
    }));
    runGit(tmp, ["add", ".tectum/contract.json"], true);
    runGit(tmp, ["commit", "-m", "adjust 600->650"], true);
    const netTightSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();
    assert.deepEqual(verifyCommitRange(tmp, null, netTightSha), []);

    // 3c-2. Head drops append_only_files & isolated_files from contract: promoted mb config still enforces both!
    runGit(tmp, ["checkout", "-b", "feat/drop-hooks", c2], true);
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({
      hygiene: { max_function_loc: 50, max_file_loc: 700 },
      hooks: { protected_branches: ["main", "master"], append_only_files: [], isolated_files: [] },
    }));
    fs.writeFileSync(path.join(tmp, "docs/ledger.jsonl"), "");
    fs.writeFileSync(path.join(tmp, "docs/iso.md"), "v2\n");
    fs.writeFileSync(path.join(tmp, "src/core/a.ts"), "export const A = 9;\n");
    runGit(tmp, ["add", "-A"], true);
    runGit(tmp, ["commit", "--no-verify", "-m", "drop hooks & violate"], true);
    const dropSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();
    const dropErrs = verifyCommitRange(tmp, null, dropSha);
    assert.ok(dropErrs.some((e) => e.includes("docs/ledger.jsonl")), JSON.stringify(dropErrs));
    assert.ok(dropErrs.some((e) => e.includes("docs/iso.md")), JSON.stringify(dropErrs));

    // 3b. Initial/force push where origin/main === headSha and local main === headSha must NOT fail-open
    runGit(tmp, ["checkout", "main"], true);
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({
      hygiene: { max_function_loc: 999, max_file_loc: 700 },
      hooks: { protected_branches: ["main", "master"], append_only_files: ["docs/ledger.jsonl"], isolated_files: ["docs/iso.md"] },
    }));
    runGit(tmp, ["add", ".tectum/contract.json"], true);
    runGit(tmp, ["commit", "--no-verify", "-m", "bad commit on main"], true);
    runGit(tmp, ["push", "origin", "main"], true);
    const badMainSha = runGit(tmp, ["rev-parse", "main"], true).stdout.trim();
    assert.notEqual(badMainSha, c1);
    const mbEqErrs = verifyCommitRange(tmp, null, badMainSha);
    assert.ok(mbEqErrs.some((e) => e.includes("max_function_loc")), JSON.stringify(mbEqErrs));
    const initPushErrs = cmdPrePush(tmp, [`refs/heads/main ${badMainSha} refs/heads/main ${ZERO_SHA}`], false);
    assert.ok(initPushErrs.some((e) => e.includes("max_function_loc")), JSON.stringify(initPushErrs));

    // 3d. Deleting unfetched custom protected branch 'develop' caught via local origin/develop
    runGit(tmp, ["checkout", "-b", "develop", c1], true);
    writeJson(path.join(tmp, ".tectum/contract.json"), makeBaseContract({
      hooks: { protected_branches: ["develop"], append_only_files: [], isolated_files: [] },
    }));
    runGit(tmp, ["add", ".tectum/contract.json"], true);
    runGit(tmp, ["commit", "--no-verify", "-m", "protect develop"], true);
    runGit(tmp, ["push", "-u", "origin", "develop"], true);
    runGit(tmp, ["checkout", "main"], true);
    runGit(tmp, ["branch", "-D", "develop"], true);
    const unreachableSha = "f".repeat(40);
    const delDevErrs = cmdPrePush(tmp, [`(delete) ${ZERO_SHA} refs/heads/develop ${unreachableSha}`], false);
    assert.ok(delDevErrs.some((e) => e.includes("Deleting protected remote branch refs/heads/develop")), JSON.stringify(delDevErrs));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(bare, { recursive: true, force: true });
  }
});

test("git-guard: linked worktrees, GIT_DIR tamper, monorepo stamps, ./src scan_root, detached rebase, and merge hint", () => {
  const mainRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard04-main-"));
  const wtRepo = path.join(os.tmpdir(), `tectum-guard04-wt-${process.pid}-${Date.now()}`);
  const monoRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard04-mono-"));
  const otherRepo = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard04-other-"));
  try {
    initGitRepo(mainRepo);
    initGitRepo(otherRepo);
    fs.writeFileSync(path.join(otherRepo, "a.txt"), "other\n");
    runGit(otherRepo, ["add", "-A"], true);
    runGit(otherRepo, ["commit", "-m", "init other"], true);

    writeJson(path.join(mainRepo, ".tectum/contract.json"), makeBaseContract({
      scan_roots: ["./src"],
      hooks: {
        protected_branches: ["main", "master"],
        append_only_files: [],
        isolated_files: [],
        require_stamp_on_protected_merge: true,
        check_command: "tectum check --no-cache",
      },
    }));
    fs.mkdirSync(path.join(mainRepo, "src/core"), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, "src/core/ok.ts"), "export const OK = 1;\n");
    // Copy actual updated .githooks/pre-commit and install a local node_modules/.bin/tectum shim invoking live src/cli.ts
    fs.mkdirSync(path.join(mainRepo, ".githooks"), { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, ".githooks/pre-commit"), path.join(mainRepo, ".githooks/pre-commit"));
    fs.chmodSync(path.join(mainRepo, ".githooks/pre-commit"), 0o755);
    fs.mkdirSync(path.join(mainRepo, "node_modules/.bin"), { recursive: true });
    fs.writeFileSync(
      path.join(mainRepo, "node_modules/.bin/tectum"),
      `#!/bin/sh\nexec "${process.execPath}" "${path.join(REPO_ROOT, "src/cli.ts")}" "$@"\n`,
    );
    fs.chmodSync(path.join(mainRepo, "node_modules/.bin/tectum"), 0o755);
    fs.writeFileSync(path.join(mainRepo, ".gitignore"), "node_modules/\n");
    runGit(mainRepo, ["add", "-A"], true);
    runGit(mainRepo, ["commit", "-m", "init main"], true);

    // 4d. scan_roots: ["./src"] strips leading `./` in normScanRootGlob
    fs.writeFileSync(path.join(mainRepo, "src/core/unstaged.ts"), "export const U = 1;\n");
    const dotSlashDrift = checkPartialIndexDrift(mainRepo, makeBaseContract({ scan_roots: ["./src"] }));
    assert.ok(dotSlashDrift.some((e) => e.includes("src/core/unstaged.ts")), JSON.stringify(dotSlashDrift));
    fs.rmSync(path.join(mainRepo, "src/core/unstaged.ts"));

    // 4a. Linked worktree with absolute core.hooksPath commits cleanly via real .githooks/pre-commit
    runGit(mainRepo, ["config", "core.hooksPath", path.join(mainRepo, ".githooks")], true);
    runGit(mainRepo, ["worktree", "add", "-b", "feat/wt-clean", wtRepo], true);
    fs.writeFileSync(path.join(wtRepo, "src/core/wt.ts"), "export const WT = 1;\n");
    runGit(wtRepo, ["add", "src/core/wt.ts"], true);
    const wtCommit = runGit(wtRepo, ["commit", "-m", "clean wt commit"]);
    assert.equal(wtCommit.status, 0, `expected clean linked-worktree commit to pass:\n${wtCommit.stdout}\n${wtCommit.stderr}`);

    // 4b-1. Cross-worktree GIT_DIR tamper rejected by stampWrite, stampStatus, and cmdPreCommit
    const sCfg = { stampFilename: "tectum_check_stamps.json", forbidTaintedStamps: true };
    const wtTree = runGit(wtRepo, ["rev-parse", "HEAD^{tree}"], true).stdout.trim();
    withEnv({ GIT_DIR: path.join(mainRepo, ".git") }, () => {
      assert.equal(stampWrite(wtRepo).rc, 1);
      const st = stampStatus(wtRepo, sCfg, wtTree);
      assert.equal(st.ok, false);
      assert.ok(st.reason.includes("GIT_DIR"), st.reason);
      const pc = cmdPreCommit(wtRepo, false);
      assert.ok(pc.some((e) => e.includes("GIT_DIR")), JSON.stringify(pc));
    });

    // 4b-2. Unrelated repo GIT_DIR rejected by stampStatus
    withEnv({ GIT_DIR: path.join(otherRepo, ".git") }, () => {
      const st = stampStatus(mainRepo, sCfg, wtTree);
      assert.equal(st.ok, false);
      assert.ok(st.reason.includes("GIT_DIR"), st.reason);
    });

    // 4b-3. Relative GIT_DIR=.git resolved against repo (not process.cwd()=/tmp)
    const origCwd = process.cwd();
    try {
      process.chdir(os.tmpdir());
      withEnv({ GIT_DIR: ".git" }, () => {
        const pc = cmdPreCommit(mainRepo, false);
        assert.ok(!pc.some((e) => e.includes("GIT_DIR")), JSON.stringify(pc));
      });
    } finally {
      process.chdir(origCwd);
    }

    // 4e. Detached-HEAD rebase targeting protected branch blocks pre-commit
    const mainHead = runGit(mainRepo, ["rev-parse", "main"], true).stdout.trim();
    runGit(mainRepo, ["checkout", "--detach", mainHead], true);
    const rbMergeDir = path.join(mainRepo, ".git/rebase-merge");
    fs.mkdirSync(rbMergeDir, { recursive: true });
    fs.writeFileSync(path.join(rbMergeDir, "head-name"), "refs/heads/main\n");
    assert.ok(cmdPreCommit(mainRepo, false).some((e) => e.includes("Direct commits to protected branch 'main'")));
    fs.rmSync(rbMergeDir, { recursive: true, force: true });

    const rbApplyDir = path.join(mainRepo, ".git/rebase-apply");
    fs.mkdirSync(rbApplyDir, { recursive: true });
    fs.writeFileSync(path.join(rbApplyDir, "head-name"), "refs/heads/master\n");
    assert.ok(cmdPreCommit(mainRepo, false).some((e) => e.includes("Direct commits to protected branch 'master'")));
    fs.writeFileSync(path.join(rbApplyDir, "head-name"), "refs/heads/feat/ok\n");
    assert.deepEqual(cmdPreCommit(mainRepo, false), []);
    fs.rmSync(rbApplyDir, { recursive: true, force: true });

    // 4f. cmdPreMergeCommit remediation hint includes --staged, and stampWrite({ allowStaged: true }) unblocks it
    runGit(mainRepo, ["checkout", "main"], true);
    runGit(mainRepo, ["merge", "--no-ff", "--no-commit", "feat/wt-clean"], true);
    const mergeErrs = cmdPreMergeCommit(mainRepo, false);
    assert.ok(mergeErrs.some((e) => e.includes("stamp-write --root . --staged")), JSON.stringify(mergeErrs));
    const sw = stampWrite(mainRepo, { allowStaged: true });
    assert.equal(sw.rc, 0, sw.message);
    assert.deepEqual(cmdPreMergeCommit(mainRepo, false), []);
    runGit(mainRepo, ["merge", "--abort"], true);

    // 4c & 4b-4. Monorepo subPrefix stamp isolation AND GIT_DIR=.git / absolute GIT_DIR in monorepo subdir
    initGitRepo(monoRepo);
    const pkgA = path.join(monoRepo, "packages/pkg-a");
    const pkgB = path.join(monoRepo, "packages/pkg-b");
    writeJson(path.join(pkgA, ".tectum/contract.json"), makeBaseContract());
    writeJson(path.join(pkgB, ".tectum/contract.json"), makeBaseContract());
    fs.mkdirSync(path.join(pkgA, "src/core"), { recursive: true });
    fs.mkdirSync(path.join(pkgB, "src/core"), { recursive: true });
    fs.writeFileSync(path.join(pkgA, "src/core/a.ts"), "export const A = 1;\n");
    fs.writeFileSync(path.join(pkgB, "src/core/b.ts"), "export const B = 1;\n");
    runGit(monoRepo, ["add", "-A"], true);
    runGit(monoRepo, ["commit", "-m", "init mono"], true);
    runGit(monoRepo, ["checkout", "-b", "feat/mono"], true);

    const monoTree = runGit(monoRepo, ["rev-parse", "HEAD^{tree}"], true).stdout.trim();
    assert.equal(stampWrite(pkgA).rc, 0);
    assert.equal(stampStatus(pkgA, sCfg, monoTree).ok, true);
    assert.equal(stampStatus(pkgB, sCfg, monoTree).ok, false);

    // Monorepo subdir pre-commit with GIT_DIR=.git and absolute GIT_DIR must not crash or false-drift
    fs.writeFileSync(path.join(pkgA, "src/core/a.ts"), "export const A = 2;\n");
    runGit(monoRepo, ["add", "packages/pkg-a/src/core/a.ts"], true);
    withEnv({ GIT_DIR: ".git" }, () => {
      assert.deepEqual(cmdPreCommit(pkgA, true), []);
    });
    withEnv({ GIT_DIR: path.join(monoRepo, ".git") }, () => {
      assert.deepEqual(cmdPreCommit(pkgA, true), []);
    });
  } finally {
    fs.rmSync(wtRepo, { recursive: true, force: true });
    fs.rmSync(mainRepo, { recursive: true, force: true });
    fs.rmSync(monoRepo, { recursive: true, force: true });
    fs.rmSync(otherRepo, { recursive: true, force: true });
  }
});

test("agent-guard: blocks relative symlink/.. escape without premature path.resolve collapse", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard05-"));
  const origCwd = process.cwd();
  try {
    fs.mkdirSync(path.join(tmp, ".tectum/.cache"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".tectum/contract.json"), "{}\n");
    fs.symlinkSync(".tectum/.cache", path.join(tmp, "sublink"));
    process.chdir(tmp);

    assert.equal(
      evaluatePreToolUse({ tool_name: "write_file", tool_input: { Path: "sublink/../contract.json", Content: "{}" } }).decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolUse({ tool_name: "Write", tool_input: { file_path: "./sublink/../contract.json", content: "{}" } }).decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "rm sublink/../contract.json" } }).decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "echo '{}' > sublink/../contract.json" } }).decision,
      "deny",
    );
    assert.equal(
      evaluatePreToolUse({ tool_name: "write_file", tool_input: { Path: "src/ok.ts", Content: "export const x = 1;\n" } }).decision,
      "allow",
    );
  } finally {
    process.chdir(origCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("agent-guard: blocks realistic shell/git/patch bypasses while allowing benign commands", () => {
  const ag = (cmd: string) => evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: cmd } });

  const mustDeny = [
    // 1. --no-verify / -n on push, merge, pull
    "git push --no-verify origin main",
    "git push -n origin feat/x",
    "git merge --no-verify feature",
    "git merge -n feature",
    "git pull --no-verify",
    "git pull -n",
    // 2. force push implicit / --all / --force-with-lease=<ref>
    "git push --force",
    "git push -f origin",
    "git push --force --all",
    "git push --force-with-lease=main origin main",
    "git push --force-with-lease=refs/heads/main:abc123 origin feat/x",
    // 3. checkout -B, switch -C, config --remove-section core, --unset-all, --exec-path
    "git checkout -B main HEAD~1",
    "git switch -C main HEAD~1",
    "git switch --force-create=master HEAD~1",
    "git config --remove-section core",
    "git config --unset-all core.hooksPath",
    "git --exec-path=/tmp commit -m x",
    // 4. explicit fast-forward merge
    "git merge --ff feat",
    "git pull --ff",
    // 5. subshell / shell-keyword wrappers
    "(git commit --no-verify -m 'x')",
    "(cd sub && git commit -m 'x' --no-verify)",
    "if true; then git commit --no-verify -m 'x'; fi",
    "for i in 1; do git commit -n -m 'x'; done",
    "exec git commit --no-verify -m 'x'",
    "! git commit --no-verify -m 'x'",
    "env -i git commit --no-verify -m 'x'",
    "command git commit --no-verify -m 'x'",
    // 6. shell writes to protected paths
    "git rm -f .tectum/contract.json",
    "git mv .githooks/pre-commit /tmp/x",
    "sed -E -i '' 's/true/false/' .tectum/contract.json",
    "sed --in-place 's/true/false/' .tectum/contract.json",
    "/bin/rm -f .githooks/pre-commit",
    "echo '{}' >| .tectum/contract.json",
    "dd if=/dev/zero of=.tectum/contract.json",
    'node -e "require(\'fs\').writeFileSync(\'.tectum/contract.json\', \'{}\')"',
    "python3 -c \"open('.tectum/contract.json','w').write('{}')\"",
    "ruby -e \"File.write('.tectum/contract.json', '{}')\"",
    "perl -e \"unlink '.githooks/pre-commit'\"",
  ];
  for (const cmd of mustDeny) {
    assert.equal(ag(cmd).decision, "deny", `Expected DENY for: ${cmd}`);
  }

  // Quoted diff paths in apply_patch
  assert.equal(
    evaluatePreToolUse({
      tool_name: "apply_patch",
      tool_input: { patch: '--- "a/.tectum/contract.json"\n+++ "b/.tectum/contract.json"\n@@ -1 +1 @@\n-{}\n+{}\n' },
    }).decision,
    "deny",
  );

  // Fast-forward merge without --no-ff blocked on protected branch, allowed with --no-ff or on feature branch
  const mergeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard06-merge-"));
  const origCwd = process.cwd();
  try {
    initGitRepo(mergeTmp, "main");
    writeJson(path.join(mergeTmp, ".tectum/contract.json"), makeBaseContract({
      hooks: { protected_branches: ["main", "master"], require_stamp_on_protected_merge: true },
    }));
    runGit(mergeTmp, ["add", "-A"], true);
    runGit(mergeTmp, ["commit", "-m", "init"], true);
    process.chdir(mergeTmp);
    assert.equal(ag("git merge feat").decision, "deny");
    assert.equal(ag("git merge --no-ff feat").decision, "allow");
    runGit(mergeTmp, ["checkout", "-b", "feat/work"], true);
    assert.equal(ag("git merge main").decision, "allow");
  } finally {
    process.chdir(origCwd);
    fs.rmSync(mergeTmp, { recursive: true, force: true });
  }

  // Benign controls MUST remain allowed
  const mustAllow = [
    "cat .tectum/contract.json",
    "git status",
    "git diff .tectum/contract.json",
    'git commit -m "fix"',
    'git commit -m "docs: block > .tectum/contract.json"',
    "git push origin feature",
    "git push --force-with-lease origin feat/ok",
    "git push --force-with-lease=feat/ok origin feat/ok",
    "git checkout -B feat/ok",
    "git switch -C feat/ok",
    "sed -n '1,5p' .tectum/contract.json",
    'node -e "console.log(JSON.parse(require(\'fs\').readFileSync(\'.tectum/contract.json\',\'utf8\')).layers.length)"',
    "python3 -c \"import json; print(len(json.load(open('.tectum/contract.json'))))\"",
    "npm test",
    "(cd sub && git status)",
    "if true; then git status; fi",
  ];
  for (const cmd of mustAllow) {
    const res = ag(cmd);
    assert.equal(res.decision, "allow", `Expected ALLOW for: ${cmd} (got: ${res.reason})`);
  }
});

test("agent-guard: Cursor preToolUse and beforeShellExecution hooks emit Cursor permission schema while preserving Claude Code format", () => {
  const denyShell = evaluatePreToolUse({
    hook_event_name: "preToolUse",
    tool_name: "Shell",
    tool_input: { command: "git commit --no-verify -m x" },
  });
  assert.equal(denyShell.decision, "deny");
  assert.equal(denyShell.permission, "deny");
  assert.ok(typeof denyShell.user_message === "string" && denyShell.user_message.length > 0);
  assert.ok(typeof denyShell.agent_message === "string" && denyShell.agent_message.length > 0);

  const allowShell = evaluatePreToolUse({
    hook_event_name: "preToolUse",
    tool_name: "Shell",
    tool_input: { command: "git status" },
  });
  assert.equal(allowShell.decision, "allow");
  assert.equal(allowShell.permission, "allow");

  const denyDelete = evaluatePreToolUse({
    hook_event_name: "preToolUse",
    tool_name: "Delete",
    tool_input: { path: ".tectum/contract.json" },
  });
  assert.equal(denyDelete.decision, "deny");
  assert.equal(denyDelete.permission, "deny");

  const allowDelete = evaluatePreToolUse({
    hook_event_name: "preToolUse",
    tool_name: "Delete",
    tool_input: { path: "src/old.ts" },
  });
  assert.equal(allowDelete.decision, "allow");
  assert.equal(allowDelete.permission, "allow");

  const beforeShellDeny = evaluatePreToolUse({
    hook_event_name: "beforeShellExecution",
    command: "rm -rf .githooks",
  });
  assert.equal(beforeShellDeny.decision, "deny");
  assert.equal(beforeShellDeny.permission, "deny");

  // Explicit format option works; Claude Code format omits Cursor-only fields
  const forcedCursor = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "git status" } }, { format: "cursor" });
  assert.equal(forcedCursor.permission, "allow");
  const claudeAllow = evaluatePreToolUse({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status" } });
  assert.equal(claudeAllow.decision, "allow");
  assert.equal(claudeAllow.permission, undefined);
});

test("stamp-store: withFileLock fails fast on EACCES/EISDIR, reclaims stale locks, and waits through >500ms contention", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-guard08-"));
  const roDir = path.join(tmp, "readonly");
  try {
    // 8a. EISDIR on directory at lockPath fails fast (< 300ms) with EISDIR
    const dirStamp = path.join(tmp, "dir-stamps.json");
    fs.mkdirSync(`${dirStamp}.lock`);
    const t0 = Date.now();
    assert.throws(
      () => persistStampRecord(dirStamp, "a".repeat(40), "b".repeat(40), "base", []),
      (err: unknown) => (err as NodeJS.ErrnoException).code === "EISDIR",
    );
    assert.ok(Date.now() - t0 < 500, "EISDIR should fail fast without retrying");

    // 8b. EACCES on read-only directory fails fast (< 500ms) with EACCES (skip only if running as root)
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      fs.mkdirSync(roDir, { mode: 0o555 });
      const roStamp = path.join(roDir, "stamps.json");
      const t1 = Date.now();
      assert.throws(
        () => persistStampRecord(roStamp, "a".repeat(40), "b".repeat(40), "base", []),
        (err: unknown) => (err as NodeJS.ErrnoException).code === "EACCES",
      );
      assert.ok(Date.now() - t1 < 500, "EACCES should fail fast without retrying");
      fs.chmodSync(roDir, 0o755);
    }

    // 8c. Stale lock (> 10s old) is reclaimed cleanly
    const staleStamp = path.join(tmp, "stale-stamps.json");
    const staleLock = `${staleStamp}.lock`;
    fs.writeFileSync(staleLock, "999999:0:stale\n");
    const past = new Date(Date.now() - 20_000);
    fs.utimesSync(staleLock, past, past);
    persistStampRecord(staleStamp, "c".repeat(40), "d".repeat(40), "base", []);
    const stored = JSON.parse(fs.readFileSync(staleStamp, "utf-8")) as Record<string, unknown>;
    assert.ok(stored["c".repeat(40)]);
    assert.equal(fs.existsSync(staleLock), false);

    // 8d. Active contention lasting 650ms (exceeds old 500ms limit) succeeds cleanly under >= 2s retry window
    const contendedStamp = path.join(tmp, "contended-stamps.json");
    const contendedLock = `${contendedStamp}.lock`;
    fs.writeFileSync(contendedLock, "holder:1:abc\n");
    const releaser = spawn(
      process.execPath,
      ["-e", `setTimeout(() => { try { require("node:fs").unlinkSync(${JSON.stringify(contendedLock)}); } catch {} }, 650);`],
      { stdio: "ignore" },
    );
    try {
      persistStampRecord(contendedStamp, "e".repeat(40), "f".repeat(40), "full", []);
      const stored2 = JSON.parse(fs.readFileSync(contendedStamp, "utf-8")) as Record<string, unknown>;
      assert.ok(stored2["e".repeat(40)]);
    } finally {
      await new Promise<void>((resolve) => {
        releaser.once("exit", () => resolve());
        if (releaser.exitCode !== null) resolve();
      });
    }
  } finally {
    if (fs.existsSync(roDir)) fs.chmodSync(roDir, 0o755);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("repo hygiene: CI workflow, CODEOWNERS, .gitattributes, and guard module boundaries are configured properly", () => {
  const wf = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/tectum.yml"), "utf-8");
  assert.ok(wf.includes("node-version: '20'"), "expected Node 20 smoke-test job");
  assert.ok(wf.includes("node dist/src/cli.js --version && node dist/src/cli.js check --no-cache"));
  assert.ok(!/pull_request:\s*\n\s*branches:\s*\[main\]/.test(wf), "pull_request should not be restricted only to [main]");
  assert.ok(wf.includes("npm run lint:py"), "CI should run lint:py across all python extractor modules");
  assert.ok(wf.includes("src/extractors/languages/python/"), "ruff should cover python extractor directory");
  assert.ok(wf.includes("DEFAULT_BRANCH"), "ci-diff should handle new branch pushes against default branch");

  const codeowners = fs.readFileSync(path.join(REPO_ROOT, ".github/CODEOWNERS"), "utf-8");
  assert.ok(codeowners.includes("/.claude/"));
  assert.ok(codeowners.includes("/.cursor/"));
  assert.ok(/^\/\.github\/\s+@/m.test(codeowners));

  const gitattrs = fs.readFileSync(path.join(REPO_ROOT, ".gitattributes"), "utf-8");
  assert.ok(gitattrs.includes(".githooks/* text eol=lf"));
  assert.ok(gitattrs.includes("*.sh text eol=lf"));

  // Check guard file LOC budgets (< 550 LOC) and single @capability: guards.git ownership
  let gitCapCount = 0;
  for (const name of ["agent-guard.ts", "agent-guard-git.ts", "git-guard.ts", "git-guard-diff.ts", "stamp-store.ts"]) {
    const content = fs.readFileSync(path.join(REPO_ROOT, "src/guards", name), "utf-8");
    const loc = content.split("\n").length;
    assert.ok(loc < 550, `expected ${name} < 550 LOC, got ${loc}`);
    if (content.includes("@capability: guards.git")) gitCapCount += 1;
  }
  assert.equal(gitCapCount, 1);

  // Verify hook shell scripts have valid POSIX sh syntax
  for (const hook of ["pre-commit", "pre-merge-commit", "pre-applypatch", "pre-push"]) {
    const cp = spawnSync("sh", ["-n", path.join(REPO_ROOT, ".githooks", hook)], { encoding: "utf-8" });
    assert.equal(cp.status, 0, `${hook} syntax error: ${cp.stderr}`);
  }
});
