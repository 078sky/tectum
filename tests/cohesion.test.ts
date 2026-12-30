import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { checkContractRatchet } from "../src/core/ratchet.ts";
import { evaluateContract } from "../src/engine/gate.ts";

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf-8");
  }
}

test("forbid_low_cohesion_modules detects grab-bag modules across TypeScript, Python, and C++/Metal with 0 FP on cohesive cores", () => {
  // 1. TypeScript: RED grab-bag vs GREEN cohesive core + barrel re-export
  const tsTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cohesion-ts-"));
  try {
    writeFiles(tsTmp, {
      "src/lib/grab_bag.ts": [
        "export function parseIsoDate(s: string): number { return s.length; }",
        "export function hashToken(s: string): string { return s + '_h'; }",
        "export function retryDelayMs(n: number): number { return n * 100; }",
      ].join("\n"),
      "src/lib/cohesive.ts": [
        "function coreHelper(x: number): number { return x + 1; }",
        "export function encodeA(x: number): number { return coreHelper(x) * 2; }",
        "export function encodeB(x: number): number { return coreHelper(x) * 3; }",
        "export function encodeC(x: number): number { return coreHelper(x) * 4; }",
      ].join("\n"),
      "src/lib/index.ts": [
        'export { encodeA, encodeB, encodeC } from "./cohesive.ts";',
      ].join("\n"),
      "src/app/d1.ts": 'import { parseIsoDate } from "../lib/grab_bag.ts"; import { encodeA } from "../lib/cohesive.ts"; export const a = parseIsoDate("x") + encodeA(1);',
      "src/app/d2.ts": 'import { parseIsoDate } from "../lib/grab_bag.ts"; import { encodeA } from "../lib/cohesive.ts"; export const b = parseIsoDate("y") + encodeA(2);',
      "src/app/h1.ts": 'import { hashToken } from "../lib/grab_bag.ts"; import { encodeB } from "../lib/cohesive.ts"; export const c = hashToken("x") + String(encodeB(1));',
      "src/app/h2.ts": 'import { hashToken } from "../lib/grab_bag.ts"; import { encodeB } from "../lib/cohesive.ts"; export const d = hashToken("y") + String(encodeB(2));',
      "src/app/r1.ts": 'import { retryDelayMs } from "../lib/grab_bag.ts"; import { encodeC } from "../lib/cohesive.ts"; export const e = retryDelayMs(1) + encodeC(1);',
      "src/app/r2.ts": 'import { retryDelayMs } from "../lib/grab_bag.ts"; import { encodeC } from "../lib/cohesive.ts"; export const f = retryDelayMs(2) + encodeC(2);',
    });
    const tsContract = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      layers: [
        { id: "L0_Lib", rank: 0, globs: ["src/lib/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/app/**"], allow: ["L0_Lib"] },
      ],
      hygiene: { forbid_low_cohesion_modules: true },
    };
    const res = evaluateContract(tsTmp, tsContract);
    assert.equal(res.ok, false);
    const hits = res.violations.filter((v) => v.rule === "low_cohesion_module");
    assert.equal(hits.length, 1, JSON.stringify(res.violations));
    assert.ok(hits[0]!.detail.includes("src/lib/grab_bag.ts"), hits[0]!.detail);
    assert.ok(hits[0]!.detail.includes("3 disjoint clusters"), hits[0]!.detail);
    // Cohesive module (shared internal coreHelper) and barrel index.ts must NOT fire!
    assert.ok(!hits.some((v) => v.detail.includes("cohesive.ts") || v.detail.includes("index.ts")));
  } finally {
    fs.rmSync(tsTmp, { recursive: true, force: true });
  }

  // 2. Python: RED grab-bag helpers.py -> GREEN after splitting
  const pyTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cohesion-py-"));
  try {
    writeFiles(pyTmp, {
      "src/lib/helpers.py": [
        "def parse_date(s: str) -> int: return len(s)",
        "def hash_secret(s: str) -> str: return s + '!'",
        "def retry_delay(n: int) -> int: return n * 10",
      ].join("\n"),
      "src/app/d1.py": "from src.lib.helpers import parse_date\nX = parse_date('a')\n",
      "src/app/d2.py": "from src.lib.helpers import parse_date\nY = parse_date('b')\n",
      "src/app/h1.py": "from src.lib.helpers import hash_secret\nA = hash_secret('a')\n",
      "src/app/h2.py": "from src.lib.helpers import hash_secret\nB = hash_secret('b')\n",
      "src/app/r1.py": "from src.lib.helpers import retry_delay\nP = retry_delay(1)\n",
      "src/app/r2.py": "from src.lib.helpers import retry_delay\nQ = retry_delay(2)\n",
    });
    const pyContract = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      layers: [
        { id: "L0_Lib", rank: 0, globs: ["src/lib/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/app/**"], allow: ["L0_Lib"] },
      ],
      hygiene: { forbid_low_cohesion_modules: true },
    };
    const pyRed = evaluateContract(pyTmp, pyContract);
    assert.equal(pyRed.ok, false);
    assert.ok(
      pyRed.violations.some((v) => v.rule === "low_cohesion_module" && v.detail.includes("src/lib/helpers.py")),
      JSON.stringify(pyRed.violations),
    );
  } finally {
    fs.rmSync(pyTmp, { recursive: true, force: true });
  }

  // 3. C++/Metal: RED grab-bag common.metalh -> GREEN after splitting into focused .metalh files
  const cppTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cohesion-cpp-"));
  try {
    writeFiles(cppTmp, {
      "src/shaders/common.metalh": [
        "#pragma once",
        "#include <metal_stdlib>",
        "namespace sh {",
        "inline void bitonic_sort(int n) { (void)n; }",
        "inline float wht32(float v) { return v * 0.5f; }",
        "inline int quant_q8(float v) { return int(v); }",
        "}",
      ].join("\n"),
      "src/shaders/s1.metal": '#include "common.metalh"\nkernel void k_s1() { sh::bitonic_sort(64); }\n',
      "src/shaders/s2.metal": '#include "common.metalh"\nkernel void k_s2() { sh::bitonic_sort(128); }\n',
      "src/shaders/w1.metal": '#include "common.metalh"\nkernel void k_w1() { sh::wht32(1.0f); }\n',
      "src/shaders/w2.metal": '#include "common.metalh"\nkernel void k_w2() { sh::wht32(2.0f); }\n',
      "src/shaders/q1.metal": '#include "common.metalh"\nkernel void k_q1() { sh::quant_q8(1.0f); }\n',
      "src/shaders/q2.metal": '#include "common.metalh"\nkernel void k_q2() { sh::quant_q8(2.0f); }\n',
    });
    const cppContract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [{ id: "L0_Shaders", rank: 0, globs: ["src/shaders/**"], allow: [] }],
      hygiene: { forbid_low_cohesion_modules: true },
    };
    const cppRed = evaluateContract(cppTmp, cppContract);
    assert.equal(cppRed.ok, false);
    assert.ok(
      cppRed.violations.some((v) => v.rule === "low_cohesion_module" && v.detail.includes("src/shaders/common.metalh")),
      JSON.stringify(cppRed.violations),
    );

    // Split common.metalh into 3 focused .metalh files -> GREEN!
    fs.unlinkSync(path.join(cppTmp, "src/shaders/common.metalh"));
    writeFiles(cppTmp, {
      "src/shaders/sort.metalh": "#pragma once\nnamespace sh { inline void bitonic_sort(int n) { (void)n; } }\n",
      "src/shaders/wht.metalh": "#pragma once\nnamespace sh { inline float wht32(float v) { return v * 0.5f; } }\n",
      "src/shaders/quant.metalh": "#pragma once\nnamespace sh { inline int quant_q8(float v) { return int(v); } }\n",
      "src/shaders/s1.metal": '#include "sort.metalh"\nkernel void k_s1() { sh::bitonic_sort(64); }\n',
      "src/shaders/s2.metal": '#include "sort.metalh"\nkernel void k_s2() { sh::bitonic_sort(128); }\n',
      "src/shaders/w1.metal": '#include "wht.metalh"\nkernel void k_w1() { sh::wht32(1.0f); }\n',
      "src/shaders/w2.metal": '#include "wht.metalh"\nkernel void k_w2() { sh::wht32(2.0f); }\n',
      "src/shaders/q1.metal": '#include "quant.metalh"\nkernel void k_q1() { sh::quant_q8(1.0f); }\n',
      "src/shaders/q2.metal": '#include "quant.metalh"\nkernel void k_q2() { sh::quant_q8(2.0f); }\n',
    });
    const cppGreen = evaluateContract(cppTmp, cppContract);
    assert.equal(cppGreen.ok, true, JSON.stringify(cppGreen.violations));
  } finally {
    fs.rmSync(cppTmp, { recursive: true, force: true });
  }

  // 4. Ratchet anti-weakening: disabling forbid_low_cohesion_modules or raising thresholds above default must fail closed
  const baseC = JSON.stringify({
    schema_version: 2,
    layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }],
    hygiene: { forbid_low_cohesion_modules: true },
  });
  const weakFlag = JSON.stringify({
    schema_version: 2,
    layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }],
    hygiene: { forbid_low_cohesion_modules: false },
  });
  const weakThreshold = JSON.stringify({
    schema_version: 2,
    layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }],
    hygiene: { forbid_low_cohesion_modules: true, min_cohesion_fan_in: 50, max_cohesion_components: 10 },
  });
  assert.ok(checkContractRatchet(baseC, weakFlag).some((e) => e.includes("forbid_low_cohesion_modules")));
  const threshErrs = checkContractRatchet(baseC, weakThreshold);
  assert.ok(threshErrs.some((e) => e.includes("min_cohesion_fan_in")), JSON.stringify(threshErrs));
  assert.ok(threshErrs.some((e) => e.includes("max_cohesion_components")), JSON.stringify(threshErrs));
});
