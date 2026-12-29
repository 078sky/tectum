import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { JsonObject } from "../src/core/ir.ts";
import { checkContractRatchet } from "../src/core/ratchet.ts";
import { evaluateContract } from "../src/engine/gate.ts";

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

function tsContract(extra: Partial<JsonObject> = {}): JsonObject {
  return {
    schema_version: 2,
    languages: ["typescript"],
    scan_roots: ["src"],
    test_roots: ["tests"],
    scan_extensions: [".ts"],
    layers: [
      { id: "L_Tests", rank: 4, globs: ["tests/**", "**/*.test.ts"], allow: ["L0_Models", "L0_Core", "L1_Services", "L2_App"] },
      { id: "L0_Models", rank: 0, globs: ["src/models/**"], allow: [] },
      { id: "L0_Core", rank: 1, globs: ["src/core/**"], allow: ["L0_Models"] },
      { id: "L1_Services", rank: 2, globs: ["src/services/**"], allow: ["L0_Models", "L0_Core"] },
      { id: "L2_App", rank: 3, globs: ["src/**"], allow: ["L0_Models", "L0_Core", "L1_Services"] },
    ],
    hygiene: {
      forbid_orphan_modules_layers: ["L0_Models", "L0_Core", "L1_Services"],
    },
    ...extra,
  };
}

function pyContract(extra: Partial<JsonObject> = {}): JsonObject {
  return {
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["pkg"],
    test_roots: ["tests"],
    scan_extensions: [".py"],
    layers: [
      { id: "L_Tests", rank: 4, globs: ["tests/**", "**/test_*.py"], allow: ["L0_Models", "L0_Core", "L1_Services", "L2_App"] },
      { id: "L0_Models", rank: 0, globs: ["pkg/models/**"], allow: [] },
      { id: "L0_Core", rank: 1, globs: ["pkg/core/**"], allow: ["L0_Models"] },
      { id: "L1_Services", rank: 2, globs: ["pkg/services/**"], allow: ["L0_Models", "L0_Core"] },
      { id: "L2_App", rank: 3, globs: ["pkg/**"], allow: ["L0_Models", "L0_Core", "L1_Services"] },
    ],
    hygiene: {
      forbid_orphan_modules_layers: ["L0_Models", "L0_Core", "L1_Services"],
    },
    ...extra,
  };
}

test("orphan_module TS: RED proofs for isolated orphan, test-only orphans, and orphan islands; GREEN transitive + type-only + entry_doors + test files", () => {
  const dir = makeTempDir("tectum-orphan-ts-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      // GREEN transitive chain (including type-only import into L0_Models)
      "src/models/user.ts": "export interface UserModel { readonly id: string; }\n",
      "src/core/calc.ts": "import type { UserModel } from '../models/user';\nexport function greetUser(u: UserModel): string { return 'hi ' + u.id; }\n",
      "src/services/user-service.ts": "import { greetUser } from '../core/calc';\nexport function runGreeting(id: string): string { return greetUser({ id }); }\n",
      "src/app.ts": "import { runGreeting } from './services/user-service';\nexport const out = runGreeting('1');\n",
      // GREEN co-located test file inside checked layer must NOT trigger orphan_module
      "src/core/calc.test.ts": "import { greetUser } from './calc';\nexport const ok = greetUser({ id: 't' });\n",
      // GREEN entry_door + transitive helper
      "src/core/plugin-helper.ts": "export function pluginTag(): string { return 'plug'; }\n",
      "src/services/plugin.ts": "// @capability: svc.plugin\nimport { pluginTag } from '../core/plugin-helper';\nexport function runPlugin(): string { return pluginTag(); }\n",
    });

    const contract = tsContract({
      capabilities: { "svc.plugin": { owner_layer: "L1_Services", single_owner: true } },
      entry_doors: ["src/services/plugin.ts"],
    });
    const green = evaluateContract(dir, contract, { useCache: false });
    assert.equal(green.ok, true, `expected 0 violations on wired TS graph: ${JSON.stringify(green.violations)}`);

    // RED 1: isolated orphan
    writeFiles(dir, {
      "src/core/isolated.ts": "export function deadFn(): number { return 42; }\n",
    });
    const redIsolated = evaluateContract(dir, contract, { useCache: false });
    assert.equal(redIsolated.ok, false);
    assert.ok(
      redIsolated.violations.some((v) => v.rule === "orphan_module" && v.detail.includes("src/core/isolated.ts") && v.detail.includes("L0_Core")),
      JSON.stringify(redIsolated.violations),
    );
    fs.rmSync(path.join(dir, "src/core/isolated.ts"));

    // RED 2: test-only orphans (both test_roots/ and co-located *.test.ts, plus transitive child)
    writeFiles(dir, {
      "src/core/test-leaf.ts": "export const LEAF = 1;\n",
      "src/services/tested-via-root.ts": "import { LEAF } from '../core/test-leaf';\nexport function f(): number { return LEAF; }\n",
      "tests/root.test.ts": "import { f } from '../src/services/tested-via-root';\nexport const r = f();\n",
      "src/services/tested-colocated.ts": "export function g(): number { return 2; }\n",
      "src/services/tested-colocated.test.ts": "import { g } from './tested-colocated';\nexport const r2 = g();\n",
    });
    const redTestOnly = evaluateContract(dir, contract, { useCache: false });
    assert.equal(redTestOnly.ok, false);
    const orphanDetails = redTestOnly.violations.filter((v) => v.rule === "orphan_module").map((v) => v.detail);
    assert.ok(orphanDetails.some((d) => d.includes("src/services/tested-via-root.ts") && d.includes("tests/root.test.ts")), JSON.stringify(orphanDetails));
    assert.ok(orphanDetails.some((d) => d.includes("src/core/test-leaf.ts")), JSON.stringify(orphanDetails));
    assert.ok(orphanDetails.some((d) => d.includes("src/services/tested-colocated.ts") && d.includes("src/services/tested-colocated.test.ts")), JSON.stringify(orphanDetails));
    assert.ok(!orphanDetails.some((d) => d.includes("tests/root.test.ts (") || d.includes("tested-colocated.test.ts (")), `test files themselves must not be flagged: ${JSON.stringify(orphanDetails)}`);
    for (const rel of ["src/core/test-leaf.ts", "src/services/tested-via-root.ts", "tests/root.test.ts", "src/services/tested-colocated.ts", "src/services/tested-colocated.test.ts"]) {
      fs.rmSync(path.join(dir, rel));
    }

    // RED 3: mutually importing orphan island (allowed_cycles isolates orphan_module check from cycle check)
    writeFiles(dir, {
      "src/services/island-a.ts": "import { fromB } from './island-b';\nexport function fromA(): number { return fromB() + 1; }\n",
      "src/services/island-b.ts": "import { fromA } from './island-a';\nexport function fromB(): number { return fromA() - 1; }\n",
    });
    const islandContract = tsContract({
      capabilities: { "svc.plugin": { owner_layer: "L1_Services", single_owner: true } },
      entry_doors: ["src/services/plugin.ts"],
      allowed_cycles: [{ files: ["src/services/island-a.ts", "src/services/island-b.ts"] }],
    });
    const redIsland = evaluateContract(dir, islandContract, { useCache: false });
    assert.equal(redIsland.ok, false);
    const islandOrphans = redIsland.violations.filter((v) => v.rule === "orphan_module");
    assert.equal(islandOrphans.length, 2, JSON.stringify(redIsland.violations));
    assert.ok(islandOrphans.some((v) => v.detail.includes("src/services/island-a.ts")));
    assert.ok(islandOrphans.some((v) => v.detail.includes("src/services/island-b.ts")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("orphan_module Python: GREEN transitive, graph.doors (__main__), __init__.py markers & ancestor __init__.py; RED test-only & dead package orphan", () => {
  const dir = makeTempDir("tectum-orphan-py-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/models/__init__.py": "",
      "pkg/models/item.py": "from dataclasses import dataclass\n\n@dataclass(frozen=True)\nclass Item:\n    sku: str\n",
      "pkg/core/__init__.py": "from pkg.core.boot import BOOT_READY\n",
      "pkg/core/boot.py": "BOOT_READY = True\n",
      "pkg/core/pricing.py": "from typing import TYPE_CHECKING\nif TYPE_CHECKING:\n    from pkg.models.item import Item\n\ndef price_sku(item: 'Item') -> int:\n    return len(item.sku)\n",
      "pkg/services/__init__.py": "",
      "pkg/services/worker.py": "from pkg.core.pricing import price_sku\n\ndef run() -> int:\n    return price_sku(None)  # type: ignore\n\nif __name__ == '__main__':\n    run()\n",
      "pkg/app.py": "from pkg.core.pricing import price_sku\n\ndef main() -> int:\n    return price_sku(None)  # type: ignore\n",
      "tests/test_app.py": "from pkg.app import main\ndef test_ok() -> None:\n    assert callable(main)\n",
    });

    const contract = pyContract();
    const green = evaluateContract(dir, contract, { useCache: false });
    assert.equal(green.ok, true, `expected 0 violations on wired Python graph: ${JSON.stringify(green.violations)}`);

    // RED 1: test-only module + dead subpackage whose own __init__.py imports an unreachable file
    writeFiles(dir, {
      "pkg/services/unused_svc.py": "def helper() -> int:\n    return 7\n",
      "tests/test_only.py": "from pkg.services.unused_svc import helper\ndef test_h() -> None:\n    assert helper() == 7\n",
      "pkg/core/deadpkg/__init__.py": "from pkg.core.deadpkg.abandoned import VALUE\n",
      "pkg/core/deadpkg/abandoned.py": "VALUE = 99\n",
    });
    const red = evaluateContract(dir, contract, { useCache: false });
    assert.equal(red.ok, false);
    const orphans = red.violations.filter((v) => v.rule === "orphan_module");
    assert.ok(orphans.some((v) => v.detail.includes("pkg/services/unused_svc.py") && v.detail.includes("tests/test_only.py")), JSON.stringify(orphans));
    assert.ok(orphans.some((v) => v.detail.includes("pkg/core/deadpkg/abandoned.py")), JSON.stringify(orphans));
    assert.ok(!orphans.some((v) => v.detail.includes("__init__.py")), `__init__.py must not be flagged: ${JSON.stringify(orphans)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("orphan_module: exceptions.orphan_modules, stale_exception, internal symlink reachability, fail-closed schema, and ratchet enforcement", () => {
  const dir = makeTempDir("tectum-orphan-exc-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      "src/core/legacy.ts": "export const LEGACY = 1;\n",
      "src/core/linked.ts": "export const LINKED = 2;\n",
      "src/app.ts": "export const APP = 0;\n",
    });
    // Internal symlink in non-checked L2_App -> L0_Core makes src/core/linked.ts reachable
    fs.symlinkSync("core/linked.ts", path.join(dir, "src/linked-entry.ts"));

    const withExc = tsContract({
      exceptions: { orphan_modules: [{ file: "src/core/legacy.ts", reason: "grandfathered" }] },
    });
    const passExc = evaluateContract(dir, withExc, { useCache: false });
    assert.equal(passExc.ok, true, JSON.stringify(passExc.violations));
    assert.equal(passExc.debtCounts.orphan_modules, 1);

    // Wiring legacy.ts into src/app.ts makes exceptions.orphan_modules[0] stale -> stale_exception RED proof
    writeFiles(dir, {
      "src/app.ts": "import { LEGACY } from './core/legacy';\nexport const APP = LEGACY;\n",
    });
    const stale = evaluateContract(dir, withExc, { useCache: false });
    assert.equal(stale.ok, false);
    assert.ok(
      stale.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("exceptions.orphan_modules[0]") && v.detail.includes("src/core/legacy.ts")),
      JSON.stringify(stale.violations),
    );

    // Schema fail-closed checks: unknown layer ID + invalid exception entry
    const badSchema = tsContract({
      hygiene: { forbid_orphan_modules_layers: ["L9_Missing"] },
      exceptions: { orphan_modules: [{}] },
    });
    const redSchema = evaluateContract(dir, badSchema, { useCache: false });
    assert.equal(redSchema.ok, false);
    assert.ok(redSchema.violations.some((v) => v.rule === "hygiene" && v.detail.includes("forbid_orphan_modules_layers")), JSON.stringify(redSchema.violations));
    assert.ok(redSchema.violations.some((v) => v.rule === "contract_schema" && v.detail.includes("exceptions.orphan_modules[0]")), JSON.stringify(redSchema.violations));

    // Ratchet RED: removing a layer from forbid_orphan_modules_layers or adding a new exception MUST fail
    const oldContract = tsContract({ exceptions: { orphan_modules: [{ file: "src/core/legacy.ts" }] } });
    const shrunkLayers = tsContract({
      hygiene: { forbid_orphan_modules_layers: ["L0_Models", "L0_Core"] },
      exceptions: { orphan_modules: [{ file: "src/core/legacy.ts" }] },
    });
    const shrinkErrs = checkContractRatchet(JSON.stringify(oldContract), JSON.stringify(shrunkLayers));
    assert.ok(
      shrinkErrs.some((e) => e.includes("forbid_orphan_modules_layers") && e.includes("L1_Services")),
      `removing layer must fail ratchet: ${JSON.stringify(shrinkErrs)}`,
    );

    const addedExc = tsContract({
      exceptions: { orphan_modules: [{ file: "src/core/legacy.ts" }, { file: "src/core/new-orphan.ts" }] },
    });
    const excErrs = checkContractRatchet(JSON.stringify(oldContract), JSON.stringify(addedExc));
    assert.ok(
      excErrs.some((e) => e.includes("exceptions['orphan_modules']") && e.includes("src/core/new-orphan.ts")),
      `adding new orphan_modules exception must fail ratchet: ${JSON.stringify(excErrs)}`,
    );

    // Ratchet RED: expanding entry_doors while forbid_orphan_modules_layers is active MUST fail (prevents orphan bypass)
    const expandedDoors = tsContract({
      entry_doors: ["src/core/legacy.ts"],
      exceptions: { orphan_modules: [{ file: "src/core/legacy.ts" }] },
    });
    const doorErrs = checkContractRatchet(JSON.stringify(oldContract), JSON.stringify(expandedDoors));
    assert.ok(
      doorErrs.some((e) => e.includes("'entry_doors'") && e.includes("src/core/legacy.ts")),
      `expanding entry_doors while forbid_orphan_modules_layers is active must fail ratchet: ${JSON.stringify(doorErrs)}`,
    );

    // Ratchet GREEN: initial opt-in commit enabling forbid_orphan_modules_layers + entry_doors together passes cleanly
    const beforeOptIn = tsContract({ hygiene: {} });
    const optInWithDoors = tsContract({ entry_doors: ["src/services/plugin.ts"] });
    assert.deepEqual(checkContractRatchet(JSON.stringify(beforeOptIn), JSON.stringify(optInWithDoors)), []);

    // Ratchet GREEN: removing debt + adding more layers passes cleanly
    const tightened = tsContract({
      hygiene: { forbid_orphan_modules_layers: ["L0_Models", "L0_Core", "L1_Services", "L2_App"] },
      exceptions: { orphan_modules: [] },
    });
    assert.deepEqual(checkContractRatchet(JSON.stringify(oldContract), JSON.stringify(tightened)), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("orphan_module dir-symlinks: test dir symlink cannot rescue orphans while prod test_runner dir symlink reaches target", () => {
  const dir = makeTempDir("tectum-orphan-dirsym-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      "src/core/dead_sub/orphan.ts": "export const DEAD = 1;\n",
      "src/core/prod_sub/runner.ts": "export const RUNNER = 2;\n",
      "src/app/main.ts": "export const MAIN = 0;\n",
    });
    // Test directory symlink (classified as L_Tests via __tests__/__dir__) MUST NOT rescue dead_sub/orphan.ts
    fs.symlinkSync("../core/dead_sub", path.join(dir, "src/app/__tests__"));
    // Prod directory symlink named test_runner MUST NOT be misclassified as a test file via test_* prefix
    fs.symlinkSync("../core/prod_sub", path.join(dir, "src/app/test_runner"));

    const contract = tsContract({
      layers: [
        { id: "L_Tests", rank: 4, globs: ["tests/**", "**/__tests__/**", "**/*.test.ts"], allow: ["L0_Models", "L0_Core", "L1_Services", "L2_App"] },
        { id: "L0_Models", rank: 0, globs: ["src/models/**"], allow: [] },
        { id: "L0_Core", rank: 1, globs: ["src/core/**"], allow: ["L0_Models"] },
        { id: "L1_Services", rank: 2, globs: ["src/services/**"], allow: ["L0_Models", "L0_Core"] },
        { id: "L2_App", rank: 3, globs: ["src/**"], allow: ["L0_Models", "L0_Core", "L1_Services"] },
      ],
    });
    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    const orphans = res.violations.filter((v) => v.rule === "orphan_module");
    assert.ok(
      orphans.some((v) => v.detail.includes("src/core/dead_sub/orphan.ts")),
      `__tests__ dir symlink must not rescue orphan: ${JSON.stringify(res.violations)}`,
    );
    assert.ok(
      !orphans.some((v) => v.detail.includes("src/core/prod_sub/runner.ts")),
      `prod test_runner dir symlink must reach runner.ts: ${JSON.stringify(res.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
