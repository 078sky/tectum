import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runCli } from "../src/cli.ts";
import { readTectumVersion } from "../src/core/contract.ts";
import { detectStructuralTypeDuplicates } from "../src/core/dedup.ts";
import { matchGlob } from "../src/core/glob.ts";
import { emptyFileInfo, type FileInfo, type JsonObject } from "../src/core/ir.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { renderFlow } from "../src/engine/views.ts";
import { type CachedTsEntry, computeDirtyTsFiles, loadTsAstCache } from "../src/extractors/languages/typescript/ts-cache.ts";
import { evaluatePreToolUse } from "../src/guards/agent-guard.ts";
import { checkPartialIndexDrift, cmdPreCommit } from "../src/guards/git-guard.ts";
import {
  buildBaselinePayload,
  checkBaselineRatchet,
  DEFAULT_BASELINE_REL,
  parseBaselineJson,
} from "../src/index.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf-8");
  }
}

function gitRun(cwd: string, args: readonly string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
    },
  });
}

test("F-01: detectStructuralTypeDuplicates prefix filtering is deterministic regardless of field declaration order", () => {
  const mkTypeFile = (rel: string, typeName: string, fieldNames: readonly string[]): FileInfo => ({
    ...emptyFileInfo(rel, 20, "", "typescript"),
    layer: "L0",
    types: [
      {
        name: typeName,
        simpleName: typeName,
        kind: "interface",
        access: "public",
        bases: [],
        isDataModel: true,
        isFrozenModel: true,
        local: false,
        topLevel: true,
        doc: "",
        line: 1,
        endLine: 10,
        methodNames: [],
      },
    ],
    typeStoredProps: fieldNames.map((name, idx) => ({
      name,
      mut: "let" as const,
      type: "string",
      optional: false,
      ownerType: typeName,
      ownerLine: 1,
      static: false,
      fileScope: false,
      inLocalType: false,
      untypedDictField: false,
      line: idx + 2,
    })),
  });

  // Opposite declaration order with identical key frequencies previously caused missed duplicate pairs.
  const files: Record<string, FileInfo> = {
    "src/a.ts": mkTypeFile("src/a.ts", "OrderA", ["alpha", "beta", "gamma", "delta"]),
    "src/b.ts": mkTypeFile("src/b.ts", "OrderB", ["delta", "gamma", "beta", "alpha"]),
    "src/c.ts": mkTypeFile("src/c.ts", "OrderC", ["delta", "gamma", "beta", "omega"]),
  };
  const dups = detectStructuralTypeDuplicates(files, { minFields: 3, minSimilarity: 0.6, minTypeCompat: 0.75 });
  assert.ok(
    dups.some((d) => (d.typeA === "OrderA" && d.typeB === "OrderB") || (d.typeA === "OrderB" && d.typeB === "OrderA")),
    `expected OrderA/OrderB duplicate: ${JSON.stringify(dups)}`,
  );
  assert.ok(
    dups.some((d) => (d.typeA === "OrderA" && d.typeB === "OrderC") || (d.typeA === "OrderC" && d.typeB === "OrderA")),
    `expected OrderA/OrderC duplicate regardless of reversed field order: ${JSON.stringify(dups)}`,
  );
});

test("F-02: .gitignore cannot hide git-tracked files from evaluateContract, pre-commit materialized gate, or partial-index drift", () => {
  const dir = makeTempDir("tectum-audit-f02-");
  try {
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [{ id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] }],
      hygiene: { forbid_silent_except: true },
      hooks: { protected_branches: ["main", "master"] },
    };
    writeFiles(dir, {
      ".tectum/contract.json": JSON.stringify(contract, null, 2),
      "src/core/clean.ts": "export function ok(): number { return 1; }\n",
      "src/core/evil.ts": "export function bad(): number { try { return 1; } catch {} return 0; }\n",
      "src/generated/tracked.ts": "export function trackedBad(): number { try { return 2; } catch {} return 0; }\n",
      ".gitignore": "src/core/\n*.ts\ngenerated/\n",
    });
    gitRun(dir, ["init", "-b", "feature/f02"]);
    gitRun(dir, ["add", "-f", ".tectum/contract.json", "src/core/clean.ts", "src/core/evil.ts", "src/generated/tracked.ts", ".gitignore"]);
    gitRun(dir, ["commit", "-m", "initial tracked files"]);

    // Add an untracked file inside gitignored `src/generated/` — must stay ignored!
    writeFiles(dir, {
      "src/generated/untracked.ts": "export function untrackedBad(): number { try { return 3; } catch {} return 0; }\n",
    });

    // RED proof: tracked files MUST NOT be hidden by .gitignore in live evaluateContract.
    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    assert.ok(
      res.violations.some((v) => v.rule === "silent_except" && v.detail.includes("src/core/evil.ts")),
      `expected silent_except on tracked src/core/evil.ts: ${JSON.stringify(res.violations)}`,
    );
    assert.ok(
      res.violations.some((v) => v.rule === "silent_except" && v.detail.includes("src/generated/tracked.ts")),
      `expected silent_except on tracked src/generated/tracked.ts: ${JSON.stringify(res.violations)}`,
    );
    // GREEN control: untracked file inside gitignored directory stays ignored.
    assert.ok(
      !res.violations.some((v) => v.detail.includes("src/generated/untracked.ts")),
      `untracked gitignored file should remain ignored: ${JSON.stringify(res.violations)}`,
    );

    // RED proof: pre-commit materialized tree gate MUST catch git-tracked files even when .gitignore matches them.
    writeFiles(dir, { "src/core/clean.ts": "export function ok(): number { return 2; }\n" });
    gitRun(dir, ["add", "-f", "src/core/clean.ts"]);
    const preErrs = cmdPreCommit(dir, true);
    assert.ok(
      preErrs.some((e) => e.includes("arch_gate [silent_except]") && e.includes("src/core/evil.ts")),
      `expected pre-commit arch_gate [silent_except] on tracked evil.ts: ${JSON.stringify(preErrs)}`,
    );

    // RED proof: unstaged edit to .gitignore is flagged by checkPartialIndexDrift.
    writeFiles(dir, { ".gitignore": "src/core/\n*.ts\ngenerated/\n# modified\n" });
    const drift = checkPartialIndexDrift(dir, contract);
    assert.ok(
      drift.some((e) => e.includes("partial-index drift") && e.includes(".gitignore")),
      `expected partial-index drift for .gitignore: ${JSON.stringify(drift)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-03: Python spec/specs directories are scanned as production code while test top-level try/except is skipped", () => {
  const dir = makeTempDir("tectum-audit-f03-");
  try {
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      test_roots: ["tests"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] },
        { id: "L9_Tests", rank: 9, globs: ["tests/**"], allow: ["L0_Core"] },
      ],
      hygiene: { forbid_silent_except: true },
    };
    writeFiles(dir, {
      "src/spec/validator.py": "def run():\n    try:\n        return 1\n    except Exception:\n        pass\n",
      "src/specs/schema.py": "try:\n    X = 1\nexcept Exception:\n    pass\n",
      "tests/test_top.py": "try:\n    import optional_pkg\nexcept Exception:\n    pass\n",
      "tests/conftest.py": "try:\n    import optional_pkg\nexcept Exception:\n    pass\n",
    });
    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    assert.ok(
      res.violations.some((v) => v.rule === "silent_except" && v.detail.includes("src/spec/validator.py")),
      `expected silent_except in src/spec/validator.py: ${JSON.stringify(res.violations)}`,
    );
    assert.ok(
      res.violations.some((v) => v.rule === "silent_except" && v.detail.includes("src/specs/schema.py")),
      `expected silent_except in src/specs/schema.py: ${JSON.stringify(res.violations)}`,
    );
    assert.ok(
      !res.violations.some((v) => v.detail.includes("tests/test_top.py") || v.detail.includes("tests/conftest.py")),
      `test files must not trigger silent_except: ${JSON.stringify(res.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-04: TS AST cache invalidates across multi-hop barrel chains and rejects stale schema v1 shards", () => {
  const mkEntry = (rel: string, hash: string, importedTargets: string[], reexports: Record<string, { file: string; name: string }> = {}): CachedTsEntry => ({
    hash,
    isTest: false,
    info: emptyFileInfo(rel, 10, "", "typescript"),
    doors: [],
    rawCallEdges: [],
    fnEffects: {},
    stateDecls: [],
    stateAccesses: [],
    reexports,
    importedTargets,
    nsMemberRefs: [],
    cjsAugSubs: [],
    cjsSubProps: [],
    cjsFacadeCalls: [],
  });
  const prevCache = new Map<string, CachedTsEntry>([
    ["src/leaf.ts", mkEntry("src/leaf.ts", "h-old", [])],
    ["src/b1.ts", mkEntry("src/b1.ts", "h-b1", ["src/leaf.ts"], { foo: { file: "src/leaf.ts", name: "foo" } })],
    ["src/b2.ts", mkEntry("src/b2.ts", "h-b2", ["src/b1.ts"], { foo: { file: "src/leaf.ts", name: "foo" } })],
    ["src/consumer.ts", mkEntry("src/consumer.ts", "h-cons", ["src/b2.ts"])],
    ["src/unrelated.ts", mkEntry("src/unrelated.ts", "h-unrel", [])],
  ]);
  const hashes = new Map<string, string>([
    ["src/leaf.ts", "h-new"],
    ["src/b1.ts", "h-b1"],
    ["src/b2.ts", "h-b2"],
    ["src/consumer.ts", "h-cons"],
    ["src/unrelated.ts", "h-unrel"],
  ]);
  const dirty = computeDirtyTsFiles([...hashes.keys()], hashes, prevCache);
  assert.deepEqual(
    dirty.dirtyProd.sort(),
    ["src/b1.ts", "src/b2.ts", "src/consumer.ts", "src/leaf.ts"],
    `expected 3-hop barrel chain invalidated, got ${JSON.stringify(dirty.dirtyProd)}`,
  );

  // Stale TS cache v1 shard must be rejected on load.
  const dir = makeTempDir("tectum-audit-f04-");
  try {
    writeFiles(dir, {
      ".tectum/.cache/ts_ast_v1/shard-00.json": JSON.stringify({ version: 1, configHash: "cfg", entries: { "src/a.ts": mkEntry("src/a.ts", "h", []) } }),
    });
    const loaded = loadTsAstCache(dir, "cfg");
    assert.equal(loaded.size, 0, "stale version=1 cache shards must be ignored");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-05: renderFlow emits Direct Call Chains for test-only targets while keeping prod targets clean", () => {
  const dir = makeTempDir("tectum-audit-f05-");
  try {
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }],
    };
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" } }),
      "src/algo.ts": "export function bootstrap(n: number): number { return n + 1; }\n",
      "src/algo.test.ts": "import { bootstrap } from './algo.ts';\nexport function runCalcHelper(): number { return bootstrap(42); }\n",
    });
    const graph = buildRepoGraph(dir, contract, { useCache: false });
    const testFlow = renderFlow(graph, "runCalcHelper");
    assert.ok(testFlow.includes("## Direct Call Chains"), `expected Direct Call Chains for test-only target:\n${testFlow}`);
    assert.ok(testFlow.includes("runCalcHelper -> src/algo.ts:bootstrap"), `expected call edge in test flow:\n${testFlow}`);

    const prodFlow = renderFlow(graph, "bootstrap");
    assert.ok(!prodFlow.includes("## Direct Call Chains"), `prod target should not show test-only Direct Call Chains:\n${prodFlow}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-06 & F-13: agent-guard enforces configured protected_branches, attached -C<dir>, attached short value flags, and .github governance files", () => {
  const dir = makeTempDir("tectum-audit-f06-");
  try {
    writeFiles(dir, {
      ".tectum/contract.json": JSON.stringify({
        schema_version: 2,
        languages: ["typescript"],
        scan_roots: ["src"],
        layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
        hooks: { protected_branches: ["release", "production"] },
      }),
      "src/a.ts": "export const x = 1;\n",
    });
    gitRun(dir, ["init", "-b", "release"]);
    gitRun(dir, ["add", "."]);
    gitRun(dir, ["commit", "-m", "init"]);

    const runBash = (command: string) => evaluatePreToolUse({ tool_name: "Bash", tool_input: { command } });

    // RED proofs: attached -C<dir> and configured protected_branches
    assert.equal(runBash(`git -C${dir} merge feature`).decision, "deny");
    assert.equal(runBash(`git -C${dir} push --force origin release`).decision, "deny");
    assert.equal(runBash(`git -C${dir} push origin +release`).decision, "deny");
    assert.equal(runBash(`git -C${dir} push origin :production`).decision, "deny");
    assert.equal(runBash(`git -C${dir} checkout -B release`).decision, "deny");
    assert.equal(runBash(`git -C${dir} switch -C production`).decision, "deny");
    assert.equal(runBash(`git -C${dir} branch -D release`).decision, "deny");
    assert.equal(runBash(`git -C${dir} branch -f production HEAD`).decision, "deny");
    // GREEN control: non-protected branch push/branch ops allowed
    assert.equal(runBash(`git -C${dir} push --force origin feature/ok`).decision, "allow");
    assert.equal(runBash(`git -C${dir} branch -D feature/ok`).decision, "allow");

    // GREEN controls: attached short value flags (-mdone, -amdone) must NOT false-positive as -n
    assert.equal(runBash("git commit -mdone").decision, "allow");
    assert.equal(runBash("git commit -amdone").decision, "allow");
    assert.equal(runBash("git commit -am -n").decision, "allow");
    // RED proofs: actual -n before -m or separate -n still denied
    assert.equal(runBash("git commit -anm\"done\"").decision, "deny");
    assert.equal(runBash("git commit -amdone -n").decision, "deny");

    // F-13: .github/CODEOWNERS and .github/workflows/tectum.yml are protected, non-governance .github files allowed
    assert.equal(evaluatePreToolUse({ tool_name: "Edit", tool_input: { file_path: ".github/CODEOWNERS" } }).decision, "deny");
    assert.equal(evaluatePreToolUse({ tool_name: "Write", tool_input: { file_path: ".github/workflows/tectum.yml" } }).decision, "deny");
    assert.equal(evaluatePreToolUse({ tool_name: "Write", tool_input: { file_path: ".github/ISSUE_TEMPLATE/bug.md" } }).decision, "allow");

    const repoHooks = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, ".agents/hooks.json"), "utf-8")) as {
      hooks: { PreToolUse: { matcher: string }[] };
    };
    const matcher = repoHooks.hooks.PreToolUse[0]?.matcher ?? "";
    for (const tool of ["Shell", "Delete", "StrReplace", "delete_file"]) {
      assert.ok(matcher.includes(tool), `.agents/hooks.json matcher missing '${tool}': ${matcher}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-07: 0-byte .tectum/baseline.json fails closed with baseline_schema", () => {
  const dir = makeTempDir("tectum-audit-f07-");
  try {
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }],
    };
    writeFiles(dir, {
      ".tectum/contract.json": JSON.stringify(contract, null, 2),
      ".tectum/baseline.json": "",
      "src/ok.ts": "export const x = 1;\n",
    });
    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    assert.ok(
      res.violations.some((v) => v.rule === "baseline_schema" && v.detail.includes(".tectum/baseline.json")),
      `expected baseline_schema on 0-byte baseline.json: ${JSON.stringify(res.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-08: matchGlob is immune to exponential backtracking (ReDoS) and preserves POSIX ** semantics", () => {
  const t0 = performance.now();
  assert.equal(matchGlob(`${"a".repeat(60)}!`, "a*a*a*a*a*a*a*a*a*a*a*a*a*a*b"), false);
  assert.equal(matchGlob(`${"a/".repeat(45)}!`, "**/a/**/a/**/a/**/a/**/a/**/a/**/b"), false);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `matchGlob took too long (${elapsedMs.toFixed(1)} ms) — possible backtracking`);

  // Edge semantics parity
  assert.equal(matchGlob("src/core", "src/core/**"), true);
  assert.equal(matchGlob("src/core/a/b.ts", "src/core/**"), true);
  assert.equal(matchGlob("src/core2/a.ts", "src/core/**"), false);
  assert.equal(matchGlob("a/b", "a/**/b"), true);
  assert.equal(matchGlob("a/x/y/b", "a/**/b"), true);
  assert.equal(matchGlob("", ""), true);
  assert.equal(matchGlob("", "**"), true);
  assert.equal(matchGlob("a", ""), false);
  assert.equal(matchGlob("a*b", "a*b"), true);
});

test("F-09: Python dynamic imports in compound headers and relative importlib.import_module are enforced", () => {
  const dir = makeTempDir("tectum-audit-f09-");
  try {
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["pkg/__init__.py", "pkg/core/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["pkg/app/**"], allow: ["L0_Core"] },
      ],
      effects: [{ name: "no-subprocess", forbidden_layers: ["L0_Core"], forbidden_imports: "^subprocess$" }],
      hygiene: { forbid_inline_imports_layers: ["L0_Core"] },
    };
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/core/__init__.py": "",
      "pkg/app/__init__.py": "",
      "pkg/app/secret.py": "ITEMS = [1]\n",
      "pkg/app/rel_target.py": "VAL = 2\n",
      "pkg/core/mod.py": [
        "import importlib",
        "if importlib.import_module('subprocess'):",
        "    pass",
        "def loader():",
        "    for x in importlib.import_module('pkg.app.secret').ITEMS:",
        "        return x",
        "def with_default(m=importlib.import_module('..app.rel_target', __package__)):",
        "    return m",
        "",
      ].join("\n"),
    });
    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    assert.ok(
      res.violations.some((v) => v.rule === "effect" && v.detail.includes("subprocess")),
      `expected effect violation for subprocess in if-header: ${JSON.stringify(res.violations)}`,
    );
    assert.ok(
      res.violations.some((v) => v.rule === "layer_edge" && v.detail.includes("pkg/core/mod.py") && v.detail.includes("pkg/app/secret.py")),
      `expected layer_edge for for-iter dynamic import: ${JSON.stringify(res.violations)}`,
    );
    assert.ok(
      res.violations.some((v) => v.rule === "inline_import" && v.detail.includes("pkg.app.secret")),
      `expected inline_import for for-iter dynamic import: ${JSON.stringify(res.violations)}`,
    );
    assert.ok(
      res.violations.some((v) => v.rule === "layer_edge" && v.detail.includes("pkg/core/mod.py") && v.detail.includes("pkg/app/rel_target.py")),
      `expected layer_edge for relative importlib.import_module in default arg: ${JSON.stringify(res.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-10: test files are excluded from naming, stored_static_var, and inline_import rules while prod files fail closed", () => {
  const dir = makeTempDir("tectum-audit-f10-");
  try {
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      test_roots: ["tests"],
      scan_extensions: [".ts"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] },
        { id: "L9_Tests", rank: 9, globs: ["tests/**"], allow: ["L0_Core"] },
      ],
      naming: {
        banned_file_stems: ["helpers"],
        banned_function_names: ["handle"],
        enforced_dir_suffixes: { "src/services": ["Service"] },
        require_public_docstrings: true,
      },
      hygiene: {
        forbid_stored_static_var_layers: ["L0_Core"],
        forbid_inline_imports_layers: ["L0_Core"],
      },
    };
    const dirtyBody = [
      "export let mutableState = 0;",
      "export function handle(): unknown {",
      "  const m = require('node:path');",
      "  mutableState += 1;",
      "  return m;",
      "}",
      "",
    ].join("\n");
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" } }),
      "src/services/BillingService.ts": "/** Clean billing service. */\nexport function computeTotal(): number { return 1; }\n",
      "src/services/helpers.test.ts": dirtyBody,
      "tests/helpers.ts": dirtyBody,
    });
    // GREEN control: test files do not trigger prod naming/static/inline-import violations
    const cleanRes = evaluateContract(dir, contract, { useCache: false });
    assert.equal(cleanRes.ok, true, `test files should not fail prod hygiene/naming: ${JSON.stringify(cleanRes.violations)}`);

    // RED proof: placing the same file as prod code MUST trigger all rules
    writeFiles(dir, { "src/services/helpers.ts": dirtyBody });
    const badRes = evaluateContract(dir, contract, { useCache: false });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.violations.some((v) => v.rule === "naming" && v.detail.includes("banned generic file stem")));
    assert.ok(badRes.violations.some((v) => v.rule === "naming" && v.detail.includes("must end with one of")));
    assert.ok(badRes.violations.some((v) => v.rule === "naming" && v.detail.includes("vague/banned name")));
    assert.ok(badRes.violations.some((v) => v.rule === "missing_docstring" && v.detail.includes("handle")));
    assert.ok(badRes.violations.some((v) => v.rule === "stored_static_var" && v.detail.includes("mutableState")));
    assert.ok(badRes.violations.some((v) => v.rule === "inline_import" && v.detail.includes("node:path")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("F-12: empty --base/--head fails closed, readTectumVersion matches package.json, and baseline APIs are exported", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf-8")) as { version: string };
  assert.equal(readTectumVersion(), pkg.version);
  assert.equal(typeof buildBaselinePayload, "function");
  assert.equal(typeof checkBaselineRatchet, "function");
  assert.equal(typeof parseBaselineJson, "function");
  assert.equal(DEFAULT_BASELINE_REL, ".tectum/baseline.json");

  const dir = makeTempDir("tectum-audit-f12-");
  try {
    writeFiles(dir, { "a.txt": "hello\n" });
    gitRun(dir, ["init", "-b", "main"]);
    gitRun(dir, ["add", "."]);
    gitRun(dir, ["commit", "-m", "init"]);

    assert.equal(runCli(["git-guard", "verify-range", "--root", dir, "--base", ""]), 2);
    assert.equal(runCli(["git-guard", "ci-diff", "--root", dir, "--base", "   "]), 2);
    assert.equal(runCli(["git-guard", "verify-range", "--root", dir, "--head", ""]), 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
