import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { JsonObject } from "../src/core/ir.ts";
import { checkContractRatchet } from "../src/core/ratchet.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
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

test("Wave9 #1: C/C++/ObjC++/Metal dedup FIX hints suggest hoisting to a shared header for non-includable sources and rank headers over impls", () => {
  const dir = makeTempDir("tectum-w9-cpp-fixhint-");
  try {
    writeFiles(dir, {
      // 1) .cpp <-> .cpp in same layer: MUST suggest hoisting into .hpp/.h (never Reuse in .cpp)
      "src/runtime/a_runner.cpp": [
        "namespace demo::runtime {",
        "struct LayerMetaA {",
        "  int gate_s_in;",
        "  int gate_s_out;",
        "  int up_s_in;",
        "  int up_s_out;",
        "};",
        "struct SameTuCopy {",
        "  int alpha_dim;",
        "  int beta_dim;",
        "  int gamma_dim;",
        "};",
        "struct SameTuDup {",
        "  int alpha_dim;",
        "  int beta_dim;",
        "  int gamma_dim;",
        "};",
        "constexpr int kSharedStride = 64;",
        "} // namespace demo::runtime",
        "",
      ].join("\n"),
      "src/runtime/b_runner.cpp": [
        "namespace demo::runtime {",
        "struct LayerMetaB {",
        "  int gate_s_in;",
        "  int gate_s_out;",
        "  int up_s_in;",
        "  int up_s_out;",
        "};",
        "constexpr int kSharedStride = 64;",
        "} // namespace demo::runtime",
        "",
      ].join("\n"),
      // 2) Same-layer alpha.cpp vs zeta.hpp: header MUST win canonical ranking over alphabetically earlier .cpp
      "src/runtime/alpha_impl.cpp": [
        "namespace demo::runtime {",
        "struct CacheEntryImpl {",
        "  int slot_id;",
        "  int page_offset;",
        "  int pin_count;",
        "};",
        "} // namespace demo::runtime",
        "",
      ].join("\n"),
      "src/runtime/zeta_types.hpp": [
        "#pragma once",
        "namespace demo::runtime {",
        "struct CacheEntryHdr {",
        "  int slot_id;",
        "  int page_offset;",
        "  int pin_count;",
        "};",
        "} // namespace demo::runtime",
        "",
      ].join("\n"),
      // 3) .mm <-> .mm in same layer: MUST suggest hoisting into .hpp/.h
      "src/metal/a_driver.mm": [
        "struct MetalPipeA {",
        "  int tg_size;",
        "  int simd_width;",
        "  int shared_bytes;",
        "};",
        "",
      ].join("\n"),
      "src/metal/b_driver.mm": [
        "struct MetalPipeB {",
        "  int tg_size;",
        "  int simd_width;",
        "  int shared_bytes;",
        "};",
        "",
      ].join("\n"),
      // 4) .metal <-> .metal in same layer: MUST suggest hoisting into .metalh/.h
      "src/metal/k_one.metal": [
        "struct TileBlockA {",
        "  uint tile_m;",
        "  uint tile_n;",
        "  uint tile_k;",
        "};",
        "kernel void k_one(device float* out [[buffer(0)]]) { out[0] = 1.0f; }",
        "",
      ].join("\n"),
      "src/metal/k_two.metal": [
        "struct TileBlockB {",
        "  uint tile_m;",
        "  uint tile_n;",
        "  uint tile_k;",
        "};",
        "kernel void k_two(device float* out [[buffer(0)]]) { out[0] = 2.0f; }",
        "",
      ].join("\n"),
      // 5) .hpp <-> .hpp with blocked consumer (L2_CLI cannot import L0_Policies): MUST keep Re-export/alias
      // 6) Lower-layer .cpp <-> upper-layer .hpp with blocked consumer: MUST hoist from .cpp to header + re-export/alias
      "src/policies/sampling.hpp": [
        "#pragma once",
        "namespace demo::policies {",
        "struct SamplingParams {",
        "  float temperature;",
        "  float top_p;",
        "  int top_k;",
        "  int seed;",
        "};",
        "} // namespace demo::policies",
        "",
      ].join("\n"),
      "src/policies/routing.cpp": [
        "namespace demo::policies {",
        "struct RouteWeightImpl {",
        "  int expert_idx;",
        "  int token_pos;",
        "  float route_score;",
        "};",
        "} // namespace demo::policies",
        "",
      ].join("\n"),
      "src/contracts/model_contracts.hpp": [
        "#pragma once",
        "namespace demo::contracts {",
        "struct ModelSamplingConfig {",
        "  float temperature;",
        "  float top_p;",
        "  int top_k;",
        "  int seed;",
        "};",
        "struct ModelRouteWeight {",
        "  int expert_idx;",
        "  int token_pos;",
        "  float route_score;",
        "};",
        "} // namespace demo::contracts",
        "",
      ].join("\n"),
      "src/cli/main.cpp": [
        '#include "contracts/model_contracts.hpp"',
        "int main() { return 0; }",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      scan_extensions: [".cpp", ".hpp", ".mm", ".metal"],
      layers: [
        { id: "L0_Policies", rank: 0, globs: ["src/policies/**"], allow: [] },
        { id: "L1_Contracts", rank: 1, globs: ["src/contracts/**"], allow: ["L0_Policies"] },
        { id: "L2_Metal", rank: 2, globs: ["src/metal/**"], allow: ["L0_Policies", "L1_Contracts"] },
        { id: "L3_Runtime", rank: 3, globs: ["src/runtime/**"], allow: ["L0_Policies", "L1_Contracts", "L2_Metal"] },
        { id: "L4_CLI", rank: 4, globs: ["src/cli/**"], allow: ["L1_Contracts", "L3_Runtime"] },
      ],
      dedup: { forbid_type_duplicates: true, forbid_duplicate_constants: true },
    };

    const res = evaluateContract(dir, contract, { useCache: false, useBaseline: false });
    const tdups = res.violations.filter((v) => v.rule === "type_duplicate").map((v) => v.detail);
    const cdups = res.violations.filter((v) => v.rule === "duplicate_constant").map((v) => v.detail);

    // 1) .cpp <-> .cpp: hoist into shared header (.hpp/.h)
    const cppPair = tdups.find((d) => d.includes("LayerMetaB") && d.includes("LayerMetaA"));
    assert.ok(cppPair, `expected LayerMetaB/LayerMetaA duplicate in ${JSON.stringify(tdups)}`);
    assert.match(cppPair!, /FIX: Hoist shared type .* into a shared header \(\.hpp\/\.h\)/, cppPair);
    assert.ok(!cppPair!.includes("FIX: Reuse or extend"), cppPair);

    // Same .cpp file: Reuse or extend in same file remains valid
    const sameTu = tdups.find((d) => d.includes("SameTuDup") && d.includes("SameTuCopy"));
    assert.ok(sameTu, `expected SameTuDup/SameTuCopy in ${JSON.stringify(tdups)}`);
    assert.match(sameTu!, /FIX: Reuse or extend 'demo::runtime::SameTuCopy' in src\/runtime\/a_runner\.cpp\./, sameTu);

    // 2) Same-layer alpha_impl.cpp vs zeta_types.hpp: header wins canonical, emits Reuse in .hpp
    const hdrWins = tdups.find((d) => d.includes("CacheEntryImpl") && d.includes("CacheEntryHdr"));
    assert.ok(hdrWins, `expected CacheEntryImpl/CacheEntryHdr in ${JSON.stringify(tdups)}`);
    assert.match(hdrWins!, /FIX: Reuse or extend 'demo::runtime::CacheEntryHdr' in src\/runtime\/zeta_types\.hpp\./, hdrWins);

    // 3) .mm <-> .mm: hoist into shared header (.hpp/.h)
    const mmPair = tdups.find((d) => d.includes("MetalPipeB") && d.includes("MetalPipeA"));
    assert.ok(mmPair, `expected MetalPipeB/MetalPipeA in ${JSON.stringify(tdups)}`);
    assert.match(mmPair!, /FIX: Hoist shared type .* into a shared header \(\.hpp\/\.h\)/, mmPair);

    // 4) .metal <-> .metal: hoist into shared header (.metalh/.h)
    const metalPair = tdups.find((d) => d.includes("TileBlockB") && d.includes("TileBlockA"));
    assert.ok(metalPair, `expected TileBlockB/TileBlockA in ${JSON.stringify(tdups)}`);
    assert.match(metalPair!, /FIX: Hoist shared type .* into a shared header \(\.metalh\/\.h\)/, metalPair);

    // 5) Cross-layer .hpp <-> .hpp with blocked consumer: preserves Re-export/alias
    const reexpHdr = tdups.find((d) => d.includes("ModelSamplingConfig") && d.includes("SamplingParams"));
    assert.ok(reexpHdr, `expected ModelSamplingConfig/SamplingParams in ${JSON.stringify(tdups)}`);
    assert.match(
      reexpHdr!,
      /FIX: Re-export\/alias 'demo::policies::SamplingParams' from src\/policies\/sampling\.hpp inside src\/contracts\/model_contracts\.hpp \(consumers in \[L4_CLI\] cannot import L0_Policies directly\)\./,
      reexpHdr,
    );

    // 6) Cross-layer .cpp -> .hpp with blocked consumer: hoist from .cpp into shared header + re-export/alias
    const reexpCpp = tdups.find((d) => d.includes("ModelRouteWeight") && d.includes("RouteWeightImpl"));
    assert.ok(reexpCpp, `expected ModelRouteWeight/RouteWeightImpl in ${JSON.stringify(tdups)}`);
    assert.match(
      reexpCpp!,
      /FIX: Hoist 'demo::policies::RouteWeightImpl' from src\/policies\/routing\.cpp into a shared header \(\.hpp\/\.h\) and re-export\/alias it inside src\/contracts\/model_contracts\.hpp \(consumers in \[L4_CLI\] cannot import L0_Policies directly\)\./,
      reexpCpp,
    );

    // 7) duplicate_constant in .cpp <-> .cpp: hoist into shared header (.hpp/.h)
    const constCpp = cdups.find((d) => d.includes("kSharedStride"));
    assert.ok(constCpp, `expected kSharedStride duplicate_constant in ${JSON.stringify(cdups)}`);
    assert.match(constCpp!, /FIX: Hoist 'kSharedStride' from src\/runtime\/a_runner\.cpp into a shared header \(\.hpp\/\.h\)/, constCpp);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave9 #2: ABI padding fields (reserved0/pad0) do not inflate or mask C++/Metal type_duplicate while real domain fields stay checked", () => {
  const dir = makeTempDir("tectum-w9-abi-padding-");
  try {
    writeFiles(dir, {
      "src/shaders/params.h": [
        "#pragma once",
        "#include <stdint.h>",
        "// FP regression: 1 real field + 3 ABI padding fields must NOT pass minFields=3",
        "struct alignas(16) SigmoidMulParams {",
        "  uint32_t n_elems;",
        "  uint32_t reserved0;",
        "  uint32_t reserved1;",
        "  uint32_t reserved2;",
        "};",
        "struct alignas(16) CheckFiniteParams {",
        "  uint32_t n_elems;",
        "  uint32_t reserved0;",
        "  uint32_t reserved1;",
        "  uint32_t reserved2;",
        "};",
        "// FP regression: 2 distinct structs sharing only 1 real field + 2 pad fields",
        "struct alignas(16) OpAlphaParams {",
        "  uint32_t m_rows;",
        "  uint32_t alpha_mode;",
        "  uint32_t pad0;",
        "  uint32_t pad1;",
        "};",
        "struct alignas(16) OpBetaParams {",
        "  uint32_t m_rows;",
        "  uint32_t beta_scale;",
        "  uint32_t pad0;",
        "  uint32_t pad1;",
        "};",
        "// FN regression: 8/9 real fields identical, previously diluted to 8/12=67% by reserved0/1/2",
        "struct alignas(16) SdpaBaseParams {",
        "  uint32_t m_tokens;",
        "  uint32_t n_q_heads;",
        "  uint32_t n_kv_heads;",
        "  uint32_t head_dim;",
        "  uint32_t offset;",
        "  uint32_t kv_len;",
        "  uint32_t kv_capacity;",
        "  float scale;",
        "};",
        "struct alignas(16) SdpaTiledParams {",
        "  uint32_t m_tokens;",
        "  uint32_t n_q_heads;",
        "  uint32_t n_kv_heads;",
        "  uint32_t head_dim;",
        "  uint32_t offset;",
        "  uint32_t kv_len;",
        "  uint32_t kv_capacity;",
        "  uint32_t n_splits;",
        "  float scale;",
        "  uint32_t reserved0;",
        "  uint32_t reserved1;",
        "  uint32_t reserved2;",
        "};",
        "// Domain field preservation: bare `padding` in Conv2dParams is a real domain field (not ABI filler)",
        "struct Conv2dConfigA {",
        "  uint32_t stride;",
        "  uint32_t kernel_size;",
        "  uint32_t padding;",
        "};",
        "struct Conv2dConfigB {",
        "  uint32_t stride;",
        "  uint32_t kernel_size;",
        "  uint32_t padding;",
        "};",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      scan_extensions: [".h"],
      layers: [{ id: "L0_Shaders", rank: 0, globs: ["src/**"], allow: [] }],
      dedup: { forbid_type_duplicates: true, min_type_fields: 3, min_type_similarity: 0.7 },
    };

    const res = evaluateContract(dir, contract, { useCache: false, useBaseline: false });
    const tdups = res.violations.filter((v) => v.rule === "type_duplicate").map((v) => v.detail);

    // 1-field + 3 reserved* structs MUST NOT fire type_duplicate
    assert.ok(!tdups.some((d) => d.includes("CheckFiniteParams") || d.includes("SigmoidMulParams")), JSON.stringify(tdups));
    // 2-field + 2 pad* structs MUST NOT fire type_duplicate
    assert.ok(!tdups.some((d) => d.includes("OpBetaParams") || d.includes("OpAlphaParams")), JSON.stringify(tdups));
    // 8/9 real overlap (SdpaTiledParams vs SdpaBaseParams) MUST fire type_duplicate without listing reserved0
    const sdpaDup = tdups.find((d) => d.includes("SdpaTiledParams") && d.includes("SdpaBaseParams"));
    assert.ok(sdpaDup, `expected SdpaTiledParams/SdpaBaseParams duplicate in ${JSON.stringify(tdups)}`);
    assert.ok(!sdpaDup!.includes("reserved"), `padding field leaked into sharedFields: ${sdpaDup}`);
    // Real domain field `padding` in Conv2dConfigA/B MUST still be detected
    const convDup = tdups.find((d) => d.includes("Conv2dConfigB") && d.includes("Conv2dConfigA"));
    assert.ok(convDup?.includes("padding"), `expected Conv2dConfigA/B with domain field 'padding' in ${JSON.stringify(tdups)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave9 #3: C++ bodyLoc/effectiveLoc excludes multi-line params, #if 0 dead blocks, and split-#ifdef alternate headers with cache parity", () => {
  const dir = makeTempDir("tectum-w9-cpp-bodyloc-");
  try {
    const deadLines = Array.from({ length: 30 }, (_, idx) => `  acc += ${idx + 1};`).join("\n");
    const activeLongLines = Array.from({ length: 24 }, (_, idx) => `  acc += ${idx + 1};`).join("\n");
    writeFiles(dir, {
      "src/locs.cpp": [
        "// 1) Multi-line parameter list (18 lines) + short 6-line body",
        "int multiline_params(",
        "    int p01, int p02,",
        "    int p03, int p04,",
        "    int p05, int p06,",
        "    int p07, int p08,",
        "    int p09, int p10,",
        "    int p11, int p12,",
        "    int p13, int p14,",
        "    int p15, int p16,",
        "    int p17, int p18,",
        "    int p19, int p20,",
        "    int p21, int p22,",
        "    int p23, int p24,",
        "    int p25, int p26,",
        "    int p27, int p28,",
        "    int p29, int p30) {",
        "  int acc = p01 + p02;",
        "  acc += p03;",
        "  acc += p04;",
        "  return acc;",
        "}",
        "// 2) Short body with 30 lines of dead #if 0 ... #endif code",
        "int with_dead_if0(int x) {",
        "  int acc = x;",
        "#if 0",
        deadLines,
        "#endif",
        "  return acc;",
        "}",
        "// 3) #if 0 ... #else ... #endif excludes dead branch and keeps active #else branch",
        "int with_if0_else(int x) {",
        "  int acc = x;",
        "#if 0",
        deadLines,
        "#else",
        "  acc += 100;",
        "#endif",
        "  return acc;",
        "}",
        "// 4) Split-#ifdef header with long #else alternate signature",
        "#ifdef USE_FAST_SIG",
        "int split_header_fn(int a) {",
        "#else",
        "int split_header_fn(",
        "    int a,",
        "    int b,",
        "    int c,",
        "    int d,",
        "    int e,",
        "    int f,",
        "    int g,",
        "    int h,",
        "    int i,",
        "    int j,",
        "    int k,",
        "    int l,",
        "    int m,",
        "    int n,",
        "    int o,",
        "    int p,",
        "    int q,",
        "    int r) {",
        "#endif",
        "  int acc = a;",
        "  return acc;",
        "}",
        "// 5) Genuine 27-line active function MUST still fail max_function_loc=20",
        "int genuinely_long(int x) {",
        "  int acc = x;",
        activeLongLines,
        "  return acc;",
        "}",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      scan_extensions: [".cpp"],
      layers: [{ id: "L0_Src", rank: 0, globs: ["src/**"], allow: [] }],
      hygiene: { max_function_loc: 20 },
    };

    const coldG = buildRepoGraph(dir, contract, { useCache: false });
    const warm1G = buildRepoGraph(dir, contract, { useCache: true });
    const warm2G = buildRepoGraph(dir, contract, { useCache: true });
    assert.deepEqual(warm1G, coldG, "cold vs warm1 C++ GraphIR must match");
    assert.deepEqual(warm2G, coldG, "cold vs warm2 C++ GraphIR must match");

    const fns = new Map(coldG.files["src/locs.cpp"]!.functions.map((f) => [f.name, f]));
    assert.equal(fns.get("multiline_params")!.bodyLoc, 6);
    assert.equal(fns.get("with_dead_if0")!.bodyLoc, 4);
    assert.equal(fns.get("with_if0_else")!.bodyLoc, 7);
    assert.equal(fns.get("split_header_fn")!.bodyLoc, 4);
    assert.equal(fns.get("genuinely_long")!.bodyLoc, 28);

    const res = evaluateContract(dir, contract, { useCache: false, useBaseline: false });
    const hyg = res.violations.filter((v) => v.rule === "hygiene").map((v) => v.detail);
    assert.equal(hyg.length, 1, `expected only genuinely_long to fail max_function_loc=20, got: ${JSON.stringify(hyg)}`);
    assert.ok(hyg[0]!.includes("genuinely_long"), hyg[0]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Wave9 #4: hygiene.forbid_unclosed_resources is honored & ratcheted, misplaced data_boundaries.forbid_stored_static_var_layers fails closed, and Python lazy-import cycles respect strict_type_cycle_layers", () => {
  const dir = makeTempDir("tectum-w9-hygiene-cycles-");
  try {
    writeFiles(dir, {
      "pkg/leak.py": [
        "import io",
        "def read_leaked(path: str) -> str:",
        "    fh = open(path, 'r')",
        "    return fh.read()",
        "",
        "def read_inline_leaked(path: str) -> str:",
        "    return open(path, 'r').read()",
        "",
        "def factory_ok(path: str):",
        "    return open(path, 'r')",
        "",
        "def wrapper_factory_ok(path: str):",
        "    return io.TextIOWrapper(open(path, 'rb'))",
        "",
        "class LeakyStore:",
        "    def __init__(self, path: str) -> None:",
        "        self._fh = open(path, 'r')",
        "",
      ].join("\n"),
      "pkg/lazy_a.py": [
        "def run_a() -> int:",
        "    from pkg.lazy_b import run_b",
        "    return run_b()",
        "",
      ].join("\n"),
      "pkg/lazy_b.py": [
        "from pkg.lazy_a import run_a",
        "def run_b() -> int:",
        "    return 1 if run_a else 0",
        "",
      ].join("\n"),
    });

    // 1) forbid_unclosed_resources alone enforces unclosed_resource without firing missing_context_manager
    const resUnclosed = evaluateContract(dir, {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      layers: [{ id: "L0_Pkg", rank: 0, globs: ["pkg/**"], allow: [] }],
      hygiene: { forbid_unclosed_resources: true },
    }, { useCache: false, useBaseline: false });
    assert.ok(resUnclosed.violations.some((v) => v.rule === "unclosed_resource" && v.detail.includes("read_leaked")), JSON.stringify(resUnclosed.violations));
    assert.ok(resUnclosed.violations.some((v) => v.rule === "unclosed_resource" && v.detail.includes("read_inline_leaked")), JSON.stringify(resUnclosed.violations));
    assert.ok(!resUnclosed.violations.some((v) => v.rule === "unclosed_resource" && (v.detail.includes("factory_ok") || v.detail.includes("wrapper_factory_ok"))), JSON.stringify(resUnclosed.violations));
    assert.ok(!resUnclosed.violations.some((v) => v.rule === "missing_context_manager"), JSON.stringify(resUnclosed.violations));
    // And lazy-import cycle does NOT fire without strict_type_cycle_layers
    assert.ok(!resUnclosed.violations.some((v) => v.rule === "cycle"), JSON.stringify(resUnclosed.violations));

    // 2) Non-boolean forbid_unclosed_resources fails closed
    const resBadBool = evaluateContract(dir, {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      layers: [{ id: "L0_Pkg", rank: 0, globs: ["pkg/**"], allow: [] }],
      hygiene: { forbid_unclosed_resources: "yes" },
    }, { useCache: false, useBaseline: false });
    assert.ok(resBadBool.violations.some((v) => v.rule === "hygiene" && v.detail.includes("forbid_unclosed_resources")), JSON.stringify(resBadBool.violations));

    // 3) Ratchet blocks disabling forbid_unclosed_resources
    const oldC: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      layers: [{ id: "L0_Pkg", rank: 0, globs: ["pkg/**"], allow: [] }],
      hygiene: { forbid_unclosed_resources: true },
    };
    const newC: JsonObject = {
      ...oldC,
      hygiene: { forbid_unclosed_resources: false },
    };
    const ratchetErrs = checkContractRatchet(JSON.stringify(oldC), JSON.stringify(newC));
    assert.ok(ratchetErrs.some((e) => e.includes("hygiene.forbid_unclosed_resources")), JSON.stringify(ratchetErrs));

    // 4) Misplaced data_boundaries.forbid_stored_static_var_layers fails closed with actionable contract_schema error
    const resMisplaced = evaluateContract(dir, {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      layers: [{ id: "L0_Pkg", rank: 0, globs: ["pkg/**"], allow: [] }],
      data_boundaries: { forbid_stored_static_var_layers: ["L0_Pkg"] },
    }, { useCache: false, useBaseline: false });
    assert.ok(
      resMisplaced.violations.some((v) => v.rule === "contract_schema" && v.detail.includes("forbid_stored_static_var_layers") && v.detail.includes("hygiene")),
      JSON.stringify(resMisplaced.violations),
    );

    // 5) With strict_type_cycle_layers set, Python lazy-import cycle IS caught as `cycle`
    const resStrict = evaluateContract(dir, {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      layers: [{ id: "L0_Pkg", rank: 0, globs: ["pkg/**"], allow: [] }],
      strict_type_cycle_layers: ["L0_Pkg"],
    }, { useCache: false, useBaseline: false });
    assert.ok(
      resStrict.violations.some((v) => v.rule === "cycle" && v.detail.includes("pkg/lazy_a.py") && v.detail.includes("pkg/lazy_b.py")),
      JSON.stringify(resStrict.violations),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
