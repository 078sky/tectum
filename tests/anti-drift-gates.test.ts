import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadContract } from "../src/core/contract.ts";
import type { JsonObject } from "../src/core/ir.ts";
import { buildBaselinePayload, checkContractRatchet, UNBASELINABLE_RULES, violationFingerprint } from "../src/core/ratchet.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { initProject } from "../src/templates/scaffold.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root: string, files: Readonly<Record<string, string>>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf-8");
  }
}

test("strict_entry_doors (Python): blocks library __main__/main() escape hatches across orphan_module, unused_export, unused_method, and dead_default_flag", () => {
  const dir = makeTempDir("tectum-strict-doors-py-");
  try {
    writeFiles(dir, {
      "src/__init__.py": "",
      "src/core/__init__.py": "",
      "src/services/__init__.py": "",
      "src/core/flags.py": [
        "def run_flag_dead(x: int, enable_v2: bool = False) -> int:",
        "    return x + (10 if enable_v2 else 1)",
        "",
        "def run_flag_ok(x: int, enable_v2: bool = False) -> int:",
        "    return x + (10 if enable_v2 else 1)",
      ].join("\n"),
      "src/services/rogue_tool.py": [
        "def rogue_helper() -> int:",
        "    return 7",
        "",
        "def main() -> int:",
        "    return rogue_helper()",
        "",
        'if __name__ == "__main__":',
        "    main()",
      ].join("\n"),
      "src/services/live_svc.py": [
        "from src.core.flags import run_flag_dead",
        "",
        "def live_internal() -> int:",
        "    return 3",
        "",
        "def dead_helper() -> int:",
        "    return 9",
        "",
        "def used_api(x: int) -> int:",
        "    return live_internal() + run_flag_dead(x)",
        "",
        "class Worker:",
        "    def live_m(self) -> int:",
        "        return 1",
        "    def main_only_m(self) -> int:",
        "        return 2",
        "",
        "def main() -> int:",
        "    w = Worker()",
        "    return dead_helper() + run_flag_dead(1, enable_v2=True) + w.main_only_m()",
      ].join("\n"),
      "src/cli.py": [
        "# @capability: app.cli",
        "from src.core.flags import run_flag_ok",
        "from src.services.live_svc import Worker, used_api",
        "",
        "def main() -> int:",
        "    return used_api(5) + run_flag_ok(5, enable_v2=True) + Worker().live_m()",
        "",
        'if __name__ == "__main__":',
        "    main()",
      ].join("\n"),
    });

    const baseContract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core"] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Services"] },
      ],
      capabilities: {
        "app.cli": { owner_layer: "L2_App", single_owner: true },
      },
      entry_doors: ["src/cli.py"],
      hygiene: {
        forbid_orphan_modules_layers: ["L0_Core", "L1_Services", "L2_App"],
        forbid_unused_exports_layers: ["L0_Core", "L1_Services"],
        forbid_unused_methods_layers: ["L0_Core", "L1_Services"],
        forbid_dead_default_flags_layers: ["L0_Core", "L1_Services"],
      },
    };

    // Baseline (strict_entry_doors = false): rogue_tool.py and local main() escape hatch slip through
    const looseRes = evaluateContract(dir, baseContract, { useCache: false });
    assert.equal(looseRes.ok, true, `expected loose mode to allow legacy auto-door/main() behavior, got ${JSON.stringify(looseRes.violations)}`);

    // Strict mode (strict_entry_doors = true): ALL escape hatches fail closed (and cached run matches!)
    const strictContract: JsonObject = {
      ...baseContract,
      hygiene: { ...(baseContract.hygiene as JsonObject), strict_entry_doors: true },
    };
    const strictRes = evaluateContract(dir, strictContract, { useCache: true });
    assert.equal(strictRes.ok, false);
    const strictCached = evaluateContract(dir, strictContract, { useCache: true });
    assert.deepEqual(strictCached.violations, strictRes.violations);

    const orphans = strictRes.violations.filter((v) => v.rule === "orphan_module").map((v) => v.detail);
    assert.equal(orphans.length, 1, JSON.stringify(orphans));
    assert.ok(orphans[0]!.includes("src/services/rogue_tool.py"), orphans[0]);

    const unusedExp = strictRes.violations.filter((v) => v.rule === "unused_export").map((v) => v.detail);
    for (const expected of [
      "src/services/rogue_tool.py:1",
      "src/services/rogue_tool.py:4",
      "src/services/live_svc.py:6",
      "src/services/live_svc.py:18",
    ]) {
      assert.ok(unusedExp.some((d) => d.includes(expected)), `missing unused_export '${expected}' in ${JSON.stringify(unusedExp)}`);
    }
    assert.ok(!unusedExp.some((d) => d.includes("live_internal") || d.includes("used_api")), JSON.stringify(unusedExp));

    const unusedMethods = strictRes.violations.filter((v) => v.rule === "unused_method").map((v) => v.detail);
    assert.equal(unusedMethods.length, 1, JSON.stringify(unusedMethods));
    assert.ok(unusedMethods[0]!.includes("Worker.main_only_m"), unusedMethods[0]);

    const ddf = strictRes.violations.filter((v) => v.rule === "dead_default_flag").map((v) => v.detail);
    assert.equal(ddf.length, 1, JSON.stringify(ddf));
    assert.ok(ddf[0]!.includes("run_flag_dead") && ddf[0]!.includes("enable_v2=False"), ddf[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("strict_entry_doors (TypeScript): blocks library main() and auto-detected door escape hatches while honoring declared entry_doors", () => {
  const dir = makeTempDir("tectum-strict-doors-ts-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" } }),
      "src/core/flags.ts": [
        "export function runFlagDead(x: number, enableV2 = false): number { return enableV2 ? x + 10 : x; }",
        "export function runFlagOk(x: number, enableV2 = false): number { return enableV2 ? x + 10 : x; }",
      ].join("\n"),
      "src/services/cli.ts": [
        "export function rogueHelper(): number { return 7; }",
        "export function main(): number { return rogueHelper(); }",
      ].join("\n"),
      "src/services/liveSvc.ts": [
        "import { runFlagDead } from '../core/flags.js';",
        "export function liveInternal(): number { return 3; }",
        "export function deadHelper(): number { return 9; }",
        "export function usedApi(x: number): number { return liveInternal() + runFlagDead(x); }",
        "export class Worker {",
        "  liveMethod(): number { return 1; }",
        "  mainOnlyMethod(): number { return 2; }",
        "}",
        "export function main(): number {",
        "  const w = new Worker();",
        "  return deadHelper() + runFlagDead(1, true) + w.mainOnlyMethod();",
        "}",
      ].join("\n"),
      "src/app.ts": [
        "// @capability: app.main",
        "import { runFlagOk } from './core/flags.js';",
        "import { Worker, usedApi } from './services/liveSvc.js';",
        "export function main(): number {",
        "  return usedApi(5) + runFlagOk(5, true) + new Worker().liveMethod();",
        "}",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core"] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Services"] },
      ],
      capabilities: { "app.main": { owner_layer: "L2_App", single_owner: true } },
      entry_doors: ["src/app.ts"],
      hygiene: {
        strict_entry_doors: true,
        forbid_orphan_modules_layers: ["L0_Core", "L1_Services", "L2_App"],
        forbid_unused_exports_layers: ["L0_Core", "L1_Services"],
        forbid_unused_methods_layers: ["L0_Core", "L1_Services"],
        forbid_dead_default_flags_layers: ["L0_Core", "L1_Services"],
      },
    };

    const res = evaluateContract(dir, contract, { useCache: true });
    assert.equal(res.ok, false);
    const resCached = evaluateContract(dir, contract, { useCache: true });
    assert.deepEqual(resCached.violations, res.violations);

    assert.ok(res.violations.some((v) => v.rule === "orphan_module" && v.detail.includes("src/services/cli.ts")), JSON.stringify(res.violations));
    const unusedExp = res.violations.filter((v) => v.rule === "unused_export").map((v) => v.detail);
    for (const needle of ["src/services/cli.ts:1", "src/services/cli.ts:2", "deadHelper", "src/services/liveSvc.ts:9"]) {
      assert.ok(unusedExp.some((d) => d.includes(needle)), `expected '${needle}' in ${JSON.stringify(unusedExp)}`);
    }
    assert.ok(!unusedExp.some((d) => d.includes("liveInternal") || d.includes("usedApi")), JSON.stringify(unusedExp));

    const unusedM = res.violations.filter((v) => v.rule === "unused_method").map((v) => v.detail);
    assert.equal(unusedM.length, 1, JSON.stringify(unusedM));
    assert.ok(unusedM[0]!.includes("Worker.mainOnlyMethod"), unusedM[0]);

    const ddf = res.violations.filter((v) => v.rule === "dead_default_flag").map((v) => v.detail);
    assert.equal(ddf.length, 1, JSON.stringify(ddf));
    assert.ok(ddf[0]!.includes("runFlagDead") && ddf[0]!.includes("enableV2=false"), ddf[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dedup.forbid_duplicate_function_names (Python + TypeScript): catches same-name public functions, honors allow_function_names, zero-FP controls, and exceptions + stale_exception", () => {
  const dir = makeTempDir("tectum-dup-fn-names-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" } }),
      "src/core/__init__.py": "def barrel_only() -> int:\n    return 0\n",
      "src/services/__init__.py": "def barrel_only() -> int:\n    return 1\n",
      "src/core/ids.py": [
        "def normalize_id(raw: str) -> str:",
        "    return raw.strip().lower()",
        "",
        "def parse_date(val: str) -> str:",
        "    return val[:10]",
        "",
        "def cross_lang_ok(x: int) -> int:",
        "    return x + 1",
        "",
        "def _private_shared() -> int:",
        "    return 1",
        "",
        "def main() -> None:",
        "    pass",
        "",
        "class Alpha:",
        "    def run(self) -> int:",
        "        return 1",
      ].join("\n"),
      "src/services/user_ids.py": [
        "def normalize_id(raw: str) -> str:",
        "    return raw.replace(' ', '_')",
        "",
        "def parse_date(val: str) -> str:",
        "    return val.split('T')[0]",
        "",
        "def _private_shared() -> int:",
        "    return 2",
        "",
        "def main() -> None:",
        "    pass",
        "",
        "class Beta:",
        "    def run(self) -> int:",
        "        return 2",
      ].join("\n"),
      "tests/test_ids.py": "def normalize_id(raw: str) -> str:\n    return raw\n",
      "src/core/index.ts": "export function barrelTs(): number { return 0; }\n",
      "src/services/index.ts": "export function barrelTs(): number { return 1; }\n",
      "src/core/ids.ts": [
        "export function normalizeId(raw: string): string { return raw.trim().toLowerCase(); }",
        "export function parseDate(val: string): string { return val.slice(0, 10); }",
        "export function cross_lang_ok(x: number): number { return x + 2; }",
        "function localShared(): number { return 1; }",
        "export function main(): number { return localShared(); }",
        "export default function(): number { return 1; }",
      ].join("\n"),
      "src/services/userIds.ts": [
        "export function normalizeId(raw: string): string { return raw.replaceAll(' ', '_'); }",
        "export function parseDate(val: string): string { return val.split('T')[0] ?? ''; }",
        "function localShared(): number { return 2; }",
        "export function main(): number { return localShared(); }",
        "export default function(): number { return 2; }",
      ].join("\n"),
      "tests/ids.test.ts": "export function normalizeId(raw: string): string { return raw; }\n",
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      test_roots: ["tests"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L_Tests", rank: 9, globs: ["tests/**"], allow: ["L0_Core", "L1_Services"] },
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core"] },
      ],
      dedup: {
        forbid_duplicate_function_names: true,
        allow_function_names: ["parse_date", "parseDate"],
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    const dups = res.violations.filter((v) => v.rule === "duplicate_function_name");
    assert.equal(dups.length, 2, JSON.stringify(res.violations));
    assert.ok(
      dups.some(
        (v) =>
          v.detail ===
          "src/services/user_ids.py:1 public function 'normalize_id' duplicates canonical src/core/ids.py:1 | FIX: Reuse 'normalize_id' from src/core/ids.py or rename if genuinely distinct.",
      ),
      JSON.stringify(dups),
    );
    assert.ok(
      dups.some(
        (v) =>
          v.detail ===
          "src/services/userIds.ts:1 public function 'normalizeId' duplicates canonical src/core/ids.ts:1 | FIX: Reuse 'normalizeId' from src/core/ids.ts or rename if genuinely distinct.",
      ),
      JSON.stringify(dups),
    );

    // Exceptions suppress violations; unused exception emits stale_exception
    const withExc: JsonObject = {
      ...contract,
      exceptions: {
        duplicate_function_names: [
          { name: "normalize_id", file: "src/services/user_ids.py" },
          { name: "normalizeId", file: "src/services/userIds.ts" },
        ],
      },
    };
    const passExc = evaluateContract(dir, withExc, { useCache: false });
    assert.equal(passExc.ok, true, JSON.stringify(passExc.violations));
    assert.equal(passExc.debtCounts.duplicate_function_names, 2);

    const staleExc: JsonObject = {
      ...withExc,
      exceptions: {
        duplicate_function_names: [
          { name: "normalize_id", file: "src/services/user_ids.py" },
          { name: "normalizeId", file: "src/services/userIds.ts" },
          { name: "no_such_fn", file: "src/services/user_ids.py" },
        ],
      },
    };
    const staleRes = evaluateContract(dir, staleExc, { useCache: false });
    assert.equal(staleRes.ok, false);
    assert.ok(staleRes.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("duplicate_function_names")), JSON.stringify(staleRes.violations));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hygiene.forbid_unused_methods_layers (Python + TypeScript): catches dead methods (incl. test-only & self-recursive) with zero FP on overrides, decorators, properties, lifecycle, and memberRefs", () => {
  const dir = makeTempDir("tectum-unused-methods-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", experimentalDecorators: true } }),
      "src/services/__init__.py": "",
      "src/services/engine.py": [
        "import ast",
        "",
        "def custom_hook(fn):",
        "    return fn",
        "",
        "class Engine:",
        "    def used_external(self) -> int:",
        "        return self.used_via_self()",
        "    def used_via_self(self) -> int:",
        "        return 1",
        "    def used_via_getattr(self) -> int:",
        "        return 2",
        "    @staticmethod",
        "    def used_static() -> int:",
        "        return 3",
        "    @staticmethod",
        "    def dead_static() -> int:",
        "        return 4",
        "    @classmethod",
        "    def dead_cls(cls) -> int:",
        "        return 5",
        "    def dead_method(self) -> int:",
        "        return 6",
        "    def self_rec_only(self, n: int) -> int:",
        "        return 0 if n <= 0 else self.self_rec_only(n - 1)",
        "    def _private_method(self) -> int:",
        "        return 7",
        "    def __repr__(self) -> str:",
        "        return 'Engine'",
        "    def close(self) -> None:",
        "        pass",
        "    def visit_Name(self, node) -> None:",
        "        pass",
        "    @property",
        "    def status_prop(self) -> str:",
        "        return 'ok'",
        "    @custom_hook",
        "    def decorated_handler(self) -> int:",
        "        return 8",
        "    def entry_guard_called(self) -> int:",
        "        return 9",
        "",
        "class MyVisitor(ast.NodeVisitor):",
        "    def subclass_override(self) -> None:",
        "        pass",
      ].join("\n"),
      "src/services/public_api.py": [
        "class PublicFacade:",
        "    def external_sdk_method(self) -> int:",
        "        return 1",
      ].join("\n"),
      "src/app.py": [
        "# @capability: app.py",
        "from src.services.engine import Engine",
        "def boot() -> int:",
        "    e = Engine()",
        "    fn = getattr(e, 'used_via_getattr')",
        "    return e.used_external() + Engine.used_static() + fn()",
        'if __name__ == "__main__":',
        "    Engine().entry_guard_called()",
      ].join("\n"),
      "tests/test_engine.py": [
        "from src.services.engine import Engine",
        "def test_dead() -> None:",
        "    assert Engine().dead_method() == 6",
      ].join("\n"),
      "src/services/engine.ts": [
        "function Hook() { return (_t: unknown, _k: string) => {}; }",
        "class BaseService {}",
        "interface Runner { execute(): void; }",
        "class InternalClass {",
        "  internalDead(): number { return 1; }",
        "}",
        "export class TsEngine {",
        "  constructor() { void new InternalClass(); }",
        "  usedExternal(): number { return this.usedViaThis(); }",
        "  usedViaThis(): number { return 1; }",
        "  usedViaBracket(): number { return 2; }",
        "  usedViaDestruct(): number { return 3; }",
        "  deadMethod(): number { return 4; }",
        "  selfRecOnly(n: number): number { return n <= 0 ? 0 : this.selfRecOnly(n - 1); }",
        "  static deadStatic(): number { return 5; }",
        "  arrowDead = (): number => this.arrowDead();",
        "  private secretHelper(): number { return 6; }",
        "  toString(): string { return 'TsEngine'; }",
        "  toJSON(): string { return '{}'; }",
        "  dispose(): void {}",
        "  visit_node(): void {}",
        "  @Hook()",
        "  onEvent(): void {}",
        "}",
        "export class SubService extends BaseService {",
        "  overrideOnly(): number { return 1; }",
        "}",
        "export class ImplService implements Runner {",
        "  execute(): void {}",
        "}",
      ].join("\n"),
      "src/app.ts": [
        "// @capability: app.ts",
        "import { TsEngine } from './services/engine.js';",
        "export function runApp(): number {",
        "  const e = new TsEngine();",
        "  const { usedViaDestruct } = e;",
        "  return e.usedExternal() + e['usedViaBracket']() + usedViaDestruct();",
        "}",
      ].join("\n"),
      "tests/engine.test.ts": [
        "import { TsEngine } from '../src/services/engine.js';",
        "export function testDead(): number { return new TsEngine().deadMethod(); }",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      test_roots: ["tests"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L_Tests", rank: 9, globs: ["tests/**"], allow: ["L1_Services", "L2_App"] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: [] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L1_Services"] },
      ],
      capabilities: {
        "app.py": { owner_layer: "L2_App", single_owner: true },
        "app.ts": { owner_layer: "L2_App", single_owner: true },
      },
      entry_doors: ["src/app.py", "src/app.ts"],
      public_api_boundary: {
        module_root: "src/services",
        allowed_public_globs: ["src/services/public_api.py", "src/services/engine.py", "src/services/engine.ts"],
      },
      hygiene: {
        forbid_unused_methods_layers: ["L1_Services"],
      },
    };

    // First verify public_api_boundary exempts files in allowed_public_globs
    const exemptedRes = evaluateContract(dir, contract, { useCache: false });
    assert.equal(exemptedRes.violations.filter((v) => v.rule === "unused_method").length, 0, JSON.stringify(exemptedRes.violations));

    // Now keep ONLY public_api.py in allowed_public_globs -> engine.py and engine.ts ARE checked!
    const checkedContract: JsonObject = {
      ...contract,
      public_api_boundary: {
        module_root: "src/services",
        allowed_public_globs: ["src/services/public_api.py"],
      },
    };
    const res = evaluateContract(dir, checkedContract, { useCache: false });
    const um = res.violations.filter((v) => v.rule === "unused_method");
    const foundSyms = um
      .map((v) => /public method '([^']+)'/.exec(v.detail)?.[1] ?? "")
      .sort();
    assert.deepEqual(
      foundSyms,
      [
        "Engine.dead_cls",
        "Engine.dead_method",
        "Engine.dead_static",
        "Engine.self_rec_only",
        "TsEngine.arrowDead",
        "TsEngine.deadMethod",
        "TsEngine.deadStatic",
        "TsEngine.selfRecOnly",
      ],
      JSON.stringify(um),
    );
    // Test-only hint surfaces for TsEngine.deadMethod
    const tsDeadV = um.find((v) => v.detail.includes("TsEngine.deadMethod"));
    assert.ok(tsDeadV?.detail.includes("referenced only by tests: tests/engine.test.ts"), JSON.stringify(tsDeadV));

    // Exceptions suppress unused_method; unused exception emits stale_exception
    const withExc: JsonObject = {
      ...checkedContract,
      public_api_boundary: undefined as unknown as JsonObject,
      exceptions: {
        unused_methods: [
          { file: "src/services/engine.py", symbol: "Engine.dead_cls" },
          { file: "src/services/engine.py", symbol: "Engine.dead_method" },
          { file: "src/services/engine.py", symbol: "Engine.dead_static" },
          { file: "src/services/engine.py", symbol: "Engine.self_rec_only" },
          { file: "src/services/engine.ts", symbol: "TsEngine.arrowDead" },
          { file: "src/services/engine.ts", symbol: "TsEngine.deadMethod" },
          { file: "src/services/engine.ts", symbol: "TsEngine.deadStatic" },
          { file: "src/services/engine.ts", symbol: "TsEngine.selfRecOnly" },
          { file: "src/services/public_api.py", symbol: "PublicFacade.external_sdk_method" },
          { file: "src/services/engine.py", symbol: "Engine.stale_nonexistent" },
        ],
      },
    };
    delete withExc.public_api_boundary;
    const excRes = evaluateContract(dir, withExc, { useCache: false });
    assert.equal(excRes.violations.filter((v) => v.rule === "unused_method").length, 0, JSON.stringify(excRes.violations));
    assert.equal(excRes.debtCounts.unused_methods, 9);
    assert.ok(
      excRes.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("exceptions.unused_methods[9]")),
      JSON.stringify(excRes.violations),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hygiene.forbid_unscanned_source_dirs + init --strict: blocking non-baselinable unscanned_source_dir and strict scaffold parity", () => {
  const dir = makeTempDir("tectum-unscanned-strict-");
  const strictDir = makeTempDir("tectum-init-strict-");
  const stdDir = makeTempDir("tectum-init-std-");
  try {
    writeFiles(dir, {
      "src/app.py": "def ok() -> int:\n    return 1\n",
      "tools/rogue.py": "def bypass() -> int:\n    return 2\n",
    });
    const baseContract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [{ id: "L0_App", rank: 0, globs: ["src/**"], allow: [] }],
      hygiene: { forbid_unscanned_source_dirs: false },
    };

    // Default/false: non-blocking notice only (ok: true)
    const noticeRes = evaluateContract(dir, baseContract, { useCache: false });
    assert.equal(noticeRes.ok, true, JSON.stringify(noticeRes.violations));
    assert.deepEqual(noticeRes.unscannedSourceDirs, ["tools"]);

    // Enabled: blocking violation AND non-baselinable!
    const blockingContract: JsonObject = {
      ...baseContract,
      hygiene: { forbid_unscanned_source_dirs: true },
    };
    const redRes = evaluateContract(dir, blockingContract, { useCache: false });
    assert.equal(redRes.ok, false);
    const uVio = redRes.violations.find((v) => v.rule === "unscanned_source_dir");
    assert.ok(uVio?.detail.includes("directory 'tools/'"), JSON.stringify(redRes.violations));
    assert.ok(UNBASELINABLE_RULES.has("unscanned_source_dir"));
    assert.deepEqual(buildBaselinePayload([uVio!]).violations, {});

    // Even a hand-crafted .tectum/baseline.json cannot suppress unscanned_source_dir
    const fp = violationFingerprint(uVio!.rule, uVio!.detail);
    writeFiles(dir, {
      ".tectum/baseline.json": JSON.stringify({ schema_version: 1, violations: { [fp]: 1 } }),
    });
    const stillRed = evaluateContract(dir, blockingContract, { useCache: false, useBaseline: true });
    assert.equal(stillRed.ok, false, "unscanned_source_dir must remain non-baselinable");
    assert.ok(stillRed.violations.some((v) => v.rule === "unscanned_source_dir"), JSON.stringify(stillRed.violations));

    // Removing rogue dir passes cleanly
    fs.rmSync(path.join(dir, "tools"), { recursive: true, force: true });
    fs.rmSync(path.join(dir, ".tectum/baseline.json"), { force: true });
    const greenRes = evaluateContract(dir, blockingContract, { useCache: false });
    assert.equal(greenRes.ok, true, JSON.stringify(greenRes.violations));

    // Scaffold strict vs non-strict verification
    writeFiles(strictDir, { "src/app.py": "def ok() -> int:\n    return 1\n" });
    writeFiles(stdDir, { "src/app.py": "def ok() -> int:\n    return 1\n" });
    initProject(strictDir, { lang: "python", strict: true });
    initProject(stdDir, { lang: "python", strict: false });

    const strictC = loadContract(strictDir);
    const strictDb = strictC.data_boundaries as JsonObject;
    const strictDd = strictC.dedup as JsonObject;
    const strictHh = strictC.hygiene as JsonObject;
    const strictEx = strictC.exceptions as JsonObject;
    assert.equal(strictDb.forbid_write_only_state, true);
    assert.equal(strictDd.forbid_duplicate_function_names, true);
    assert.equal(strictHh.forbid_empty_layers, true);
    assert.equal(strictHh.forbid_unscanned_source_dirs, true);
    assert.deepEqual(strictHh.forbid_orphan_modules_layers, ["L0_Models", "L0_Core", "L1_Services"]);
    assert.deepEqual(strictHh.forbid_unused_exports_layers, ["L0_Models", "L0_Core", "L1_Services"]);
    assert.deepEqual(strictHh.forbid_dead_default_flags_layers, ["L0_Models", "L0_Core", "L1_Services"]);
    for (const k of ["duplicate_function_names", "write_only_state", "unused_exports", "unused_methods", "dead_default_flags"]) {
      assert.deepEqual(strictEx[k], [], `expected empty exceptions.${k}`);
    }

    const stdC = loadContract(stdDir);
    assert.equal((stdC.data_boundaries as JsonObject).forbid_write_only_state, undefined);
    assert.equal((stdC.dedup as JsonObject).forbid_duplicate_function_names, undefined);
    assert.equal((stdC.hygiene as JsonObject).forbid_empty_layers, undefined);
    assert.equal((stdC.hygiene as JsonObject).forbid_unscanned_source_dirs, undefined);
    assert.equal((stdC.hygiene as JsonObject).forbid_orphan_modules_layers, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(strictDir, { recursive: true, force: true });
    fs.rmSync(stdDir, { recursive: true, force: true });
  }
});

test("schema fail-closed validation and anti-weakening ratchet for all 4 anti-drift upgrades", () => {
  const dir = makeTempDir("tectum-schema-ratchet-4-");
  try {
    writeFiles(dir, { "src/a.py": "def ok() -> int:\n    return 1\n" });
    const badContract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [{ id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] }],
      dedup: {
        forbid_duplicate_function_names: "yes",
        allow_function_names: [123],
      },
      hygiene: {
        strict_entry_doors: true,
        forbid_unscanned_source_dirs: "no",
        forbid_unused_methods_layers: ["NoSuchLayer"],
      },
      exceptions: {
        duplicate_function_names: [{ name: "" }],
        unused_methods: [{ file: "src/a.py" }],
      },
    };
    const badRes = evaluateContract(dir, badContract, { useCache: false });
    assert.equal(badRes.ok, false);
    const details = badRes.violations.map((v) => `${v.rule}:${v.detail}`);
    for (const needle of [
      "dedup:dedup.forbid_duplicate_function_names must be a boolean",
      "dedup:dedup.allow_function_names must be a list of strings",
      "hygiene:hygiene.strict_entry_doors requires a non-empty contract.entry_doors",
      "hygiene:hygiene.forbid_unscanned_source_dirs must be a boolean",
      "hygiene:hygiene.forbid_unused_methods_layers must be a list of known layer IDs",
      "contract_schema:exceptions.duplicate_function_names[0]",
      "contract_schema:exceptions.unused_methods[0]",
    ]) {
      assert.ok(details.some((d) => d.includes(needle)), `missing '${needle}' in ${JSON.stringify(details)}`);
    }

    // Non-boolean strict_entry_doors also fails closed
    const badBoolRes = evaluateContract(
      dir,
      {
        schema_version: 2,
        languages: ["python"],
        scan_roots: ["src"],
        scan_extensions: [".py"],
        layers: [{ id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] }],
        hygiene: { strict_entry_doors: "yes" },
      },
      { useCache: false },
    );
    assert.ok(badBoolRes.violations.some((v) => v.rule === "hygiene" && v.detail.includes("strict_entry_doors must be a boolean")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // --- Anti-weakening ratchet checks ---
  const base: JsonObject = {
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["src"],
    scan_extensions: [".py"],
    layers: [
      { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
      { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core"] },
      { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Services"] },
    ],
    entry_doors: ["src/cli.py"],
    dedup: {
      forbid_duplicate_function_names: true,
      allow_function_names: ["parse_date", "format_id"],
    },
    hygiene: {
      strict_entry_doors: true,
      forbid_unscanned_source_dirs: true,
      forbid_unused_methods_layers: ["L0_Core", "L1_Services"],
    },
    exceptions: {
      duplicate_function_names: [{ name: "dup_fn", file: "src/services/a.py" }],
      unused_methods: [{ file: "src/services/a.py", symbol: "Svc.dead" }],
    },
  };
  const oldJson = JSON.stringify(base);
  const mutate = (fn: (c: JsonObject) => void): string[] => {
    const copy = JSON.parse(oldJson) as JsonObject;
    fn(copy);
    return checkContractRatchet(oldJson, JSON.stringify(copy));
  };

  // Disabling flags blocked
  assert.ok(mutate((c) => { (c.hygiene as JsonObject).strict_entry_doors = false; }).some((e) => e.includes("strict_entry_doors")));
  assert.ok(mutate((c) => { (c.hygiene as JsonObject).forbid_unscanned_source_dirs = false; }).some((e) => e.includes("forbid_unscanned_source_dirs")));
  assert.ok(mutate((c) => { (c.dedup as JsonObject).forbid_duplicate_function_names = false; }).some((e) => e.includes("forbid_duplicate_function_names")));

  // Growing entry_doors blocked when strict_entry_doors or forbid_unused_methods_layers is active
  assert.ok(mutate((c) => { (c.entry_doors as string[]).push("src/services/rogue.py"); }).some((e) => e.includes("'entry_doors'")));

  // Growing allow_function_names blocked; shrinking allowed
  assert.ok(mutate((c) => { (c.dedup as JsonObject).allow_function_names = ["parse_date", "format_id", "extra"]; }).some((e) => e.includes("allow_function_names")));
  assert.deepEqual(mutate((c) => { (c.dedup as JsonObject).allow_function_names = ["parse_date"]; }), []);

  // Shrinking forbid_unused_methods_layers blocked; adding L2_App allowed
  assert.ok(mutate((c) => { (c.hygiene as JsonObject).forbid_unused_methods_layers = ["L0_Core"]; }).some((e) => e.includes("forbid_unused_methods_layers")));
  assert.deepEqual(mutate((c) => { (c.hygiene as JsonObject).forbid_unused_methods_layers = ["L0_Core", "L1_Services", "L2_App"]; }), []);

  // Partition-aware expansion for forbid_unused_methods_layers
  const partOk = mutate((c) => {
    c.layers = [
      { id: "L0_Core_A", rank: 0, globs: ["src/core/a/**"], allow: [] },
      { id: "L0_Core_B", rank: 0, globs: ["src/core/**"], allow: ["L0_Core_A"] },
      { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core_A", "L0_Core_B"] },
      { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Core_A", "L0_Core_B", "L1_Services"] },
    ];
    (c.hygiene as JsonObject).forbid_unused_methods_layers = ["L0_Core_A", "L0_Core_B", "L1_Services"];
  });
  assert.deepEqual(partOk, []);
  const partDrop = mutate((c) => {
    c.layers = [
      { id: "L0_Core_A", rank: 0, globs: ["src/core/a/**"], allow: [] },
      { id: "L0_Core_B", rank: 0, globs: ["src/core/**"], allow: ["L0_Core_A"] },
      { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core_A", "L0_Core_B"] },
      { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Core_A", "L0_Core_B", "L1_Services"] },
    ];
    (c.hygiene as JsonObject).forbid_unused_methods_layers = ["L0_Core_A", "L1_Services"];
  });
  assert.ok(partDrop.some((e) => e.includes("forbid_unused_methods_layers") && e.includes("L0_Core_B")), JSON.stringify(partDrop));

  // public_api_boundary & extra_public_api_boundaries locked when forbid_unused_methods_layers is active
  assert.ok(
    mutate((c) => {
      c.public_api_boundary = { module_root: "src/services", allowed_public_globs: ["src/services/a.py"] };
    }).some((e) => e.includes("public_api_boundary") && e.includes("forbid_unused_methods_layers")),
  );
  assert.ok(
    mutate((c) => {
      c.extra_public_api_boundaries = [{ module_root: "src/services", allowed_public_globs: ["src/services/a.py"] }];
    }).some((e) => e.includes("extra_public_api_boundaries") && e.includes("forbid_unused_methods_layers")),
  );

  // Exceptions may only shrink
  assert.ok(
    mutate((c) => {
      ((c.exceptions as JsonObject).duplicate_function_names as JsonObject[]).push({ name: "other", file: "src/services/b.py" });
    }).some((e) => e.includes("duplicate_function_names")),
  );
  assert.ok(
    mutate((c) => {
      ((c.exceptions as JsonObject).unused_methods as JsonObject[]).push({ file: "src/services/b.py", symbol: "Svc.other" });
    }).some((e) => e.includes("unused_methods")),
  );
  assert.deepEqual(
    mutate((c) => {
      (c.exceptions as JsonObject).duplicate_function_names = [];
      (c.exceptions as JsonObject).unused_methods = [];
    }),
    [],
  );

  // Tightening from disabled -> enabled is permitted
  const looseOld = JSON.stringify({
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["src"],
    scan_extensions: [".py"],
    layers: [{ id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] }],
    entry_doors: ["src/cli.py"],
    dedup: {},
    hygiene: {},
  });
  const tightNew = JSON.stringify({
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["src"],
    scan_extensions: [".py"],
    layers: [{ id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] }],
    entry_doors: ["src/cli.py"],
    dedup: { forbid_duplicate_function_names: true },
    hygiene: { strict_entry_doors: true, forbid_unscanned_source_dirs: true, forbid_unused_methods_layers: ["L0_Core"] },
  });
  assert.deepEqual(checkContractRatchet(looseOld, tightNew), []);

  // Ratchet locks test_roots as non-growing (adding rogue test_roots blocked; shrinking allowed)
  const withTestRoots = JSON.stringify({ ...base, test_roots: ["tests", "e2e"] });
  assert.ok(
    checkContractRatchet(oldJson, JSON.stringify({ ...base, test_roots: ["rogue"] })).some((e) => e.includes("'test_roots'")),
    "adding test_roots when absent must be blocked by ratchet",
  );
  assert.ok(
    checkContractRatchet(withTestRoots, JSON.stringify({ ...base, test_roots: ["tests", "e2e", "rogue/fake"] })).some((e) => e.includes("'test_roots'")),
    "growing test_roots must be blocked by ratchet",
  );
  assert.deepEqual(
    checkContractRatchet(withTestRoots, JSON.stringify({ ...base, test_roots: ["tests"] })),
    [],
    "shrinking test_roots must remain allowed",
  );
});

test("audit fixes (#1-#4): nested/nonexistent unscanned dirs, TS set accessor + Python Protocol 0-FP, strict_entry_doors ns/inline/nested-guard/CJS leaks, and TS FIX hint", () => {
  const dir1 = makeTempDir("tectum-audit-unscanned-");
  const dir2 = makeTempDir("tectum-audit-methods-");
  const dir3 = makeTempDir("tectum-audit-strict-");
  try {
    // --- Finding 1: nonexistent scan_roots & nested scan_roots sibling escape ---
    writeFiles(dir1, {
      "packages/app/main.py": "def run() -> int:\n    return 1\n",
      "packages/app/tests/test_main.py": "def test_ok() -> None:\n    assert True\n",
      "packages/rogue/bypass.py": "def evil() -> int:\n    return 2\n",
      "rogue/bypass.py": "def evil2() -> int:\n    return 3\n",
    });
    const nestedContract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["packages/app", "rogue/fake"],
      test_roots: ["packages/app/tests"],
      scan_extensions: [".py"],
      layers: [
        { id: "L_Tests", rank: 9, globs: ["packages/app/tests/**"], allow: ["L0_App"] },
        { id: "L0_App", rank: 0, globs: ["packages/app/**"], allow: [] },
      ],
      hygiene: { forbid_unscanned_source_dirs: true },
    };
    const redUnscanned = evaluateContract(dir1, nestedContract, { useCache: false });
    assert.equal(redUnscanned.ok, false);
    const uDirs = redUnscanned.violations.filter((v) => v.rule === "unscanned_source_dir").map((v) => v.detail);
    assert.ok(uDirs.some((d) => d.includes("directory 'rogue/'")), `nonexistent rogue/fake must not hide rogue/: ${JSON.stringify(uDirs)}`);
    assert.ok(uDirs.some((d) => d.includes("directory 'packages/rogue/'")), `nested packages/app must not hide packages/rogue/: ${JSON.stringify(uDirs)}`);

    // Removing both rogue dirs makes nested packages/app + packages/app/tests pass cleanly (GREEN)
    fs.rmSync(path.join(dir1, "packages/rogue"), { recursive: true, force: true });
    fs.rmSync(path.join(dir1, "rogue"), { recursive: true, force: true });
    const greenUnscanned = evaluateContract(dir1, { ...nestedContract, scan_roots: ["packages/app"] }, { useCache: false });
    assert.equal(greenUnscanned.ok, true, JSON.stringify(greenUnscanned.violations));

    // --- Finding 2 & 4b: active TS set/get accessors + Python Protocol 0-FP + TS/Py FIX hints ---
    writeFiles(dir2, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext" } }),
      "src/services/hooks.py": [
        "from typing import Protocol",
        "",
        "class PluginHook(Protocol):",
        "    def on_plugin_event(self, payload: str) -> None:",
        "        ...",
        "",
        "class RealSvc:",
        "    def dead_py(self) -> int:",
        "        return 1",
      ].join("\n"),
      "src/services/box.ts": [
        "export class Box {",
        "  private _v = 0;",
        "  get value(): number { return this._v; }",
        "  set value(v: number) { this._v = v; }",
        "  deadTs(): number { return this._v; }",
        "}",
      ].join("\n"),
      "src/app.ts": [
        "import { Box } from './services/box.js';",
        "export function main(): void { const b = new Box(); b.value = 42; }",
      ].join("\n"),
    });
    const mContract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: [] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L1_Services"] },
      ],
      hygiene: { forbid_unused_methods_layers: ["L1_Services"] },
    };
    const mRes = evaluateContract(dir2, mContract, { useCache: false });
    const um = mRes.violations.filter((v) => v.rule === "unused_method");
    assert.equal(um.length, 2, `expected only RealSvc.dead_py and Box.deadTs, got ${JSON.stringify(um)}`);
    const pyUm = um.find((v) => v.detail.includes("RealSvc.dead_py"));
    const tsUm = um.find((v) => v.detail.includes("Box.deadTs"));
    assert.ok(pyUm?.detail.includes("'_dead_py'"), JSON.stringify(pyUm));
    assert.ok(tsUm?.detail.includes("'private deadTs'"), JSON.stringify(tsUm));
    assert.ok(!um.some((v) => v.detail.includes("on_plugin_event") || v.detail.includes("Box.value")), JSON.stringify(um));

    // --- Finding 3 & 4a: strict_entry_doors TS ns-import, Py inline import in main(), Py nested helper in __main__, and CJS exports.main ---
    writeFiles(dir3, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true } }),
      "src/core/__init__.py": "",
      "src/services/__init__.py": "",
      "src/core/flags.py": [
        "def flag_inline(x: int, enable_v2: bool = False) -> int:",
        "    return x + (10 if enable_v2 else 1)",
        "",
        "def flag_guard(x: int, enable_v2: bool = False) -> int:",
        "    return x + (10 if enable_v2 else 1)",
      ].join("\n"),
      "src/core/dead.py": [
        "def inline_dead() -> int:",
        "    return 1",
      ].join("\n"),
      "src/services/py_svc.py": [
        "from src.core.flags import flag_guard",
        "",
        "def live_py_api(x: int) -> int:",
        "    return flag_guard(x)",
        "",
        "def dead_local_guard() -> int:",
        "    return 7",
        "",
        "def main() -> int:",
        "    from src.core.dead import inline_dead as d2",
        "    from src.core.flags import flag_inline as f2",
        "    return d2() + f2(1, enable_v2=True)",
        "",
        'if __name__ == "__main__":',
        "    def _go() -> int:",
        "        return dead_local_guard() + flag_guard(1, enable_v2=True)",
        "    _go()",
      ].join("\n"),
      "src/app.py": [
        "# @capability: app.py",
        "from src.core.flags import flag_inline",
        "from src.services.py_svc import live_py_api",
        "def main() -> int:",
        "    return live_py_api(1) + flag_inline(1)",
      ].join("\n"),
      "src/core/deadNs.ts": "export function deadViaNs(): number { return 1; }\n",
      "src/services/tsSvc.ts": [
        "import * as dead from '../core/deadNs.js';",
        "export function liveTsApi(): number { return 42; }",
        "export function main(): number { return dead.deadViaNs(); }",
      ].join("\n"),
      "src/services/cjsSvc.js": [
        "function deadCjsHelper() { return 1; }",
        "function liveCjsApi() { return 2; }",
        "exports.liveCjsApi = liveCjsApi;",
        "exports.deadCjsHelper = deadCjsHelper;",
        "exports.main = () => deadCjsHelper();",
      ].join("\n"),
      "src/app.ts": [
        "// @capability: app.ts",
        "import { liveTsApi } from './services/tsSvc.js';",
        "import { liveCjsApi } from './services/cjsSvc.js';",
        "export function main(): number { return liveTsApi() + liveCjsApi(); }",
      ].join("\n"),
    });

    const strictContract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts", ".js"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core"] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Services"] },
      ],
      capabilities: {
        "app.py": { owner_layer: "L2_App", single_owner: true },
        "app.ts": { owner_layer: "L2_App", single_owner: true },
      },
      entry_doors: ["src/app.py", "src/app.ts"],
      hygiene: {
        strict_entry_doors: true,
        forbid_unused_exports_layers: ["L0_Core", "L1_Services"],
        forbid_dead_default_flags_layers: ["L0_Core", "L1_Services"],
      },
    };

    const sRes = evaluateContract(dir3, strictContract, { useCache: false });
    assert.equal(sRes.ok, false);
    const ue = sRes.violations.filter((v) => v.rule === "unused_export").map((v) => v.detail);
    for (const needle of [
      "src/core/dead.py:1",
      "src/services/py_svc.py:6",
      "src/services/py_svc.py:9",
      "src/core/deadNs.ts:1",
      "src/services/tsSvc.ts:3",
      "src/services/cjsSvc.js:1",
      "src/services/cjsSvc.js:5",
    ]) {
      assert.ok(ue.some((d) => d.includes(needle)), `missing unused_export '${needle}' in ${JSON.stringify(ue)}`);
    }
    const ddf = sRes.violations.filter((v) => v.rule === "dead_default_flag").map((v) => v.detail);
    assert.ok(ddf.some((d) => d.includes("flag_inline") && d.includes("enable_v2=False")), `flag_inline escaped: ${JSON.stringify(ddf)}`);
    assert.ok(ddf.some((d) => d.includes("flag_guard") && d.includes("enable_v2=False")), `flag_guard escaped: ${JSON.stringify(ddf)}`);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(dir3, { recursive: true, force: true });
  }
});

test("re-audit fixes (#1-#5): file-root/direct-file/deep/canonical unscanned dirs, fn-local exports var, CJS module.exports=fn/ident, and delegated live vs dead main()", () => {
  const dir1 = makeTempDir("tectum-reaudit-unscanned-");
  const dir2 = makeTempDir("tectum-reaudit-cjs-");
  const dir3 = makeTempDir("tectum-reaudit-delegated-");
  try {
    // --- Fix 1 & 4: file-root bypass, direct file in ancestor dir, canonical scan_roots (././src, src/.), and depth-5 rogue ---
    writeFiles(dir1, {
      "src/sub/app.py": "def ok() -> int:\n    return 1\n",
      "packages/app/main.py": "def run() -> int:\n    return 2\n",
      "packages/rogue.py": "def direct_bypass() -> int:\n    return 3\n",
      "rogue/README.md": "# decoy\n",
      "rogue/evil.py": "def file_root_bypass() -> int:\n    return 4\n",
      "deep/a/b/c/d/e/hidden.py": "def deep_bypass() -> int:\n    return 5\n",
    });
    const c1: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["././src", "packages/app", "rogue/README.md"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Src", rank: 0, globs: ["src/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["packages/app/**"], allow: ["L0_Src"] },
      ],
      hygiene: { forbid_unscanned_source_dirs: true },
    };
    const r1 = evaluateContract(dir1, c1, { useCache: false });
    assert.equal(r1.ok, false);
    const u1 = r1.violations.filter((v) => v.rule === "unscanned_source_dir").map((v) => v.detail);
    assert.ok(u1.some((d) => d.includes("directory 'rogue/'")), `file-root rogue/README.md must not hide rogue/evil.py: ${JSON.stringify(u1)}`);
    assert.ok(u1.some((d) => d.includes("directory 'packages/'")), `packages/rogue.py must flag packages/: ${JSON.stringify(u1)}`);
    assert.ok(u1.some((d) => d.includes("directory 'deep/'")), `depth-5 deep/a/b/c/d/e/hidden.py must flag deep/: ${JSON.stringify(u1)}`);
    assert.ok(!u1.some((d) => d.includes("directory 'src/'") || d.includes("directory 'src/sub/'")), `canonical ././src must not FP: ${JSON.stringify(u1)}`);

    // Canonical "src/." + nested test_roots under UNSCANNED_SKIP_DIRS (tests/unit with sibling tests/conftest.py & tests/integration/) pass GREEN (L-01)
    fs.rmSync(path.join(dir1, "packages/rogue.py"), { force: true });
    fs.rmSync(path.join(dir1, "rogue"), { recursive: true, force: true });
    fs.rmSync(path.join(dir1, "deep"), { recursive: true, force: true });
    writeFiles(dir1, {
      "tests/conftest.py": "FIXTURE = 1\n",
      "tests/unit/test_a.py": "def test_a() -> None:\n    assert True\n",
      "tests/integration/test_b.py": "def test_b() -> None:\n    assert True\n",
    });
    const g1 = evaluateContract(
      dir1,
      {
        ...c1,
        scan_roots: ["src/.", "packages/app"],
        test_roots: ["tests/unit"],
        layers: [
          { id: "L_Tests", rank: 9, globs: ["tests/**"], allow: ["L0_Src", "L1_App"] },
          { id: "L0_Src", rank: 0, globs: ["src/**"], allow: [] },
          { id: "L1_App", rank: 1, globs: ["packages/app/**"], allow: ["L0_Src"] },
        ],
      },
      { useCache: false },
    );
    assert.equal(g1.ok, true, JSON.stringify(g1.violations));

    // --- Fix 2 & 3: fn-local `const exports = {}; exports.run = helper;` (0-FP), CJS `module.exports = myDefaultFn` (0-FP), and `module.exports = function main()` (RED) ---
    writeFiles(dir2, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", allowJs: true } }),
      "src/services/localExportsVar.ts": [
        "export function helperForLocalExports(): number { return 7; }",
        "export function buildMap(): Record<string, unknown> {",
        "  const exports: Record<string, unknown> = {};",
        "  exports.run = helperForLocalExports;",
        "  return exports;",
        "}",
      ].join("\n"),
      "src/services/cjsDef.js": [
        "function myDefaultFn() { return 11; }",
        "module.exports = myDefaultFn;",
      ].join("\n"),
      "src/services/cjsMain.js": [
        "class CjsWorker {",
        "  deadCjsMethod() { return 1; }",
        "}",
        "exports.CjsWorker = CjsWorker;",
        "function deadInCjsMain() { return 2; }",
        "exports.deadInCjsMain = deadInCjsMain;",
        "module.exports = function main() {",
        "  return deadInCjsMain() + new CjsWorker().deadCjsMethod();",
        "};",
      ].join("\n"),
      "src/app.ts": [
        "// @capability: app.entry",
        "import { buildMap } from './services/localExportsVar.js';",
        "export function main(): unknown[] { return [buildMap()]; }",
      ].join("\n"),
      "src/cjsApp.js": [
        "// @capability: app.cjs",
        "const myDefaultFn = require('./services/cjsDef.js');",
        "exports.main = () => [myDefaultFn];",
      ].join("\n"),
    });
    const c2: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts", ".js"],
      layers: [
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: [] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L1_Services"] },
      ],
      capabilities: {
        "app.entry": { owner_layer: "L2_App", single_owner: true },
        "app.cjs": { owner_layer: "L2_App", single_owner: true },
      },
      entry_doors: ["src/app.ts", "src/cjsApp.js"],
      hygiene: {
        strict_entry_doors: true,
        forbid_unused_exports_layers: ["L1_Services"],
        forbid_unused_methods_layers: ["L1_Services"],
      },
    };
    const r2 = evaluateContract(dir2, c2, { useCache: false });
    const ue2 = r2.violations.filter((v) => v.rule === "unused_export").map((v) => v.detail);
    const um2 = r2.violations.filter((v) => v.rule === "unused_method").map((v) => v.detail);
    assert.ok(!ue2.some((d) => d.includes("helperForLocalExports")), `fn-local exports.run = helper must not FP: ${JSON.stringify(ue2)}`);
    assert.ok(!ue2.some((d) => d.includes("myDefaultFn")), `module.exports = myDefaultFn imported as default must not FP: ${JSON.stringify(ue2)}`);
    assert.ok(ue2.some((d) => d.includes("deadInCjsMain")), `deadInCjsMain called only in module.exports = function main() must fail: ${JSON.stringify(ue2)}`);
    assert.ok(ue2.some((d) => d.includes("src/services/cjsMain.js:7")), `module.exports = function main() must fail: ${JSON.stringify(ue2)}`);
    assert.ok(um2.some((d) => d.includes("CjsWorker.deadCjsMethod")), `CjsWorker.deadCjsMethod called only in module.exports = function main() must fail: ${JSON.stringify(um2)}`);

    // --- Fix 5: live delegated entry_door -> subcmd.main() -> helper() + Runner.run_step() (GREEN) vs dead non_entry_a.main() -> non_entry_b.main() -> dead() (RED) ---
    writeFiles(dir3, {
      "src/__init__.py": "",
      "src/services/__init__.py": "",
      "src/services/subcmd.py": [
        "def subcmd_helper() -> int:",
        "    return 10",
        "",
        "class Runner:",
        "    def run_step(self) -> int:",
        "        return 20",
        "",
        "def main() -> int:",
        "    return subcmd_helper() + Runner().run_step()",
      ].join("\n"),
      "src/services/lazy_subcmd.py": [
        "def lazy_helper() -> int:",
        "    return 30",
        "",
        "class LazyRunner:",
        "    def run_lazy(self) -> int:",
        "        return 40",
        "",
        "def main() -> int:",
        "    return lazy_helper() + LazyRunner().run_lazy()",
      ].join("\n"),
      "src/services/dead_b.py": [
        "def dead_b_helper() -> int:",
        "    return 1",
        "",
        "class DeadRunner:",
        "    def dead_step(self) -> int:",
        "        return 2",
        "",
        "def main() -> int:",
        "    return dead_b_helper() + DeadRunner().dead_step()",
      ].join("\n"),
      "src/services/dead_lazy_b.py": [
        "def dead_lazy_helper() -> int:",
        "    return 3",
        "",
        "def main() -> int:",
        "    return dead_lazy_helper()",
      ].join("\n"),
      "src/services/dead_a.py": [
        "from src.services.dead_b import main as dead_b_main",
        "",
        "def main() -> int:",
        "    from src.services.dead_lazy_b import main as dlb_main",
        "    return dead_b_main() + dlb_main()",
        "",
        'if __name__ == "__main__":',
        "    from src.services.dead_lazy_b import main as guard_main",
        "    guard_main()",
      ].join("\n"),
      "src/cli.py": [
        "# @capability: app.cli",
        "from src.services.subcmd import main as run_subcmd",
        "",
        "def main(cmd: str) -> int:",
        '    if cmd == "lazy":',
        "        from src.services.lazy_subcmd import main as lazy_main",
        "        return lazy_main()",
        "    return run_subcmd()",
      ].join("\n"),
    });
    const c3: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: [] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L1_Services"] },
      ],
      capabilities: { "app.cli": { owner_layer: "L2_App", single_owner: true } },
      entry_doors: ["src/cli.py"],
      hygiene: {
        strict_entry_doors: true,
        forbid_unused_exports_layers: ["L1_Services"],
        forbid_unused_methods_layers: ["L1_Services"],
      },
    };
    const r3 = evaluateContract(dir3, c3, { useCache: false });
    const ue3 = r3.violations.filter((v) => v.rule === "unused_export").map((v) => v.detail);
    const um3 = r3.violations.filter((v) => v.rule === "unused_method").map((v) => v.detail);
    // Live delegated chains (eager + lazy inline import in entry_door, M-01) pass GREEN
    assert.ok(!ue3.some((d) => d.includes("subcmd.py")), `delegated subcmd.py must pass GREEN: ${JSON.stringify(ue3)}`);
    assert.ok(!um3.some((d) => d.includes("Runner.run_step") || d.includes("LazyRunner.run_lazy")), `delegated runner methods must pass GREEN: ${JSON.stringify(um3)}`);
    // Dead non-entry main() -> main() chains (eager, lazy inline, and __main__ guard) MUST still fail RED!
    assert.ok(ue3.some((d) => d.includes("dead_a.py:3")), `dead_a.main must fail: ${JSON.stringify(ue3)}`);
    assert.ok(ue3.some((d) => d.includes("dead_b.py:8")), `dead_b.main must fail: ${JSON.stringify(ue3)}`);
    assert.ok(ue3.some((d) => d.includes("dead_b_helper")), `dead_b_helper must fail: ${JSON.stringify(ue3)}`);
    assert.ok(ue3.some((d) => d.includes("dead_lazy_b.py:4")), `dead_lazy_b.main must fail: ${JSON.stringify(ue3)}`);
    assert.ok(ue3.some((d) => d.includes("dead_lazy_helper")), `dead_lazy_helper must fail: ${JSON.stringify(ue3)}`);
    assert.ok(um3.some((d) => d.includes("DeadRunner.dead_step")), `DeadRunner.dead_step must fail: ${JSON.stringify(um3)}`);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
    fs.rmSync(dir3, { recursive: true, force: true });
  }
});
