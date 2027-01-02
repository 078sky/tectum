import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { findUnscannedSourceDirs, loadContract, strippedLayersForContract } from "../src/core/contract.ts";
import { detectShingleClones, detectStructuralTypeDuplicates } from "../src/core/dedup.ts";
import { emptyFileInfo, type FileInfo, type JsonObject } from "../src/core/ir.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { matchAreaFiles, renderArea } from "../src/engine/views-area.ts";
import { renderCompact, renderFlow } from "../src/engine/views.ts";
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

test("Improvement #1: Python sharded cache stays active with keepStripped=true and selective layer stripping still fails closed on forbidden effect patterns", () => {
  const dir = makeTempDir("tectum-imp1-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/models/item.py": "from dataclasses import dataclass\n\n@dataclass(frozen=True)\nclass Item:\n    val: int\n",
      "pkg/core/logic.py": "from pkg.models.item import Item\n\ndef pure_add(a: int, b: int) -> int:\n    return Item(val=a + b).val\n",
      "pkg/services/calc.py": "from pkg.core.logic import pure_add\n\ndef compute(a: int, b: int) -> int:\n    return pure_add(a, b)\n",
      "pkg/app/runner.py": "import os\nfrom pkg.services.calc import compute\n\ndef run_cmd() -> int:\n    _ = compute(1, 2)\n    return os.system('echo ok')\n",
      "pkg/tests/test_logic.py": "from pkg.core.logic import pure_add\ndef test_add():\n    assert pure_add(1, 2) == 3\n",
    });
    initProject(dir, { lang: "python", srcRoot: "pkg", strict: true });
    const baseContract = loadContract(dir);
    const contractWithPattern: JsonObject = {
      ...baseContract,
      effects: [
        {
          name: "no-os-system-in-core",
          pattern: "\\bos\\.system\\s*\\(",
          forbidden_layers: ["L0_Core"],
        },
      ],
    };
    fs.writeFileSync(path.join(dir, ".tectum/contract.json"), `${JSON.stringify(contractWithPattern, null, 2)}\n`, "utf-8");
    const targetLayers = strippedLayersForContract(contractWithPattern);
    assert.deepEqual([...(targetLayers ?? [])], ["L0_Core"]);

    // Clean run builds sharded py_ast_v2 cache even when keepStripped=true via evaluateContract
    const passRes = evaluateContract(dir, contractWithPattern, { useCache: true });
    assert.equal(passRes.ok, true, JSON.stringify(passRes.violations));
    const cacheDir = path.join(dir, ".tectum/.cache/py_ast_v2");
    assert.ok(
      fs.existsSync(cacheDir) && fs.readdirSync(cacheDir).some((f) => f.endsWith(".json.gz")),
      "expected gzipped py_ast_v2 cache shards even with keepStripped=true",
    );

    // Test file stays lightweight (callSites skipped) while preserving test imports & callers
    const g = buildRepoGraph(dir, contractWithPattern, { useCache: true });
    assert.equal(g.files["pkg/tests/test_logic.py"]?.callSites.length, 0);
    assert.ok((g.uses["pkg/tests/test_logic.py"] ?? []).includes("pkg/core/logic.py"));

    // RED proof: adding os.system() inside forbidden L0_Core MUST fail closed with effect violation (using cache!)
    writeFiles(dir, {
      "pkg/core/logic.py": "import os\nfrom pkg.models.item import Item\n\ndef pure_add(a: int, b: int) -> int:\n    os.system('bad')\n    return Item(val=a + b).val\n",
    });
    const redRes = evaluateContract(dir, contractWithPattern, { useCache: true });
    assert.equal(redRes.ok, false, "forbidden effect pattern in L0_Core must fail closed");
    assert.ok(
      redRes.violations.some((v) => v.rule === "effect" && v.detail.includes("no-os-system-in-core") && v.detail.includes("pkg/core/logic.py")),
      JSON.stringify(redRes.violations),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Improvement #2 & #118: compact shows Active Rules, per-layer files, and Domain Models schemas; compact area cards include model fields; neutral AGENTS.md Rule 3", () => {
  const dir = makeTempDir("tectum-imp2-");
  try {
    writeFiles(dir, {
      "models/order.py": "from dataclasses import dataclass\n\n@dataclass(frozen=True)\nclass OrderRecord:\n    order_id: str\n    total_cents: int\n    currency: str\n",
      "core/pricing.py": "from models.order import OrderRecord\n\ndef format_total(o: OrderRecord) -> str:\n    return f'{o.total_cents} {o.currency}'\n",
      "app.py": "from core.pricing import format_total\nfrom models.order import OrderRecord\n\ndef main() -> str:\n    return format_total(OrderRecord(order_id='1', total_cents=100, currency='USD'))\n",
    });
    initProject(dir, { lang: "python", srcRoot: ".", strict: true });
    const contract = loadContract(dir);
    const graph = buildRepoGraph(dir, contract, { useCache: false });

    const compact = renderCompact(graph, contract);
    assert.ok(compact.includes("## Active Rules") && compact.includes("models: [L0_Models] (frozen)") && compact.includes("file<=700L"), `missing Active Rules in compact:\n${compact}`);
    assert.ok(compact.includes("models/order.py (") && compact.includes("core/pricing.py ("), `missing per-layer file preview in compact:\n${compact}`);
    assert.ok(compact.includes("## Domain Models") && compact.includes("OrderRecord (order_id: str, total_cents: int, currency: str)"), `missing Domain Models schema in compact:\n${compact}`);

    // Compact area card includes model fields inline
    const compactArea = renderArea(graph, "OrderRecord", { seenFullFiles: new Set(["models/order.py"]) });
    assert.ok(compactArea.includes("OrderRecord (order_id, total_cents, currency)"), `expected inline model fields in compact area card:\n${compactArea}`);

    // #118: AGENTS.md Rule 3 avoids pre-edit check spam & neutral test phrasing
    const agentsMd = fs.readFileSync(path.join(dir, "AGENTS.md"), "utf-8");
    assert.ok(agentsMd.includes("avoid redundant pre-edit checks"), `expected pre-edit guidance in AGENTS.md:\n${agentsMd}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Improvement #3: tectum check surfaces non-blocking unscanned top-level source dirs without breaking exit 0", () => {
  const dir = makeTempDir("tectum-imp3-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/main.py": "def ok() -> int:\n    return 1\n",
      "docs/guide.py": "x = 1\n",
      "scripts/dev.py": "y = 2\n",
    });
    initProject(dir, { lang: "python", srcRoot: "pkg" });
    const contract = loadContract(dir);

    // Docs and scripts are ignored; 0 unscanned dirs initially
    assert.deepEqual(findUnscannedSourceDirs(dir, contract), []);
    const cleanGate = evaluateContract(dir, contract, { useCache: false });
    assert.equal(cleanGate.ok, true);
    assert.equal(cleanGate.unscannedSourceDirs, undefined);

    // Adding a new top-level source dir `agent_code/` surfaces non-blocking notice while exit remains 0
    writeFiles(dir, { "agent_code/feature.py": "def feat() -> int:\n    return 42\n" });
    assert.deepEqual(findUnscannedSourceDirs(dir, contract), ["agent_code"]);
    const withNewDir = evaluateContract(dir, contract, { useCache: false });
    assert.equal(withNewDir.ok, true, "unscanned dir notice must be non-blocking");
    assert.deepEqual(withNewDir.unscannedSourceDirs, ["agent_code"]);

    const cliCp = spawnSync(process.execPath, [CLI_DIST, "check", "--root", dir, "--no-cache"], { encoding: "utf-8" });
    assert.equal(cliCp.status, 0, cliCp.stderr);
    assert.ok(cliCp.stdout.includes("Note: unscanned top-level source dir(s) outside scan_roots: agent_code"), cliCp.stdout);

    // RED proof: adding a real violation in scanned `pkg/` STILL fails closed (exit 1) AND still prints unscanned notice
    writeFiles(dir, { "pkg/main.py": "def bad():\n    return '/Users/alice/secret.txt'\n" });
    const redCp = spawnSync(process.execPath, [CLI_DIST, "check", "--root", dir, "--no-cache"], { encoding: "utf-8" });
    assert.equal(redCp.status, 1);
    assert.ok(redCp.stderr.includes("[hardcoded_user_path]") && redCp.stderr.includes("agent_code"), redCp.stderr);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Deep-Audit #115, #116, #117: snake_case anti-flood, stem>barrel ranking, TS static const noise, flow test-chain filter, and 3-field AST type_duplicate", () => {
  const dir = makeTempDir("tectum-audit-115-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", allowJs: true } }),
      // #115a: 3-token snake_case query `rebuild_model_fields` must NOT match files with scattered unrelated `model` + `fields`
      "src/scattered.ts": "export function loadModel(): number { return 1; }\nexport function clearFields(): number { return 2; }\n",
      "src/schema_builder.ts": "export function rebuildModelFields(x: string): string { return x; }\n",
      // #115b: exact stem `posts/uploads.js` must outrank `middleware/index.js` barrel even with higher fan-in
      "src/posts/uploads.js": "const u = module.exports;\nu.associate = function (pid) { return pid; };\n",
      "src/middleware/index.js": "const mw = module.exports;\nmw.uploads = function (req) { return req; };\n",
      "src/c1.js": "const mw = require('./middleware'); module.exports = () => mw.uploads(1);\n",
      "src/c2.js": "const mw = require('./middleware'); module.exports = () => mw.uploads(2);\n",
      "src/c3.js": "const mw = require('./middleware'); module.exports = () => mw.uploads(3);\n",
      // #116a: TS static literal/UPPER_CASE constants must NOT emit dead global_var states, while mutated static fields MUST!
      "src/auth.ts": [
        "export class AuthEntry {",
        "  static LOGIN_TYPE = 'm.login.password';",
        "  static PHASE_PREAUTH = 1;",
        "  static activeCount = 0;",
        "}",
        "export function bumpAuth(): void { AuthEntry.activeCount += 1; }",
      ].join("\n"),
      // #116b: flow on prod fn with 0 internal calls must NOT emit test-only Direct Call Chains
      "src/algo.ts": "export function bootstrap(n: number): number { return n * 2; }\n",
      "src/algo.test.ts": "import { bootstrap } from './algo';\nexport function testBootstrap(): number { return bootstrap(5); }\n",
    });
    initProject(dir);
    const graph = buildRepoGraph(dir, loadContract(dir), { useCache: false });

    // #115a
    const hits115a = matchAreaFiles(graph, "rebuild_model_fields").map((f) => f.path);
    assert.equal(hits115a[0], "src/schema_builder.ts", `expected schema_builder.ts first, got ${JSON.stringify(hits115a)}`);
    assert.ok(!hits115a.includes("src/scattered.ts"), `scattered unrelated model+fields must not flood results: ${JSON.stringify(hits115a)}`);

    // #115b
    const hits115b = matchAreaFiles(graph, "uploads").map((f) => f.path);
    assert.equal(hits115b[0], "src/posts/uploads.js", `exact stem src/posts/uploads.js must outrank barrel src/middleware/index.js: ${JSON.stringify(hits115b)}`);

    // #116a: dead static constants suppressed; genuinely mutated static activeCount tracked (RED proof)
    const stateNames = graph.states.map((s) => s.name);
    assert.ok(!stateNames.includes("AuthEntry.LOGIN_TYPE"), `static literal constant must not be tracked as mutable state: ${JSON.stringify(stateNames)}`);
    assert.ok(!stateNames.includes("AuthEntry.PHASE_PREAUTH"), `static UPPER_CASE constant must not be tracked as mutable state: ${JSON.stringify(stateNames)}`);
    assert.ok(stateNames.includes("AuthEntry.activeCount"), `mutated static field MUST still be tracked: ${JSON.stringify(stateNames)}`);
    const activeState = graph.states.find((s) => s.name === "AuthEntry.activeCount");
    assert.equal(activeState?.writers.length, 1, `mutated static field must record bumpAuth writer: ${JSON.stringify(activeState)}`);

    // #116b: flow bootstrap must NOT show test-only Direct Call Chains
    const flowBoot = renderFlow(graph, "bootstrap");
    assert.ok(flowBoot.includes("src/algo.ts:1"), flowBoot);
    assert.ok(!flowBoot.includes("## Direct Call Chains"), `test-only Direct Call Chains must be omitted when prod definition exists:\n${flowBoot}`);

    // #117: 3-field generic AST nodes (Comparison vs Arithmetic) exempt; genuine 3-field domain duplicates STILL caught (RED proof)
    const mkAst = (rel: string, name: string, fields: readonly string[]): FileInfo => ({
      ...emptyFileInfo(rel, 20, "", "python"),
      layer: "L0_Models",
      types: [{ name, simpleName: name, kind: "class", access: "public", bases: [], isDataModel: true, isFrozenModel: true, local: false, topLevel: true, doc: "", line: 1, endLine: 6, methodNames: [] }],
      typeStoredProps: fields.map((fn, i) => ({
        name: fn, mut: "const", type: "str", optional: false, ownerType: name, ownerLine: 1, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: i + 2,
      })),
    });
    const astDups = detectStructuralTypeDuplicates({
      "models/cmp.py": mkAst("models/cmp.py", "Comparison", ["left", "op", "right"]),
      "models/arith.py": mkAst("models/arith.py", "Arithmetic", ["left", "op", "right"]),
    });
    assert.equal(astDups.length, 0, `distinct 3-field AST nodes (left, op, right) must not emit type_duplicate: ${JSON.stringify(astDups)}`);

    const realDomainDups = detectStructuralTypeDuplicates({
      "models/a.py": mkAst("models/a.py", "CustomerBilling", ["customer_id", "invoice_total", "currency_code"]),
      "models/b.py": mkAst("models/b.py", "ParallelBilling", ["customer_id", "invoice_total", "currency_code"]),
    });
    assert.equal(realDomainDups.length, 1, "genuine 3-field domain duplicate MUST still fail closed");
    assert.equal(realDomainDups[0]!.typeB, "ParallelBilling");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Precision #1, #3, #4: greenfield L_Tests omission + test shielding, Python bare Any vs untyped dict, private-model FIX hint, and clone/Props calibration", () => {
  const greenDir = makeTempDir("tectum-prec1-green-");
  const withTestsDir = makeTempDir("tectum-prec1-tests-");
  try {
    // #1a: Greenfield repo with 0 tests omits L_Tests, yet later-added test files stay shielded from data-boundary rules
    writeFiles(greenDir, {
      "core/calc.py": "def add(a: int, b: int) -> int:\n    return a + b\n",
    });
    initProject(greenDir, { lang: "python", srcRoot: ".", strict: true });
    const rawGreenContract = loadContract(greenDir);
    const greenLayerIds = (rawGreenContract.layers as JsonObject[]).map((l) => String(l.id));
    assert.ok(!greenLayerIds.includes("L_Tests"), `greenfield repo with 0 tests must not emit L_Tests: ${JSON.stringify(greenLayerIds)}`);
    // Isolate data-boundary & test-shielding assertions on this single-file fixture without empty-layer / wiring noise.
    const greenContract: JsonObject = {
      ...rawGreenContract,
      hygiene: {
        ...(rawGreenContract.hygiene as JsonObject),
        forbid_empty_layers: false,
        forbid_orphan_modules_layers: [],
        forbid_unused_exports_layers: [],
      },
    };

    // Adding tests/test_calc.py later with mock mutable dataclass + raw dict must NOT fail prod data-boundary checks
    writeFiles(greenDir, {
      "tests/test_calc.py": "from dataclasses import dataclass\n\n@dataclass\nclass MockRow:\n    raw: dict\n\ndef test_add() -> None:\n    assert MockRow(raw={}).raw == {}\n",
    });
    const resTestShield = evaluateContract(greenDir, greenContract, { useCache: false, useBaseline: false });
    assert.equal(resTestShield.ok, true, `later-added test file must stay shielded from prod rules: ${JSON.stringify(resTestShield.violations)}`);

    // #1b: Repo that already has tests MUST emit L_Tests
    writeFiles(withTestsDir, {
      "core/calc.py": "def add(a: int, b: int) -> int:\n    return a + b\n",
      "tests/test_calc.py": "def test_add() -> None:\n    assert True\n",
    });
    initProject(withTestsDir, { lang: "python", srcRoot: ".", strict: true });
    const withTestsIds = (loadContract(withTestsDir).layers as JsonObject[]).map((l) => String(l.id));
    assert.ok(withTestsIds.includes("L_Tests"), `repo with existing tests MUST emit L_Tests: ${JSON.stringify(withTestsIds)}`);

    // #3: Python bare Any allowed on polymorphic helpers; dict / dict[str, Any] / Mapping[str, Any] STILL fail closed;
    // private _Step dataclass allowed in L0_Core; public PublicStep fails closed with file-private guidance
    writeFiles(greenDir, {
      "core/eval.py": [
        "from dataclasses import dataclass",
        "from typing import Any, Mapping",
        "",
        "@dataclass(frozen=True)",
        "class _InternalStep:",
        "    idx: int",
        "",
        "def to_number(value: Any) -> float:",
        "    return float(value)",
        "",
        "def walk(node: Any | None) -> list[Any]:",
        "    return [] if node is None else [node]",
      ].join("\n"),
    });
    const resClean3 = evaluateContract(greenDir, greenContract, { useCache: false, useBaseline: false });
    assert.equal(resClean3.ok, true, `bare Any helpers + private _InternalStep must pass: ${JSON.stringify(resClean3.violations)}`);

    writeFiles(greenDir, {
      "core/bad.py": [
        "from dataclasses import dataclass",
        "from typing import Any, Mapping",
        "",
        "@dataclass(frozen=True)",
        "class PublicStep:",
        "    idx: int",
        "",
        "def bad_bag(payload: dict[str, Any]) -> dict:",
        "    return payload",
        "",
        "def bad_map(m: Mapping[str, Any]) -> int:",
        "    return len(m)",
      ].join("\n"),
    });
    const resRed3 = evaluateContract(greenDir, greenContract, { useCache: false, useBaseline: false });
    assert.equal(resRed3.ok, false, "bad_bag/bad_map/PublicStep must fail closed");
    assert.ok(
      resRed3.violations.some((v) => v.rule === "untyped_dict" && v.detail.includes("bad_bag") && v.detail.includes("payload") && v.detail.includes("return")),
      JSON.stringify(resRed3.violations),
    );
    assert.ok(
      resRed3.violations.some((v) => v.rule === "untyped_dict" && v.detail.includes("bad_map") && v.detail.includes("m")),
      JSON.stringify(resRed3.violations),
    );
    assert.ok(
      resRed3.violations.some((v) => v.rule === "model_outside_layer" && v.detail.includes("PublicStep") && v.detail.includes("'_PublicStep'")),
      JSON.stringify(resRed3.violations),
    );

    // #4a: Short (<25L) functions & parallel React render() need high Jaccard; genuine clones & >=25L clones STILL caught (RED proof)
    const mkFnFile = (rel: string, name: string, loc: number, shingles: readonly string[]): FileInfo => ({
      ...emptyFileInfo(rel, loc + 2, "", "typescript"),
      layer: "L2_App",
      functions: [{
        name, owner: null, ownerPublic: false, topLevel: true, access: "public",
        kind: "function", sig: "(): void", paramTypes: [], returnType: "void",
        doc: "", line: 1, endLine: loc, loc, effectiveLoc: loc, bodyLoc: loc - 2, bodyStmts: 6,
        paramCount: 0, maxNesting: 1, gpuJit: false, untypedDictSlots: [], tokenShingles: [...shingles],
        calls: [], effects: [],
      }],
    });
    const shShared = Array.from({ length: 28 }, (_, i) => `s_${i}`);
    const shA = [...shShared, ...Array.from({ length: 6 }, (_, i) => `a_${i}`)];
    const shB = [...shShared, ...Array.from({ length: 6 }, (_, i) => `b_${i}`)]; // Jaccard = 28 / 40 = 0.70

    // 20L @ 70% Jaccard (< 0.80) -> 0 FP; 20L @ 100% -> caught; 30L @ 70% -> caught
    assert.equal(detectShingleClones({ "src/a.ts": mkFnFile("src/a.ts", "routeA", 20, shA), "src/b.ts": mkFnFile("src/b.ts", "routeB", 20, shB) }, { minJaccard: 0.65 }).length, 0);
    assert.equal(detectShingleClones({ "src/a.ts": mkFnFile("src/a.ts", "routeA", 20, shA), "src/b.ts": mkFnFile("src/b.ts", "routeB", 20, shA) }, { minJaccard: 0.65 }).length, 1);
    assert.equal(detectShingleClones({ "src/a.ts": mkFnFile("src/a.ts", "calcA", 30, shA), "src/b.ts": mkFnFile("src/b.ts", "calcB", 30, shB) }, { minJaccard: 0.65 }).length, 1);
    // Parallel React render() @ 70% (< 0.85) -> 0 FP; verbatim render() @ 100% -> caught
    assert.equal(detectShingleClones({ "src/a.tsx": mkFnFile("src/a.tsx", "render", 42, shA), "src/b.tsx": mkFnFile("src/b.tsx", "render", 42, shB) }, { minJaccard: 0.65 }).length, 0);
    assert.equal(detectShingleClones({ "src/a.tsx": mkFnFile("src/a.tsx", "render", 42, shA), "src/b.tsx": mkFnFile("src/b.tsx", "render", 42, shA) }, { minJaccard: 0.65 }).length, 1);

    // #4b: Private 3-field React *Props exempt; public 3-field Props and private 4-field Props STILL caught (RED proof)
    const mkProps = (rel: string, access: "public" | "private", fields: readonly string[]): FileInfo => ({
      ...emptyFileInfo(rel, 20, "", "typescript"),
      layer: "L2_App",
      types: [{ name: "Props", simpleName: "Props", kind: "interface", access, bases: [], isDataModel: true, isFrozenModel: true, local: false, topLevel: true, doc: "", line: 1, endLine: 6, methodNames: [] }],
      typeStoredProps: fields.map((fn, i) => ({
        name: fn, mut: "const", type: "string", optional: false, ownerType: "Props", ownerLine: 1, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: i + 2,
      })),
    });
    assert.equal(
      detectStructuralTypeDuplicates({
        "src/ModalA.tsx": mkProps("src/ModalA.tsx", "private", ["message", "on_change", "on_close"]),
        "src/ModalB.tsx": mkProps("src/ModalB.tsx", "private", ["message", "on_change", "on_close"]),
      }).length,
      0,
    );
    assert.equal(
      detectStructuralTypeDuplicates({
        "src/ModalA.tsx": mkProps("src/ModalA.tsx", "public", ["message", "on_change", "on_close"]),
        "src/ModalB.tsx": mkProps("src/ModalB.tsx", "public", ["message", "on_change", "on_close"]),
      }).length,
      1,
    );
    assert.equal(
      detectStructuralTypeDuplicates({
        "src/ModalA.tsx": mkProps("src/ModalA.tsx", "private", ["message", "on_change", "on_close", "submit_label"]),
        "src/ModalB.tsx": mkProps("src/ModalB.tsx", "private", ["message", "on_change", "on_close", "submit_label"]),
      }).length,
      1,
    );
  } finally {
    fs.rmSync(greenDir, { recursive: true, force: true });
    fs.rmSync(withTestsDir, { recursive: true, force: true });
  }
});
