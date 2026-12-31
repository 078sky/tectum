import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadContract } from "../src/core/contract.ts";
import type { JsonObject } from "../src/core/ir.ts";
import { checkContractRatchet } from "../src/core/ratchet.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { initProject } from "../src/templates/scaffold.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_DIST = path.join(REPO_ROOT, "dist/src/cli.js");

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

function runTectumCli(args: readonly string[], cwd = REPO_ROOT) {
  return spawnSync(process.execPath, [CLI_DIST, ...args], { cwd, encoding: "utf-8" });
}

test("Wave 3.1: entry_doors decoupled from @capability when contract.capabilities is empty, enforced when non-empty", () => {
  const dir = makeTempDir("tectum-w3-doors-");
  try {
    writeFiles(dir, {
      "src/__init__.py": "",
      "src/cli.py": "def main() -> int:\n    return 0\n",
      "src/cli.ts": "export function main(): number { return 0; }\n",
    });

    const base: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts"],
      layers: [{ id: "L0_App", rank: 0, globs: ["src/**"], allow: [] }],
      entry_doors: ["src/cli.py", "src/cli.ts"],
    };

    // Absent capabilities -> 0 capability_missing
    const noCaps = evaluateContract(dir, base, { useCache: false });
    assert.equal(noCaps.ok, true, JSON.stringify(noCaps.violations));

    // Empty capabilities {} -> 0 capability_missing
    const emptyCaps = evaluateContract(dir, { ...base, capabilities: {} }, { useCache: false });
    assert.equal(emptyCaps.ok, true, JSON.stringify(emptyCaps.violations));

    // entry_door_zero_match still fails closed even when capabilities is empty
    const zeroMatch = evaluateContract(dir, { ...base, entry_doors: ["src/missing.py"] }, { useCache: false });
    assert.equal(zeroMatch.ok, false);
    assert.ok(zeroMatch.violations.some((v) => v.rule === "entry_door_zero_match"), JSON.stringify(zeroMatch.violations));

    // Non-empty capabilities -> RED: capability_missing enforced on entry_doors
    const withCaps = evaluateContract(
      dir,
      { ...base, capabilities: { "app.cli": { owner_layer: "L0_App", single_owner: true } } },
      { useCache: false },
    );
    assert.equal(withCaps.ok, false);
    const missing = withCaps.violations.filter((v) => v.rule === "capability_missing");
    assert.equal(missing.length, 2, JSON.stringify(withCaps.violations));
    assert.ok(withCaps.violations.some((v) => v.rule === "capability_stale"), JSON.stringify(withCaps.violations));

    // Tagged entry_door with matching capability -> GREEN
    writeFiles(dir, {
      "src/cli.py": "# @capability: app.cli\ndef main() -> int:\n    return 0\n",
    });
    const green = evaluateContract(
      dir,
      {
        ...base,
        entry_doors: ["src/cli.py"],
        capabilities: { "app.cli": { owner_layer: "L0_App", single_owner: true } },
      },
      { useCache: false },
    );
    assert.equal(green.ok, true, JSON.stringify(green.violations));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 3.2: non-blocking yellow advisories (competing_entrypoints & scattered_external_import) with CLI output and suppression", () => {
  const dir = makeTempDir("tectum-w3-adv-");
  try {
    writeFiles(dir, {
      "src/__init__.py": "",
      "src/core/__init__.py": "",
      "src/services/__init__.py": "",
      "src/core/alpha.py": "import json\nimport httpx\ndef alpha() -> int:\n    return 1 if (json and httpx) else 0\n",
      "src/core/beta.py": "import pathlib\nimport httpx\ndef beta() -> int:\n    return 2 if (pathlib and httpx) else 0\n",
      "src/services/svc1.py": "import json\nimport httpx\nfrom src.core.alpha import alpha\ndef s1() -> int:\n    return alpha() if (json and httpx) else 0\n",
      "src/services/svc2.py": "import pathlib\nimport httpx\nfrom src.core.beta import beta\ndef s2() -> int:\n    return beta() if (pathlib and httpx) else 0\n",
      "src/cli_v1.py": [
        "from src.services.svc1 import s1",
        "from src.services.svc2 import s2",
        "def main() -> int:",
        "    return s1() + s2()",
        'if __name__ == "__main__":',
        "    main()",
      ].join("\n"),
      "src/cli_v2.py": [
        "from src.services.svc1 import s1",
        "from src.services.svc2 import s2",
        "def main() -> int:",
        "    return s1() + s2()",
        'if __name__ == "__main__":',
        "    main()",
      ].join("\n"),
      "src/core/calc.ts": "import fs from 'node:fs';\nimport axios from 'axios';\nexport function calc(): number { return fs && axios ? 1 : 0; }\n",
      "src/core/fmt.ts": "import path from 'node:path';\nimport axios from 'axios';\nexport function fmt(): number { return path && axios ? 2 : 0; }\n",
      "src/services/ts1.ts": "import fs from 'node:fs';\nimport axios from 'axios';\nimport { calc } from '../core/calc.ts';\nexport function ts1(): number { return fs && axios ? calc() : 0; }\n",
      "src/services/ts2.ts": "import path from 'node:path';\nimport axios from 'axios';\nimport { fmt } from '../core/fmt.ts';\nexport function ts2(): number { return path && axios ? fmt() : 0; }\n",
      "src/run_a.ts": "import { ts1 } from './services/ts1.ts';\nimport { ts2 } from './services/ts2.ts';\nexport function main(): number { return ts1() + ts2(); }\n",
      "src/run_b.ts": "import { ts1 } from './services/ts1.ts';\nimport { ts2 } from './services/ts2.ts';\nexport function main(): number { return ts1() + ts2(); }\n",
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core"] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Services"] },
      ],
    };
    writeFiles(dir, { ".tectum/contract.json": `${JSON.stringify(contract, null, 2)}\n` });

    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, true, `advisories must never fail gate: ${JSON.stringify(res.violations)}`);
    const advs = res.advisories ?? [];
    assert.ok(
      advs.some((a) => a.kind === "competing_entrypoints" && a.detail.includes("'src/cli_v1.py'") && a.detail.includes("'src/cli_v2.py'")),
      JSON.stringify(advs),
    );
    assert.ok(
      advs.some((a) => a.kind === "competing_entrypoints" && a.detail.includes("'src/run_a.ts'") && a.detail.includes("'src/run_b.ts'")),
      JSON.stringify(advs),
    );
    assert.ok(
      advs.some((a) => a.kind === "scattered_external_import" && a.detail.includes("'httpx'") && a.detail.includes("4 files across 2 layers")),
      JSON.stringify(advs),
    );
    assert.ok(
      advs.some((a) => a.kind === "scattered_external_import" && a.detail.includes("'axios'") && a.detail.includes("4 files across 2 layers")),
      JSON.stringify(advs),
    );
    // Stdlib / core modules must NOT spam scattered_external_import
    for (const stdMod of ["json", "pathlib", "node:fs", "node:path"]) {
      assert.ok(!advs.some((a) => a.kind === "scattered_external_import" && a.detail.includes(`'${stdMod}'`)), JSON.stringify(advs));
    }

    // CLI exits 0 and prints advisories with concrete ACTION guidance on text output + includes them in --json
    const cliText = runTectumCli(["check", "--root", dir, "--no-cache"]);
    assert.equal(cliText.status, 0, cliText.stderr);
    assert.ok(cliText.stdout.includes("Advisory [competing_entrypoints]:"), cliText.stdout);
    assert.ok(cliText.stdout.includes("| ACTION: Inspect both with 'tectum flow "), cliText.stdout);
    assert.ok(cliText.stdout.includes("Advisory [scattered_external_import]:"), cliText.stdout);
    assert.ok(cliText.stdout.includes("| ACTION: Consolidate '"), cliText.stdout);

    const cliJson = runTectumCli(["check", "--root", dir, "--no-cache", "--json"]);
    assert.equal(cliJson.status, 0, cliJson.stderr);
    const parsed = JSON.parse(cliJson.stdout) as { ok: boolean; advisories?: { kind: string; detail: string }[] };
    assert.equal(parsed.ok, true);
    assert.ok((parsed.advisories?.length ?? 0) >= 4);

    // Suppression: declaring both entrypoints in entry_doors + covering httpx/axios with gateways silences those advisories
    const suppressed = evaluateContract(
      dir,
      {
        ...contract,
        entry_doors: ["src/cli_v1.py", "src/cli_v2.py", "src/run_a.ts", "src/run_b.ts"],
        gateways: [
          { name: "py-http", owners: ["src/core/**", "src/services/**"], scopes: ["L2_App"], forbidden_imports: "^httpx$" },
          { name: "ts-http", owners: ["src/core/**", "src/services/**"], scopes: ["L2_App"], forbidden_imports: "^axios$" },
        ],
      },
      { useCache: false },
    );
    assert.equal(suppressed.ok, true, JSON.stringify(suppressed.violations));
    assert.equal(suppressed.advisories, undefined, JSON.stringify(suppressed.advisories));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 3.3: transitive dead-code reachability (Python + TypeScript) catches dead chains, cycles, and dead-fn -> dead-method -> dead-helper in 1 pass with 0 FP", () => {
  const dir = makeTempDir("tectum-w3-reach-");
  try {
    writeFiles(dir, {
      // --- Python ---
      "src/__init__.py": "",
      "src/core/__init__.py": "",
      "src/services/__init__.py": "",
      "src/core/py_leaf.py": [
        "def py_cross_dead_leaf() -> int:",
        "    return 1",
        "def py_dead_method_leaf() -> int:",
        "    return 2",
        "def py_live_helper() -> int:",
        "    return 3",
        "def py_init_helper() -> int:",
        "    return 4",
        "def py_override_helper() -> int:",
        "    return 5",
        "def py_decorator_helper() -> int:",
        "    return 6",
        "def py_callback_helper() -> int:",
        "    return 7",
        "def py_lazy_helper() -> int:",
        "    return 8",
      ].join("\n"),
      "src/core/py_cyc_a.py": [
        "from src.core.py_cyc_b import py_cross_cyc_b",
        "def py_cross_cyc_a(n: int) -> int:",
        "    return 0 if n <= 0 else py_cross_cyc_b(n - 1)",
      ].join("\n"),
      "src/core/py_cyc_b.py": [
        "from src.core.py_cyc_a import py_cross_cyc_a",
        "def py_cross_cyc_b(n: int) -> int:",
        "    return 0 if n <= 0 else py_cross_cyc_a(n - 1)",
      ].join("\n"),
      "src/services/py_svc.py": [
        "from src.core.py_leaf import (",
        "    py_callback_helper, py_cross_dead_leaf, py_dead_method_leaf,",
        "    py_decorator_helper, py_init_helper, py_live_helper, py_override_helper,",
        ")",
        "",
        "def register(fn):",
        "    return fn",
        "",
        "# Same-file dead chain A -> B -> C",
        "def py_chain_a() -> int:",
        "    return py_chain_b()",
        "def py_chain_b() -> int:",
        "    return py_chain_c()",
        "def py_chain_c() -> int:",
        "    return 10",
        "",
        "# Cross-file dead chain",
        "def py_cross_dead_entry() -> int:",
        "    return py_cross_dead_leaf()",
        "",
        "# Same-file dead cycle",
        "def py_cyc_local_a(n: int) -> int:",
        "    return 0 if n <= 0 else py_cyc_local_b(n - 1)",
        "def py_cyc_local_b(n: int) -> int:",
        "    return 0 if n <= 0 else py_cyc_local_a(n - 1)",
        "",
        "# Dead fn -> dead method -> dead helper",
        "class PyDeadWorker:",
        "    def py_dead_work(self) -> int:",
        "        return py_dead_method_leaf()",
        "def py_dead_trigger() -> int:",
        "    return PyDeadWorker().py_dead_work()",
        "",
        "# Live controls: method, __init__, override, decorator, callback dict, lazy inline import",
        "class PyBase:",
        "    pass",
        "class PyLiveWorker:",
        "    def __init__(self) -> None:",
        "        self.v = py_init_helper()",
        "    def py_live_m(self) -> int:",
        "        return py_live_helper() + self.v",
        "class PySubWorker(PyBase):",
        "    def py_override_m(self) -> int:",
        "        return py_override_helper()",
        "@register",
        "def py_decorated_hook() -> int:",
        "    return py_decorator_helper()",
        "PY_TABLE = {'cb': py_callback_helper}",
        "def py_live_entry() -> int:",
        "    from src.core.py_leaf import py_lazy_helper",
        "    return PyLiveWorker().py_live_m() + py_lazy_helper()",
      ].join("\n"),
      "src/app.py": [
        "from src.services.py_svc import py_live_entry",
        "def main() -> int:",
        "    return py_live_entry()",
      ].join("\n"),

      // --- TypeScript ---
      "src/core/ts_leaf.ts": [
        "export function tsCrossDeadLeaf(): number { return 1; }",
        "export function tsDeadMethodLeaf(): number { return 2; }",
        "export function tsLiveHelper(): number { return 3; }",
        "export function tsCtorHelper(): number { return 4; }",
        "export function tsOverrideHelper(): number { return 5; }",
        "export function tsCallbackHelper(): number { return 6; }",
      ].join("\n"),
      "src/core/ts_cyc_a.ts": [
        "import { tsCrossCycB } from './ts_cyc_b.ts';",
        "export function tsCrossCycA(n: number): number { return n <= 0 ? 0 : tsCrossCycB(n - 1); }",
      ].join("\n"),
      "src/core/ts_cyc_b.ts": [
        "import { tsCrossCycA } from './ts_cyc_a.ts';",
        "export function tsCrossCycB(n: number): number { return n <= 0 ? 0 : tsCrossCycA(n - 1); }",
      ].join("\n"),
      "src/services/ts_svc.ts": [
        "import { tsCallbackHelper, tsCrossDeadLeaf, tsCtorHelper, tsDeadMethodLeaf, tsLiveHelper, tsOverrideHelper } from '../core/ts_leaf.ts';",
        "export function tsChainA(): number { return tsChainB(); }",
        "export function tsChainB(): number { return tsChainC(); }",
        "export function tsChainC(): number { return 10; }",
        "export function tsCrossDeadEntry(): number { return tsCrossDeadLeaf(); }",
        "export function tsCycLocalA(n: number): number { return n <= 0 ? 0 : tsCycLocalB(n - 1); }",
        "export function tsCycLocalB(n: number): number { return n <= 0 ? 0 : tsCycLocalA(n - 1); }",
        "export class TsDeadWorker { tsDeadWork(): number { return tsDeadMethodLeaf(); } }",
        "export function tsDeadTrigger(): number { return new TsDeadWorker().tsDeadWork(); }",
        "class TsBase {}",
        "export class TsLiveWorker {",
        "  readonly v: number;",
        "  constructor() { this.v = tsCtorHelper(); }",
        "  tsLiveM(): number { return tsLiveHelper() + this.v; }",
        "}",
        "export class TsSubWorker extends TsBase { tsOverrideM(): number { return tsOverrideHelper(); } }",
        "export const TS_TABLE = { cb: tsCallbackHelper };",
        "export function tsLiveEntry(): number { return new TsLiveWorker().tsLiveM(); }",
      ].join("\n"),
      "src/app.ts": [
        "import { tsLiveEntry } from './services/ts_svc.ts';",
        "export function main(): number { return tsLiveEntry(); }",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core"] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Services"] },
      ],
      entry_doors: ["src/app.py", "src/app.ts"],
      allowed_cycles: [
        { files: ["src/core/py_cyc_a.py", "src/core/py_cyc_b.py"] },
        { files: ["src/core/ts_cyc_a.ts", "src/core/ts_cyc_b.ts"] },
      ],
      hygiene: {
        strict_entry_doors: true,
        forbid_unused_exports_layers: ["L0_Core", "L1_Services"],
        forbid_unused_methods_layers: ["L0_Core", "L1_Services"],
      },
    };

    const res = evaluateContract(dir, contract, { useCache: true });
    const cachedRes = evaluateContract(dir, contract, { useCache: true });
    assert.deepEqual(cachedRes.violations, res.violations, "cached run must match uncached");

    const unusedExp = res.violations
      .filter((v) => v.rule === "unused_export")
      .map((v) => /public function '([^']+)'/.exec(v.detail)?.[1])
      .sort();
    assert.deepEqual(
      unusedExp,
      [
        "py_chain_a", "py_chain_b", "py_chain_c",
        "py_cross_cyc_a", "py_cross_cyc_b",
        "py_cross_dead_entry", "py_cross_dead_leaf",
        "py_cyc_local_a", "py_cyc_local_b",
        "py_dead_method_leaf", "py_dead_trigger",
        "tsChainA", "tsChainB", "tsChainC",
        "tsCrossCycA", "tsCrossCycB",
        "tsCrossDeadEntry", "tsCrossDeadLeaf",
        "tsCycLocalA", "tsCycLocalB",
        "tsDeadMethodLeaf", "tsDeadTrigger",
      ].sort(),
      JSON.stringify(res.violations, null, 2),
    );

    const unusedMethods = res.violations
      .filter((v) => v.rule === "unused_method")
      .map((v) => /public method '([^']+)'/.exec(v.detail)?.[1])
      .sort();
    assert.deepEqual(
      unusedMethods,
      ["PyDeadWorker.py_dead_work", "TsDeadWorker.tsDeadWork"],
      JSON.stringify(res.violations, null, 2),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 3.4: data_boundaries.forbid_write_only_fields_layers (Python + TypeScript) with serialization exemptions, exceptions, schema, and ratchet", () => {
  const dir = makeTempDir("tectum-w3-wof-");
  try {
    writeFiles(dir, {
      // --- Python ---
      "src/__init__.py": "",
      "src/models/__init__.py": "",
      "src/services/__init__.py": "",
      "src/models/order.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass(frozen=True)",
        "class Order:",
        "    order_id: str",
        "    tag: str",
        "    meta: str",
        "    dead_score: float",
      ].join("\n"),
      "src/models/dto.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass(frozen=True)",
        "class SerializedDto:",
        "    wire_only: int",
        "",
        "class BaseModel:",
        "    def model_dump(self) -> dict:",
        "        return {}",
        "",
        "class ApiPayload(BaseModel):",
        "    payload_only: str",
      ].join("\n"),
      "src/models/public_sdk.py": [
        "from dataclasses import dataclass",
        "@dataclass(frozen=True)",
        "class SdkEvent:",
        "    ext_only: str",
      ].join("\n"),
      "src/services/py_consumer.py": [
        "from dataclasses import asdict",
        "from src.models.order import Order",
        "from src.models.dto import ApiPayload, SerializedDto",
        "",
        "def make_order() -> str:",
        "    o = Order(order_id='1', tag='a', meta='m', dead_score=9.5)",
        "    raw = {'tag': o.order_id}",
        "    return raw['tag'] + str(getattr(o, 'meta'))",
        "",
        "def dump_dto(d: SerializedDto, p: ApiPayload) -> tuple[dict, dict]:",
        "    return asdict(d), p.model_dump()",
      ].join("\n"),
      "tests/test_order.py": [
        "from src.models.order import Order",
        "def test_dead_score():",
        "    o = Order(order_id='1', tag='a', meta='m', dead_score=9.5)",
        "    assert o.dead_score == 9.5",
      ].join("\n"),

      // --- TypeScript ---
      "src/models/order.ts": [
        "export interface OrderRec {",
        "  readonly orderId: string;",
        "  readonly label: string;",
        "  readonly alias: string;",
        "  readonly deadNotes: string;",
        "}",
      ].join("\n"),
      "src/models/dto.ts": [
        "export interface ApiDto {",
        "  readonly wireOnly: string;",
        "}",
      ].join("\n"),
      "src/models/public_sdk.ts": [
        "export interface SdkEventTs {",
        "  readonly extOnlyTs: string;",
        "}",
      ].join("\n"),
      "src/services/ts_consumer.ts": [
        "import type { ApiDto } from '../models/dto.ts';",
        "import type { OrderRec } from '../models/order.ts';",
        "export function readOrder(rec: OrderRec): string {",
        "  const { label } = rec;",
        "  return rec.orderId + label + String(rec?.['alias']);",
        "}",
        "export function sendDto(dto: ApiDto): string {",
        "  return JSON.stringify(dto);",
        "}",
      ].join("\n"),
      "tests/order.test.ts": [
        "import type { OrderRec } from '../src/models/order.ts';",
        "export function check(r: OrderRec): string { return r.deadNotes; }",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      test_roots: ["tests"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L_Tests", rank: 2, globs: ["tests/**"], allow: ["L0_Models", "L1_Services"] },
        { id: "L0_Models", rank: 0, globs: ["src/models/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Models"] },
      ],
      public_api_boundary: {
        module_root: "src/models",
        allowed_public_globs: ["src/models/public_sdk.*"],
      },
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models"],
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    const wof = res.violations.filter((v) => v.rule === "write_only_field");
    assert.equal(wof.length, 2, JSON.stringify(wof, null, 2));
    assert.ok(wof.some((v) => v.detail.includes("src/models/order.py:") && v.detail.includes("'Order.dead_score'") && v.detail.includes("tests/test_order.py")), JSON.stringify(wof));
    assert.ok(wof.some((v) => v.detail.includes("src/models/order.ts:") && v.detail.includes("'OrderRec.deadNotes'") && v.detail.includes("tests/order.test.ts")), JSON.stringify(wof));

    // Exceptions suppress + stale_exception fires when unused
    const withExc = evaluateContract(
      dir,
      {
        ...contract,
        exceptions: {
          write_only_fields: [
            { file: "src/models/order.py", symbol: "Order.dead_score" },
            { file: "src/models/order.ts", symbol: "OrderRec.deadNotes" },
            { file: "src/models/order.py", symbol: "Order.order_id" }, // stale!
          ],
        },
      },
      { useCache: false },
    );
    assert.equal(withExc.violations.filter((v) => v.rule === "write_only_field").length, 0, JSON.stringify(withExc.violations));
    assert.ok(
      withExc.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("exceptions.write_only_fields[2]")),
      JSON.stringify(withExc.violations),
    );

    // Schema fail-closed validation
    const badLayer = evaluateContract(
      dir,
      { ...contract, data_boundaries: { forbid_write_only_fields_layers: ["L_Unknown"] } },
      { useCache: false },
    );
    assert.ok(badLayer.violations.some((v) => v.rule === "data_boundaries" && v.detail.includes("forbid_write_only_fields_layers")));

    const badExc = evaluateContract(
      dir,
      { ...contract, exceptions: { write_only_fields: [{ file: "src/models/order.py" }] } },
      { useCache: false },
    );
    assert.ok(badExc.violations.some((v) => v.rule === "contract_schema" && v.detail.includes("exceptions.write_only_fields")));

    // Anti-weakening ratchet: non-shrinking layer list, partition-aware, exception shrinking, public_api_boundary lock
    const oldC: JsonObject = {
      schema_version: 2,
      layers: [
        { id: "L0_Models", rank: 0, globs: ["src/models/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Models"] },
      ],
      data_boundaries: { forbid_write_only_fields_layers: ["L0_Models"] },
      exceptions: { write_only_fields: [{ file: "src/models/order.py", symbol: "Order.dead_score" }] },
    };
    const mutate = (fn: (c: JsonObject) => void): string[] => {
      const next = structuredClone(oldC);
      fn(next);
      return checkContractRatchet(JSON.stringify(oldC), JSON.stringify(next));
    };

    assert.ok(mutate((c) => { (c.data_boundaries as JsonObject).forbid_write_only_fields_layers = []; }).some((e) => e.includes("forbid_write_only_fields_layers")));
    assert.ok(mutate((c) => { ((c.exceptions as JsonObject).write_only_fields as JsonObject[]).push({ file: "src/models/order.ts", symbol: "OrderRec.deadNotes" }); }).some((e) => e.includes("write_only_fields")));
    assert.ok(mutate((c) => { c.public_api_boundary = { module_root: "src/models", allowed_public_globs: ["src/models/**"] }; }).length > 0);
    // Tightening allowed: expanding layers + shrinking exceptions
    assert.deepEqual(
      mutate((c) => {
        (c.data_boundaries as JsonObject).forbid_write_only_fields_layers = ["L0_Models", "L1_Services"];
        (c.exceptions as JsonObject).write_only_fields = [];
      }),
      [],
    );
    // Partition-aware expansion
    assert.deepEqual(
      mutate((c) => {
        c.layers = [
          { id: "L0_Models_A", rank: 0, globs: ["src/models/a/**"], allow: [] },
          { id: "L0_Models_B", rank: 0, globs: ["src/models/**"], allow: ["L0_Models_A"] },
          { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Models_A", "L0_Models_B"] },
        ];
        (c.data_boundaries as JsonObject).forbid_write_only_fields_layers = ["L0_Models_A", "L0_Models_B"];
      }),
      [],
    );
    assert.ok(
      mutate((c) => {
        c.layers = [
          { id: "L0_Models_A", rank: 0, globs: ["src/models/a/**"], allow: [] },
          { id: "L0_Models_B", rank: 0, globs: ["src/models/**"], allow: ["L0_Models_A"] },
          { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Models_A", "L0_Models_B"] },
        ];
        (c.data_boundaries as JsonObject).forbid_write_only_fields_layers = ["L0_Models_A"];
      }).some((e) => e.includes("forbid_write_only_fields_layers")),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 3.5: tectum init --strict auto-discovers entrypoints from pyproject.toml, package.json, and root scripts, and prints advisories", () => {
  const pyDir = makeTempDir("tectum-w3-init-py-");
  const tsDir = makeTempDir("tectum-w3-init-ts-");
  const rootPyDir = makeTempDir("tectum-w3-init-rootpy-");
  try {
    // 1. Python pyproject.toml [project.scripts] + competing script + scattered httpx
    writeFiles(pyDir, {
      "pyproject.toml": '[project]\nname = "demo"\n[project.scripts]\nmytool = "src.cli:main"\n',
      "src/__init__.py": "",
      "src/core/__init__.py": "",
      "src/services/__init__.py": "",
      "src/core/a.py": "import httpx\ndef a() -> int:\n    return 1 if httpx else 0\n",
      "src/core/b.py": "import httpx\ndef b() -> int:\n    return 2 if httpx else 0\n",
      "src/services/s1.py": "import httpx\nfrom src.core.a import a\ndef s1() -> int:\n    return a() if httpx else 0\n",
      "src/services/s2.py": "import httpx\nfrom src.core.b import b\ndef s2() -> int:\n    return b() if httpx else 0\n",
      "src/cli.py": "from src.services.s1 import s1\nfrom src.services.s2 import s2\ndef main() -> int:\n    return s1() + s2()\nif __name__ == '__main__':\n    main()\n",
      "src/legacy_cli.py": "from src.services.s1 import s1\nfrom src.services.s2 import s2\ndef main() -> int:\n    return s1() + s2()\nif __name__ == '__main__':\n    main()\n",
    });
    const cliInit = runTectumCli(["init", "--strict", "--root", pyDir]);
    assert.equal(cliInit.status, 0, cliInit.stderr);
    assert.ok(cliInit.stdout.includes("Detected entrypoint candidate(s): src/cli.py"), cliInit.stdout);
    assert.ok(cliInit.stdout.includes("Advisory [competing_entrypoints]:"), cliInit.stdout);
    assert.ok(cliInit.stdout.includes("Advisory [scattered_external_import]:"), cliInit.stdout);
    const agentsMd = fs.readFileSync(path.join(pyDir, "AGENTS.md"), "utf-8");
    assert.ok(agentsMd.includes("Act on Advisories"), agentsMd);
    assert.ok(agentsMd.includes("competing_entrypoints") && agentsMd.includes("scattered_external_import"), agentsMd);
    assert.ok(agentsMd.includes("contract.entry_doors") && agentsMd.includes("contract.gateways"), agentsMd);
    const pyContract = loadContract(pyDir);
    assert.deepEqual(pyContract.entry_doors, ["src/cli.py"]);
    // Evaluating the generated contract must NOT emit capability_missing on src/cli.py
    const pyEval = evaluateContract(pyDir, pyContract, { useCache: false });
    assert.ok(!pyEval.violations.some((v) => v.rule === "capability_missing"), JSON.stringify(pyEval.violations));

    // 2. TypeScript package.json bin mapping dist/src/cli.js -> src/cli.ts
    writeFiles(tsDir, {
      "package.json": JSON.stringify({ name: "demo-ts", bin: { demo: "./dist/src/cli.js" } }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext" } }),
      "src/cli.ts": "export function run(): number { return 0; }\n",
    });
    const tsInit = initProject(tsDir, { strict: true });
    assert.deepEqual(tsInit.entryDoors, ["src/cli.ts"]);
    assert.deepEqual(loadContract(tsDir).entry_doors, ["src/cli.ts"]);

    // 3. Root Python script with if __name__ == "__main__":
    writeFiles(rootPyDir, {
      "run_job.py": 'def go() -> int:\n    return 1\nif __name__ == "__main__":\n    go()\n',
      "helper.py": "def aux() -> int:\n    return 2\n",
    });
    const rootInit = initProject(rootPyDir, { lang: "python", strict: true });
    assert.deepEqual(rootInit.entryDoors, ["run_job.py"]);
    assert.deepEqual(loadContract(rootPyDir).entry_doors, ["run_job.py"]);
  } finally {
    fs.rmSync(pyDir, { recursive: true, force: true });
    fs.rmSync(tsDir, { recursive: true, force: true });
    fs.rmSync(rootPyDir, { recursive: true, force: true });
  }
});

test("Wave 3 Audit (H-1, H-2, M-1, Nested Model Serialization): param destructuring, 0-param serializer non-bypass, aliases/local-types/factories, and Outer -> list[Inner] propagation", () => {
  const dir = makeTempDir("tectum-w3-audit-fields-");
  try {
    writeFiles(dir, {
      // --- Python ---
      "src/__init__.py": "",
      "src/models/__init__.py": "",
      "src/services/__init__.py": "",
      "src/models/py_models.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass(frozen=True)",
        "class PyLeakModel:",
        "    used_x: int",
        "    never_read: str",
        "",
        "@dataclass(frozen=True)",
        "class AliasedDcDto:",
        "    dc_wire: int",
        "",
        "@dataclass(frozen=True)",
        "class PyImportAliasDto:",
        "    imp_wire: str",
        "",
        "@dataclass(frozen=True)",
        "class PyLocalVarDto:",
        "    local_wire: int",
        "",
        "@dataclass(frozen=True)",
        "class PyFactoryDto:",
        "    factory_wire: str",
        "",
        "@dataclass(frozen=True)",
        "class InnerItem:",
        "    detail_val: float",
        "",
        "@dataclass(frozen=True)",
        "class UnrelatedItem:",
        "    dead_val: float",
        "",
        "@dataclass(frozen=True)",
        "class OuterReport:",
        "    items: tuple[InnerItem, ...]",
        "    def to_dict(self) -> dict:",
        "        return {'items': self.items}",
      ].join("\n"),
      "src/services/py_factory.py": [
        "from src.models.py_models import PyFactoryDto",
        "def make_py_factory_dto() -> PyFactoryDto:",
        "    return PyFactoryDto(factory_wire='ok')",
      ].join("\n"),
      "src/services/py_svc.py": [
        "import dataclasses as dc",
        "from dataclasses import asdict",
        "from src.models.py_models import AliasedDcDto, PyImportAliasDto as ImpDto, PyLeakModel, PyLocalVarDto",
        "from src.services.py_factory import make_py_factory_dto",
        "",
        "# H-2: unrelated 0-param serializer MUST NOT exempt PyLeakModel!",
        "def debug_unrelated() -> dict:",
        "    return vars()",
        "",
        "def use_leak(m: PyLeakModel) -> int:",
        "    return m.used_x",
        "",
        "def ser_aliased_dc(d: AliasedDcDto) -> dict:",
        "    return dc.asdict(d)",
        "",
        "def ser_import_alias(d: ImpDto) -> dict:",
        "    return asdict(d)",
        "",
        "def ser_local_var(raw: object) -> dict:",
        "    dto: PyLocalVarDto = raw  # type: ignore[assignment]",
        "    return asdict(dto)",
        "",
        "def ser_factory() -> dict:",
        "    return asdict(make_py_factory_dto())",
      ].join("\n"),

      // --- TypeScript ---
      "src/models/ts_models.ts": [
        "export interface InnerParam { readonly gamma: number; }",
        "export interface ParamModel {",
        "  readonly alpha: string;",
        "  readonly beta: number;",
        "  readonly nested: InnerParam;",
        "  readonly unusedDelta: boolean;",
        "}",
        "export interface TsLeakModel { readonly okField: number; readonly neverReadTs: string; }",
        "export interface AliasedDto { readonly aliasedWire: string; }",
        "export interface LocalVarDto { readonly localWireTs: number; }",
        "export interface FactoryDto { readonly factoryWireTs: string; }",
        "export interface InnerRow { readonly rowMetric: number; }",
        "export interface InnerRowExtra { readonly deadMetric: number; }",
        "export interface OuterResponse { readonly rows: InnerRow[]; }",
      ].join("\n"),
      "src/services/ts_factory.ts": [
        "import type { FactoryDto } from '../models/ts_models.ts';",
        "export function makeFactoryDto(): FactoryDto { return { factoryWireTs: 'v' }; }",
      ].join("\n"),
      "src/services/ts_svc.ts": [
        "import type { AliasedDto as ADto, LocalVarDto, OuterResponse, ParamModel, TsLeakModel } from '../models/ts_models.ts';",
        "import { makeFactoryDto } from './ts_factory.ts';",
        "",
        "// H-1: parameter destructuring reads alpha, beta, nested, gamma; unusedDelta stays dead",
        "export function consumeParam({ alpha, beta: renamed, nested: { gamma } }: ParamModel): string {",
        "  return alpha + '-' + String(renamed) + '-' + String(gamma);",
        "}",
        "// H-2: unrelated 0-param serializer MUST NOT exempt TsLeakModel",
        "export function debugEnv(): string { return JSON.stringify({ ok: 1 }); }",
        "export function readLeak(m: TsLeakModel): number { return m.okField; }",
        "// M-1: import alias, local var annotation, factory return, nested Outer -> InnerRow[]",
        "export function serAlias(d: ADto): string { return JSON.stringify(d); }",
        "export function serLocal(raw: unknown): string { const dto: LocalVarDto = raw as LocalVarDto; return JSON.stringify(dto); }",
        "export function serFactory(): [string, unknown][] { return Object.entries(makeFactoryDto()); }",
        "export function serOuter(resp: OuterResponse): string { return JSON.stringify(resp); }",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L0_Models", rank: 0, globs: ["src/models/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Models"] },
      ],
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models"],
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    const wofFields = res.violations
      .filter((v) => v.rule === "write_only_field")
      .map((v) => /data model field '([^']+)'/.exec(v.detail)?.[1])
      .sort();

    assert.deepEqual(
      wofFields,
      [
        "InnerRowExtra.deadMetric",
        "ParamModel.unusedDelta",
        "PyLeakModel.never_read",
        "TsLeakModel.neverReadTs",
        "UnrelatedItem.dead_val",
      ],
      JSON.stringify(res.violations, null, 2),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 3 Audit (H-3, H-4, H-6, H-7, M-2): CJS/ESM default namespace, TS obj-literal getter in class prop, star import __all__/dead-main, dead->main bypass, and orphan <module>", () => {
  const dir = makeTempDir("tectum-w3-audit-reach-");
  try {
    writeFiles(dir, {
      // --- Python ---
      "src/__init__.py": "",
      "src/core/__init__.py": "",
      "src/services/__init__.py": "",
      "src/core/star_mod.py": [
        '__all__ = ["exported_star", "main"]',
        "def exported_star() -> int:",
        "    return 1",
        "def main() -> int:",
        "    return 2",
      ].join("\n"),
      "src/core/dead_targets.py": [
        "def dead_leaf() -> int:",
        "    return 10",
        "def orphan_only_helper() -> int:",
        "    return 20",
        "def flag_target(x: int, enable_v2: bool = False) -> int:",
        "    return x + (1 if enable_v2 else 0)",
        "def live_sub_helper() -> int:",
        "    return 30",
      ].join("\n"),
      "src/services/legacy_cli.py": [
        "from src.core.dead_targets import dead_leaf, flag_target",
        "def main() -> int:",
        "    return dead_leaf() + flag_target(1, enable_v2=True)",
      ].join("\n"),
      "src/services/dead_wrapper.py": [
        "from src.services.legacy_cli import main as legacy_main",
        "def dead_wrapper() -> int:",
        "    return legacy_main()",
      ].join("\n"),
      "src/services/orphan_top.py": [
        "from src.core.dead_targets import orphan_only_helper",
        "ORPHAN_VAL = orphan_only_helper()",
      ].join("\n"),
      "src/services/live_sub.py": [
        "from src.core.dead_targets import flag_target, live_sub_helper",
        "def main() -> int:",
        "    return live_sub_helper() + flag_target(2)",
      ].join("\n"),
      "src/cli.py": [
        "from src.core.star_mod import *",
        "from src.services.live_sub import main as run_live_sub",
        "def main() -> int:",
        "    return exported_star() + run_live_sub()",
      ].join("\n"),

      // --- TypeScript + CJS ---
      "src/core/ts_helpers.ts": [
        "export function propHelper(): number { return 1; }",
        "export function deadPropHelper(): number { return 2; }",
      ].join("\n"),
      "src/services/cjs_mod.cjs": [
        "function cjsUsed() { return 11; }",
        "function cjsDead() { return 22; }",
        "module.exports = { cjsUsed, cjsDead };",
      ].join("\n"),
      "src/services/esm_def.ts": [
        "export function esmUsed(): number { return 33; }",
        "export default { esmUsed };",
      ].join("\n"),
      "src/services/prop_svc.ts": [
        "import { deadPropHelper, propHelper } from '../core/ts_helpers.ts';",
        "export class LivePropSvc {",
        "  readonly nested = { get nestedProp(): number { return propHelper(); } };",
        "}",
        "export class DeadPropSvc {",
        "  readonly nested = { get deadNestedProp(): number { return deadPropHelper(); } };",
        "}",
      ].join("\n"),
      "src/app.ts": [
        "const cjsMod = require('./services/cjs_mod.cjs');",
        "import esmNs from './services/esm_def.ts';",
        "import { LivePropSvc } from './services/prop_svc.ts';",
        "export function main(): number {",
        "  return cjsMod.cjsUsed() + esmNs.esmUsed() + new LivePropSvc().nested.nestedProp;",
        "}",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts", ".cjs"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core"] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Services"] },
      ],
      entry_doors: ["src/cli.py", "src/app.ts"],
      hygiene: {
        strict_entry_doors: true,
        forbid_unused_exports_layers: ["L0_Core", "L1_Services"],
        forbid_unused_methods_layers: ["L0_Core", "L1_Services"],
        forbid_dead_default_flags_layers: ["L0_Core"],
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    const ue = res.violations
      .filter((v) => v.rule === "unused_export")
      .map((v) => `${v.detail.split(":")[0]}:${/public function '([^']+)'/.exec(v.detail)?.[1]}`)
      .sort();

    // H-6: star_mod.py:main MUST fail while exported_star stays live
    // H-7: dead_wrapper -> legacy_cli.main -> dead_leaf MUST ALL fail while live_sub.main -> live_sub_helper stay live
    // M-2: orphan_top.py:<module> MUST NOT keep orphan_only_helper live
    // H-3: cjsUsed & esmUsed stay live while cjsDead fails
    // H-4: propHelper stays live while deadPropHelper fails
    assert.deepEqual(
      ue,
      [
        "src/core/dead_targets.py:dead_leaf",
        "src/core/dead_targets.py:orphan_only_helper",
        "src/core/star_mod.py:main",
        "src/core/ts_helpers.ts:deadPropHelper",
        "src/services/cjs_mod.cjs:cjsDead",
        "src/services/dead_wrapper.py:dead_wrapper",
        "src/services/legacy_cli.py:main",
      ].sort(),
      JSON.stringify(res.violations, null, 2),
    );

    // H-7: flag_target enable_v2=True was ONLY enabled in dead legacy_cli.main -> MUST fail dead_default_flag!
    const ddf = res.violations.filter((v) => v.rule === "dead_default_flag");
    assert.ok(ddf.some((v) => v.detail.includes("flag_target") && v.detail.includes("enable_v2")), JSON.stringify(ddf));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 3 Audit (H-5, M-3, M-4): strict init filters dist/extensionless/external-symlink bins, entry_doors ratchet under write_only_fields, and workspace/tsconfig alias advisory 0-FP", () => {
  const dir = makeTempDir("tectum-w3-audit-init-");
  const extDir = makeTempDir("tectum-w3-audit-ext-");
  const advDir = makeTempDir("tectum-w3-audit-adv-");
  try {
    // --- H-5: init --strict excludes dist/, extensionless bin, and external symlinks ---
    fs.writeFileSync(path.join(extDir, "outside.ts"), "export function out(): number { return 1; }\n", "utf-8");
    writeFiles(dir, {
      "package.json": JSON.stringify({
        name: "demo-h5",
        bin: {
          ok: "./dist/cli.js",
          raw: "./bin/rawtool",
          compiledOnly: "./dist/only_compiled.js",
          escaped: "./src/escaped_cli.ts",
        },
      }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext" } }),
      "src/cli.ts": "export function run(): number { return 0; }\n",
      "dist/cli.js": "export function run() { return 0; }\n",
      "dist/only_compiled.js": "export function old() { return 0; }\n",
      "bin/rawtool": "#!/usr/bin/env node\nconsole.log('hi');\n",
    });
    fs.symlinkSync(path.join(extDir, "outside.ts"), path.join(dir, "src/escaped_cli.ts"));

    const initRes = initProject(dir, { lang: "typescript", strict: true });
    assert.deepEqual(initRes.entryDoors, ["src/cli.ts"]);
    assert.deepEqual(loadContract(dir).entry_doors, ["src/cli.ts"]);

    // --- M-3: entry_doors non-growing ratchet when ONLY forbid_write_only_fields_layers is active ---
    const oldWofC: JsonObject = {
      schema_version: 2,
      layers: [{ id: "L0_Models", rank: 0, globs: ["src/models/**"], allow: [] }],
      entry_doors: ["src/cli.ts"],
      data_boundaries: { forbid_write_only_fields_layers: ["L0_Models"] },
    };
    const nextWofC = structuredClone(oldWofC);
    (nextWofC.entry_doors as string[]).push("src/models/rogue.ts");
    const m3Errs = checkContractRatchet(JSON.stringify(oldWofC), JSON.stringify(nextWofC));
    assert.ok(m3Errs.some((e) => e.includes("'entry_doors'")), JSON.stringify(m3Errs));

    // --- M-4: scattered_external_import ignores TS workspace packages & tsconfig path aliases ---
    writeFiles(advDir, {
      "package.json": JSON.stringify({ name: "root-ws", workspaces: ["packages/*"] }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          baseUrl: ".",
          paths: { "$core/*": ["src/core/*"] },
        },
      }),
      "packages/shared/package.json": JSON.stringify({ name: "@myorg/shared", main: "index.ts" }),
      "packages/shared/index.ts": "export function sharedFn(): number { return 1; }\n",
      "src/core/util.ts": "export function coreUtil(): number { return 2; }\n",
      "src/core/a.ts": "import { sharedFn } from '@myorg/shared';\nimport axios from 'axios';\nexport function a(): number { return sharedFn() + (axios ? 1 : 0); }\n",
      "src/core/b.ts": "import { sharedFn } from '@myorg/shared';\nimport axios from 'axios';\nexport function b(): number { return sharedFn() + (axios ? 2 : 0); }\n",
      "src/services/s1.ts": "import { sharedFn } from '@myorg/shared';\nimport { coreUtil } from '$core/util';\nimport axios from 'axios';\nexport function s1(): number { return sharedFn() + coreUtil() + (axios ? 1 : 0); }\n",
      "src/services/s2.ts": "import { sharedFn } from '@myorg/shared';\nimport { coreUtil } from '$core/util';\nimport axios from 'axios';\nexport function s2(): number { return sharedFn() + coreUtil() + (axios ? 2 : 0); }\n",
      "src/app/p1.ts": "import { coreUtil } from '$core/util';\nexport function p1(): number { return coreUtil(); }\n",
      "src/app/p2.ts": "import { coreUtil } from '$core/util';\nexport function p2(): number { return coreUtil(); }\n",
    });

    const advContract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["packages", "src"],
      scan_extensions: [".ts"],
      layers: [
        { id: "L0_Shared", rank: 0, globs: ["packages/**"], allow: [] },
        { id: "L1_Core", rank: 1, globs: ["src/core/**"], allow: ["L0_Shared"] },
        { id: "L2_Services", rank: 2, globs: ["src/services/**"], allow: ["L0_Shared", "L1_Core"] },
        { id: "L3_App", rank: 3, globs: ["src/app/**"], allow: ["L0_Shared", "L1_Core", "L2_Services"] },
      ],
    };
    const advRes = evaluateContract(advDir, advContract, { useCache: false });
    const scattered = (advRes.advisories ?? []).filter((a) => a.kind === "scattered_external_import");
    assert.ok(scattered.some((a) => a.detail.includes("'axios'")), JSON.stringify(scattered));
    assert.ok(!scattered.some((a) => a.detail.includes("@myorg/shared")), `workspace pkg must not FP: ${JSON.stringify(scattered)}`);
    assert.ok(!scattered.some((a) => a.detail.includes("$core")), `tsconfig path alias must not FP: ${JSON.stringify(scattered)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(extDir, { recursive: true, force: true });
    fs.rmSync(advDir, { recursive: true, force: true });
  }
});

test("Wave 3 Re-Audit (F-1, F-2, L-1, L-2): loose-mode reachability from main(), standalone strict_entry_doors + write_only_fields, dotted NsDto type & inline dataclasses alias", () => {
  const f1Dir = makeTempDir("tectum-w3-f1-");
  const f2Dir = makeTempDir("tectum-w3-f2-");
  try {
    // --- F-1: strict_entry_doors: false, empty entry_doors, ALL layers checked ---
    writeFiles(f1Dir, {
      "src/__init__.py": "",
      "src/core/__init__.py": "",
      "src/core/py_lib.py": [
        "def register(fn):",
        "    return fn",
        "def py_dec_helper() -> int:",
        "    return 1",
        "def py_table_cb() -> int:",
        "    return 2",
        "def py_override_helper() -> int:",
        "    return 3",
        "def py_truly_dead() -> int:",
        "    return 99",
        "class PyBase:",
        "    pass",
        "class PySub(PyBase):",
        "    def run_sub(self) -> int:",
        "        return py_override_helper()",
        "@register",
        "def py_hook() -> int:",
        "    return py_dec_helper()",
        "HANDLERS = {'cb': py_table_cb}",
        "def py_used() -> int:",
        "    return 10",
      ].join("\n"),
      "src/py_main.py": [
        "from src.core.py_lib import py_used",
        "def main() -> int:",
        "    return py_used()",
        'if __name__ == "__main__":',
        "    main()",
      ].join("\n"),
      "src/core/ts_lib.ts": [
        "export function tsGetterHelper(): number { return 1; }",
        "export function tsTableCb(): number { return 2; }",
        "export function tsOverrideHelper(): number { return 3; }",
        "export function tsTrulyDead(): number { return 99; }",
        "class TsBase {}",
        "export class TsSub extends TsBase { runSub(): number { return tsOverrideHelper(); } }",
        "export class TsAcc { get val(): number { return tsGetterHelper(); } }",
        "export const TS_HANDLERS = { cb: tsTableCb };",
        "export function tsUsed(): number { return 10; }",
      ].join("\n"),
      "src/ts_main.ts": [
        "import { tsUsed } from './core/ts_lib.ts';",
        "export function main(): number { return tsUsed(); }",
      ].join("\n"),
    });

    const f1Contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/**"], allow: ["L0_Core"] },
      ],
      hygiene: {
        forbid_unused_exports_layers: ["L0_Core", "L1_App"],
        forbid_unused_methods_layers: ["L0_Core", "L1_App"],
      },
    };
    const f1Res = evaluateContract(f1Dir, f1Contract, { useCache: false });
    const f1Unused = f1Res.violations
      .filter((v) => v.rule === "unused_export")
      .map((v) => /public function '([^']+)'/.exec(v.detail)?.[1])
      .sort();
    assert.deepEqual(f1Unused, ["py_truly_dead", "tsTrulyDead"], JSON.stringify(f1Res.violations, null, 2));

    // --- F-2 + L-1 + L-2: standalone strict_entry_doors + forbid_write_only_fields_layers, dotted m_mod.NsDto, inline asdict alias ---
    writeFiles(f2Dir, {
      "src/__init__.py": "",
      "src/models/__init__.py": "",
      "src/models/m.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass(frozen=True)",
        "class Order:",
        "    order_id: str",
        "    dead_score: float",
        "",
        "@dataclass(frozen=True)",
        "class NsDto:",
        "    ns_wire: str",
        "",
        "# Dead main() inside L0_Models reading Order.dead_score MUST NOT suppress write_only_field under strict_entry_doors!",
        "def main() -> float:",
        "    o = Order(order_id='1', dead_score=9.5)",
        "    return o.dead_score",
      ].join("\n"),
      "src/cli.py": [
        "from src.models import m as m_mod",
        "from src.models.m import Order",
        "",
        "def dump_ns(x: m_mod.NsDto) -> dict:",
        "    from dataclasses import asdict as local_asdict",
        "    return local_asdict(x)",
        "",
        "def main() -> str:",
        "    o = Order(order_id='1', dead_score=0.0)",
        "    return o.order_id + str(dump_ns(m_mod.NsDto(ns_wire='ok')))",
      ].join("\n"),
    });

    const f2Contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Models", rank: 0, globs: ["src/models/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/**"], allow: ["L0_Models"] },
      ],
      entry_doors: ["src/cli.py"],
      hygiene: {
        strict_entry_doors: true,
      },
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models"],
      },
    };
    const f2Res = evaluateContract(f2Dir, f2Contract, { useCache: false });
    const f2Wof = f2Res.violations
      .filter((v) => v.rule === "write_only_field")
      .map((v) => /data model field '([^']+)'/.exec(v.detail)?.[1])
      .sort();
    assert.deepEqual(f2Wof, ["Order.dead_score"], JSON.stringify(f2Res.violations, null, 2));
  } finally {
    fs.rmSync(f1Dir, { recursive: true, force: true });
    fs.rmSync(f2Dir, { recursive: true, force: true });
  }
});
