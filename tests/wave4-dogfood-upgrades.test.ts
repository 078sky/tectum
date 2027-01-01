import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadContract } from "../src/core/contract.ts";
import type { JsonObject } from "../src/core/ir.ts";
import { checkContractRatchet } from "../src/core/ratchet.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { initProject } from "../src/templates/scaffold.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (typeof content === "string") fs.writeFileSync(abs, content, "utf-8");
    else fs.writeFileSync(abs, content);
  }
}

test("Wave 4.1 (REM-001): ratchet allows one-time bounded entry_doors migration on strict_entry_doors false -> true, blocks catch-alls and subsequent growth", () => {
  const oldContract: JsonObject = {
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["src"],
    scan_extensions: [".py"],
    layers: [
      { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
      { id: "L1_App", rank: 1, globs: ["src/**"], allow: ["L0_Core"] },
    ],
    entry_doors: [],
    hygiene: {
      forbid_orphan_modules_layers: ["L0_Core"],
      strict_entry_doors: false,
    },
  };
  const oldText = JSON.stringify(oldContract);

  // GREEN: one-time migration from strict_entry_doors: false -> true with concrete repo-relative file paths
  const goodMigration = JSON.stringify({
    ...oldContract,
    entry_doors: ["orchestrator.py", "src/cli.py"],
    hygiene: { forbid_orphan_modules_layers: ["L0_Core"], strict_entry_doors: true },
  });
  assert.deepEqual(checkContractRatchet(oldText, goodMigration), []);

  // Also GREEN when old contract omitted entry_doors and strict_entry_doors entirely
  const legacyOmitted = JSON.stringify({
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["src"],
    scan_extensions: [".py"],
    layers: [{ id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] }],
    hygiene: { forbid_orphan_modules_layers: ["L0_Core"] },
  });
  const legacyMigrated = JSON.stringify({
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["src"],
    scan_extensions: [".py"],
    layers: [{ id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] }],
    entry_doors: ["src/main.py"],
    hygiene: { forbid_orphan_modules_layers: ["L0_Core"], strict_entry_doors: true },
  });
  assert.deepEqual(checkContractRatchet(legacyOmitted, legacyMigrated), []);

  // RED (C-1): ALL glob wildcards (incl. src/**, src/**/*.py, s*/**, s?c/**, a/**/b.py, a/*.py, braces/brackets) rejected during one-time migration
  for (const badGlob of [
    "**", "*", "**/*", "**/*.py", "**/*.ts", "**/*.js", "**/*.tsx", "**/*.jsx",
    "./**/*.py", "*.py", "src/**", "src/**/*.py", "s*/**", "s?c/**", "a/**/b.py",
    "a/*.py", "[ab]/cli.py", "{a,b}/cli.py", "src/", "/src/cli.py", "../src/cli.py",
  ]) {
    const catchAll = JSON.stringify({
      ...oldContract,
      entry_doors: [badGlob],
      hygiene: { forbid_orphan_modules_layers: ["L0_Core"], strict_entry_doors: true },
    });
    const errs = checkContractRatchet(oldText, catchAll);
    assert.ok(errs.some((e) => e.includes("entry_doors") && e.includes("concrete")), `expected rejection for '${badGlob}': ${JSON.stringify(errs)}`);
  }

  // RED: growing entry_doors WITHOUT enabling strict_entry_doors remains blocked
  const growWithoutStrict = JSON.stringify({
    ...oldContract,
    entry_doors: ["src/cli.py"],
    hygiene: { forbid_orphan_modules_layers: ["L0_Core"], strict_entry_doors: false },
  });
  assert.ok(checkContractRatchet(oldText, growWithoutStrict).some((e) => e.includes("'entry_doors'")));

  // RED: once strict_entry_doors is true, adding another entry_door is strictly blocked forever
  const growAfterStrict = JSON.stringify({
    ...oldContract,
    entry_doors: ["orchestrator.py", "src/cli.py", "src/extra.py"],
    hygiene: { forbid_orphan_modules_layers: ["L0_Core"], strict_entry_doors: true },
  });
  assert.ok(checkContractRatchet(goodMigration, growAfterStrict).some((e) => e.includes("'entry_doors'")));

  // RED: if old entry_doors was already non-empty, migration cannot add more entry_doors
  const nonEmptyOld = JSON.stringify({
    ...oldContract,
    entry_doors: ["src/cli.py"],
    hygiene: { forbid_orphan_modules_layers: ["L0_Core"], strict_entry_doors: false },
  });
  const nonEmptyGrow = JSON.stringify({
    ...oldContract,
    entry_doors: ["src/cli.py", "src/extra.py"],
    hygiene: { forbid_orphan_modules_layers: ["L0_Core"], strict_entry_doors: true },
  });
  assert.ok(checkContractRatchet(nonEmptyOld, nonEmptyGrow).some((e) => e.includes("'entry_doors'")));
});

test("Wave 4.2 (REM-036): Python hygiene.forbid_undefined_names catches unbound names with 0-FP controls, exceptions, schema, and ratchet", () => {
  const dir = makeTempDir("tectum-w4-undef-");
  try {
    writeFiles(dir, {
      "src/__init__.py": "",
      "src/bad.py": [
        "def run_job(items: list[str]) -> int:",
        "    try:",
        "        return len(items)",
        "    except ValueError:",
        "        logger.debug('failed')",
        "        return 0",
        "",
        "class Worker:",
        "    LIMIT = 10",
        "    DOUBLE = LIMIT * 2",
        "    def check(self) -> int:",
        "        return LIMIT",
        "",
      ].join("\n"),
      "src/clean.py": [
        "from __future__ import annotations",
        "import os",
        "from pathlib import Path",
        "from typing import TYPE_CHECKING",
        "",
        "if TYPE_CHECKING:",
        "    from ghost_mod import ForwardOnlyType",
        "",
        "_LAZY_STATE = None",
        "",
        "def init_lazy() -> None:",
        "    global _INIT_ONLY",
        "    _INIT_ONLY = 42",
        "",
        "def read_lazy() -> int:",
        "    return _INIT_ONLY",
        "",
        "def clean_fn(rows: list[list[int]], x: ForwardOnlyType | None = None) -> list[int]:",
        "    ann_var: MissingTypeAnnotation = 1",
        "    vals = [cell for row in rows for cell in row if cell > 0]",
        "    if (n := len(vals)) > 0:",
        "        out = n + ann_var",
        "    else:",
        "        out = 0",
        "    def inner() -> int:",
        "        return out + len(os.getcwd()) + len(Path('.').name)",
        "    try:",
        "        with open(__file__) as fh:",
        "            _ = fh.closed",
        "    except OSError as exc:",
        "        _ = exc.errno",
        "    fn_walrus = lambda v: (w := v + 1) + w",
        "    return [inner() + fn_walrus(1)]",
        "",
        "if (MOD_M := len('abc')) > 0:",
        "    MOD_USE = MOD_M + 1",
        "MOD_ASSIGN = (MOD_Y := 10) + MOD_Y",
        "",
        "class WithTypeChecking:",
        "    if TYPE_CHECKING:",
        "        ALIAS = ForwardOnlyType",
        "    if (CLS_M := 2) > 0:",
        "        CLS_USE = CLS_M + 1",
        "",
      ].join("\n"),
      "src/unimported_tc.py": [
        "if TYPE_CHECKING:",
        "    X = 1",
        "",
      ].join("\n"),
      "src/star_importer.py": [
        "from src.clean import *",
        "def uses_star() -> int:",
        "    return dynamic_star_name",
        "",
      ].join("\n"),
      "tests/test_bad.py": [
        "def test_ok():",
        "    return undefined_test_magic",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      test_roots: ["tests"],
      scan_extensions: [".py"],
      layers: [
        { id: "L_Tests", rank: 1, globs: ["tests/**"], allow: ["L0_Core"] },
        { id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] },
      ],
      hygiene: { forbid_undefined_names: true },
      exceptions: { undefined_names: [] },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    const undefs = res.violations.filter((v) => v.rule === "undefined_name");
    assert.equal(undefs.length, 3, JSON.stringify(undefs));
    assert.ok(undefs.some((v) => v.detail.includes("src/bad.py:5") && v.detail.includes("'logger'")), JSON.stringify(undefs));
    assert.ok(undefs.some((v) => v.detail.includes("src/bad.py:12") && v.detail.includes("'LIMIT'") && v.detail.includes("Worker.check")), JSON.stringify(undefs));
    assert.ok(undefs.some((v) => v.detail.includes("src/unimported_tc.py:1") && v.detail.includes("'TYPE_CHECKING'")), JSON.stringify(undefs));
    // Zero FPs on clean.py (incl. module/class/lambda walrus & class TYPE_CHECKING), star_importer.py, and tests/test_bad.py
    assert.ok(!undefs.some((v) => v.detail.includes("clean.py") || v.detail.includes("star_importer.py") || v.detail.includes("test_bad.py")), JSON.stringify(undefs));

    // Exceptions suppress + unused exception emits stale_exception
    const withExc = evaluateContract(
      dir,
      {
        ...contract,
        exceptions: {
          undefined_names: [
            { file: "src/bad.py", symbol: "logger" },
            { file: "src/bad.py", symbol: "LIMIT" },
            { file: "src/unimported_tc.py", symbol: "TYPE_CHECKING" },
            { file: "src/clean.py", symbol: "unused_exc" },
          ],
        },
      },
      { useCache: false },
    );
    assert.equal(withExc.violations.filter((v) => v.rule === "undefined_name").length, 0, JSON.stringify(withExc.violations));
    assert.equal(withExc.debtCounts.undefined_names, 3);
    assert.ok(withExc.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("exceptions.undefined_names[3]")), JSON.stringify(withExc.violations));

    // Fail-closed schema validation
    const badSchema = evaluateContract(dir, { ...contract, hygiene: { forbid_undefined_names: "yes" } }, { useCache: false });
    assert.equal(badSchema.ok, false);
    assert.ok(badSchema.violations.some((v) => v.rule === "hygiene" && v.detail.includes("forbid_undefined_names")));

    // Anti-weakening ratchet
    const cOld = JSON.stringify(contract);
    const cOff = JSON.stringify({ ...contract, hygiene: { forbid_undefined_names: false } });
    assert.ok(checkContractRatchet(cOld, cOff).some((e) => e.includes("forbid_undefined_names")));
    const cAddExc = JSON.stringify({ ...contract, exceptions: { undefined_names: [{ file: "src/bad.py", symbol: "logger" }] } });
    assert.ok(checkContractRatchet(cOld, cAddExc).some((e) => e.includes("undefined_names")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 4.3 (REM-032): hygiene.forbid_broken_imports catches missing symbols in BOTH prod and tests for Python & TypeScript with 0-FP controls, exceptions, schema, ratchet, and strict scaffold", () => {
  const dir = makeTempDir("tectum-w4-broken-imp-");
  try {
    writeFiles(dir, {
      "src/__init__.py": "",
      "src/core/__init__.py": "from .mod import real_fn\n",
      "src/core/mod.py": [
        "CONST_VAL = 1",
        "def real_fn() -> int:",
        "    return 1",
        "def _priv_helper() -> int:",
        "    return 2",
        "class RealCls:",
        "    pass",
        "",
      ].join("\n"),
      "src/core/submod.py": "def sub_fn() -> int:\n    return 3\n",
      "src/core/dyn.py": "def __getattr__(name: str):\n    return name\n",
      "src/app.py": [
        "from src.core import real_fn, submod, missing_from_pkg",
        "from src.core.mod import CONST_VAL, RealCls, _priv_helper, removed_py_fn",
        "from src.core.dyn import anything_dynamic",
        "from os import path",
        "",
      ].join("\n"),
      "tests/test_app.py": [
        "from src.core.mod import real_fn, removed_in_test",
        "def test_smoke():",
        "    assert real_fn() == 1",
        "",
      ].join("\n"),
      "src/ts/leaf.ts": [
        "export function realTsFn(): number { return 1; }",
        "export interface RealType { readonly id: string; }",
        "const privateLocal = 42;",
        "function privateLocalFn(): number { return 99; }",
        "export const EXPORTED_VAL = privateLocal + privateLocalFn();",
        "function localFn(): number { return 2; }",
        "export { localFn as aliasedTsFn };",
        "",
      ].join("\n"),
      "src/ts/barrel/index.ts": "export * from '../leaf.ts';\n",
      "src/ts/dyn.js": "module.exports = createDynamicExports();\n",
      "src/ts/cjs.js": "module.exports = { cjsOk: 1 };\n",
      "src/ts/cjs_guarded.js": [
        "if (typeof module !== 'undefined') {",
        "  module.exports = { condExport: 42 };",
        "}",
        "if (globalThis) {",
        "  exports.guardedProp = 7;",
        "}",
        "",
      ].join("\n"),
      "src/ts/default_only.ts": "export default function defaultOnlyFn(): number { return 9; }\n",
      "src/ts/app.ts": [
        "import { realTsFn, aliasedTsFn, EXPORTED_VAL, type RealType, removedTsFn, privateLocal, privateLocalFn } from './leaf.ts';",
        "import { realTsFn as r2, ghostFromBarrel } from './barrel/index.ts';",
        "import { dynThing } from './dyn.js';",
        "import { cjsOk, cjsMissing } from './cjs.js';",
        "import { condExport, guardedProp } from './cjs_guarded.js';",
        "import defImport, { defaultOnlyFn } from './default_only.ts';",
        "export const OUT = [realTsFn(), aliasedTsFn(), EXPORTED_VAL, r2(), dynThing, cjsOk, cjsMissing, condExport, guardedProp, defImport(), defaultOnlyFn(), removedTsFn, privateLocal, privateLocalFn(), ghostFromBarrel] as unknown as RealType;",
        "",
      ].join("\n"),
      "tests/app.test.ts": [
        "import { realTsFn, removedInTsTest } from '../src/ts/leaf.ts';",
        "export const T = [realTsFn, removedInTsTest];",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      test_roots: ["tests"],
      scan_extensions: [".py", ".ts", ".js"],
      layers: [
        { id: "L_Tests", rank: 1, globs: ["tests/**"], allow: ["L0_Core"] },
        { id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] },
      ],
      hygiene: { forbid_broken_imports: true },
      exceptions: { broken_imports: [] },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    const broken = res.violations.filter((v) => v.rule === "broken_import");
    const hasHit = (file: string, sym: string): boolean =>
      broken.some((v) => v.detail.includes(`${file}:`) && v.detail.includes(`'${sym}'`));

    // RED proofs: Python prod + test, TypeScript prod + test + barrel + CJS + non-exported
    assert.ok(hasHit("src/app.py", "missing_from_pkg"), JSON.stringify(broken));
    assert.ok(hasHit("src/app.py", "removed_py_fn"), JSON.stringify(broken));
    assert.ok(hasHit("tests/test_app.py", "removed_in_test"), JSON.stringify(broken));
    assert.ok(hasHit("src/ts/app.ts", "removedTsFn"), JSON.stringify(broken));
    assert.ok(hasHit("src/ts/app.ts", "privateLocal"), JSON.stringify(broken));
    assert.ok(hasHit("src/ts/app.ts", "privateLocalFn"), JSON.stringify(broken));
    assert.ok(hasHit("src/ts/app.ts", "ghostFromBarrel"), JSON.stringify(broken));
    assert.ok(hasHit("src/ts/app.ts", "cjsMissing"), JSON.stringify(broken));
    assert.ok(hasHit("src/ts/app.ts", "defaultOnlyFn"), JSON.stringify(broken));
    assert.ok(hasHit("tests/app.test.ts", "removedInTsTest"), JSON.stringify(broken));
    // Guarded CJS exports & default import have 0 FP
    assert.ok(!hasHit("src/ts/app.ts", "condExport"), JSON.stringify(broken));
    assert.ok(!hasHit("src/ts/app.ts", "guardedProp"), JSON.stringify(broken));
    assert.equal(broken.length, 10, JSON.stringify(broken));

    // Exceptions suppress + stale_exception fires on unused entry
    const withExc = evaluateContract(
      dir,
      {
        ...contract,
        exceptions: {
          broken_imports: [
            { file: "tests/test_app.py", symbol: "removed_in_test" },
            { file: "tests/app.test.ts", symbol: "removedInTsTest" },
            { file: "src/app.py", symbol: "real_fn" },
          ],
        },
      },
      { useCache: false },
    );
    assert.equal(withExc.debtCounts.broken_imports, 2);
    assert.equal(withExc.violations.filter((v) => v.rule === "broken_import").length, 8);
    assert.ok(withExc.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("exceptions.broken_imports[2]")));

    // Schema fail-closed + ratchet
    const badSchema = evaluateContract(dir, { ...contract, hygiene: { forbid_broken_imports: 123 } }, { useCache: false });
    assert.ok(badSchema.violations.some((v) => v.rule === "hygiene" && v.detail.includes("forbid_broken_imports")));
    const cOld = JSON.stringify(contract);
    assert.ok(checkContractRatchet(cOld, JSON.stringify({ ...contract, hygiene: { forbid_broken_imports: false } })).some((e) => e.includes("forbid_broken_imports")));
    assert.ok(
      checkContractRatchet(cOld, JSON.stringify({ ...contract, exceptions: { broken_imports: [{ file: "src/app.py", symbol: "removed_py_fn" }] } }))
        .some((e) => e.includes("broken_imports")),
    );

    // init --strict enables both forbid_undefined_names and forbid_broken_imports
    const strictDir = makeTempDir("tectum-w4-strict-init-");
    try {
      writeFiles(strictDir, { "src/app.py": "def main() -> int:\n    return 0\n" });
      initProject(strictDir, { lang: "python", strict: true });
      const strictContract = loadContract(strictDir);
      const hh = strictContract.hygiene as JsonObject;
      assert.equal(hh.forbid_undefined_names, true);
      assert.equal(hh.forbid_broken_imports, true);
    } finally {
      fs.rmSync(strictDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 4.4 (REM-030): executable code in __init__.py / index.ts keeps called functions live while pure re-export barrels still flag dead exports", () => {
  const dir = makeTempDir("tectum-w4-barrel-");
  try {
    writeFiles(dir, {
      "src/__init__.py": "",
      "src/pure_pkg/__init__.py": "from .mod import dead_pure_reexport\n__all__ = ['dead_pure_reexport']\n",
      "src/pure_pkg/mod.py": "def dead_pure_reexport() -> int:\n    return 1\n",
      "src/exec_pkg/__init__.py": [
        "from .mod import used_top_call, used_in_init_fn, dead_reexport_in_exec",
        "BOOT_VAL = used_top_call()",
        "def bootstrap() -> int:",
        "    return used_in_init_fn() + BOOT_VAL",
        "",
      ].join("\n"),
      "src/exec_pkg/mod.py": [
        "def used_top_call() -> int:",
        "    return 10",
        "def used_in_init_fn() -> int:",
        "    return 20",
        "def dead_reexport_in_exec() -> int:",
        "    return 30",
        "",
      ].join("\n"),
      "src/cli.py": [
        "from src.exec_pkg import bootstrap",
        "from src.pure_pkg import dead_pure_reexport",
        "def run() -> int:",
        "    return bootstrap()",
        "",
      ].join("\n"),
      "src/ts_pkg/mod.ts": [
        "export function usedFromTsBarrel(): number { return 1; }",
        "export function deadReexportTs(): number { return 2; }",
        "",
      ].join("\n"),
      "src/ts_pkg/index.ts": [
        "import { usedFromTsBarrel, deadReexportTs } from './mod.ts';",
        "export { deadReexportTs };",
        "export function initTsPkg(): number { return usedFromTsBarrel(); }",
        "",
      ].join("\n"),
      "src/cli.ts": [
        "import { initTsPkg } from './ts_pkg/index.ts';",
        "export function main(): number { return initTsPkg(); }",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L0_Lib", rank: 0, globs: ["src/pure_pkg/**", "src/exec_pkg/**", "src/ts_pkg/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/**"], allow: ["L0_Lib"] },
      ],
      entry_doors: ["src/cli.py", "src/cli.ts"],
      hygiene: {
        strict_entry_doors: true,
        forbid_unused_exports_layers: ["L0_Lib"],
      },
    };

    // Note: src/cli.py imported dead_pure_reexport into an entry_door (which activates top imports of entry_door),
    // so remove dead_pure_reexport from cli.py to verify pure barrel alone doesn't keep it alive.
    writeFiles(dir, {
      "src/cli.py": [
        "import src.pure_pkg",
        "from src.exec_pkg import bootstrap",
        "def run() -> int:",
        "    return bootstrap()",
        "",
      ].join("\n"),
    });

    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    const unused = res.violations.filter((v) => v.rule === "unused_export");

    // RED: pure re-export barrels & uncalled re-exports still flagged
    assert.ok(unused.some((v) => v.detail.includes("'dead_pure_reexport'")), JSON.stringify(unused));
    assert.ok(unused.some((v) => v.detail.includes("'dead_reexport_in_exec'")), JSON.stringify(unused));
    assert.ok(unused.some((v) => v.detail.includes("'deadReexportTs'")), JSON.stringify(unused));

    // GREEN: executable __init__.py / index.ts calls keep callees alive
    assert.ok(!unused.some((v) => v.detail.includes("'used_top_call'")), JSON.stringify(unused));
    assert.ok(!unused.some((v) => v.detail.includes("'used_in_init_fn'")), JSON.stringify(unused));
    assert.ok(!unused.some((v) => v.detail.includes("'usedFromTsBarrel'")), JSON.stringify(unused));
    assert.equal(unused.length, 3, JSON.stringify(unused));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 4.5 (REM-007 & REM-016): short exact function clones (>=6 LOC) caught by forbid_function_clones with 0-FP; diverging_regex_constant yellow advisory fires and clears when unified", () => {
  const dir = makeTempDir("tectum-w4-clones-regex-");
  try {
    writeFiles(dir, {
      "src/__init__.py": "",
      "src/a.py": [
        "import re",
        "DOI_RE = re.compile(r'10\\.\\d+/alpha')",
        "RAW_RE = re.compile(r'\\s+alpha')",
        "PATENT_PDF_URL_RE = re.compile(r'https://patents\\.example/\\d+')",
        "UNIT_LABEL_RE = re.compile(r'[a-z]+_unit')",
        "",
        "def normalize_first(raw: str) -> str:",
        "    \"\"\"First docstring.\"\"\"",
        "    cleaned = raw.strip().lower()",
        "    if not cleaned:",
        "        return 'empty'",
        "    parts = cleaned.split(':')",
        "    joined = '-'.join(parts)",
        "    return joined",
        "",
        "def distinct_short(raw: str) -> str:",
        "    cleaned = raw.strip().upper()",
        "    if not cleaned:",
        "        return 'none'",
        "    parts = cleaned.split('/')",
        "    joined = '_'.join(parts)",
        "    return joined",
        "",
        "def extract_xlsx_core_xml_bytes(blob: bytes) -> bytes:",
        "    if not blob:",
        "        return b''",
        "    header = blob[:4]",
        "    if header != b'PK\\x03\\x04':",
        "        return b''",
        "    marker = blob.find(b'docProps/core.xml')",
        "    if marker < 0:",
        "        return b''",
        "    return blob[marker:]",
        "",
        "def extract_ooxml_core_xml_bytes(blob: bytes) -> bytes:",
        "    if not blob:",
        "        return b''",
        "    header = blob[:4]",
        "    if header != b'PK\\x03\\x04':",
        "        return b''",
        "    marker = blob.find(b'docProps/core.xml')",
        "    if marker < 0:",
        "        return b''",
        "    return blob[marker:]",
        "",
      ].join("\n"),
      "src/b.py": [
        "import re",
        "_SC_EXPOSURE_DOI_RE = re.compile(r'10\\.\\d{4,9}/beta')",
        "RAW_PATTERN = re.compile(r'\\t+beta')",
        "PUBPEER_URL_RE = re.compile(r'https://pubpeer\\.com/\\w+')",
        "PEER_REVIEW_LABEL_RE = re.compile(r'review_[0-9]+')",
        "",
        "def normalize_second(raw: str) -> str:",
        "    # Different comment and whitespace",
        "    cleaned = raw.strip().lower()",
        "    if not cleaned:",
        "        return 'empty'",
        "    parts = cleaned.split(':')",
        "    joined = '-'.join(parts)",
        "    return joined",
        "",
      ].join("\n"),
      "src/a.ts": [
        "export const TOKEN_RE = /[a-z]+_tok_a/i;",
        "export function formatFirst(raw: string): string {",
        "  // first comment",
        "  const cleaned = raw.trim().toLowerCase();",
        "  if (!cleaned) {",
        "    return 'empty';",
        "  }",
        "  const parts = cleaned.split(':');",
        "  return parts.join('-');",
        "}",
        "",
      ].join("\n"),
      "src/b.ts": [
        "const _INTERNAL_TOKEN_RE = /[a-z0-9._]+_tok_b/i;",
        "export const USE_INTERNAL = _INTERNAL_TOKEN_RE.source;",
        "export function formatSecond(raw: string): string {",
        "  /* different comment */",
        "  const cleaned = raw.trim().toLowerCase();",
        "  if (!cleaned) {",
        "    return \"empty\";",
        "  }",
        "  const parts = cleaned.split(':');",
        "  return parts.join('-');",
        "}",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts"],
      layers: [{ id: "L0_Core", rank: 0, globs: ["src/**"], allow: [] }],
      dedup: {
        forbid_function_clones: true,
        min_clone_loc: 15,
        min_clone_shingles: 25,
        min_clone_jaccard: 0.55,
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    const clones = res.violations.filter((v) => v.rule === "function_clone");
    assert.equal(clones.length, 3, JSON.stringify(clones));
    assert.ok(clones.some((v) => v.detail.includes("normalize_second") && v.detail.includes("normalize_first") && v.detail.includes("100%")), JSON.stringify(clones));
    assert.ok(clones.some((v) => v.detail.includes("extract_ooxml_core_xml_bytes") && v.detail.includes("extract_xlsx_core_xml_bytes") && v.detail.includes("100%")), JSON.stringify(clones));
    assert.ok(clones.some((v) => v.detail.includes("formatSecond") && v.detail.includes("formatFirst") && v.detail.includes("100%")), JSON.stringify(clones));
    // Distinct short function has 0 FP
    assert.ok(!clones.some((v) => v.detail.includes("distinct_short")), JSON.stringify(clones));

    // Diverging regex advisories fire for DOI_RE (public vs private _SC_EXPOSURE_DOI_RE) & TOKEN_RE (export vs unexported _INTERNAL_TOKEN_RE), ignore generic RAW_RE / URL_RE / LABEL_RE
    const regexAdvs = (res.advisories ?? []).filter((a) => a.kind === "diverging_regex_constant");
    assert.equal(regexAdvs.length, 2, JSON.stringify(regexAdvs));
    assert.ok(regexAdvs.some((a) => a.detail.includes("*_DOI_RE") && a.detail.includes("_SC_EXPOSURE_DOI_RE")), JSON.stringify(regexAdvs));
    assert.ok(regexAdvs.some((a) => a.detail.includes("*_TOKEN_RE") && a.detail.includes("_INTERNAL_TOKEN_RE")), JSON.stringify(regexAdvs));
    assert.ok(!regexAdvs.some((a) => a.detail.includes("RAW_RE") || a.detail.includes("URL_RE") || a.detail.includes("LABEL_RE")), JSON.stringify(regexAdvs));

    // Unifying clones + unifying regexes -> GREEN with 0 advisories
    writeFiles(dir, {
      "src/a.py": "import re\nDOI_RE = re.compile(r'10\\.\\d+/alpha')\n",
      "src/b.py": "from src.a import DOI_RE\n_SC_EXPOSURE_DOI_RE = DOI_RE\n",
      "src/b.ts": "const _INTERNAL_TOKEN_RE = /[a-z]+_tok_a/i;\nexport const USE_INTERNAL = _INTERNAL_TOKEN_RE.source;\n",
    });
    const clean = evaluateContract(dir, contract, { useCache: false });
    assert.equal(clean.ok, true, JSON.stringify(clean.violations));
    assert.equal((clean.advisories ?? []).filter((a) => a.kind === "diverging_regex_constant").length, 0, JSON.stringify(clean.advisories));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave 4.6 (REM-011 & REM-012): hardcoded user paths in coupled_extra_globs fail closed and untestable_layer advisory fires until layer is added to test layer allow", () => {
  const dir = makeTempDir("tectum-w4-docs-layers-");
  try {
    writeFiles(dir, {
      "src/core/a.py": "def fn_a() -> int:\n    return 1\n",
      "src/app/main.py": "from src.core.a import fn_a\ndef run() -> int:\n    return fn_a()\n",
      "tests/test_a.py": "from src.core.a import fn_a\ndef test_a():\n    assert fn_a() == 1\n",
      "docs/runbook.md": [
        "# Runbook",
        "Relative link: [guide](./guide.md)",
        "Example placeholder 1: /Users/example/demo/",
        "Example placeholder 2: file:///Users/example/demo.json",
        "Example placeholder 3: file:///home/user/demo.json",
        "Personal leak 1: /Users/alice/projects/secret.txt",
        "Personal leak 2: [artifact](file:///mnt/nvme/private/output.json)",
        "",
      ].join("\n"),
      "docs/binary.bin": Buffer.from([0x00, 0x01, 0x2f, 0x55, 0x73, 0x65, 0x72, 0x73, 0x2f, 0x61, 0x6c, 0x69, 0x63, 0x65, 0x2f]),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      test_roots: ["tests"],
      scan_extensions: [".py"],
      coupled_extra_globs: ["docs/**"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/app/**"], allow: ["L0_Core"] },
        { id: "L3_Tests", rank: 2, globs: ["tests/**"], allow: ["L0_Core"] },
      ],
      hygiene: { forbid_hardcoded_user_paths: true },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, false);
    const leaks = res.violations.filter((v) => v.rule === "hardcoded_user_path");
    assert.equal(leaks.length, 2, JSON.stringify(leaks));
    assert.ok(leaks.some((v) => v.detail.includes("docs/runbook.md:6") && v.detail.includes("/Users/alice/")), JSON.stringify(leaks));
    assert.ok(leaks.some((v) => v.detail.includes("docs/runbook.md:7") && v.detail.includes("file:///mnt/nvme/")), JSON.stringify(leaks));
    // Binary file skipped safely
    assert.ok(!leaks.some((v) => v.detail.includes("binary.bin")), JSON.stringify(leaks));

    // Untestable layer advisory fires for L1_App (not in L3_Tests.allow)
    const untestable = (res.advisories ?? []).filter((a) => a.kind === "untestable_layer");
    assert.equal(untestable.length, 1, JSON.stringify(untestable));
    assert.ok(untestable[0]!.detail.includes("'L1_App'") && untestable[0]!.detail.includes("'L3_Tests'"), untestable[0]!.detail);

    // Clean docs -> gate passes (ok: true), advisory remains non-blocking until L1_App is added to L3_Tests.allow
    writeFiles(dir, {
      "docs/runbook.md": "# Runbook\nRelative link: [guide](./guide.md)\n",
    });
    const cleanDocs = evaluateContract(dir, contract, { useCache: false });
    assert.equal(cleanDocs.ok, true, JSON.stringify(cleanDocs.violations));
    assert.equal((cleanDocs.advisories ?? []).filter((a) => a.kind === "untestable_layer").length, 1);

    // Add L1_App to L3_Tests.allow -> untestable_layer advisory disappears
    const testableContract: JsonObject = {
      ...contract,
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/app/**"], allow: ["L0_Core"] },
        { id: "L3_Tests", rank: 2, globs: ["tests/**"], allow: ["L0_Core", "L1_App"] },
      ],
    };
    const fullyClean = evaluateContract(dir, testableContract, { useCache: false });
    assert.equal(fullyClean.ok, true, JSON.stringify(fullyClean.violations));
    assert.equal((fullyClean.advisories ?? []).filter((a) => a.kind === "untestable_layer").length, 0, JSON.stringify(fullyClean.advisories));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
