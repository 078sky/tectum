import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { emptyFileInfo, type JsonObject } from "../src/core/ir.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { matchAreaFiles, renderArea, renderFlow } from "../src/engine/views.ts";
import { emptyBatchResult, type LanguageExtractor } from "../src/extractors/protocol.ts";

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

test("Wave8 #1: unsupported contract.languages and scan_extensions fail closed instead of silently skipping files", () => {
  const dir = makeTempDir("tectum-w8-lang-");
  try {
    writeFiles(dir, {
      "Sources/Core.swift": "public struct Engine { public let x: Int }\n",
      "tools/helper.py": "def ping() -> int:\n    return 1\n",
    });

    // Mixed [python, swift] MUST fail closed with contract_schema (never silently pass while ignoring .swift!)
    const mixedContract: JsonObject = {
      schema_version: 2,
      languages: ["python", "swift"],
      scan_roots: ["Sources", "tools"],
      scan_extensions: [".swift", ".py"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["Sources/**"], allow: [] },
        { id: "L1_Tools", rank: 1, globs: ["tools/**"], allow: ["L0_Core"] },
      ],
    };
    const mixedRes = evaluateContract(dir, mixedContract, { useCache: false });
    assert.equal(mixedRes.ok, false, "mixed contract with unsupported 'swift' must fail closed");
    assert.ok(
      mixedRes.violations.some((v) => v.rule === "contract_schema" && v.detail.includes("swift")),
      `expected contract_schema for 'swift', got: ${JSON.stringify(mixedRes.violations)}`,
    );
    assert.ok(
      mixedRes.violations.some((v) => v.rule === "contract_schema" && v.detail.includes(".swift")),
      `expected contract_schema for '.swift', got: ${JSON.stringify(mixedRes.violations)}`,
    );

    // Swift-only contract MUST report unsupported language instead of misleading scan_zero_files
    const swiftOnly: JsonObject = {
      schema_version: 2,
      languages: ["swift"],
      scan_roots: ["Sources"],
      scan_extensions: [".swift"],
      layers: [{ id: "L0_Core", rank: 0, globs: ["Sources/**"], allow: [] }],
    };
    const swiftRes = evaluateContract(dir, swiftOnly, { useCache: false });
    assert.equal(swiftRes.ok, false);
    assert.ok(
      swiftRes.violations.some((v) => v.rule === "contract_schema" && v.detail.includes("swift")),
      `expected contract_schema for 'swift', got: ${JSON.stringify(swiftRes.violations)}`,
    );
    assert.ok(
      !swiftRes.violations.some((v) => v.rule === "scan_zero_files"),
      `should not emit misleading scan_zero_files when language is unsupported: ${JSON.stringify(swiftRes.violations)}`,
    );

    // Unsupported extension in scan_extensions with valid language MUST fail closed
    const badExt: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["tools"],
      scan_extensions: [".py", ".rs"],
      layers: [{ id: "L1_Tools", rank: 0, globs: ["tools/**"], allow: [] }],
    };
    const badExtRes = evaluateContract(dir, badExt, { useCache: false });
    assert.equal(badExtRes.ok, false);
    assert.ok(
      badExtRes.violations.some((v) => v.rule === "contract_schema" && v.detail.includes(".rs")),
      `expected contract_schema for '.rs', got: ${JSON.stringify(badExtRes.violations)}`,
    );

    // Custom programmatic extractor remains accepted
    writeFiles(dir, { "custom/a.demo": "demo\n" });
    const customEx: LanguageExtractor = {
      name: "demo",
      extensions: [".demo"],
      parserLabel: "demo-test",
      extractBatch(_root, rels) {
        const res = emptyBatchResult();
        for (const r of rels) {
          const fi = emptyFileInfo(r, 1, "demo\n", "demo");
          fi.layer = "L0_Demo";
          res.files[r] = fi;
        }
        return res;
      },
      parseSource(src, rel) {
        return emptyFileInfo(rel, 1, src, "demo");
      },
      stripCommentsAndStrings(src) {
        return src;
      },
    };
    const customContract: JsonObject = {
      schema_version: 2,
      languages: ["demo"],
      scan_roots: ["custom"],
      scan_extensions: [".demo"],
      layers: [{ id: "L0_Demo", rank: 0, globs: ["custom/**"], allow: [] }],
    };
    const customRes = evaluateContract(dir, customContract, { useCache: false, extractors: [customEx] });
    assert.equal(customRes.ok, true, JSON.stringify(customRes.violations));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave8 #2: C++20/ObjC++ function-local static & thread_local state tracks reads and writes accurately with cache parity", () => {
  const dir = makeTempDir("tectum-w8-cpp-static-");
  try {
    writeFiles(dir, {
      "src/stateful.mm": [
        "#include <atomic>",
        "namespace demo::metal {",
        "void apply_qos_once() noexcept {",
        "  thread_local bool done = false;",
        "  if (done) {",
        "    return;",
        "  }",
        "  done = true;",
        "}",
        "std::atomic<int>& spin_budget() noexcept {",
        "  static std::atomic<int> budget{5};",
        "  return budget;",
        "}",
        "} // namespace demo::metal",
        "",
      ].join("\n"),
    });
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      scan_extensions: [".mm"],
      layers: [{ id: "L0_Metal", rank: 0, globs: ["src/**"], allow: [] }],
    };
    const cold = buildRepoGraph(dir, contract, { useCache: false });
    const warm1 = buildRepoGraph(dir, contract, { useCache: true });
    const warm2 = buildRepoGraph(dir, contract, { useCache: true });
    assert.deepEqual(warm1, cold, "cold vs warm1 C++ GraphIR must be identical");
    assert.deepEqual(warm2, cold, "cold vs warm2 C++ GraphIR must be identical");

    const doneSt = cold.states.find((s) => s.name === "demo::metal::apply_qos_once::done");
    assert.ok(doneSt, `missing apply_qos_once::done in ${JSON.stringify(cold.states.map((s) => s.name))}`);
    assert.ok(doneSt.readers.some((r) => r.line === 5), `expected read at line 5, got ${JSON.stringify(doneSt.readers)}`);
    assert.ok(doneSt.writers.some((w) => w.line === 8), `expected write at line 8, got ${JSON.stringify(doneSt.writers)}`);

    const budgetSt = cold.states.find((s) => s.name === "demo::metal::spin_budget::budget");
    assert.ok(budgetSt, `missing spin_budget::budget in ${JSON.stringify(cold.states.map((s) => s.name))}`);
    assert.ok(budgetSt.readers.some((r) => r.line === 12), `expected read at line 12, got ${JSON.stringify(budgetSt.readers)}`);

    const flowTxt = renderFlow(cold);
    assert.match(flowTxt, /apply_qos_once::done[\s\S]*READ\[1\]:\s+src\/stateful\.mm:demo::metal::apply_qos_once/);
    assert.match(flowTxt, /spin_budget::budget[\s\S]*READ\[1\]:\s+src\/stateful\.mm:demo::metal::spin_budget/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave8 #3: Python bodyLoc and tokenShingles exclude multi-line def signatures and leading docstrings", () => {
  const dir = makeTempDir("tectum-w8-py-bodyloc-");
  try {
    writeFiles(dir, {
      "pkg/alpha.py": [
        "def compute_alpha(",
        "    tensor_a: list[float],",
        "    tensor_b: list[float],",
        "    scale_factor: float = 1.0,",
        "    bias_offset: float = 0.0,",
        "    clamp_min: float = -10.0,",
        "    clamp_max: float = 10.0,",
        "    use_fp16: bool = False,",
        "    strict_mode: bool = True,",
        "    debug_tag: str = 'alpha',",
        "    max_steps: int = 32,",
        ") -> float:",
        '    """Compute weighted alpha metric.',
        "",
        "    Args:",
        "        tensor_a: input vector A",
        "        tensor_b: input vector B",
        "        scale_factor: multiplier",
        '    """',
        "    acc = bias_offset",
        "    for x, y in zip(tensor_a, tensor_b):",
        "        val = (x * y) * scale_factor",
        "        acc += max(clamp_min, min(clamp_max, val))",
        "    return acc / max(1, max_steps)",
        "",
        "def shared_algo_one(items: list[int]) -> int:",
        "    total = 0",
        "    seen: set[int] = set()",
        "    for idx, val in enumerate(items):",
        "        if val < 0:",
        "            continue",
        "        key = (val * 31 + idx) % 997",
        "        if key in seen:",
        "            total -= val",
        "        else:",
        "            seen.add(key)",
        "            total += val * 2",
        "    if total > 1000:",
        "        total = total // 2",
        "    elif total < -1000:",
        "        total = -total",
        "    bonus = len(seen) * 3",
        "    return total + bonus",
        "",
      ].join("\n"),
      "pkg/beta.py": [
        "def compute_beta(",
        "    tensor_a: list[float],",
        "    tensor_b: list[float],",
        "    scale_factor: float = 1.0,",
        "    bias_offset: float = 0.0,",
        "    clamp_min: float = -10.0,",
        "    clamp_max: float = 10.0,",
        "    use_fp16: bool = False,",
        "    strict_mode: bool = True,",
        "    debug_tag: str = 'beta',",
        "    max_steps: int = 32,",
        ") -> float:",
        '    """Compute weighted beta metric.',
        "",
        "    Args:",
        "        tensor_a: input vector A",
        "        tensor_b: input vector B",
        "        scale_factor: multiplier",
        '    """',
        "    if not strict_mode or use_fp16:",
        "        return 0.0",
        "    peaks = [abs(v) for v in tensor_a if v > 0]",
        "    span = (max(peaks) - min(peaks)) if peaks else 1.0",
        "    return span + float(len(debug_tag))",
        "",
        "def shared_algo_two(",
        "    items: list[int],",
        "    unused_flag: bool = False,",
        "    label: str = 'two',",
        "    retries: int = 3,",
        ") -> int:",
        '    """Long multi-line docstring that must NOT dilute body clone score.',
        "",
        "    Details line 1.",
        "    Details line 2.",
        '    """',
        "    total = 0",
        "    seen: set[int] = set()",
        "    for idx, val in enumerate(items):",
        "        if val < 0:",
        "            continue",
        "        key = (val * 31 + idx) % 997",
        "        if key in seen:",
        "            total -= val",
        "        else:",
        "            seen.add(key)",
        "            total += val * 2",
        "    if total > 1000:",
        "        total = total // 2",
        "    elif total < -1000:",
        "        total = -total",
        "    bonus = len(seen) * 3",
        "    return total + bonus",
        "",
      ].join("\n"),
    });
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [{ id: "L0_Pkg", rank: 0, globs: ["pkg/**"], allow: [] }],
      dedup: { forbid_function_clones: true, min_clone_loc: 15, min_clone_shingles: 25, min_clone_jaccard: 0.45 },
    };
    const graph = buildRepoGraph(dir, contract, { useCache: false });
    const alphaFn = graph.files["pkg/alpha.py"]!.functions.find((f) => f.name === "compute_alpha")!;
    assert.equal(alphaFn.loc, 24);
    assert.equal(alphaFn.effectiveLoc, 24);
    assert.equal(alphaFn.bodyLoc, 5, `bodyLoc should be 5 executable lines, not ${alphaFn.bodyLoc}`);

    const gate = evaluateContract(dir, contract, { useCache: false });
    const cloneMsgs = gate.violations.filter((v) => v.rule === "function_clone").map((v) => v.detail);
    assert.ok(
      !cloneMsgs.some((m) => m.includes("compute_beta") || m.includes("compute_alpha")),
      `identical signatures with different 5L bodies must NOT trigger function_clone: ${JSON.stringify(cloneMsgs)}`,
    );
    const realClone = cloneMsgs.find((m) => m.includes("shared_algo_two") && m.includes("shared_algo_one"));
    assert.ok(realClone, `expected true clone shared_algo_two/shared_algo_one in ${JSON.stringify(cloneMsgs)}`);
    assert.match(realClone!, /100% structural clone/, `different signature/docstring must not dilute 100% identical body: ${realClone}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave8 #4 & #5: C++ qualified type queries do not flood fields in flow/area, and file::sym filters area files", () => {
  const dir = makeTempDir("tectum-w8-views-");
  try {
    writeFiles(dir, {
      "src/config.hpp": [
        "#pragma once",
        "namespace demo::cfg {",
        "struct BigConfig {",
        "  int f1; int f2; int f3; int f4; int f5;",
        "  int f6; int f7; int f8; double alpha_ratio; double beta_ratio;",
        "};",
        "} // namespace demo::cfg",
        "",
      ].join("\n"),
      "src/a.cpp": "namespace demo { int only_in_a() { return 1; } }\n",
      "src/b.cpp": "namespace demo { int only_in_b() { return 2; } }\n",
    });
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      scan_extensions: [".hpp", ".cpp"],
      layers: [{ id: "L0_Src", rank: 0, globs: ["src/**"], allow: [] }],
    };
    const graph = buildRepoGraph(dir, contract, { useCache: false });

    // #4a: flow on C++ qualified type must NOT dump all 10 struct fields into Definitions
    const flowType = renderFlow(graph, "demo::cfg::BigConfig");
    assert.match(flowType, /## Definitions \(1\)/, `qualified C++ type query flooded definitions:\n${flowType}`);
    assert.ok(!flowType.includes("field demo::cfg::BigConfig.f1"), flowType);

    // #4b: flow on explicit Owner.field or Owner::field MUST still find that field
    const flowFieldDot = renderFlow(graph, "BigConfig.alpha_ratio");
    assert.match(flowFieldDot, /field demo::cfg::BigConfig\.alpha_ratio/);
    const flowFieldCol = renderFlow(graph, "demo::cfg::BigConfig::alpha_ratio");
    assert.match(flowFieldCol, /field demo::cfg::BigConfig\.alpha_ratio/);

    // #4c: area on struct with >8 fields must NOT spill fields 9+ as standalone lines
    const areaType = renderArea(graph, "BigConfig");
    assert.ok(areaType.includes("struct demo::cfg::BigConfig"), areaType);
    assert.ok(!areaType.includes("field demo::cfg::BigConfig.alpha_ratio"), `area spilled fields 9+:\n${areaType}`);
    assert.ok(!areaType.includes("field demo::cfg::BigConfig.beta_ratio"), `area spilled fields 9+:\n${areaType}`);

    // #4d: area on explicit field query still finds alpha_ratio
    const areaField = renderArea(graph, "BigConfig.alpha_ratio");
    assert.match(areaField, /alpha_ratio/);

    // #5: matchAreaFiles honors symPart on file::sym queries
    assert.deepEqual(
      matchAreaFiles(graph, "src/a.cpp::only_in_b").map((f) => f.path),
      [],
      "file::sym must not return file when symbol is absent from that file",
    );
    assert.deepEqual(
      matchAreaFiles(graph, "src/b.cpp::only_in_b").map((f) => f.path),
      ["src/b.cpp"],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
