import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadContract } from "../src/core/contract.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { matchFlowData, renderArea, renderFlow } from "../src/engine/views.ts";
import { createPythonExtractor } from "../src/extractors/languages/python/index.ts";
import { createTypeScriptExtractor } from "../src/extractors/languages/typescript/index.ts";
import { evaluatePreToolUse } from "../src/guards/agent-guard.ts";
import { cmdPreCommit, cmdPrePush, runGit, stampWrite, verifyCommitRange } from "../src/guards/git-guard.ts";
import { persistStampRecord, resolveStampPath } from "../src/guards/stamp-store.ts";
import { initProject } from "../src/templates/scaffold.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");
const CLI_DIST = path.join(REPO_ROOT, "dist/src/cli.js");

test("agent-guard security: blocks hook, contract, and patch bypasses with 0-FP on benign git/shell", () => {
  const blockedShells = [
    'git -c "core.hooksPath=/tmp/evil" commit -m x',
    "git -ccore.hooksPath=/tmp/evil commit -m x",
    'git config "core.hooksPath" /tmp/evil',
    "git --work-tree=/tmp/evil commit -m x",
    "git --git-dir=/tmp/evil status",
    "rm -rf /Users/dev/repo/.githooks/pre-commit",
    "echo {} > /Users/dev/repo/.tectum/contract.json",
    "rm packages/app/.tectum/contract.json",
    "ln -sf /tmp/evil .githooks/pre-commit",
    'git -C "" commit -n -m x',
    "git commit -S -n -m x",
    "git commit -u --no-verify -m x",
    'git commit "--no-verify" -m x',
    'git commit "-n" -m x',
    'git "--work-tree=/tmp/evil" commit -m x',
    'git "--git-dir=/tmp/evil" status',
    'git "-ccore.hooksPath=/tmp/evil" commit -m x',
    "git --config-env core.hooksPath=X commit -m x",
    "git --config-env=core.hooksPath=X commit -m x",
    "git branch -f main feat/x",
    'echo \'{"tectum": "/tmp/evil"}\' > packages/app/package.json',
  ];
  for (const cmd of blockedShells) {
    const res = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: cmd } });
    assert.equal(res.decision, "deny", `expected deny for shell: ${cmd}`);
  }

  const allowedShells = [
    "git grep commit -n",
    "git log src/commit.ts -n 5",
    "git grep -F branch main",
    "git diff -M main -- src/branch.ts",
    "git branch -f feat/x main",
    'git commit -m "document --no-verify and -n flags"',
    "cat .tectum/contract.json > /tmp/copy.json",
  ];
  for (const cmd of allowedShells) {
    const res = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: cmd } });
    assert.equal(res.decision, "allow", `expected allow for benign shell: ${cmd} (got ${res.reason})`);
  }

  // apply_patch Move to / rename to / tab-delimited timestamps
  assert.equal(
    evaluatePreToolUse({
      tool_name: "apply_patch",
      tool_input: { patch: "*** Begin Patch\n*** Update File: a.txt\n*** Move to: .tectum/contract.json\n*** End Patch" },
    }).decision,
    "deny",
  );
  assert.equal(
    evaluatePreToolUse({
      tool_name: "apply_patch",
      tool_input: { patch: "diff --git a/x b/.githooks/pre-commit\nrename from x\nrename to .githooks/pre-commit\n" },
    }).decision,
    "deny",
  );
  assert.equal(
    evaluatePreToolUse({
      tool_name: "apply_patch",
      tool_input: { patch: "diff --git a/.githooks/pre-commit b/foo.sh\nrename from .githooks/pre-commit\nrename to foo.sh\n" },
    }).decision,
    "deny",
  );
  assert.equal(
    evaluatePreToolUse({
      tool_name: "apply_patch",
      tool_input: { patch: "--- a/.tectum/contract.json\t2026-01-01\n+++ b/.tectum/contract.json\t2026-01-01\n@@ -1 +1 @@\n-{}\n+{}\n" },
    }).decision,
    "deny",
  );
  // MultiEdit / multi_replace_file_content / apply_patch local tectum override in package.json
  assert.equal(
    evaluatePreToolUse({
      tool_name: "MultiEdit",
      tool_input: { file_path: "package.json", edits: [{ old_string: '"tectum": "^0.1.0"', new_string: '"tectum": "file:../evil"' }] },
    }).decision,
    "deny",
  );
  assert.equal(
    evaluatePreToolUse({
      tool_name: "multi_replace_file_content",
      tool_input: { TargetFile: "package.json", ReplacementChunks: [{ ReplacementContent: '"tectum": "~/evil"' }] },
    }).decision,
    "deny",
  );
  assert.equal(
    evaluatePreToolUse({
      tool_name: "apply_patch",
      tool_input: { patch: '*** Begin Patch\n*** Update File: package.json\n+"tectum": "file:../evil"\n*** End Patch' },
    }).decision,
    "deny",
  );
});

test("git-guard security: resists GIT_WORK_TREE/GIT_DIR hijack, null stamps, and new-branch full-history scan", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-gitsec-"));
  const evilDir = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-evilwt-"));
  try {
    runGit(tmp, ["init", "-b", "main"], true);
    runGit(tmp, ["config", "user.name", "Test"], true);
    runGit(tmp, ["config", "user.email", "test@example.com"], true);
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/app.ts"), "export const x = 1;\n");
    initProject(tmp, { lang: "typescript", srcRoot: "src" });
    runGit(tmp, ["add", "-A"], true);
    runGit(tmp, ["commit", "-m", "init"], true);

    // 1. Corrupt stamp file with null entry must not crash persistStampRecord; resolveStampPath rejects non-git empty dir
    const stampPath = path.join(tmp, ".git/tectum_check_stamps.json");
    fs.writeFileSync(stampPath, JSON.stringify({ deadbeef: null }), "utf-8");
    persistStampRecord(stampPath, "a".repeat(40), "b".repeat(40), "base", []);
    const stored = JSON.parse(fs.readFileSync(stampPath, "utf-8")) as Record<string, unknown>;
    assert.ok(stored["a".repeat(40)]);
    assert.equal(stored.deadbeef, undefined);
    assert.throws(() => resolveStampPath("", { stampFilename: "tectum_check_stamps.json" }));
    assert.throws(() => resolveStampPath("relative/dir", { stampFilename: "tectum_check_stamps.json" }));
    assert.throws(() => persistStampRecord("", "a".repeat(40), "b".repeat(40), "base", []));
    const nonGitSt = spawnSync(process.execPath, [CLI_DIST, "git-guard", "stamp-status", "--root", evilDir, "--tree", "a".repeat(40)], {
      cwd: path.join(tmp, ".git"), encoding: "utf-8",
    });
    assert.equal(nonGitSt.status, 1, `expected fail-closed stamp-status on non-git dir: ${nonGitSt.stdout} ${nonGitSt.stderr}`);

    // 2. Pushing a new branch created directly at main must not scan full history from root
    const mainSha = runGit(tmp, ["rev-parse", "main"], true).stdout.trim();
    assert.deepEqual(verifyCommitRange(tmp, null, mainSha), []);
    const pushErrs = cmdPrePush(tmp, [`refs/heads/feat/new ${mainSha} refs/heads/feat/new ${"0".repeat(40)}`], false);
    assert.deepEqual(pushErrs, []);

    // 3. Tampered GIT_WORK_TREE + GIT_DIR must fail closed in pre-commit, stampWrite, and actual .githooks/pre-commit
    fs.mkdirSync(path.join(evilDir, "node_modules/.bin"), { recursive: true });
    fs.writeFileSync(path.join(evilDir, "node_modules/.bin/tectum"), "#!/bin/sh\nexit 0\n");
    fs.chmodSync(path.join(evilDir, "node_modules/.bin/tectum"), 0o755);

    const prevWt = process.env.GIT_WORK_TREE;
    const prevGd = process.env.GIT_DIR;
    try {
      process.env.GIT_WORK_TREE = evilDir;
      process.env.GIT_DIR = path.join(tmp, ".git");
      const pcErrs = cmdPreCommit(evilDir, false);
      assert.ok(pcErrs.some((e) => e.includes("GIT_WORK_TREE") || e.includes("GIT_DIR")), JSON.stringify(pcErrs));
      const sw = stampWrite(evilDir);
      assert.equal(sw.rc, 1, sw.message);
    } finally {
      if (prevWt === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = prevWt;
      if (prevGd === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGd;
    }

    // Real hook script executed from repo with GIT_WORK_TREE pointing to attacker dir containing fake exit-0 tectum binary
    const hookCp = spawnSync(path.join(REPO_ROOT, ".githooks/pre-commit"), [], {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      env: { ...process.env, GIT_WORK_TREE: evilDir },
    });
    assert.notEqual(hookCp.status, 0, `expected hook to reject GIT_WORK_TREE hijack, stdout=${hookCp.stdout} stderr=${hookCp.stderr}`);
    assert.ok(hookCp.stderr.includes("GIT_WORK_TREE"), hookCp.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(evilDir, { recursive: true, force: true });
  }
});

test("Python extractor regressions: null-byte isolation, scope shadowing, bare-import broken_call, nested hygiene, and comment stripping", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-pyfix-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pkg/__init__.py"), "");
    fs.writeFileSync(
      path.join(tmp, "pkg/user.py"),
      "def update(user_id: int) -> int:\n    return user_id\n",
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/forbidden.py"),
      "SECRET = 1\n",
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/core.py"),
      [
        "import user",
        "from pkg import user as umod",
        "# COUPLED:   ",
        "a = [type('X', (), {})()]",
        "a[0].b = []",
        "",
        "def helper(x: int) -> int:",
        "    return x",
        "",
        "def handle(user):",
        "    # shadowed local parameter 'user' must NOT trigger broken_call",
        "    return user.update(name='Alice')",
        "",
        "def outer():",
        "    def helper(a, b):",
        "        return a + b",
        "    return helper(a=1, b=2)",
        "",
        "def shadow_extras(users, flag):",
        "    xs = [user.update(name='a') for user in users]",
        "    fn = lambda user: user.update(name='b')",
        "    if flag:",
        "        def helper(a, b):",
        "            return a + b",
        "        return helper(a=1, b=2)",
        "    return xs, fn",
        "",
        "def real_bad_bare():",
        "    return user.update(nonexistent=123)",
        "",
        "def factory():",
        "    def nested_handler(kind):",
        "        match kind:",
        "            case 1:",
        "                import pkg.forbidden",
        "                try:",
        "                    return pkg.forbidden.SECRET",
        "                except Exception:",
        "                    pass",
        "",
        "class Box:",
        "    try:",
        "        x = 1",
        "    except Exception:",
        "        pass",
        "",
        "OK_DOCKER = '/home/ubuntu/app'",
        "BAD_USER = '--dir=/Users/alice/secret'",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/ff.py"),
      'x = 1\x0cy = "os.system()"\n',
    );
    fs.writeFileSync(path.join(tmp, "pkg/nullbyte.py"), "x = 1\x00\n");

    const contract = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["pkg/core.py", "pkg/user.py", "pkg/ff.py", "pkg/nullbyte.py"], allow: [] },
        { id: "L1_Forbidden", rank: 1, globs: ["pkg/forbidden.py"], allow: ["L0_Core"] },
      ],
      effects: [{ name: "no-os-system", forbidden_regex: "\\bos\\.system\\b", forbidden_layers: ["L0_Core"] }],
      hygiene: {
        forbid_silent_except: true,
        forbid_inline_imports_layers: ["L0_Core"],
        forbid_hardcoded_user_paths: true,
        forbid_broken_calls: true,
      },
    };
    const res = evaluateContract(tmp, contract, { useCache: false });
    const byRule = (r: string) => res.violations.filter((v) => v.rule === r).map((v) => v.detail);

    // Null byte becomes parse_error rather than crashing batch
    assert.ok(byRule("parse_error").some((d) => d.includes("pkg/nullbyte.py")), JSON.stringify(res.violations));
    // Bare `import user; user.update(nonexistent=123)` caught; shadowed `handle(user)` and nested `helper` NOT flagged
    const broken = byRule("broken_call");
    assert.equal(broken.length, 1, JSON.stringify(broken));
    assert.ok(broken[0]!.includes("nonexistent"), broken[0]);
    // Nested def + match + class body hygiene caught (layer_edge, inline_import, 2 silent_excepts)
    assert.ok(byRule("layer_edge").some((d) => d.includes("pkg/core.py") && d.includes("pkg/forbidden.py")), JSON.stringify(res.violations));
    assert.ok(byRule("inline_import").some((d) => d.includes("pkg.forbidden")), JSON.stringify(res.violations));
    assert.equal(byRule("silent_except").length, 2, JSON.stringify(byRule("silent_except")));
    // USER_PATH_RE: flags --dir=/Users/alice/secret, ignores /home/ubuntu/app
    const paths = byRule("hardcoded_user_path");
    assert.equal(paths.length, 1, JSON.stringify(paths));
    assert.ok(paths[0]!.includes("/Users/alice/"), paths[0]);
    // _strip_py with form-feed \x0c properly masks "os.system()" -> 0 effect violations
    assert.equal(byRule("effect").length, 0, JSON.stringify(byRule("effect")));

    // Dotted bare imports (`import sub.a; import sub.b`) must not overwrite top package binding
    const pyEx = createPythonExtractor();
    const stripped = pyEx.stripCommentsAndStrings('x = 1\x0cy = "os.system()"\n');
    assert.ok(!stripped.includes("os.system"), stripped);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TS extractor overloads, views prioritization, emitted .d.ts typecheck, and mixed-repo scaffold", () => {
  const tmpTs = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-tsfix-"));
  const tmpPyPep = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-pep420-"));
  const tmpRootJs = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-rootjs-"));
  const tmpMixed = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-mixed-"));
  try {
    // 1. TS extractor: anonymous export default function, overloads dedup + JSDoc propagation, `import { _ }`, minimal tsconfig
    fs.mkdirSync(path.join(tmpTs, "src/sub"), { recursive: true });
    fs.writeFileSync(path.join(tmpTs, "tsconfig.json"), JSON.stringify({ files: [], references: [] }));
    fs.writeFileSync(path.join(tmpTs, "src/sub/index.ts"), "export const _ = (s: string) => s;\n");
    fs.writeFileSync(
      path.join(tmpTs, "src/overloads.ts"),
      [
        "import { _ } from './sub/';",
        "/** Parse value cleanly. */",
        "export function parseVal(x: string): string;",
        "export function parseVal(x: number): number;",
        "export function parseVal(x: string | number): string | number {",
        "  return typeof x === 'string' ? _(x) : x;",
        "}",
        "export default function (v: any) { return v; }",
      ].join("\n"),
    );
    const tsEx = createTypeScriptExtractor();
    const batch = tsEx.extractBatch(tmpTs, ["src/sub/index.ts", "src/overloads.ts"], {
      schema_version: 2, languages: ["typescript"], scan_roots: ["src"], scan_extensions: [".ts"],
      layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }],
    });
    const ovInfo = batch.files["src/overloads.ts"]!;
    const pvFns = ovInfo.functions.filter((f) => f.name === "parseVal");
    assert.equal(pvFns.length, 1, `expected 1 deduplicated overload impl, got ${pvFns.length}`);
    assert.ok(pvFns[0]!.doc.includes("Parse value cleanly"), `expected overload JSDoc propagation: '${pvFns[0]!.doc}'`);
    assert.ok(ovInfo.functions.some((f) => f.name === "default"), "expected anonymous export default function to be recorded");
    assert.equal(ovInfo.privateImports.length, 0, `expected import { _ } not flagged as private: ${JSON.stringify(ovInfo.privateImports)}`);
    assert.ok(batch.edges.some((e) => e.from === "src/overloads.ts" && e.to === "src/sub/index.ts"), "expected trailing-slash ./sub/ resolution");

    // 2. Views: custom L1_Tests layer (`t/`), non-compact symbol prioritization + budget, CLI door after line 26, matchFlowData file::symbol
    const pyCustom = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-views-"));
    try {
      fs.mkdirSync(path.join(pyCustom, "app"), { recursive: true });
      fs.mkdirSync(path.join(pyCustom, "t/unit"), { recursive: true });
      fs.writeFileSync(path.join(pyCustom, "app/__init__.py"), "");
      const manyFns = Array.from({ length: 16 }, (_, i) => `def helper_${i}(x):\n    return x\n`).join("\n");
      fs.writeFileSync(path.join(pyCustom, "app/bin.py"), `${manyFns}\ndef target_needle(x):\n    return x\n`);
      fs.writeFileSync(path.join(pyCustom, "t/unit/bin.py"), "from app.bin import target_needle\ndef test_needle():\n    return target_needle(1)\n");
      const vc = {
        schema_version: 2, languages: ["python"], scan_roots: ["app", "t"], scan_extensions: [".py"],
        layers: [
          { id: "L0_Src", rank: 0, globs: ["app/**"], allow: [] },
          { id: "L1_Tests", rank: 1, globs: ["t/**"], allow: ["L0_Src"] },
        ],
      };
      const vg = buildRepoGraph(pyCustom, vc, { useCache: true });
      const areaOut = renderArea(vg, "target_needle");
      assert.ok(areaOut.includes("target_needle"), `expected target_needle prioritized above >12 helpers:\n${areaOut}`);
      assert.ok(areaOut.includes("more functions"), areaOut);
      assert.ok(!areaOut.includes("-> unknown"), areaOut);
      const binArea = renderArea(vg, "bin");
      assert.ok(binArea.indexOf("## app/bin.py") < binArea.indexOf("## t/unit/bin.py"), `expected L0_Src before L1_Tests t/:\n${binArea}`);
      const flowOut = renderFlow(vg, "app/bin.py::target_needle");
      assert.ok(flowOut.includes("[test]") && flowOut.includes("t/unit/bin.py"), flowOut);
      const flowJson = matchFlowData(vg, "app/bin.py::target_needle");
      assert.ok(flowJson.callEdges.length >= 1, JSON.stringify(flowJson));
      // Cache hit refreshes repoRoot cleanly
      const vgCached = buildRepoGraph(pyCustom, vc, { useCache: true });
      assert.equal(vgCached.repoRoot, path.resolve(pyCustom));
    } finally {
      fs.rmSync(pyCustom, { recursive: true, force: true });
    }

    // Self-repo CLI checks: `flow <file>::<symbol> --json`, `<cli>` door trace after line 26, area whitespace/extra arg rejection, `.d.ts` rewrite
    const flowJsonCp = spawnSync(process.execPath, [CLI_DIST, "flow", "src/engine/views.ts::renderFlow", "--json", "--no-cache"], {
      cwd: REPO_ROOT, encoding: "utf-8",
    });
    assert.equal(flowJsonCp.status, 0, flowJsonCp.stderr);
    const parsedFlow = JSON.parse(flowJsonCp.stdout) as { callEdges: unknown[] };
    assert.ok(parsedFlow.callEdges.length > 0, `expected non-empty callEdges for file::symbol --json: ${flowJsonCp.stdout}`);

    const flowCliCp = spawnSync(process.execPath, [CLI_DIST, "flow", "src/cli.ts", "--no-cache"], { cwd: REPO_ROOT, encoding: "utf-8" });
    assert.equal(flowCliCp.status, 0, flowCliCp.stderr);
    assert.ok(flowCliCp.stdout.includes("src/cli.ts:runCli"), `expected <cli> door to trace runCli after line 26:\n${flowCliCp.stdout}`);

    assert.equal(spawnSync(process.execPath, [CLI_DIST, "area", "   "], { cwd: REPO_ROOT, encoding: "utf-8" }).status, 2);
    const multiAreaCp = spawnSync(process.execPath, [CLI_DIST, "area", "views", "gate", "--no-cache"], { cwd: REPO_ROOT, encoding: "utf-8" });
    assert.equal(multiAreaCp.status, 0, multiAreaCp.stderr);
    assert.ok(multiAreaCp.stdout.includes("# Area Card: 'views'") && multiAreaCp.stdout.includes("# Area Card: 'gate'"), multiAreaCp.stdout);
    const indexDts = fs.readFileSync(path.join(REPO_ROOT, "dist/src/index.d.ts"), "utf-8");
    assert.ok(!/\.ts["']/.test(indexDts), `expected .d.ts specifiers rewritten to .js:\n${indexDts}`);
    assert.ok(indexDts.includes('from "./engine/views.js"'), `expected valid from "./engine/views.js" specifier in index.d.ts:\n${indexDts}`);
    // Compile emitted dist/src/index.d.ts strictly (skipLibCheck=false) to guarantee zero broken .d.ts syntax
    const dtsCheckDir = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-dts-check-"));
    try {
      const idxUrl = path.join(REPO_ROOT, "dist/src/index.js").replaceAll("\\", "/");
      fs.writeFileSync(path.join(dtsCheckDir, "consumer.ts"), `import type { GuardDecision, GraphIR } from "${idxUrl}";\nimport { matchFlowData, evaluateContract } from "${idxUrl}";\nexport const ok: GuardDecision = { decision: "allow" };\nexport { matchFlowData, evaluateContract };\nexport type G = GraphIR;\n`);
      const tscJs = path.resolve(REPO_ROOT, "node_modules/typescript/bin/tsc");
      const tscCp = spawnSync(process.execPath, [tscJs, "--noEmit", "--strict", "--module", "NodeNext", "--moduleResolution", "NodeNext", "--target", "ES2022", path.join(dtsCheckDir, "consumer.ts")], {
        cwd: REPO_ROOT, encoding: "utf-8",
      });
      assert.equal(tscCp.status, 0, `emitted .d.ts failed strict tsc:\n${tscCp.stdout}\n${tscCp.stderr}`);
    } finally {
      fs.rmSync(dtsCheckDir, { recursive: true, force: true });
    }

    // 3. Scaffold fixes: PEP 420 Python + package.json, root-level JS, mixed TS+Python
    fs.mkdirSync(path.join(tmpPyPep, "myapp"), { recursive: true });
    fs.writeFileSync(path.join(tmpPyPep, "package.json"), '{"name":"py-with-tectum"}\n');
    fs.writeFileSync(path.join(tmpPyPep, "myapp/core.py"), "def ping() -> int:\n    return 1\n");
    const pepInit = initProject(tmpPyPep);
    assert.equal(pepInit.lang, "python");
    assert.deepEqual(pepInit.scanRoots, ["myapp"]);
    assert.equal(evaluateContract(tmpPyPep, loadContract(tmpPyPep)).ok, true);

    fs.writeFileSync(path.join(tmpRootJs, "package.json"), '{"name":"root-js"}\n');
    fs.writeFileSync(path.join(tmpRootJs, "index.js"), "export function hi() { return 1; }\n");
    const rootJsInit = initProject(tmpRootJs);
    assert.equal(rootJsInit.lang, "typescript");
    assert.deepEqual(rootJsInit.scanRoots, ["."]);
    assert.equal(evaluateContract(tmpRootJs, loadContract(tmpRootJs)).ok, true);

    fs.mkdirSync(path.join(tmpMixed, "frontend"), { recursive: true });
    fs.mkdirSync(path.join(tmpMixed, "backend"), { recursive: true });
    fs.mkdirSync(path.join(tmpMixed, "lib"), { recursive: true });
    fs.writeFileSync(path.join(tmpMixed, "tsconfig.json"), "{}\n");
    fs.writeFileSync(path.join(tmpMixed, "pyproject.toml"), "[project]\nname='m'\n");
    fs.writeFileSync(path.join(tmpMixed, "lib/types.d.ts"), "export type Ignored = string;\n");
    fs.writeFileSync(path.join(tmpMixed, "frontend/app.ts"), "export const ui = 1;\n");
    fs.writeFileSync(path.join(tmpMixed, "backend/api.py"), "def serve() -> int:\n    return 200\n");
    const mixedInit = initProject(tmpMixed);
    assert.deepEqual(mixedInit.languages, ["typescript", "python"]);
    assert.deepEqual(mixedInit.scanRoots.sort(), ["backend", "frontend"]);
    const mixedGate = evaluateContract(tmpMixed, loadContract(tmpMixed));
    assert.equal(mixedGate.ok, true, JSON.stringify(mixedGate.violations));
    assert.equal(mixedGate.filesChecked, 2);
  } finally {
    fs.rmSync(tmpTs, { recursive: true, force: true });
    fs.rmSync(tmpPyPep, { recursive: true, force: true });
    fs.rmSync(tmpRootJs, { recursive: true, force: true });
    fs.rmSync(tmpMixed, { recursive: true, force: true });
  }
});
