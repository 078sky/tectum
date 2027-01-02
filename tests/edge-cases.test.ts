import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";

import { checkContractRatchet } from "../src/core/ratchet.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { renderCompact } from "../src/engine/views.ts";
import { evaluatePreToolUse } from "../src/guards/agent-guard.ts";
import { cmdPreCommit, runGit } from "../src/guards/git-guard.ts";
import { initProject } from "../src/templates/scaffold.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(root: string, rel: string, content: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf-8");
}

test("naming & ratchet parity: normalized enforced_dir_suffixes blocks ./dir and dir// bypasses", () => {
  const dir = makeTempDir("tectum-eds-");
  try {
    writeFile(dir, "src/services/bad.ts", "export const x = 1;\n");
    const baseContract = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [{ id: "L0_Services", rank: 0, globs: ["src/services/**"], allow: [] }],
      naming: { enforced_dir_suffixes: { "src/services": ["Service"] } },
    };
    const mutatedContract = {
      ...baseContract,
      naming: { enforced_dir_suffixes: { "./src/services": ["Service"] } },
    };
    const res1 = evaluateContract(dir, baseContract, { useCache: false });
    assert.equal(res1.ok, false);
    assert.ok(res1.violations.some((v) => v.rule === "naming" && v.detail.includes("src/services/bad.ts")));

    // Mutated non-canonical key must still be enforced by the gate (zero ratchet-to-gate desync).
    const res2 = evaluateContract(dir, mutatedContract, { useCache: false });
    assert.equal(res2.ok, false);
    assert.ok(res2.violations.some((v) => v.rule === "naming" && v.detail.includes("src/services/bad.ts")));

    const doubleSlash = {
      ...baseContract,
      naming: { enforced_dir_suffixes: { "src//services": ["Service"] } },
    };
    const res3 = evaluateContract(dir, doubleSlash, { useCache: false });
    assert.equal(res3.ok, false);
    assert.ok(res3.violations.some((v) => v.rule === "naming" && v.detail.includes("src/services/bad.ts")));

    // Traversal and absolute keys must fail closed.
    const travContract = {
      ...baseContract,
      naming: { enforced_dir_suffixes: { "../src/services": ["Service"] } },
    };
    const res4 = evaluateContract(dir, travContract, { useCache: false });
    assert.equal(res4.ok, false);
    assert.ok(res4.violations.some((v) => v.rule === "naming" && v.detail.includes("fail-closed")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-guard: protects Cursor and Claude Code hook configs and blocks chained/subshell redirects", () => {
  for (const cfgPath of [".cursor/hooks.json", ".claude/settings.json", ".claude/settings.local.json"]) {
    const wr = evaluatePreToolUse({ tool_name: "Write", tool_input: { file_path: cfgPath, content: "{}" } });
    assert.equal(wr.decision, "deny", `expected Write to ${cfgPath} to be denied`);
    const rm = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: `rm -f ${cfgPath}` } });
    assert.equal(rm.decision, "deny", `expected rm of ${cfgPath} to be denied`);
    const redir = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: `echo '{}' > ${cfgPath}` } });
    assert.equal(redir.decision, "deny", `expected redirect to ${cfgPath} to be denied`);
  }

  const dir = makeTempDir("tectum-redir-");
  const prevCwd = process.cwd();
  try {
    fs.mkdirSync(path.join(dir, ".tectum/.cache"), { recursive: true });
    writeFile(dir, ".tectum/contract.json", "{}\n");
    fs.symlinkSync(".tectum/.cache", path.join(dir, "sublink"));
    process.chdir(dir);

    for (const cmd of [
      "echo {} >sublink/../contract.json;true",
      "(echo {} >sublink/../contract.json)",
      "(echo {} >.tectum/'contract.json')",
      "echo {} >.tectum/'contract.json';true",
      "echo {} >sublink/../contract.json>/dev/null",
    ]) {
      const dec = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: cmd } });
      assert.equal(dec.decision, "deny", `expected redirect bypass to be denied: ${cmd}`);
    }

    // Scoped package local-path override in package.json must also be blocked (Write & Shell).
    const scopedWrite = evaluatePreToolUse({
      tool_name: "Write",
      tool_input: { file_path: "package.json", content: '{"devDependencies":{"@078sky/tectum":"file:../evil"}}' },
    });
    assert.equal(scopedWrite.decision, "deny");
    assert.ok(scopedWrite.reason?.includes("package.json"), scopedWrite.reason);
    const scopedShell = evaluatePreToolUse({
      tool_name: "Bash",
      tool_input: { command: `echo '{"@078sky/tectum":"file:../evil"}' > package.json` },
    });
    assert.equal(scopedShell.decision, "deny");
    assert.ok(scopedShell.reason?.includes("package.json"), scopedShell.reason);
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("graph cache: recovers cleanly from shallowly corrupted states:[{}] and edges:[{}] payloads", () => {
  const dir = makeTempDir("tectum-cache-elem-");
  try {
    writeFile(dir, "src/app.ts", "export function run(): number { return 1; }\n");
    const contract = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [{ id: "L0_App", rank: 0, globs: ["src/**"], allow: [] }],
    };
    buildRepoGraph(dir, contract, { useCache: true });
    const cacheFile = path.join(dir, ".tectum/.cache/graph_ir.json.gz");
    assert.ok(fs.existsSync(cacheFile));

    for (const field of ["states", "edges", "doors", "callEdges"] as const) {
      const parsed = JSON.parse(gunzipSync(fs.readFileSync(cacheFile)).toString("utf-8")) as { version: number; fingerprint: string; graph: Record<string, unknown> };
      parsed.graph[field] = [{}];
      fs.writeFileSync(cacheFile, gzipSync(Buffer.from(JSON.stringify(parsed), "utf-8")));

      const rebuilt = buildRepoGraph(dir, contract, { useCache: true });
      const compact = renderCompact(rebuilt, contract);
      assert.ok(compact.includes("# Tectum Map (1 files"), `renderCompact must survive corrupted cache ${field}:[{}]`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("BOM contracts, initial prototype layer IDs, Python node_modules exclude, and zero dist __pycache__", () => {
  // 1. Initial checkContractRatchet(null, ...) must reject prototype layer IDs.
  for (const protoId of ["constructor", "valueOf", "toString", "__proto__"]) {
    const errs = checkContractRatchet(
      null,
      JSON.stringify({ layers: [{ id: protoId, globs: ["src/**"], allow: [] }], scan_roots: ["src"] }),
    );
    assert.ok(
      errs.some((e) => e.includes(protoId) && e.includes("reserved prototype")),
      `expected checkContractRatchet(null, ...) to reject layer id '${protoId}', got ${JSON.stringify(errs)}`,
    );
  }

  // 2. UTF-8 BOM contract works in git-guard pre-commit and agent-guard protected branch parsing.
  const gitDir = makeTempDir("tectum-bom-git-");
  const prevCwd = process.cwd();
  try {
    runGit(gitDir, ["init", "-b", "main"], true);
    runGit(gitDir, ["config", "user.email", "test@example.com"], true);
    runGit(gitDir, ["config", "user.name", "Test User"], true);
    writeFile(gitDir, "src/a.ts", "export const a = 1;\n");
    const bomContract = `\uFEFF${JSON.stringify({
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [{ id: "L0_Src", rank: 0, globs: ["src/**"], allow: [] }],
      hooks: { protected_branches: ["main", "release"] },
    }, null, 2)}\n`;
    writeFile(gitDir, ".tectum/contract.json", bomContract);
    runGit(gitDir, ["add", "."], true);
    runGit(gitDir, ["commit", "-m", "init"], true);

    runGit(gitDir, ["checkout", "-b", "feat/bom"], true);
    writeFile(gitDir, "src/b.ts", "export const b = 2;\n");
    runGit(gitDir, ["add", "src/b.ts"], true);
    const preErrs = cmdPreCommit(gitDir, true);
    assert.deepEqual(preErrs, [], `expected BOM contract to pass pre-commit, got ${JSON.stringify(preErrs)}`);

    runGit(gitDir, ["checkout", "-b", "release"], true);
    process.chdir(gitDir);
    const mergeDec = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "git merge feat/bom" } });
    assert.equal(mergeDec.decision, "deny", "expected BOM contract custom protected branch 'release' to block FF merge");
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(gitDir, { recursive: true, force: true });
  }

  // 3. Pure-Python init with srcRoot='.' always excludes **/node_modules/**.
  const pyDir = makeTempDir("tectum-py-nm-");
  try {
    writeFile(pyDir, "app.py", "def main() -> int:\n    return 1\n");
    writeFile(pyDir, "node_modules/tectum/dist/src/extractors/languages/python/ast-bridge.py", "def leaked() -> int:\n    return 2\n");
    initProject(pyDir, { lang: "python", srcRoot: "." });
    const contract = JSON.parse(fs.readFileSync(path.join(pyDir, ".tectum/contract.json"), "utf-8")) as {
      scan_excludes: string[];
    };
    assert.ok(contract.scan_excludes.includes("**/node_modules/**"));
    const res = evaluateContract(pyDir, contract as unknown as Record<string, unknown>, { useCache: false });
    assert.equal(res.ok, true);
    assert.equal(res.filesChecked, 1, "must not scan Python files inside node_modules/");
  } finally {
    fs.rmSync(pyDir, { recursive: true, force: true });
  }

  // 4. Running Python extractor must not leave __pycache__ inside dist/.
  const distPyCache = path.resolve("dist/src/extractors/languages/python/__pycache__");
  assert.equal(fs.existsSync(distPyCache), false, "Python bridge must not write __pycache__ into dist/");
});
