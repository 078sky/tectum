import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { classifyLayer, collectSourceFiles, loadContract } from "../src/core/contract.ts";
import { emptyFileInfo, type CallEdge, type GraphIR, type JsonObject, type TruncatedScc, type Violation } from "../src/core/ir.ts";
import { buildBaselinePayload, checkBaselineRatchet, UNBASELINABLE_RULES } from "../src/core/ratchet.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { reconcileTruncatedSccs } from "../src/engine/gate-checks.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import type { LanguageExtractor } from "../src/extractors/protocol.ts";
import { initProject } from "../src/templates/scaffold.ts";

const CLI_DIST = path.resolve("dist/src/cli.js");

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

test("v0.1.3 #109: pre-existing parse_error fixtures are baselined at init while new/mutated parse errors fail closed", () => {
  const dir = makeTempDir("tectum-v013-109-");
  try {
    writeFiles(dir, {
      "app.py": "def run(x: int) -> int:\n    return x + 1\n",
      "files/broken_fixture.py": "def legacy_corrupt(:\n    return 1\n",
    });

    const initCp = spawnSync(process.execPath, [CLI_DIST, "init", "--root", dir, "--lang", "python", "--src-root", ".", "--strict"], {
      encoding: "utf-8",
    });
    assert.equal(initCp.status, 0, `tectum init failed: ${initCp.stderr}\n${initCp.stdout}`);
    assert.ok(fs.existsSync(path.join(dir, ".tectum/baseline.json")), "expected .tectum/baseline.json for pre-existing parse_error");

    // Pre-existing corrupt fixture passes when untouched (1 parse_error + 3 empty strict starter layers)
    const passCheck = evaluateContract(dir, loadContract(dir), { useCache: false });
    assert.equal(passCheck.ok, true, JSON.stringify(passCheck.violations));
    assert.equal(passCheck.baselinedViolations, 4);

    // RED proof 1: introducing a NEW parse_error in another file MUST fail closed
    writeFiles(dir, { "services/new_bad.py": "def oops(:\n    pass\n" });
    const redNew = evaluateContract(dir, loadContract(dir), { useCache: false });
    assert.equal(redNew.ok, false, "new parse_error must fail closed");
    assert.ok(
      redNew.violations.some((v) => v.rule === "parse_error" && v.detail.includes("services/new_bad.py")),
      JSON.stringify(redNew.violations),
    );
    fs.rmSync(path.join(dir, "services/new_bad.py"));

    // RED proof 2: changing the corrupt fixture to a different syntax error on a new line MUST fail closed
    writeFiles(dir, { "files/broken_fixture.py": "# header\n# line 2\nclass Bad(:\n    pass\n" });
    const redMutated = evaluateContract(dir, loadContract(dir), { useCache: false });
    assert.equal(redMutated.ok, false, "mutated parse_error must fail closed");
    assert.ok(
      redMutated.violations.some((v) => v.rule === "parse_error" && v.detail.includes("files/broken_fixture.py")),
      JSON.stringify(redMutated.violations),
    );

    // RED proof 3: ratchet forbids adding new parse_error post-init, and core security rules remain unbaselinable
    const oldBaseline = fs.readFileSync(path.join(dir, ".tectum/baseline.json"), "utf-8");
    const grown = JSON.parse(oldBaseline) as { schema_version: 1; violations: Record<string, number> };
    grown.violations["parse_error::services/new_bad.py: SyntaxError: invalid syntax (line 1) (fail-closed)"] = 1;
    assert.ok(checkBaselineRatchet(oldBaseline, JSON.stringify(grown), true).length > 0);
    for (const r of ["contract_schema", "scan_zero_files", "symlink_escape", "unassigned_file", "baseline_schema"]) {
      assert.ok(UNBASELINABLE_RULES.has(r), `security rule '${r}' must stay unbaselinable`);
    }
    const secPayload = buildBaselinePayload([{ rule: "symlink_escape", detail: "a -> /etc/passwd" }]);
    assert.deepEqual(secPayload.violations, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.1.3 #111: init excludes vendored extern/, external/, and 3rdparty/ directories with RED proof", () => {
  const dir = makeTempDir("tectum-v013-111-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/core.py": "def compute(x: int) -> int:\n    return x * 2\n",
      "pkg/extern/ply.py": "def parse_vendored():\n    try:\n        return 1\n    except Exception:\n        pass\nif __name__ == '__main__':\n    parse_vendored()\n",
      "pkg/external/appdirs.py": "def cache_dir():\n    try:\n        return '/tmp'\n    except Exception:\n        pass\n",
      "pkg/3rdparty/legacy.py": "def old_fn():\n    try:\n        return 0\n    except Exception:\n        pass\n",
    });

    initProject(dir, { lang: "python", strict: true });
    const rawContract = loadContract(dir);
    const contract: JsonObject = { ...rawContract, hygiene: { ...(rawContract.hygiene as JsonObject), forbid_empty_layers: false } };
    const scanned = collectSourceFiles(dir, contract);
    assert.ok(scanned.includes("pkg/core.py"), JSON.stringify(scanned));
    assert.ok(!scanned.some((f) => f.includes("/extern/") || f.includes("/external/") || f.includes("/3rdparty/")), JSON.stringify(scanned));

    const graph = buildRepoGraph(dir, contract, { useCache: false });
    assert.equal(graph.doors.length, 0, `vendored extern __main__ must not pollute entry doors: ${JSON.stringify(graph.doors)}`);
    const pass = evaluateContract(dir, contract, { useCache: false });
    assert.equal(pass.ok, true, JSON.stringify(pass.violations));

    // RED proof: removing **/extern/** from scan_excludes MUST surface the silent_except in pkg/extern/ply.py
    const withoutExtern: JsonObject = {
      ...contract,
      scan_excludes: (contract.scan_excludes as string[]).filter((g) => g !== "**/extern/**"),
    };
    const red = evaluateContract(dir, withoutExtern, { useCache: false });
    assert.equal(red.ok, false, "unexcluded vendored silent_except must fail closed");
    assert.ok(
      red.violations.some((v) => v.rule === "silent_except" && v.detail.includes("pkg/extern/ply.py")),
      JSON.stringify(red.violations),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.1.3 #112: buildRepoGraph merges >150k callEdges without V8 RangeError stack overflow", () => {
  const dir = makeTempDir("tectum-v013-112-");
  try {
    writeFiles(dir, { "src/big.py": "def f():\n    return 1\n" });
    initProject(dir, { lang: "python", srcRoot: "src" });
    const contract = loadContract(dir);
    const total = 160_000;
    const hugeCallEdges: CallEdge[] = new Array(total);
    for (let i = 0; i < total; i++) {
      hugeCallEdges[i] = {
        fromFile: "src/big.py",
        fromFn: "f",
        toFile: "src/big.py",
        toFn: "f",
        line: 1,
        argTypes: [],
        returnType: "int",
        effects: [],
        inLoop: false,
        isAsync: false,
      };
    }
    const bigExtractor: LanguageExtractor = {
      name: "python",
      parserLabel: "mock-py",
      extensions: [".py"],
      parseSource: (_src, rel) => emptyFileInfo(rel, 2, "", "python"),
      stripCommentsAndStrings: (src) => src,
      extractBatch: () => ({
        files: { "src/big.py": { ...emptyFileInfo("src/big.py", 2, "", "python"), layer: "L2_App" } },
        edges: [],
        uses: {},
        usedBy: {},
        symbolUsedBy: {},
        doors: [],
        callEdges: hugeCallEdges,
        states: [],
      }),
    };

    const graph = buildRepoGraph(dir, contract, { useCache: false, extractors: [bigExtractor] });
    assert.equal(graph.callEdges.length, total);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.1.3 #113: truncated SCC expansion lists all outgoing SCC imports (capped at 6) so multi-import cycles fix in 1 pass", () => {
  const mkGraph = (edgePairs: readonly (readonly [string, string])[]): GraphIR => ({
    schemaVersion: 2,
    repoRoot: "/tmp/mock",
    files: {},
    edges: edgePairs.map(([from, to]) => ({ from, to, fromLayer: "L2_App", toLayer: "L2_App", symbols: ["x"], value: true })),
    uses: {},
    usedBy: {},
    symbolUsedBy: {},
    doors: [],
    callEdges: [],
    states: [],
    coupled: {},
  });

  // Case 1: added file d.py has 3 outgoing runtime imports into baselined SCC {a.py, b.py, c.py}
  const gMulti = mkGraph([
    ["a.py", "b.py"],
    ["b.py", "c.py"],
    ["c.py", "a.py"],
    ["a.py", "d.py"],
    ["d.py", "c.py"],
    ["d.py", "a.py"],
    ["d.py", "b.py"],
  ]);
  const sccMulti: TruncatedScc = { kind: "value", members: ["a.py", "b.py", "c.py", "d.py"], maxCycles: 256 };
  const multiVios: Violation[] = [];
  reconcileTruncatedSccs(gMulti, [sccMulti], { "value:0": ["a.py", "b.py", "c.py"] }, (rule, detail) => multiVios.push({ rule, detail }));
  assert.equal(multiVios.length, 1);
  assert.equal(multiVios[0]!.rule, "cycle");
  assert.ok(multiVios[0]!.detail.includes("Shortest cycle: d.py ->"), multiVios[0]!.detail);
  assert.ok(multiVios[0]!.detail.includes("Outgoing SCC imports from d.py: a.py, b.py, c.py"), multiVios[0]!.detail);

  // Case 2: single outgoing import emits Shortest cycle without redundant Outgoing SCC imports suffix
  const gSingle = mkGraph([
    ["a.py", "b.py"],
    ["b.py", "a.py"],
    ["a.py", "e.py"],
    ["e.py", "b.py"],
  ]);
  const singleVios: Violation[] = [];
  reconcileTruncatedSccs(
    gSingle,
    [{ kind: "value", members: ["a.py", "b.py", "e.py"], maxCycles: 256 }],
    { "value:0": ["a.py", "b.py"] },
    (rule, detail) => singleVios.push({ rule, detail }),
  );
  assert.equal(singleVios.length, 1);
  assert.equal(singleVios[0]!.rule, "cycle");
  assert.ok(singleVios[0]!.detail.includes("Shortest cycle: e.py -> b.py -> a.py -> e.py"), singleVios[0]!.detail);
  assert.ok(!singleVios[0]!.detail.includes("Outgoing SCC imports"), singleVios[0]!.detail);

  // Case 3: >6 outgoing SCC imports truncates cleanly with (+2 more)
  const peers = ["p1.py", "p2.py", "p3.py", "p4.py", "p5.py", "p6.py", "p7.py", "p8.py"];
  const capEdges: [string, string][] = peers.map((p, i) => [p, peers[(i + 1) % peers.length]!]);
  capEdges.push(["p1.py", "hub.py"]);
  for (const p of peers) capEdges.push(["hub.py", p]);
  const capVios: Violation[] = [];
  reconcileTruncatedSccs(
    mkGraph(capEdges),
    [{ kind: "value", members: [...peers, "hub.py"], maxCycles: 256 }],
    { "value:0": peers },
    (rule, detail) => capVios.push({ rule, detail }),
  );
  assert.equal(capVios.length, 1);
  assert.ok(capVios[0]!.detail.includes("Outgoing SCC imports from hub.py: p1.py, p2.py, p3.py, p4.py, p5.py, p6.py (+2 more)"), capVios[0]!.detail);
});

test("v0.1.3 #114: root '.' starter layers support nested <pkg>/{models,core,services} while preserving strict layer and model boundaries", () => {
  const dir = makeTempDir("tectum-v013-114-");
  try {
    writeFiles(dir, {
      "mypkg/__init__.py": "",
      "mypkg/models/__init__.py": "",
      "mypkg/models/state.py": "from dataclasses import dataclass\n\n@dataclass(frozen=True)\nclass NodeState:\n    name: str\n    active: bool\n",
      "mypkg/core/__init__.py": "",
      "mypkg/core/engine.py": "from mypkg.models.state import NodeState\n\ndef is_ready(s: NodeState) -> bool:\n    return s.active\n",
      "mypkg/services/__init__.py": "",
      "mypkg/services/runner.py": "from mypkg.core.engine import is_ready\nfrom mypkg.models.state import NodeState\n\ndef run_node(s: NodeState) -> bool:\n    return is_ready(s)\n",
      "mypkg/cli.py": "from mypkg.models.state import NodeState\nfrom mypkg.services.runner import run_node\n\ndef main() -> bool:\n    return run_node(NodeState(name='n1', active=True))\n",
      "tests/models/test_state.py": "from mypkg.models.state import NodeState\n\ndef test_state() -> None:\n    assert NodeState(name='a', active=True).active\n",
    });

    initProject(dir, { lang: "python", srcRoot: ".", strict: true });
    const contract = loadContract(dir);
    assert.equal(classifyLayer("mypkg/models/state.py", contract), "L0_Models");
    assert.equal(classifyLayer("mypkg/core/engine.py", contract), "L0_Core");
    assert.equal(classifyLayer("mypkg/services/runner.py", contract), "L1_Services");
    assert.equal(classifyLayer("mypkg/cli.py", contract), "L2_App");
    assert.equal(classifyLayer("tests/models/test_state.py", contract), "L_Tests");

    const pass = evaluateContract(dir, contract, { useCache: false });
    assert.equal(pass.ok, true, JSON.stringify(pass.violations));

    // RED proof 1: L0_Models importing L1_Services MUST fail closed with layer_edge
    writeFiles(dir, {
      "mypkg/models/state.py":
        "from dataclasses import dataclass\nfrom mypkg.services.runner import run_node\n\n@dataclass(frozen=True)\nclass NodeState:\n    name: str\n    active: bool\n\ndef bad() -> object:\n    return run_node\n",
    });
    const redLayer = evaluateContract(dir, contract, { useCache: false });
    assert.equal(redLayer.ok, false, "L0_Models -> L1_Services must fail closed");
    assert.ok(
      redLayer.violations.some((v) => v.rule === "layer_edge" && v.detail.includes("L0_Models") && v.detail.includes("L1_Services")),
      JSON.stringify(redLayer.violations),
    );

    // RED proof 2: defining a dataclass in L2_App (mypkg/cli.py) MUST still fail closed with model_outside_layer
    writeFiles(dir, {
      "mypkg/models/state.py": "from dataclasses import dataclass\n\n@dataclass(frozen=True)\nclass NodeState:\n    name: str\n    active: bool\n",
      "mypkg/cli.py": "from dataclasses import dataclass\n\n@dataclass(frozen=True)\nclass LeakedModel:\n    id: str\n",
    });
    const redModel = evaluateContract(dir, contract, { useCache: false });
    assert.equal(redModel.ok, false, "model in L2_App must fail closed");
    assert.ok(
      redModel.violations.some((v) => v.rule === "model_outside_layer" && v.detail.includes("LeakedModel")),
      JSON.stringify(redModel.violations),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
