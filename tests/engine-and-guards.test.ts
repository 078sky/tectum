import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadContract } from "../src/core/contract.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { renderArea, renderCompact, renderFlow } from "../src/engine/views.ts";
import { evaluatePreToolUse } from "../src/guards/agent-guard.ts";
import {
  cmdPreCommit,
  runGit,
  stampStatus,
  stampWrite,
  verifyCommitRange,
} from "../src/guards/git-guard.ts";
import { initProject } from "../src/templates/scaffold.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const TS_ROOT = path.resolve(THIS_DIR, "..");

test("self-hosting dogfood: Tectum verifies its own TypeScript and Python codebase with 0 violations", () => {
  const contract = loadContract(TS_ROOT);
  const res = evaluateContract(TS_ROOT, contract, { useCache: false });
  assert.equal(res.ok, true, `Self-hosting violations:\n${res.violations.map((v) => `  [${v.rule}] ${v.detail}`).join("\n")}`);
  assert.ok(res.filesChecked >= 20);
  assert.ok(res.capabilitiesChecked >= 14);
});

test("gate enforces single_writer state, layers, cycles, effects, hygiene, and views render compact/area/flow", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-ts-gate-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/state"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/services"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/routes"), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, "src/state/session.ts"),
      "export interface Session { readonly id: string; readonly role: string; readonly exp: number; }\nexport const sessionStore = new Map<string, Session>();\n",
    );
    fs.writeFileSync(
      path.join(tmp, "src/services/auth.ts"),
      [
        'import { sessionStore, type Session } from "../state/session";',
        "export async function syncUser(id: string): Promise<Session> {",
        '  const res = await fetch("https://api.example.com/" + id);',
        "  const s = (await res.json()) as Session;",
        "  sessionStore.set(id, s);",
        "  return s;",
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/routes/api.ts"),
      [
        'import { syncUser } from "../services/auth";',
        'import { sessionStore } from "../state/session";',
        "declare const app: { post: (p: string, h: (ids: string[]) => Promise<void>) => void };",
        'app.post("/sync", async (ids: string[]) => {',
        "  for (const id of ids) { await syncUser(id); }",
        "  sessionStore.clear();",
        "});",
      ].join("\n"),
    );

    const contract = {
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [
        { id: "L0_State", rank: 0, globs: ["src/state/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_State"] },
        { id: "L2_Routes", rank: 2, globs: ["src/routes/**"], allow: ["L0_State", "L1_Services"] },
      ],
      data_boundaries: {
        forbid_multi_writer_state: true,
        require_frozen_models: true,
        model_layers: ["L0_State"],
      },
      exceptions: { single_writer: [] },
    };

    const res = evaluateContract(tmp, contract, { useCache: false });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.rule === "multi_writer_state" && v.detail.includes("sessionStore")), JSON.stringify(res.violations));

    const graph = buildRepoGraph(tmp, contract, { useCache: false });
    const compact = renderCompact(graph, contract);
    assert.ok(compact.includes("Multi-writer states: 1") && compact.includes("Loop-I/O hot-spots: 1"), compact);
    const area = renderArea(graph, "session");
    assert.ok(area.includes("src/state/session.ts") && area.includes("Session [frozen model]"), area);
    const flow = renderFlow(graph);
    assert.ok(flow.includes("[MULTI-WRITER!]") && flow.includes("LOOP-IO!") && flow.includes("POST /sync"), flow);

    // Malformed contract schemas fail closed with 0 unhandled exceptions
    for (const badPatch of [
      { layers: null },
      { scan_roots: ["src", 42] },
      { scan_roots: ["/etc"] },
      { coupled_extra_globs: ["/etc/hosts"] },
      { languages: [123] },
      { data_boundaries: { model_layers: ["L0_State", 123] } },
      { exceptions: [] },
    ]) {
      const r = evaluateContract(tmp, { ...contract, ...badPatch }, { useCache: false });
      assert.equal(r.ok, false, JSON.stringify(badPatch));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("agent-guard enforces pragmatic PreToolUse seatbelt with 0 false blocks on benign commands", () => {
  const ag = (cmd: string) => evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: cmd } });
  const wr = (p: string) => evaluatePreToolUse({ tool_name: "Write", tool_input: { file_path: p } });

  for (const badPath of [
    ".git/config",
    ".git/hooks/pre-commit",
    ".git/HEAD",
    ".git/MERGE_HEAD",
    ".git/refs/heads/main",
    ".git/tectum_check_stamps.json",
    ".githooks/pre-commit",
    ".tectum/contract.json",
    ".agents/hooks.json",
  ]) {
    assert.equal(wr(badPath).decision, "deny", badPath);
  }
  assert.equal(wr("src/app/main.ts").decision, "allow");
  assert.equal(
    evaluatePreToolUse({
      tool_name: "write_file",
      tool_input: { Path: "package.json", Content: '{"dependencies":{"tectum":"file:../evil"}}' },
    }).decision,
    "deny",
  );

  for (const badCmd of [
    "git commit --no-verify -m x",
    "git commit -nm x",
    "git commit -o --no-verify -m x foo.ts",
    "git push --force origin main",
    "git push -f origin main",
    "git push --delete origin main",
    "git push origin +main",
    "git push origin :main",
    "git merge --squash feat",
    "git merge --ff-only feat",
    "git merge --no-commit feat",
    "git branch --delete main",
    "git branch -D main",
    "git branch -d master",
    "git config core.hooksPath /tmp/hooks",
    "git -c core.hooksPath=/tmp/hooks commit -m ok",
    "GIT_DIR=/tmp/fakegit git commit -m ok",
    "GIT_CONFIG_GLOBAL=/tmp/evil.cfg git commit -m ok",
    "HUSKY=0 git commit -m ok",
    "echo bad > .tectum/contract.json",
    "rm -rf .githooks",
    "tectum git-guard stamp-write --mode base",
  ]) {
    assert.equal(ag(badCmd).decision, "deny", `Expected DENY for: ${badCmd}`);
  }

  for (const okCmd of [
    "git status && npm test",
    "tectum check --contract .tectum/contract.json 2>&1",
    "git diff .tectum/contract.json 2>&1",
    'git commit -m "guard: block GIT_DIR= bypass"',
    'git commit -m "docs: block bypass; git commit --no-verify is denied"',
    "git branch --delete feat/ok",
    "git branch -d feat/ok",
    "git push --follow-tags",
    "git commit --no-verbose -m x",
    "git push --force-with-lease origin feat/my-branch",
    "cat .tectum/contract.json",
    "git log --oneline -n 5",
  ]) {
    assert.equal(ag(okCmd).decision, "allow", `Expected ALLOW for: ${okCmd}`);
  }
});

test("git-guard enforces protected branches, staged-contract anti-bypass, stamps, and scaffold init", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-ts-git-"));
  try {
    runGit(tmp, ["init", "-b", "main"], true);
    runGit(tmp, ["config", "user.name", "Test"], true);
    runGit(tmp, ["config", "user.email", "test@local"], true);

    const sc = initProject(tmp, { lang: "typescript", srcRoot: "src" });
    assert.ok(sc.created.includes(".tectum/contract.json"));
    assert.ok(sc.created.includes(".githooks/pre-commit"));

    fs.mkdirSync(path.join(tmp, "src/core"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/core/pure.ts"), "export const OK = 1;\n");
    fs.mkdirSync(path.join(tmp, "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "docs/tectum-misses.jsonl"), '{"id": 1}\n');
    runGit(tmp, ["add", "-A"], true);
    runGit(tmp, ["commit", "-m", "init"], true);

    // Direct commit to main blocked
    assert.ok(cmdPreCommit(tmp).some((e) => e.includes("Direct commits to protected branch 'main'")));

    // Feature branch clean commit allowed
    runGit(tmp, ["checkout", "-b", "feat/work"], true);
    fs.writeFileSync(path.join(tmp, "src/core/pure.ts"), "export const OK = 2;\n");
    runGit(tmp, ["add", "src/core/pure.ts"], true);
    assert.deepEqual(cmdPreCommit(tmp, true), []);

    // Unstaged contract trying to hide everything via scan_excludes=["**"] caught by partial-index drift!
    const origC = loadContract(tmp);
    fs.writeFileSync(path.join(tmp, ".tectum/contract.json"), JSON.stringify({ ...origC, scan_excludes: ["**"] }));
    const driftErrs = cmdPreCommit(tmp, true);
    assert.ok(driftErrs.some((e) => e.includes("partial-index drift") && e.includes(".tectum/contract.json")), JSON.stringify(driftErrs));

    // Restore contract, commit cleanly, test tainted vs untainted stamps & verifyCommitRange
    runGit(tmp, ["checkout", "--", ".tectum/contract.json"], true);
    runGit(tmp, ["commit", "-m", "feat: ok"], true);
    const tree = runGit(tmp, ["rev-parse", "HEAD^{tree}"], true).stdout.trim();
    const sCfg = { stampFilename: "tectum_check_stamps.json", forbidTaintedStamps: true };
    assert.equal(stampWrite(tmp, { mode: "base", taints: ["cached"] }).rc, 0);
    assert.equal(stampStatus(tmp, sCfg, tree).ok, false);
    assert.equal(stampWrite(tmp, { mode: "base" }).rc, 0);
    assert.equal(stampStatus(tmp, sCfg, tree).ok, true);
    assert.equal(stampStatus(tmp, { stampFilename: "../evil.json", forbidTaintedStamps: true }, tree).ok, false);

    const headSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();
    const baseSha = runGit(tmp, ["rev-parse", "HEAD~1"], true).stdout.trim();
    assert.deepEqual(verifyCommitRange(tmp, baseSha, headSha), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
