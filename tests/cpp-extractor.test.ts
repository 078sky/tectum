import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkContractRatchet } from "../src/core/ratchet.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { renderArea, renderCatalogSummary, renderCompact, renderFlow } from "../src/engine/views.ts";
import { createCppExtractor } from "../src/extractors/languages/cpp/index.ts";
import { extractorsForContract } from "../src/extractors/registry.ts";
import { initProject } from "../src/templates/scaffold.ts";

const CLI_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/src/cli.js");

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf-8");
  }
}

test("CppExtractor lexes/parses C++20, ObjC++, and Metal torture syntax cleanly and fails closed on syntax errors", () => {
  const ex = createCppExtractor();

  // C++20 raw strings, digit separators, concepts, trailing requires, constructor brace init-list, #ifdef brace split
  const cppSrc = [
    "// @capability: core.math",
    "// COUPLED: shader.uniforms keep aligned with Uniforms",
    "#include <cstdint>",
    "#include <vector>",
    "namespace engine::math {",
    "template <typename T>",
    "concept Numeric = requires(T a, T b) { a + b; };",
    "/// Immutable vector configuration.",
    "struct VecConfig {",
    "  const uint32_t width;",
    "  const uint32_t height;",
    "  const float scale;",
    "};",
    "class Solver {",
    "public:",
    "  Solver(int n) : m_n(n), m_buf{nullptr} { reset(); }",
    "  ~Solver() { reset(); }",
    "  template <typename T> auto compute(T a, T b) -> T requires Numeric<T> {",
    "    constexpr int64_t kBig = 1'000'000;",
    '    const char* raw = R"tag( /* not comment */ "quoted" system("bad") )tag";',
    "    (void)kBig; (void)raw;",
    "#ifdef FAST_PATH",
    "    if (a > b) {",
    "#else",
    "    if (a >= b) {",
    "#endif",
    "      return a + b;",
    "    }",
    "    return b;",
    "  }",
    "  void reset() {}",
    "private:",
    "  int m_n;",
    "  void* m_buf;",
    "};",
    "} // namespace engine::math",
  ].join("\n");

  const info = ex.parseSource(cppSrc, "src/core/solver.hpp");
  assert.equal(info.parseError, null, String(info.parseError));
  assert.equal(info.language, "cpp");
  assert.ok(info.capabilities.some((c) => c.id === "core.math"));
  assert.ok(info.coupled.some((c) => c.id === "shader.uniforms"));
  assert.ok(info.types.some((t) => t.name === "engine::math::Numeric" && t.kind === "concept"));
  assert.ok(info.types.some((t) => t.name === "engine::math::VecConfig" && t.isFrozenModel && t.doc.includes("Immutable vector")));
  assert.ok(info.types.some((t) => t.name === "engine::math::Solver" && t.methodNames.includes("compute")));
  // Constructor body `{ reset(); }` must be parsed AFTER `: m_n(n), m_buf{nullptr}`
  const ctor = info.functions.find((f) => f.name === "Solver" && f.kind === "constructor");
  assert.ok(ctor?.calls.includes("reset"), JSON.stringify(ctor));

  // stripCommentsAndStrings preserves line count and masks raw strings, ObjC strings, comments, while leaving 1'000'000 intact
  const stripped = ex.stripCommentsAndStrings(cppSrc, "src/core/solver.hpp");
  assert.equal(stripped.split("\n").length, cppSrc.split("\n").length);
  assert.ok(!stripped.includes('system("bad")'), stripped);
  assert.ok(!stripped.includes("not comment"), stripped);
  assert.ok(stripped.includes("1'000'000"), stripped);

  // Fail-closed syntax errors reported directly by libclang diagnostics: unclosed block comment, unclosed raw string, unmatched brace, missing @end
  assert.ok(ex.parseSource("int f() { /* unclosed\n return 1; }", "bad1.cpp").parseError?.includes("unterminated /* comment"));
  assert.ok(ex.parseSource('const char* s = R"end(hello\nworld;', "bad2.cpp").parseError?.includes("raw string missing terminating delimiter"));
  assert.ok(ex.parseSource("int broken() { if (true) { return 1; }", "bad3.cpp").parseError?.includes("expected '}'"));
  assert.ok(ex.parseSource("@interface Broken : NSObject\n- (void)go;\n", "bad4.mm").parseError?.includes("missing '@end'"));

  // Registry alias resolution for cpp / c++ / objcpp / metal
  assert.equal(extractorsForContract({ languages: ["cpp"] }).length, 1);
  assert.equal(extractorsForContract({ languages: ["c++", "objcpp", "metal"] }).length, 1);
  assert.equal(extractorsForContract({ languages: ["typescript", "python", "cpp"] }).length, 3);
});

test("Objective-C++ + Metal + C++20 full pipeline: layer_edge, shader dispatch, orphan_module, gpuJit, and views", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-metal-"));
  try {
    writeFiles(tmp, {
      "CMakeLists.txt": [
        "cmake_minimum_required(VERSION 3.24)",
        "project(MetalEngine LANGUAGES CXX OBJCXX)",
        `target_include_directories(engine PUBLIC \${CMAKE_CURRENT_SOURCE_DIR}/include)`,
      ].join("\n"),
      "include/ShaderTypes.h": [
        "#pragma once",
        "#ifdef __METAL_VERSION__",
        "#include <metal_stdlib>",
        "struct Uniforms {",
        "  float4x4 mvp;",
        "  uint count;",
        "  float exposure;",
        "};",
        "#else",
        "#include <cstdint>",
        "struct Uniforms {",
        "  float mvp[16];",
        "  uint32_t count;",
        "  float exposure;",
        "};",
        "#endif",
      ].join("\n"),
      "src/core/math.hpp": [
        "#pragma once",
        '#include "ShaderTypes.h"',
        "namespace core {",
        "class Integrator {",
        "public:",
        "  float step(float dt, const Uniforms& u);",
        "};",
        "} // namespace core",
      ].join("\n"),
      "src/core/math.cpp": [
        '#include "core/math.hpp"',
        "namespace core {",
        "float Integrator::step(float dt, const Uniforms& u) {",
        "  return dt * u.exposure;",
        "}",
        "} // namespace core",
      ].join("\n"),
      "shaders/ops.metal": [
        "#include <metal_stdlib>",
        '#include "ShaderTypes.h"',
        "using namespace metal;",
        "kernel void matmul_f16(",
        "    device const half* a [[buffer(0)]],",
        "    device const half* b [[buffer(1)]],",
        "    device half* out [[buffer(2)]],",
        "    constant Uniforms& u [[buffer(3)]],",
        "    threadgroup half* tileA [[threadgroup(0)]],",
        "    threadgroup half* tileB [[threadgroup(1)]],",
        "    texture2d<half, access::read> tex [[texture(0)]],",
        "    sampler smp [[sampler(0)]],",
        "    uint2 gid [[thread_position_in_grid]],",
        "    uint2 tid [[thread_position_in_threadgroup]]) {",
        "  out[gid.x] = a[gid.x] + b[gid.x] + half(u.exposure);",
        "  (void)tileA; (void)tileB; (void)tex; (void)smp; (void)tid;",
        "}",
        "kernel void saxpy_f32(device const float* x [[buffer(0)]], device float* y [[buffer(1)]], uint i [[thread_position_in_grid]]) {",
        "  y[i] += x[i];",
        "}",
      ].join("\n"),
      "src/gpu/Renderer.h": [
        "#pragma once",
        "@import Metal;",
        '#include "ShaderTypes.h"',
        "@interface MetalRenderer : NSObject",
        "@property (nonatomic, readonly, strong) id<MTLDevice> device;",
        "- (void)encodeFrame:(id<MTLCommandQueue>)queue library:(id<MTLLibrary>)library;",
        "@end",
      ].join("\n"),
      "src/gpu/Renderer.mm": [
        '#import "Renderer.h"',
        '#include "core/math.hpp"',
        "constexpr const char* kSaxpyKernel = \"saxpy_f32\";",
        "@implementation MetalRenderer",
        "- (void)encodeFrame:(id<MTLCommandQueue>)queue library:(id<MTLLibrary>)library {",
        "  core::Integrator integ;",
        "  Uniforms u{};",
        "  integ.step(0.016f, u);",
        "  id<MTLCommandBuffer> cb = [queue commandBuffer];",
        "  id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];",
        '  id<MTLFunction> fn1 = [library newFunctionWithName:@"matmul_f16"];',
        "  id<MTLFunction> fn2 = [library newFunctionWithName:@(kSaxpyKernel)];",
        "  (void)fn1; (void)fn2;",
        "  [enc endEncoding];",
        "  [cb commit];",
        "}",
        "@end",
      ].join("\n"),
      "src/app/main.mm": [
        '#import "gpu/Renderer.h"',
        "int main(int argc, char** argv) {",
        "  (void)argc; (void)argv;",
        "  MetalRenderer* r = [MetalRenderer new];",
        "  [r encodeFrame:nil library:nil];",
        "  return 0;",
        "}",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["include", "src", "shaders"],
      layers: [
        { id: "L0_Shared", rank: 0, globs: ["include/**"], allow: [] },
        { id: "L0_Core", rank: 1, globs: ["src/core/**"], allow: ["L0_Shared"] },
        { id: "L1_Shaders", rank: 1, globs: ["shaders/**"], allow: ["L0_Shared"] },
        { id: "L2_GPU", rank: 2, globs: ["src/gpu/**"], allow: ["L0_Shared", "L0_Core", "L1_Shaders"] },
        { id: "L3_App", rank: 3, globs: ["src/app/**"], allow: ["L0_Shared", "L0_Core", "L2_GPU"] },
      ],
      strict_type_cycle_layers: ["L0_Shared", "L0_Core", "L1_Shaders", "L2_GPU", "L3_App"],
      allowed_cycles: [],
      effects: [
        { name: "no-metal-in-core", forbidden_imports: "^(?:Metal|AppKit|Foundation)(?:/|$)", forbidden_layers: ["L0_Core"] },
      ],
      dedup: { forbid_type_duplicates: true, min_type_fields: 3, forbid_function_clones: true, forbid_duplicate_constants: true },
      hygiene: {
        max_function_params: 6,
        forbid_silent_except: true,
        forbid_missing_context_manager: true,
        forbid_private_imports: true,
        forbid_hardcoded_user_paths: true,
        forbid_inline_imports_layers: ["L0_Core", "L2_GPU"],
        forbid_orphan_modules_layers: ["L0_Shared", "L0_Core", "L1_Shaders", "L2_GPU"],
      },
    };

    // GREEN: clean multi-dialect project passes EVERY gate (0 false cycles, 0 false orphans, 0 false type_duplicate on #ifdef ShaderTypes.h, 0 false too_many_params on 10-param Metal kernel!)
    const graph = buildRepoGraph(tmp, contract, { keepStripped: true });
    const green = evaluateContract(tmp, contract);
    assert.equal(green.ok, true, `Expected GREEN, got: ${JSON.stringify(green.violations, null, 2)}`);

    // Verify cross-dialect shader edge & call edge exist!
    assert.ok(
      graph.edges.some((e) => e.from === "src/gpu/Renderer.mm" && e.to === "shaders/ops.metal" && e.symbols.includes("matmul_f16") && e.symbols.includes("saxpy_f32")),
      JSON.stringify(graph.edges),
    );
    assert.ok(
      graph.callEdges.some((c) => c.fromFile === "src/gpu/Renderer.mm" && c.toFile === "shaders/ops.metal" && c.toFn === "matmul_f16"),
      JSON.stringify(graph.callEdges),
    );

    // Verify views (`compact`, `area`, `flow`) produce rich output for C++20/ObjC++/Metal
    const compact = renderCompact(graph, contract);
    assert.ok(compact.includes("L1_Shaders"), compact);
    assert.ok(compact.includes("include/ShaderTypes.h"), compact);
    const area = renderArea(graph, "matmul_f16");
    assert.ok(area.includes("shaders/ops.metal"), area);
    const flow = renderFlow(graph, "matmul_f16");
    assert.ok(flow.includes("Renderer.mm") && flow.includes("matmul_f16"), flow);

    // RED 1: Layer violation from L0_Core -> L2_GPU + Metal import hidden inside `#ifdef __APPLE__` (must NOT be skipped on Linux!)
    fs.writeFileSync(
      path.join(tmp, "src/core/math.cpp"),
      [
        '#include "core/math.hpp"',
        "#ifdef __APPLE__",
        "#import <Metal/Metal.h>",
        '#import "gpu/Renderer.h"',
        "#endif",
        "namespace core {",
        "float Integrator::step(float dt, const Uniforms& u) { return dt * u.exposure; }",
        "} // namespace core",
      ].join("\n"),
    );
    const redLayer = evaluateContract(tmp, contract);
    assert.equal(redLayer.ok, false);
    assert.ok(
      redLayer.violations.some((v) => v.rule === "layer_edge" && v.detail.includes("src/core/math.cpp (L0_Core) -> src/gpu/Renderer.h (L2_GPU)")),
      JSON.stringify(redLayer.violations),
    );
    assert.ok(
      redLayer.violations.some((v) => v.rule === "effect" && v.detail.includes("no-metal-in-core") && v.detail.includes("Metal/Metal.h")),
      JSON.stringify(redLayer.violations),
    );

    // Restore math.cpp and test RED 2: orphan .metal shader + orphan .cpp/.hpp pair + standalone orphan .cpp
    fs.writeFileSync(
      path.join(tmp, "src/core/math.cpp"),
      '#include "core/math.hpp"\nnamespace core { float Integrator::step(float dt, const Uniforms& u) { return dt * u.exposure; } }\n',
    );
    writeFiles(tmp, {
      "shaders/unused.metal": "#include <metal_stdlib>\nkernel void dead_kernel(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { x[i] = 0.0f; }\n",
      "src/core/dead.hpp": "#pragma once\nint dead_fn();\n",
      "src/core/dead.cpp": '#include "core/dead.hpp"\nint dead_fn() { return 42; }\n',
      "src/core/stray.cpp": '#include "ShaderTypes.h"\nstatic int helper() { return 1; }\n',
    });
    const redOrphan = evaluateContract(tmp, contract);
    assert.equal(redOrphan.ok, false);
    const orphanDetails = redOrphan.violations.filter((v) => v.rule === "orphan_module").map((v) => v.detail);
    assert.ok(orphanDetails.some((d) => d.includes("shaders/unused.metal")), JSON.stringify(orphanDetails));
    assert.ok(orphanDetails.some((d) => d.includes("src/core/dead.hpp")), JSON.stringify(orphanDetails));
    assert.ok(orphanDetails.some((d) => d.includes("src/core/dead.cpp")), JSON.stringify(orphanDetails));
    assert.ok(orphanDetails.some((d) => d.includes("src/core/stray.cpp")), JSON.stringify(orphanDetails));
    // Live math.cpp and ops.metal must NEVER be flagged as orphans
    assert.ok(!orphanDetails.some((d) => d.includes("src/core/math.cpp")), JSON.stringify(orphanDetails));
    assert.ok(!orphanDetails.some((d) => d.includes("shaders/ops.metal")), JSON.stringify(orphanDetails));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++20 modules, compile_commands.json includes, header cycles, and metal-cpp dispatch work deterministically", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp20-mod-"));
  try {
    writeFiles(tmp, {
      "compile_commands.json": JSON.stringify([
        {
          directory: tmp,
          arguments: ["clang++", "-std=c++20", "-I", "custom_inc", "-c", "src/app/runner.cpp"],
          file: "src/app/runner.cpp",
        },
      ]),
      "custom_inc/ext_api.hpp": "#pragma once\nstruct ExtParam { int a; int b; int c; };\n",
      "src/mod/vec.cppm": "export module engine.math:vec;\nexport struct Vec3 { float x; float y; float z; };\n",
      "src/mod/math.cppm": "export module engine.math;\nexport import :vec;\nexport float lengthSq(Vec3 v) { return v.x*v.x + v.y*v.y + v.z*v.z; }\n",
      "shaders/compute.metal": "#include <metal_stdlib>\nkernel void vec_norm(device float* v [[buffer(0)]], uint i [[thread_position_in_grid]]) { v[i] *= 0.5f; }\n",
      "src/app/runner.cpp": [
        "import engine.math;",
        "#include <ext_api.hpp>",
        "void dispatch(void* lib) {",
        '  auto fn = lib->newFunction(NS::String::string("vec_norm", NS::UTF8StringEncoding));',
        "  (void)fn;",
        "}",
        "int main() { Vec3 v{1,2,3}; return (int)lengthSq(v); }",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["custom_inc", "src", "shaders"],
      layers: [
        { id: "L0_Inc", rank: 0, globs: ["custom_inc/**"], allow: [] },
        { id: "L0_Mod", rank: 1, globs: ["src/mod/**"], allow: ["L0_Inc"] },
        { id: "L1_Shaders", rank: 1, globs: ["shaders/**"], allow: ["L0_Inc"] },
        { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Inc", "L0_Mod", "L1_Shaders"] },
      ],
      allowed_cycles: [],
    };

    const g1 = buildRepoGraph(tmp, contract, { useCache: true });
    assert.ok(g1.edges.some((e) => e.from === "src/app/runner.cpp" && e.to === "src/mod/math.cppm"));
    assert.ok(g1.edges.some((e) => e.from === "src/mod/math.cppm" && e.to === "src/mod/vec.cppm"));
    assert.ok(g1.edges.some((e) => e.from === "src/app/runner.cpp" && e.to === "custom_inc/ext_api.hpp"));
    assert.ok(g1.edges.some((e) => e.from === "src/app/runner.cpp" && e.to === "shaders/compute.metal" && e.symbols.includes("vec_norm")));
    assert.equal(evaluateContract(tmp, contract, { useCache: true }).ok, true);

    // Cache hit & invalidation when compile_commands.json removes -I custom_inc
    const gCached = buildRepoGraph(tmp, contract, { useCache: true });
    assert.equal(gCached.edges.length, g1.edges.length);

    // RED: Real header cycle `a.hpp <-> b.hpp` must be caught as `cycle`
    writeFiles(tmp, {
      "src/mod/a.hpp": '#pragma once\n#include "b.hpp"\nstruct A { int x; };\n',
      "src/mod/b.hpp": '#pragma once\n#include "a.hpp"\nstruct B { int y; };\n',
    });
    const redCycle = evaluateContract(tmp, contract);
    assert.equal(redCycle.ok, false);
    assert.ok(
      redCycle.violations.some((v) => v.rule === "cycle" && v.detail.includes("src/mod/a.hpp") && v.detail.includes("src/mod/b.hpp")),
      JSON.stringify(redCycle.violations),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++20/ObjC++/Metal hygiene, dedup, and multi-writer state gates (RED + GREEN proof)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-hyg-"));
  try {
    writeFiles(tmp, {
      "src/state/store.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "#include <string>",
        "#include <vector>",
        "extern std::vector<int> g_metrics;",
        "struct FramePacket {",
        "  uint32_t frame_id;",
        "  float timestamp;",
        "  std::string label;",
        "};",
        "constexpr int MAX_BATCH_SIZE = 128;",
      ].join("\n"),
      "src/state/store.cpp": [
        '#include "state/store.hpp"',
        "std::vector<int> g_metrics;",
      ].join("\n"),
      "src/core/detail/secret.hpp": "#pragma once\ninline int secret_val() { return 7; }\n",
      "src/app/bad.mm": [
        "#include <cstdio>",
        '#include "state/store.hpp"',
        '#include "core/detail/secret.hpp"',
        "#define MAX_BATCH_SIZE 256",
        "struct FrameCopy {",
        "  uint frame_id;",
        "  half timestamp;",
        "  NSString* label;",
        "};",
        "class LeakyHandle {",
        "public:",
        '  LeakyHandle() { _fp = fopen("x.bin", "rb"); }',
        "private:",
        "  void* _fp;",
        "};",
        "void bad_fn(int a, int b, int c, int d, int e, int f, int g) {",
        '  #include "state/store.hpp"',
        '  const char* p = "/Users/alice/private/weights.bin";',
        "  (void)a;(void)b;(void)c;(void)d;(void)e;(void)f;(void)g;(void)p;",
        "  g_metrics.push_back(1);",
        "  id<MTLCommandBuffer> cb = [queue commandBuffer];",
        "  id<MTLComputeCommandEncoder> enc = [cb computeCommandEncoder];",
        "  (void)enc;",
        "  try { secret_val(); } catch (...) {}",
        "  @try { secret_val(); } @catch (NSException *ex) {}",
        "}",
        "int computeA(int n) {",
        "  int total = 0;",
        "  for (int i = 0; i < n; i++) {",
        "    if (i % 2 == 0) { total += i * 3 + 1; }",
        "    else { total -= i * 2 - 5; }",
        "    if (total > 100) { total = total / 2 + 7; }",
        "  }",
        "  return total + 42;",
        "}",
      ].join("\n"),
      "src/app/writer2.cpp": [
        '#include "state/store.hpp"',
        "void other_writer() {",
        "  g_metrics.clear();",
        "}",
        "int computeB(int limit) {",
        "  int acc = 0;",
        "  for (int idx = 0; idx < limit; idx++) {",
        "    if (idx % 2 == 0) { acc += idx * 3 + 1; }",
        "    else { acc -= idx * 2 - 5; }",
        "    if (acc > 100) { acc = acc / 2 + 7; }",
        "  }",
        "  return acc + 42;",
        "}",
      ].join("\n"),
      "src/app/bad_test.cpp": [
        "// Test file must be exempt from hardcoded_user_path and silent_except",
        'void test_fixture() { const char* p = "/Users/alice/private/test.bin"; (void)p; try {} catch (...) {} }',
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [
        { id: "L0_State", rank: 0, globs: ["src/state/**"], allow: [] },
        { id: "L0_Core", rank: 1, globs: ["src/core/**"], allow: ["L0_State"] },
        { id: "L1_App", rank: 2, globs: ["src/app/**"], allow: ["L0_State", "L0_Core"] },
      ],
      data_boundaries: { forbid_multi_writer_state: true },
      dedup: {
        forbid_type_duplicates: true,
        min_type_fields: 3,
        min_type_similarity: 0.7,
        forbid_function_clones: true,
        min_clone_loc: 8,
        min_clone_shingles: 15,
        min_clone_jaccard: 0.55,
        forbid_duplicate_constants: true,
      },
      hygiene: {
        max_function_params: 6,
        forbid_silent_except: true,
        forbid_missing_context_manager: true,
        forbid_private_imports: true,
        forbid_hardcoded_user_paths: true,
        forbid_inline_imports_layers: ["L1_App"],
      },
    };

    const res = evaluateContract(tmp, contract);
    assert.equal(res.ok, false);
    const has = (rule: string, substr: string) =>
      res.violations.some((v) => v.rule === rule && v.detail.includes(substr));

    assert.ok(has("private_import", "secret.hpp"), JSON.stringify(res.violations));
    assert.ok(has("duplicate_constant", "MAX_BATCH_SIZE"), JSON.stringify(res.violations));
    assert.ok(has("type_duplicate", "FrameCopy"), JSON.stringify(res.violations));
    assert.ok(has("missing_context_manager", "LeakyHandle"), JSON.stringify(res.violations));
    assert.ok(has("too_many_params", "bad_fn"), JSON.stringify(res.violations));
    assert.ok(has("inline_import", "state/store.hpp"), JSON.stringify(res.violations));
    assert.ok(has("hardcoded_user_path", "/Users/alice/"), JSON.stringify(res.violations));
    assert.ok(has("unclosed_resource", "MTLComputeCommandEncoder"), JSON.stringify(res.violations));
    assert.ok(has("unclosed_resource", "MTLCommandBuffer"), JSON.stringify(res.violations));
    assert.ok(has("silent_except", "catch(...)"), JSON.stringify(res.violations));
    assert.ok(has("silent_except", "@catch(NSException * ex)"), JSON.stringify(res.violations));
    assert.ok(has("function_clone", "computeB"), JSON.stringify(res.violations));
    assert.ok(has("multi_writer_state", "g_metrics"), JSON.stringify(res.violations));
    // Test file must NOT trigger production hygiene violations
    assert.ok(!res.violations.some((v) => v.detail.includes("bad_test.cpp")), JSON.stringify(res.violations));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("tectum init auto-detects C++20/ObjC++/Metal repos and ratchet preserves cpp language monotonicity", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-init-"));
  try {
    writeFiles(tmp, {
      "CMakeLists.txt": "cmake_minimum_required(VERSION 3.24)\nproject(Demo)\n",
      "include/types.h": "#pragma once\nstruct Vec { float x; float y; float z; };\n",
      "src/main.cpp": '#include "types.h"\nint main() { return 0; }\n',
      "src/bridge.mm": '#import "types.h"\nvoid bridge() {}\n',
      "shaders/kern.metal": "#include <metal_stdlib>\nkernel void k(device float* a [[buffer(0)]], uint i [[thread_position_in_grid]]) { a[i] = 1.0f; }\n",
      "tests/main_test.cpp": "int run_tests() { return 0; }\n",
    });

    const res = initProject(tmp);
    assert.deepEqual(res.languages, ["cpp"]);
    assert.ok(res.scanRoots.includes("include") && res.scanRoots.includes("src") && res.scanRoots.includes("shaders"), JSON.stringify(res));
    assert.deepEqual(res.testRoots, ["tests"]);
    const contract = JSON.parse(fs.readFileSync(path.join(tmp, ".tectum/contract.json"), "utf-8")) as {
      languages: string[];
      scan_extensions: string[];
    };
    assert.deepEqual(contract.languages, ["cpp"]);
    assert.ok(contract.scan_extensions.includes(".cpp") && contract.scan_extensions.includes(".mm") && contract.scan_extensions.includes(".metal"));

    // Ratchet: adding cpp passes; removing cpp fails closed; alias normalization (metal/c++ -> cpp) passes
    const baseC = JSON.stringify({ languages: ["typescript"], layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }] });
    const expandedC = JSON.stringify({ languages: ["typescript", "cpp"], layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }] });
    const aliasC = JSON.stringify({ languages: ["typescript", "c++", "metal"], layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }] });
    assert.deepEqual(checkContractRatchet(baseC, expandedC), []);
    assert.deepEqual(checkContractRatchet(expandedC, aliasC), []);
    const shrunk = checkContractRatchet(expandedC, baseC);
    assert.ok(shrunk.some((e) => e.includes("'languages'")), JSON.stringify(shrunk));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Metal 3 [[host_name]] template kernels, nested ObjC sends, extern C doors, #if 0 blocks, and warm-cache effect patterns", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-metal3-mlx-"));
  try {
    writeFiles(tmp, {
      "shaders/copy.metal": [
        "#include <metal_stdlib>",
        "using namespace metal;",
        "template <typename T>",
        "[[kernel]] void copy_kernel(device const T* in [[buffer(0)]], device T* out [[buffer(1)]], uint i [[thread_position_in_grid]]) {",
        "  out[i] = in[i];",
        "}",
        'template [[host_name("copy_f32")]] [[kernel]] decltype(copy_kernel<float>) copy_kernel<float>;',
      ].join("\n"),
      "src/core/safe.cpp": [
        "#if 0",
        "void disabled_unbalanced() {",
        "#endif",
        "int safe_op(int x) {",
        '  const char* doc = R"raw(reinterpret_cast<int*>(x))raw";',
        "  // reinterpret_cast<void*>(x) in comment must not trigger",
        "  (void)doc;",
        "  return x + 1;",
        "}",
      ].join("\n"),
      "src/api/ffi.mm": [
        "@import Metal;",
        'extern "C" void run_copy_ffi(id<MTLDevice> device) {',
        '  id<MTLFunction> fn = [[device newDefaultLibrary] newFunctionWithName:@"copy_f32"];',
        "  (void)fn;",
        "}",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src", "shaders"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Shaders", rank: 1, globs: ["shaders/**"], allow: [] },
        { id: "L2_API", rank: 2, globs: ["src/api/**"], allow: ["L0_Core", "L1_Shaders"] },
      ],
      effects: [
        { name: "no-reinterpret-in-core", pattern: "\\breinterpret_cast\\b", forbidden_layers: ["L0_Core"] },
      ],
      hygiene: {
        forbid_orphan_modules_layers: ["L1_Shaders", "L2_API"],
      },
    };

    // Cold + warm cache GREEN (nested `[[device newDefaultLibrary] newFunctionWithName:@"copy_f32"]` links to `[[host_name("copy_f32")]]`, extern "C" is an entrypoint door, #if 0 unbalanced brace doesn't error, raw string & comment don't trip effect pattern!)
    const gCold = buildRepoGraph(tmp, contract, { useCache: true, keepStripped: true });
    const resCold = evaluateContract(tmp, contract, { useCache: true });
    assert.equal(resCold.ok, true, JSON.stringify(resCold.violations));
    assert.ok(gCold.edges.some((e) => e.from === "src/api/ffi.mm" && e.to === "shaders/copy.metal" && e.symbols.includes("copy_f32")));
    assert.ok(gCold.doors.some((d) => d.file === "src/api/ffi.mm" && d.symbol === "run_copy_ffi"));

    // Warm cache must still preserve stripped text and catch real `reinterpret_cast` when added
    assert.equal(evaluateContract(tmp, contract, { useCache: true }).ok, true);

    fs.writeFileSync(
      path.join(tmp, "src/core/safe.cpp"),
      "int unsafe_op(void* p) { return *reinterpret_cast<int*>(p); }\n",
    );
    const redEffect = evaluateContract(tmp, contract, { useCache: true });
    assert.equal(redEffect.ok, false);
    assert.ok(
      redEffect.violations.some((v) => v.rule === "effect" && v.detail.includes("no-reinterpret-in-core") && v.detail.includes("src/core/safe.cpp")),
      JSON.stringify(redEffect.violations),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++20 operator= parsing, fixed-size array type_duplicate precision, .metalh, and build-* compile_commands", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-precision-"));
  try {
    writeFiles(tmp, {
      "build-release/compile_commands.json": JSON.stringify([
        {
          directory: tmp,
          arguments: ["clang++", "-std=c++20", "-I", "priv_inc", "-c", "src/driver.mm"],
          file: "src/driver.mm",
        },
      ]),
      "priv_inc/shared_cfg.hpp": "#pragma once\nstruct SharedCfg { int a; int b; int c; };\n",
      "shaders/tile_common.metalh": [
        "#pragma once",
        "#include <metal_stdlib>",
        "inline float fast_act(float x) { return x > 0.0f ? x : 0.0f; }",
      ].join("\n"),
      "shaders/smem_tiles.metal": [
        "#include <metal_stdlib>",
        '#include "tile_common.metalh"',
        "using namespace metal;",
        "struct Tile32x64Smem {",
        "  half p_f16[32 * 64];",
        "  float row_m[32];",
        "  float row_l[32];",
        "  float row_alpha[32];",
        "};",
        "struct Tile64x32Smem {",
        "  half p_f16[64 * 32];",
        "  float row_m[64];",
        "  float row_l[64];",
        "  float row_alpha[64];",
        "};",
        "kernel void run_tile_act(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { x[i] = fast_act(x[i]); }",
      ].join("\n"),
      "src/driver.hpp": [
        "#pragma once",
        "class Driver {",
        "public:",
        "  Driver() noexcept;",
        "  Driver& operator=(Driver&&) noexcept;",
        "  bool operator==(const Driver& o) const noexcept;",
        "  int operator()(int x) const noexcept;",
        "  static int counter_;",
        "};",
      ].join("\n"),
      "src/driver.mm": [
        '#include "driver.hpp"',
        '#include "shared_cfg.hpp"',
        "int Driver::counter_ = 0;",
        "Driver::Driver() noexcept = default;",
        "Driver& Driver::operator=(Driver&&) noexcept = default;",
        "bool Driver::operator==(const Driver&) const noexcept { return true; }",
        "int Driver::operator()(int x) const noexcept { return x + Driver::counter_; }",
        "int main() { Driver d; SharedCfg c{}; return d(c.a); }",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src", "shaders", "priv_inc"],
      layers: [
        { id: "L0_Inc", rank: 0, globs: ["priv_inc/**"], allow: [] },
        { id: "L1_Shaders", rank: 1, globs: ["shaders/**"], allow: [] },
        { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Inc", "L1_Shaders"] },
      ],
      dedup: { forbid_type_duplicates: true, min_type_fields: 3 },
      data_boundaries: { forbid_multi_writer_state: true },
    };

    const g = buildRepoGraph(tmp, contract, { useCache: false });
    const green = evaluateContract(tmp, contract);
    assert.equal(green.ok, true, JSON.stringify(green.violations));
    // `.metalh` is scanned as metal dialect and resolved from `.metal`
    assert.equal(g.files["shaders/tile_common.metalh"]?.language, "metal");
    assert.ok(g.edges.some((e) => e.from === "shaders/smem_tiles.metal" && e.to === "shaders/tile_common.metalh"));
    // `build-release/compile_commands.json` resolved `priv_inc/shared_cfg.hpp`
    assert.ok(g.edges.some((e) => e.from === "src/driver.mm" && e.to === "priv_inc/shared_cfg.hpp"));
    // `operator=` must NEVER create a phantom global state named `operator`
    assert.ok(!g.states.some((s) => s.name === "operator"), JSON.stringify(g.states));
    // Out-of-line static member preserves clean type without gluing `Driver::`
    const st = g.states.find((s) => s.name === "Driver::counter_");
    assert.ok(st && st.type === "int", JSON.stringify(st));

    // RED: genuinely identical fixed-size array struct MUST still be caught as `type_duplicate`
    writeFiles(tmp, {
      "shaders/dup_tile.metal": [
        "#include <metal_stdlib>",
        "struct DupTile32x64Smem {",
        "  half p_f16[32 * 64];",
        "  float row_m[32];",
        "  float row_l[32];",
        "  float row_alpha[32];",
        "};",
      ].join("\n"),
    });
    const redDup = evaluateContract(tmp, contract);
    assert.equal(redDup.ok, false);
    assert.ok(
      redDup.violations.some((v) => v.rule === "type_duplicate" && v.detail.includes("DupTile32x64Smem") && v.detail.includes("Tile32x64Smem")),
      JSON.stringify(redDup.violations),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Transitive Metal shader-loader wrappers, descriptor tables, and 2-hop PIMPL *_internal.h orphan reachability", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-wrappers-"));
  try {
    writeFiles(tmp, {
      "src/drivers/metal/shaders/ops.metal": [
        "#include <metal_stdlib>",
        "using namespace metal;",
        "kernel void k_direct_wrap(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { x[i] += 1.0f; }",
        "kernel void k_table_disp(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { x[i] += 2.0f; }",
        "kernel void k_twohop_wrap(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { x[i] += 3.0f; }",
        "kernel void k_lambda_wrap(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { x[i] += 4.0f; }",
      ].join("\n"),
      "src/drivers/metal/shaders/dead.metal": [
        "#include <metal_stdlib>",
        "kernel void k_never_used(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { x[i] = 0.0f; }",
      ].join("\n"),
      "src/drivers/metal/metal_ctx.h": [
        "#pragma once",
        "@import Metal;",
        "struct MetalCtx {",
        "  static id<MTLComputePipelineState> load_pipeline(id<MTLLibrary> lib, NSString* name);",
        "};",
      ].join("\n"),
      "src/drivers/metal/metal_ctx.mm": [
        '#include "metal_ctx.h"',
        "id<MTLComputePipelineState> MetalCtx::load_pipeline(id<MTLLibrary> lib, NSString* name) {",
        "  id<MTLFunction> fn = [lib newFunctionWithName:name];",
        "  (void)fn;",
        "  return nil;",
        "}",
      ].join("\n"),
      "src/drivers/metal/include/engine.hpp": [
        "#pragma once",
        "namespace drv {",
        "class Engine {",
        "public:",
        "  void init();",
        "  void run_extra();",
        "  void init_with_ctx(void* ctx);",
        "private:",
        "  struct Impl;",
        "};",
        "} // namespace drv",
      ].join("\n"),
      "src/drivers/metal/engine_internal.h": [
        "#pragma once",
        '#include "include/engine.hpp"',
        '#include "metal_ctx.h"',
        "namespace drv {",
        "struct Engine::Impl {",
        "  void dispatch_part();",
        "};",
        "} // namespace drv",
      ].join("\n"),
      "src/drivers/metal/engine.mm": [
        '#include "engine_internal.h"',
        "namespace drv {",
        "static id<MTLComputePipelineState> load_checked(id<MTLLibrary> lib, NSString* kname) {",
        "  return MetalCtx::load_pipeline(lib, kname);",
        "}",
        "void Engine::init() {",
        '  (void)MetalCtx::load_pipeline(nil, @"k_direct_wrap");',
        '  (void)load_checked(nil, @"k_twohop_wrap");',
        "}",
        "} // namespace drv",
      ].join("\n"),
      "src/drivers/metal/engine_split_part.mm": [
        '#include "engine_internal.h"',
        "namespace drv {",
        'struct PipeSpec { NSString* name; };',
        'static const PipeSpec kSpecs[] = { { @"k_table_disp" } };',
        "void Engine::Impl::dispatch_part() {",
        "  for (const auto& ps : kSpecs) (void)MetalCtx::load_pipeline(nil, ps.name);",
        "}",
        "void Engine::run_extra() {}",
        "void Engine::init_with_ctx(id<MTLLibrary> ctx) {",
        "  const auto lp = [&](NSString* name) { return MetalCtx::load_pipeline(ctx, name); };",
        '  (void)lp(@"k_lambda_wrap");',
        "}",
        "} // namespace drv",
      ].join("\n"),
      // Unrelated dead PIMPL class with `struct Impl` MUST stay orphan (no bare `Impl` collision!)
      "src/drivers/metal/dead_pimpl.hpp": [
        "#pragma once",
        "namespace drv { class DeadThing { struct Impl; }; }",
      ].join("\n"),
      "src/drivers/metal/dead_pimpl.mm": [
        '#include "dead_pimpl.hpp"',
        '#include "engine_internal.h"',
        "namespace drv { struct DeadThing::Impl { void noop() {} }; }",
      ].join("\n"),
      // Non-GPU CLI file containing a string matching a kernel name MUST NOT get a false Metal edge!
      "src/cli/main.cpp": [
        '#include "drivers/metal/include/engine.hpp"',
        "int main() {",
        '  const char* help = "k_never_used";',
        "  (void)help;",
        "  drv::Engine e; e.init(); e.run_extra();",
        "  return 0;",
        "}",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [
        { id: "L1_Metal", rank: 0, globs: ["src/drivers/metal/**"], allow: [] },
        { id: "L2_CLI", rank: 1, globs: ["src/cli/**"], allow: ["L1_Metal"] },
      ],
      hygiene: {
        forbid_orphan_modules_layers: ["L1_Metal"],
      },
    };

    const g = buildRepoGraph(tmp, contract, { useCache: false });
    const res = evaluateContract(tmp, contract);
    // Verify wrapper, 2-hop wrapper, and descriptor-table dispatch all created edges to `ops.metal`
    assert.ok(
      g.edges.some((e) => e.from === "src/drivers/metal/engine.mm" && e.to === "src/drivers/metal/shaders/ops.metal" && e.symbols.includes("k_direct_wrap") && e.symbols.includes("k_twohop_wrap")),
      JSON.stringify(g.edges),
    );
    assert.ok(
      g.edges.some((e) => e.from === "src/drivers/metal/engine_split_part.mm" && e.to === "src/drivers/metal/shaders/ops.metal" && e.symbols.includes("k_table_disp") && e.symbols.includes("k_lambda_wrap")),
      JSON.stringify(g.edges),
    );
    // Non-GPU CLI must NEVER get a false edge to `dead.metal`
    assert.ok(!g.edges.some((e) => e.from === "src/cli/main.cpp" && e.to.endsWith(".metal")), JSON.stringify(g.edges));

    // Only genuinely dead files (`dead.metal`, `dead_pimpl.hpp`, `dead_pimpl.mm`) are orphans; live split-TU + internal header + wrapped shaders are reachable!
    const orphans = res.violations.filter((v) => v.rule === "orphan_module").map((v) => v.detail);
    assert.equal(orphans.length, 3, JSON.stringify(orphans, null, 2));
    assert.ok(orphans.some((d) => d.includes("shaders/dead.metal")), JSON.stringify(orphans));
    assert.ok(orphans.some((d) => d.includes("dead_pimpl.hpp")), JSON.stringify(orphans));
    assert.ok(orphans.some((d) => d.includes("dead_pimpl.mm")), JSON.stringify(orphans));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Resource tracker handles member-assigned ternary Metal encoders without FP while catching real local leaks", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-res-"));
  try {
    writeFiles(tmp, {
      "src/blit_ok.mm": [
        "@import Metal;",
        "class Holder {",
        "public:",
        "  ~Holder() { if (blit != nil) [blit endEncoding]; }",
        "  void open_blit(id<MTLCommandBuffer> cb, bool profiled, MTLBlitPassDescriptor* desc) {",
        "    if (this->blit == nil) {",
        "      this->blit = profiled",
        "                       ? [cb blitCommandEncoderWithDescriptor:desc]",
        "                       : [cb blitCommandEncoder];",
        "    }",
        "  }",
        "  id<MTLBlitCommandEncoder> blit = nil;",
        "};",
      ].join("\n"),
    });
    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [{ id: "L0_Metal", rank: 0, globs: ["src/**"], allow: [] }],
      hygiene: { forbid_missing_context_manager: true },
    };
    const green = evaluateContract(tmp, contract);
    assert.equal(green.ok, true, JSON.stringify(green.violations));

    // RED: local unclosed `blitCommandEncoderWithDescriptor` MUST fire `unclosed_resource`
    writeFiles(tmp, {
      "src/blit_leak.mm": [
        "@import Metal;",
        "void leaky_blit(id<MTLCommandBuffer> cb, MTLBlitPassDescriptor* desc) {",
        "  id<MTLBlitCommandEncoder> enc = [cb blitCommandEncoderWithDescriptor:desc];",
        "  (void)enc;",
        "}",
      ].join("\n"),
    });
    const red = evaluateContract(tmp, contract);
    assert.equal(red.ok, false);
    assert.ok(
      red.violations.some((v) => v.rule === "unclosed_resource" && v.detail.includes("src/blit_leak.mm") && v.detail.includes("MTLBlitCommandEncoder")),
      JSON.stringify(red.violations),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Metal kernel instantiation macros (#define KERNEL_MACRO(NAME, ...)) register defined shaders and dispatch edges", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-metal-macro-"));
  try {
    writeFiles(tmp, {
      "shaders/macro_ops.metal": [
        "#include <metal_stdlib>",
        "using namespace metal;",
        "#define DEFINE_SCALE_KERNEL(NAME, SCALE) \\",
        "  kernel void NAME(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { \\",
        "    x[i] *= (SCALE); \\",
        "  }",
        "DEFINE_SCALE_KERNEL(scale_x2_f32, 2.0f)",
        "DEFINE_SCALE_KERNEL(scale_x4_f32, 4.0f)",
      ].join("\n"),
      "src/dispatch.mm": [
        "@import Metal;",
        "void run_scale(id<MTLLibrary> lib) {",
        '  id<MTLFunction> f = [lib newFunctionWithName:@"scale_x2_f32"];',
        "  (void)f;",
        "}",
        "int main() { run_scale(nil); return 0; }",
      ].join("\n"),
    });
    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src", "shaders"],
      layers: [
        { id: "L0_Shaders", rank: 0, globs: ["shaders/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/**"], allow: ["L0_Shaders"] },
      ],
      hygiene: { forbid_orphan_modules_layers: ["L0_Shaders"] },
    };
    const g = buildRepoGraph(tmp, contract, { useCache: false });
    const res = evaluateContract(tmp, contract);
    assert.equal(res.ok, true, JSON.stringify(res.violations));
    assert.ok(
      g.edges.some((e) => e.from === "src/dispatch.mm" && e.to === "shaders/macro_ops.metal" && e.symbols.includes("scale_x2_f32")),
      JSON.stringify(g.edges),
    );
    assert.ok(g.files["shaders/macro_ops.metal"]?.publicDecls.some((d) => d.name === "scale_x4_f32"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++ qualified :: base inheritance, deleted special members (= delete), and inline anonymous unions in type_duplicate", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-types-"));
  try {
    writeFiles(tmp, {
      "src/contracts/model.hpp": [
        "#pragma once",
        "namespace contracts {",
        "class IModel {",
        "public:",
        "  virtual ~IModel() = default;",
        "  virtual int load() = 0;",
        "  virtual int reset() = 0;",
        "  virtual int prefill() = 0;",
        "  virtual int decode() = 0;",
        "  virtual int commit() = 0;",
        "  virtual int stats() const = 0;",
        "};",
        "}",
      ].join("\n"),
      "src/runtime/impls.hpp": [
        "#pragma once",
        '#include "contracts/model.hpp"',
        "namespace runtime {",
        "class ModelA final : public contracts::IModel {",
        "public:",
        "  ModelA() = default;",
        "  ~ModelA() override = default;",
        "  ModelA(const ModelA&) = delete;",
        "  ModelA& operator=(const ModelA&) = delete;",
        "  int load() override;",
        "  int reset() override;",
        "  int prefill() override;",
        "  int decode() override;",
        "  int commit() override;",
        "  int stats() const override;",
        "};",
        "class ModelB final : public contracts::IModel {",
        "public:",
        "  ModelB() = default;",
        "  ~ModelB() override = default;",
        "  ModelB(const ModelB&) = delete;",
        "  ModelB& operator=(const ModelB&) = delete;",
        "  int load() override;",
        "  int reset() override;",
        "  int prefill() override;",
        "  int decode() override;",
        "  int commit() override;",
        "  int stats() const override;",
        "};",
        "class RunnerA {",
        "public:",
        "  RunnerA() = default;",
        "  ~RunnerA() = default;",
        "  RunnerA& operator=(const RunnerA&) = delete;",
        "  RunnerA& operator=(RunnerA&&) = delete;",
        "  int init();",
        "  int step();",
        "  int reset();",
        "  int capacity() const;",
        "  int offset() const;",
        "  int alpha_only() const;",
        "  int alpha_extra() const;",
        "};",
        "class RunnerB {",
        "public:",
        "  RunnerB() = default;",
        "  ~RunnerB() = default;",
        "  RunnerB& operator=(const RunnerB&) = delete;",
        "  RunnerB& operator=(RunnerB&&) = delete;",
        "  int init();",
        "  int step();",
        "  int reset();",
        "  int capacity() const;",
        "  int offset() const;",
        "  int beta_only() const;",
        "  int beta_extra() const;",
        "};",
        "}",
      ].join("\n"),
      "src/shaders/smem.metal": [
        "#include <metal_stdlib>",
        "using namespace metal;",
        "struct TileM8 {",
        "  float sc_a[64];",
        "  float sc_b[64];",
        "  half rb[64];",
        "  union {",
        "    struct { half w[64 * 34]; half x[8 * 36]; } s;",
        "    float out[8 * 64];",
        "  } tile;",
        "};",
        "struct TileM64 {",
        "  float sc_a[64];",
        "  float sc_b[64];",
        "  half rb[64];",
        "  union {",
        "    struct { half w[64 * 66]; half x[64 * 68]; } s;",
        "    float out[32 * 64];",
        "  } tile;",
        "};",
      ].join("\n"),
    });
    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [
        { id: "L0_Contracts", rank: 0, globs: ["src/contracts/**"], allow: [] },
        { id: "L1_Runtime", rank: 1, globs: ["src/runtime/**"], allow: ["L0_Contracts"] },
        { id: "L1_Shaders", rank: 1, globs: ["src/shaders/**"], allow: [] },
      ],
      dedup: { forbid_type_duplicates: true },
    };
    // GREEN: inheritance via `contracts::IModel`, deleted `operator=`, and distinct inline-union array extents produce 0 false type_duplicates
    const green = evaluateContract(tmp, contract);
    assert.equal(green.ok, true, JSON.stringify(green.violations));
    const g = buildRepoGraph(tmp, contract, { useCache: false });
    const runnerA = g.files["src/runtime/impls.hpp"]?.types.find((t) => t.simpleName === "RunnerA");
    assert.ok(runnerA && !runnerA.methodNames.includes("operator="), JSON.stringify(runnerA?.methodNames));

    // RED: an identical copy of TileM8 (same inline union dimensions) MUST still be flagged as type_duplicate
    writeFiles(tmp, {
      "src/shaders/smem_dup.metal": [
        "#include <metal_stdlib>",
        "using namespace metal;",
        "struct TileM8Copy {",
        "  float sc_a[64];",
        "  float sc_b[64];",
        "  half rb[64];",
        "  union {",
        "    struct { half w[64 * 34]; half x[8 * 36]; } s;",
        "    float out[8 * 64];",
        "  } tile;",
        "};",
      ].join("\n"),
    });
    const red = evaluateContract(tmp, contract);
    assert.equal(red.ok, false);
    assert.ok(
      red.violations.some((v) => v.rule === "type_duplicate" && v.detail.includes("TileM8Copy") && v.detail.includes("TileM8")),
      JSON.stringify(red.violations),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++ namespaced topLevel, kPascalCase constants, fileScope static vars, class-static state writers, and POSIX I/O effects", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-ns-"));
  try {
    writeFiles(tmp, {
      "src/policies/cfg.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "namespace app::policies {",
        "inline constexpr std::uint32_t kPageSize = 4096U;",
        "inline constexpr std::uint64_t kBufBytes = 64ULL * 1024ULL;",
        "struct PolicyModel { int a; int b; int c; };",
        "class PolicyHost {",
        "  struct NestedDetail { int x; int y; };",
        "public:",
        "  int compute() const { return 1; }",
        "};",
        "inline int pure_helper(int v) { return v + 1; }",
        "}",
      ].join("\n"),
      "src/policies/bad_state.cpp": [
        "namespace app::policies {",
        "static int g_mut_counter = 0;",
        "}",
      ].join("\n"),
      "src/runtime/worker.hpp": [
        "#pragma once",
        "#include <atomic>",
        "#include <cstdint>",
        "namespace app::runtime {",
        "inline constexpr std::uint32_t kPageSize = 8192U;",
        "inline constexpr std::uint64_t kBufBytes = 64 * 1024;",
        "struct RogueModel { int p; int q; int r; };",
        "class Pool {",
        "public:",
        "  void init();",
        "private:",
        "  static std::atomic<std::uint64_t> instance_counter_;",
        "};",
        "}",
      ].join("\n"),
      "src/runtime/worker.cpp": [
        '#include "runtime/worker.hpp"',
        "#include <fcntl.h>",
        "#include <unistd.h>",
        "namespace app::runtime {",
        "namespace {",
        "constexpr std::uint32_t kPageSize = 1234U;",
        "}",
        "std::atomic<std::uint64_t> Pool::instance_counter_{0ULL};",
        "void Pool::init() {",
        "  const auto id = ++instance_counter_;",
        '  const char* path = "in.bin";',
        '  const char* out_path = "out.bin";',
        "  char buf[64]{};",
        "  int fd = ::open(path, O_RDONLY);",
        "  ::pread(fd, buf, 64, 0);",
        "  int wfd = ::open(out_path, O_WRONLY | O_CREAT, 0644);",
        "  ::pwrite(wfd, buf, 64, 0);",
        "  ::fsync(wfd);",
        "  (void)id;",
        "}",
        "}",
      ].join("\n"),
    });
    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [
        { id: "L0_Policies", rank: 0, globs: ["src/policies/**"], allow: [] },
        { id: "L1_Runtime", rank: 1, globs: ["src/runtime/**"], allow: ["L0_Policies"] },
      ],
      data_boundaries: { model_layers: ["L0_Policies"] },
      dedup: { forbid_duplicate_constants: true },
      hygiene: { forbid_stored_static_var_layers: ["L0_Policies"] },
    };

    const g = buildRepoGraph(tmp, contract, { useCache: false });
    const cfgInfo = g.files["src/policies/cfg.hpp"]!;
    const policyModel = cfgInfo.types.find((t) => t.simpleName === "PolicyModel");
    const nestedDetail = cfgInfo.types.find((t) => t.simpleName === "NestedDetail");
    const pureFn = cfgInfo.functions.find((f) => f.name === "pure_helper");
    assert.equal(policyModel?.topLevel, true);
    assert.equal(nestedDetail?.topLevel, false);
    assert.equal(pureFn?.topLevel, true);

    // Class-static state writer resolved across unqualified `++instance_counter_`
    const poolState = g.states.find((s) => s.name === "Pool::instance_counter_");
    assert.ok(poolState, JSON.stringify(g.states));
    assert.equal(poolState.writers.length, 1, JSON.stringify(poolState));
    assert.equal(poolState.writers[0]!.file, "src/runtime/worker.cpp");

    // POSIX pread/pwrite/fsync/open effects captured
    const initFn = g.files["src/runtime/worker.cpp"]!.functions.find((f) => f.name === "init");
    assert.ok(initFn?.effects.includes("fs_read") && initFn?.effects.includes("fs_write"), JSON.stringify(initFn?.effects));

    // Gate checks: model_outside_layer, stored_static_var, duplicate_constant (drift vs non-drift, anon-ns excluded)
    const res = evaluateContract(tmp, contract, { useCache: false });
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.rule === "model_outside_layer" && v.detail.includes("RogueModel")), JSON.stringify(res.violations));
    assert.ok(res.violations.some((v) => v.rule === "stored_static_var" && v.detail.includes("g_mut_counter")), JSON.stringify(res.violations));
    const dupConsts = res.violations.filter((v) => v.rule === "duplicate_constant");
    assert.ok(dupConsts.some((v) => v.detail.includes("kPageSize") && v.detail.includes("drifts")), JSON.stringify(dupConsts));
    assert.ok(dupConsts.some((v) => v.detail.includes("kBufBytes") && !v.detail.includes("drifts")), JSON.stringify(dupConsts));
    assert.ok(!dupConsts.some((v) => v.detail.includes("src/runtime/worker.cpp")), `anon-ns constant must stay file-private: ${JSON.stringify(dupConsts)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++ nested Impl types, comma-separated fields, k=8/:: shingle precision, I/O effects, local statics, and contract-legal dedup FIX hints", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-audit2-"));
  try {
    writeFiles(tmp, {
      "src/policies/pure_ok.cpp": [
        "#include <array>",
        "#include <cstdint>",
        "namespace app::policies {",
        "int lookup_hex(std::size_t idx) {",
        "  static constexpr std::array<char, 16U> kHex = {'0','1','2','3','4','5','6','7','8','9','a','b','c','d','e','f'};",
        "  return kHex[idx & 15U];",
        "}",
        "void slru_push_head(int* prev, int* next, int* head, int* tail, int* count, int idx) {",
        "  if (idx < 0 || head == nullptr || tail == nullptr) { return; }",
        "  prev[idx] = -1;",
        "  next[idx] = *head;",
        "  if (*head != -1) { prev[*head] = idx; } else { *tail = idx; }",
        "  *head = idx;",
        "  ++(*count);",
        "  const auto h = static_cast<std::size_t>(*head);",
        "  if (h > 1024U) { *count = static_cast<int>(h); }",
        "}",
        "void slru_unlink(int* prev, int* next, int* head, int* tail, int* count, int idx) {",
        "  if (idx < 0 || head == nullptr || tail == nullptr) { return; }",
        "  if (prev[idx] != -1) { next[prev[idx]] = next[idx]; } else { *head = next[idx]; }",
        "  if (next[idx] != -1) { prev[next[idx]] = prev[idx]; } else { *tail = prev[idx]; }",
        "  if (*count > 0) { --(*count); }",
        "  prev[idx] = -1;",
        "  next[idx] = -1;",
        "  const auto c = static_cast<std::size_t>(*count);",
        "  if (c == 0U) { *head = -1; *tail = -1; }",
        "}",
        "}",
      ].join("\n"),
      "src/policies/pure_bad_static.cpp": [
        "#include <atomic>",
        "#include <cstdint>",
        "namespace app::policies {",
        "std::uint32_t next_id() {",
        "  static std::atomic<std::uint32_t> counter{0U};",
        "  return ++counter;",
        "}",
        "void mark_thread() {",
        "  thread_local bool seen = false;",
        "  seen = true;",
        "}",
        "}",
      ].join("\n"),
      "src/drivers/a/driver_a.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "namespace app::drivers::a {",
        "inline constexpr std::uint32_t kSharedTileSize = 64U;",
        "struct ProjLayoutA {",
        "  std::uint32_t d_out, d_in;",
        "  std::uint64_t offset_bytes, size_bytes;",
        "};",
        "}",
      ].join("\n"),
      "src/drivers/b/driver_b.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "namespace app::drivers::b {",
        "inline constexpr std::uint32_t kSharedTileSize = 64U;",
        "struct ProjLayoutB {",
        "  std::uint32_t d_out;",
        "  std::uint32_t d_in;",
        "  std::uint64_t offset_bytes;",
        "  std::uint64_t size_bytes;",
        "};",
        "}",
      ].join("\n"),
      "src/models/alpha/alpha_policy.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "#include <vector>",
        "namespace app::models::alpha {",
        "struct AlphaRouteResult {",
        "  bool ok = false;",
        "  std::vector<std::uint32_t> expert_ids;",
        "  std::vector<float> expert_weights;",
        "};",
        "}",
      ].join("\n"),
      "src/models/beta/beta_policy.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "#include <vector>",
        "namespace app::models::beta {",
        "struct BetaRouteResult {",
        "  bool ok = false;",
        "  std::vector<std::uint32_t> expert_ids;",
        "  std::vector<float> expert_weights;",
        "};",
        "}",
      ].join("\n"),
      "src/runtime/io_and_pimpl.cpp": [
        "#include <cstdint>",
        "#include <filesystem>",
        "#include <fstream>",
        "#include <sys/mman.h>",
        "#include <fcntl.h>",
        "namespace app::runtime {",
        "class Runner { struct Impl; };",
        "struct Runner::Impl {",
        "  struct NestedMeta {",
        "    float sc, bi;",
        "    std::uint32_t count;",
        "  };",
        "  enum class NestedTag { kA, kB };",
        "};",
        "bool read_stream(const char* path) {",
        "  std::ifstream ifs{path, std::ios::binary};",
        "  return ifs.is_open();",
        "}",
        "bool write_stream(const char* path) {",
        "  std::ofstream ofs(path);",
        "  return ofs.is_open();",
        "}",
        "int open_dyn_read(const char* p, int flags) { return ::open(p, flags); }",
        "int open_dyn_create(const char* p, int flags, mode_t m) { return ::open(p, flags, m); }",
        "void remove_anchor(const char* p) { std::filesystem::remove(p); }",
        "void* map_anon(std::size_t n) { return ::mmap(nullptr, n, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0); }",
        "void* map_backing_file(std::size_t n, int fd) { return ::mmap(nullptr, n, PROT_READ, MAP_PRIVATE, fd, 0); }",
        "}",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [
        { id: "L0_Policies", rank: 0, globs: ["src/policies/**"], allow: [] },
        { id: "L1_Contracts", rank: 1, globs: ["src/contracts/**"], allow: ["L0_Policies"] },
        { id: "L2a_DriverA", rank: 2, globs: ["src/drivers/a/**"], allow: ["L0_Policies", "L1_Contracts"] },
        { id: "L2a_DriverB", rank: 2, globs: ["src/drivers/b/**"], allow: ["L0_Policies", "L1_Contracts"] },
        { id: "L2b_Models", rank: 3, globs: ["src/models/**"], allow: ["L0_Policies", "L1_Contracts"] },
        { id: "L3_Runtime", rank: 4, globs: ["src/runtime/**"], allow: ["L0_Policies", "L1_Contracts", "L2a_DriverA", "L2a_DriverB", "L2b_Models"] },
      ],
      isolated_siblings: ["src/models/*"],
      dedup: { forbid_type_duplicates: true, forbid_function_clones: true, forbid_duplicate_constants: true },
      hygiene: { forbid_stored_static_var_layers: ["L0_Policies"] },
    };

    const g = buildRepoGraph(tmp, contract, { useCache: false });
    const res = evaluateContract(tmp, contract, { useCache: false, useBaseline: false });

    // 1. Out-of-line qualified nested types preserve outer class qualifier (`Runner::Impl::NestedMeta`)
    const rtInfo = g.files["src/runtime/io_and_pimpl.cpp"]!;
    assert.ok(rtInfo.types.some((t) => t.name === "app::runtime::Runner::Impl::NestedMeta"), JSON.stringify(rtInfo.types.map((t) => t.name)));
    assert.ok(rtInfo.types.some((t) => t.name === "app::runtime::Runner::Impl::NestedTag"), JSON.stringify(rtInfo.types.map((t) => t.name)));

    // 2. Comma-separated member fields (`float sc, bi;` and `std::uint32_t d_out, d_in;`) are all extracted
    const metaProps = rtInfo.typeStoredProps.filter((p) => p.ownerType === "app::runtime::Runner::Impl::NestedMeta").map((p) => `${p.name}:${p.type}`);
    assert.deepEqual(metaProps, ["sc:float", "bi:float", "count:std::uint32_t"]);
    const drvAProps = g.files["src/drivers/a/driver_a.hpp"]!.typeStoredProps.map((p) => p.name);
    assert.deepEqual(drvAProps, ["d_out", "d_in", "offset_bytes", "size_bytes"]);

    // 3. C++ I/O effects: ifstream/ofstream var decls, ::open, filesystem::remove, file mmap vs anon mmap (0 FP)
    const effOf = (name: string) => rtInfo.functions.find((f) => f.name === name)?.effects ?? [];
    assert.deepEqual(effOf("read_stream"), ["fs_read"]);
    assert.deepEqual(effOf("write_stream"), ["fs_write"]);
    assert.deepEqual(effOf("open_dyn_read"), ["fs_read"]);
    assert.deepEqual(effOf("open_dyn_create"), ["fs_write"]);
    assert.deepEqual(effOf("remove_anchor"), ["fs_write"]);
    assert.deepEqual(effOf("map_anon"), []);
    assert.deepEqual(effOf("map_backing_file"), ["fs_read"]);

    // 4. Function-local mutable static & thread_local caught in L0_Policies while static constexpr table has 0 FP
    const staticVs = res.violations.filter((v) => v.rule === "stored_static_var");
    assert.ok(staticVs.some((v) => v.detail.includes("counter")), JSON.stringify(staticVs));
    assert.ok(staticVs.some((v) => v.detail.includes("seen")), JSON.stringify(staticVs));
    assert.ok(!staticVs.some((v) => v.detail.includes("kHex")), JSON.stringify(staticVs));

    // 5. Shingle k=8 + :: collapse eliminates opposite linked-list push vs unlink false clone
    assert.ok(!res.violations.some((v) => v.rule === "function_clone" && v.detail.includes("slru_")), JSON.stringify(res.violations));

    // 6. Contract-legal FIX hints across disallowed layers & isolated_siblings (never suggest illegal imports)
    const drvDup = res.violations.find((v) => v.rule === "type_duplicate" && v.detail.includes("ProjLayoutB"));
    assert.ok(drvDup?.detail.includes("Hoist shared type into a common allowed layer ([L0_Policies, L1_Contracts])"), drvDup?.detail);
    const sibDup = res.violations.find((v) => v.rule === "type_duplicate" && v.detail.includes("BetaRouteResult"));
    assert.ok(sibDup?.detail.includes("Hoist shared type into a common allowed layer ([L0_Policies, L1_Contracts])"), sibDup?.detail);
    const constDup = res.violations.find((v) => v.rule === "duplicate_constant" && v.detail.includes("kSharedTileSize"));
    assert.ok(constDup?.detail.includes("Hoist 'kSharedTileSize' into a common allowed layer ([L0_Policies, L1_Contracts])"), constDup?.detail);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++ call resolution (0 STL pollution, typed receivers, argTypes, transitive loop-I/O), unnamed params, device fields, file::sym keys, and :: views", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-views-calls-"));
  try {
    writeFiles(tmp, {
      "src/contracts/model.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "#include <span>",
        "#include <string_view>",
        "namespace app::contracts {",
        "struct TreeSpec { std::uint32_t nodes = 0U; };",
        "class IModel {",
        "public:",
        "  virtual ~IModel() = default;",
        "  virtual bool save_prefix(std::string_view /*path*/, const TreeSpec& /*tree*/, std::span<const std::uint32_t> /*ids*/) noexcept;",
        "};",
        "}",
      ].join("\n"),
      "src/contracts/model.cpp": [
        '#include "model.hpp"',
        "namespace app::contracts {",
        "bool IModel::save_prefix(std::string_view /*path*/, const TreeSpec& /*tree*/, std::span<const std::uint32_t> /*ids*/) noexcept {",
        "  return false;",
        "}",
        "}",
      ].join("\n"),
      "src/drivers/slab.hpp": [
        "#pragma once",
        "#include <cstddef>",
        "namespace app::drivers {",
        "class AlignedSlab {",
        "public:",
        "  void* data() const noexcept;",
        "  bool valid() const noexcept;",
        "};",
        "}",
      ].join("\n"),
      "src/drivers/slab.cpp": [
        '#include "slab.hpp"',
        "namespace app::drivers {",
        "void* AlignedSlab::data() const noexcept { return nullptr; }",
        "bool AlignedSlab::valid() const noexcept { return true; }",
        "}",
      ].join("\n"),
      "src/drivers/io.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "#include <span>",
        "namespace app::drivers {",
        "class FileReader {",
        "public:",
        "  bool pread_exact(std::uint64_t off, std::span<std::uint8_t> dst) const noexcept;",
        "};",
        "}",
      ].join("\n"),
      "src/drivers/io.cpp": [
        '#include "io.hpp"',
        "#include <unistd.h>",
        "namespace app::drivers {",
        "static inline bool pread_fd_exact(int fd, std::uint64_t off, std::span<std::uint8_t> dst) noexcept {",
        "  return ::pread(fd, dst.data(), dst.size(), static_cast<off_t>(off)) >= 0;",
        "}",
        "bool FileReader::pread_exact(std::uint64_t off, std::span<std::uint8_t> dst) const noexcept {",
        "  return pread_fd_exact(0, off, dst);",
        "}",
        "}",
      ].join("\n"),
      "src/drivers/metal_ctx.hpp": [
        "#pragma once",
        "#include <memory>",
        "namespace app::metal {",
        "class MetalContext {",
        "public:",
        "  static std::shared_ptr<MetalContext> create() noexcept;",
        "  bool valid() const noexcept;",
        "  void reset() noexcept;",
        "private:",
        "  struct Impl;",
        "  std::unique_ptr<Impl> impl_;",
        "};",
        "struct MetalContextAccess {",
        "  static std::shared_ptr<MetalContext> resolve_or_create() noexcept;",
        "};",
        "}",
      ].join("\n"),
      "src/drivers/metal_ctx.mm": [
        '#include "metal_ctx.hpp"',
        "@import Metal;",
        "namespace app::metal {",
        "struct MetalContext::Impl {",
        "  id<MTLDevice> device = nil;",
        "  id<MTLLibrary> library = nil;",
        "  void ping() const noexcept {}",
        "};",
        "static id<MTLComputePipelineState> load_pipe(id<MTLDevice> device, id<MTLLibrary> lib) {",
        "  (void)device; (void)lib; return nil;",
        "}",
        "std::shared_ptr<MetalContext> MetalContext::create() noexcept { return std::make_shared<MetalContext>(); }",
        "bool MetalContext::valid() const noexcept { impl_->ping(); return impl_ != nullptr; }",
        "void MetalContext::reset() noexcept {}",
        "std::shared_ptr<MetalContext> MetalContextAccess::resolve_or_create() noexcept { return MetalContext::create(); }",
        "}",
      ].join("\n"),
      "src/drivers/params.h": [
        "#pragma once",
        "#include <stdint.h>",
        "struct ShaderTileParams { uint32_t m_rows; uint32_t n_cols; };",
      ].join("\n"),
      "src/runtime/adapter.hpp": [
        "#pragma once",
        '#include "contracts/model.hpp"',
        '#include "drivers/io.hpp"',
        '#include "drivers/metal_ctx.hpp"',
        '#include "drivers/slab.hpp"',
        "namespace app::runtime {",
        "class TokenCache { public: std::size_t size() const noexcept; void clear() noexcept; };",
        "class QwenAdapter : public contracts::IModel {",
        "public:",
        "  bool run_batch(std::uint32_t n, const drivers::FileReader& reader, const drivers::AlignedSlab& slab);",
        "};",
        "}",
      ].join("\n"),
      "src/runtime/adapter.cpp": [
        '#include "adapter.hpp"',
        "#include <vector>",
        "namespace app::runtime {",
        "std::size_t TokenCache::size() const noexcept { return 0U; }",
        "void TokenCache::clear() noexcept {}",
        "static constexpr bool is_ready(std::uint32_t n) noexcept { return n > 0U; }",
        "bool QwenAdapter::run_batch(std::uint32_t n, const drivers::FileReader& reader, const drivers::AlignedSlab& slab) {",
        "  std::vector<std::uint8_t> buf(64U);",
        "  if (buf.size() == 0U || !is_ready(n)) { buf.clear(); return false; }",
        "  auto ctx = metal::MetalContextAccess::resolve_or_create();",
        "  if (!ctx->valid() || !slab.valid()) { ctx.reset(); return false; }",
        "  void* p = slab.data(); (void)p;",
        "  for (std::uint32_t i = 0U; i < n; ++i) {",
        "    if (!reader.pread_exact(i * 64ULL, buf)) return false;",
        "  }",
        "  return true;",
        "}",
        "}",
      ].join("\n"),
      "src/cli/main.cpp": [
        '#include "runtime/adapter.hpp"',
        "int main() {",
        "  auto ctx = app::metal::MetalContext::create();",
        "  app::drivers::FileReader r;",
        "  app::drivers::AlignedSlab s;",
        "  app::runtime::QwenAdapter ad;",
        "  return (ctx && ad.run_batch(4U, r, s)) ? 0 : 1;",
        "}",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [
        { id: "L0_Contracts", rank: 0, globs: ["src/contracts/**"], allow: [] },
        { id: "L1_Drivers", rank: 1, globs: ["src/drivers/**"], allow: ["L0_Contracts"] },
        { id: "L2_Runtime", rank: 2, globs: ["src/runtime/**"], allow: ["L0_Contracts", "L1_Drivers"] },
        { id: "L3_CLI", rank: 3, globs: ["src/cli/**"], allow: ["L0_Contracts", "L1_Drivers", "L2_Runtime"] },
      ],
    };

    const g = buildRepoGraph(tmp, contract, { useCache: false });

    // 1. Unnamed C++ params, `id<MTLDevice> device` fields/params, and stripped returnType specifiers
    const saveFn = g.files["src/contracts/model.cpp"]!.functions.find((f) => f.name === "save_prefix");
    assert.deepEqual(saveFn?.paramTypes, ["std::string_view", "const TreeSpec&", "std::span<const std::uint32_t>"]);
    const implProps = g.files["src/drivers/metal_ctx.mm"]!.typeStoredProps.filter((p) => p.ownerType?.endsWith("MetalContext::Impl"));
    assert.ok(implProps.some((p) => p.name === "device" && p.type === "id<MTLDevice>"), JSON.stringify(implProps));
    const loadPipeFn = g.files["src/drivers/metal_ctx.mm"]!.functions.find((f) => f.name === "load_pipe");
    assert.deepEqual(loadPipeFn?.paramTypes, ["id<MTLDevice>", "id<MTLLibrary>"]);
    const preadHelper = g.files["src/drivers/io.cpp"]!.functions.find((f) => f.name === "pread_fd_exact");
    assert.equal(preadHelper?.returnType, "bool");
    const readyFn = g.files["src/runtime/adapter.cpp"]!.functions.find((f) => f.name === "is_ready");
    assert.equal(readyFn?.returnType, "bool");

    // 2. `symbolUsedBy` uses canonical `file::sym` separator (zero `file:sym` single-colon keys)
    const symKeys = Object.keys(g.symbolUsedBy);
    assert.ok(symKeys.length > 0 && symKeys.every((k) => k.includes("::") && Object.hasOwn(g.files, k.slice(0, k.indexOf("::")))), JSON.stringify(symKeys));

    // 3. Receiver-aware call resolution: ZERO STL pollution, exact typed receivers, smart-ptr dot isolation, argTypes, transitive loop-I/O
    const adapterCalls = g.callEdges.filter((c) => c.fromFile === "src/runtime/adapter.cpp");
    assert.ok(!adapterCalls.some((c) => c.toFn.endsWith(".size") || c.toFn.endsWith(".clear")), `STL buf.size()/clear() must NOT pollute TokenCache: ${JSON.stringify(adapterCalls)}`);
    assert.ok(!adapterCalls.some((c) => c.toFn.endsWith("MetalContext.reset")), `shared_ptr dot ctx.reset() must NOT resolve to MetalContext.reset: ${JSON.stringify(adapterCalls)}`);
    assert.ok(adapterCalls.some((c) => c.toFn.endsWith("MetalContext.valid")), `auto @ret ctx->valid() must resolve to MetalContext.valid: ${JSON.stringify(adapterCalls)}`);
    assert.ok(adapterCalls.some((c) => c.toFn.endsWith("AlignedSlab.valid")), `slab.valid() must resolve to AlignedSlab.valid: ${JSON.stringify(adapterCalls)}`);
    assert.ok(adapterCalls.some((c) => c.toFn.endsWith("AlignedSlab.data")), `slab.data() must resolve to AlignedSlab.data: ${JSON.stringify(adapterCalls)}`);
    const ioLoopEdge = adapterCalls.find((c) => c.toFn.endsWith("FileReader.pread_exact"));
    assert.ok(ioLoopEdge?.inLoop && ioLoopEdge.effects.includes("fs_read"), `expected transitive loop-I/O edge: ${JSON.stringify(ioLoopEdge)}`);
    assert.deepEqual(ioLoopEdge.argTypes, ["std::uint64_t", "std::span<std::uint8_t>"]);
    const pimplPing = g.callEdges.find((c) => c.fromFile === "src/drivers/metal_ctx.mm" && c.toFn.endsWith("MetalContext::Impl.ping"));
    assert.ok(pimplPing, "impl_->ping() must resolve to MetalContext::Impl.ping");

    // 4. Views: compact loop-I/O, C++ :: queries in area/flow, :: subtypes, .h file query without unrelated Symbol Importers, and catalog clean sigs
    const compactOut = renderCompact(g, contract);
    assert.ok(compactOut.includes("Loop-I/O hot-spots: 1"), compactOut);

    const areaQual = renderArea(g, "app::metal::MetalContext");
    assert.ok(areaQual.includes("# Area Card: 'app::metal::MetalContext' (2 file(s))"), areaQual);
    assert.ok(areaQual.includes("src/drivers/metal_ctx.mm::app::metal::MetalContext.create <- src/cli/main.cpp:3"), areaQual);

    const flowCreate = renderFlow(g, "MetalContext::create");
    assert.ok(flowCreate.includes("## Incoming Callers (2)") && flowCreate.includes("src/cli/main.cpp:3"), flowCreate);
    assert.ok(flowCreate.includes("## Definitions (2)"), flowCreate);

    const flowModel = renderFlow(g, "IModel");
    assert.ok(flowModel.includes("## Subtypes / Implementations (1)") && flowModel.includes("QwenAdapter -> app::contracts::IModel"), flowModel);

    const flowHdr = renderFlow(g, "params.h");
    assert.ok(flowHdr.includes("ShaderTileParams") && !flowHdr.includes("## Symbol Importers"), flowHdr);

    const catalogOut = renderCatalogSummary(g);
    assert.ok(catalogOut.includes("fn main() -> int") && !catalogOut.includes("static inline"), catalogOut);

    // 5. CLI EPIPE handling: closing stdout pipe cleanly exits without unhandled EPIPE crash
    const cPath = path.join(tmp, ".tectum", "contract.json");
    fs.mkdirSync(path.dirname(cPath), { recursive: true });
    fs.writeFileSync(cPath, JSON.stringify(contract), "utf-8");
    const pipeCp = spawnSync(
      "sh",
      ["-c", `"${process.execPath}" "${CLI_DIST}" catalog --root "${tmp}" --no-cache | head -n 2`],
      { encoding: "utf-8" },
    );
    assert.equal(pipeCp.status, 0, pipeCp.stderr);
    assert.ok(!pipeCp.stderr.includes("EPIPE"), pipeCp.stderr);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++20 range-for & local-init param-taint forwarding links initializer_list batch Metal loaders and resolves loop-var receivers", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-rangefor-loader-"));
  try {
    writeFiles(tmp, {
      "src/drivers/shaders/batch.metal": [
        "#include <metal_stdlib>",
        "using namespace metal;",
        "kernel void k_batch_a(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { x[i] += 1.0f; }",
        "kernel void k_batch_b(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { x[i] += 2.0f; }",
      ].join("\n"),
      "src/drivers/shaders/dead.metal": [
        "#include <metal_stdlib>",
        "kernel void k_unused_batch(device float* x [[buffer(0)]], uint i [[thread_position_in_grid]]) { x[i] = 0.0f; }",
      ].join("\n"),
      "src/drivers/metal_ctx_objc.h": [
        "#pragma once",
        "@import Metal;",
        "#include <initializer_list>",
        "#include <vector>",
        "struct PipeSpec { id<MTLComputePipelineState>* slot; NSString* name; };",
        "struct MetalCtx {",
        "  static id<MTLComputePipelineState> load_pipeline(id<MTLLibrary> lib, NSString* name);",
        "  static bool load_batch(id<MTLLibrary> lib, std::initializer_list<PipeSpec> specs) {",
        "    for (const PipeSpec& spec : specs) {",
        "      NSString* nm = spec.name;",
        "      if (load_pipeline(lib, nm) == nil) return false;",
        "    }",
        "    return true;",
        "  }",
        "};",
        "struct Worker { void run() const; };",
      ].join("\n"),
      "src/drivers/metal_ctx.mm": [
        '#include "metal_ctx_objc.h"',
        "id<MTLComputePipelineState> MetalCtx::load_pipeline(id<MTLLibrary> lib, NSString* name) {",
        "  (void)[lib newFunctionWithName:name];",
        "  return nil;",
        "}",
        "void Worker::run() const {}",
      ].join("\n"),
      "src/drivers/ops.h": [
        "#pragma once",
        '#include "metal_ctx_objc.h"',
        "void init_ops(id<MTLLibrary> lib, const std::vector<Worker>& items, int n);",
      ].join("\n"),
      "src/drivers/ops.mm": [
        '#include "ops.h"',
        "void init_ops(id<MTLLibrary> lib, const std::vector<Worker>& items, int n) {",
        "  id<MTLComputePipelineState> a = nil, b = nil;",
        '  (void)MetalCtx::load_batch(lib, { {&a, @"k_batch_a"}, {&b, @"k_batch_b"} });',
        "  for (const Worker& w : items) { w.run(); }",
        "  (void)n;",
        "}",
      ].join("\n"),
      "src/cli/main.mm": [
        '#include "../drivers/ops.h"',
        "int main() { std::vector<Worker> ws(1); init_ops(nil, ws, 1); return 0; }",
      ].join("\n"),
    });
    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [
        { id: "L1_Drivers", rank: 0, globs: ["src/drivers/**"], allow: [] },
        { id: "L2_Cli", rank: 1, globs: ["src/cli/**"], allow: ["L1_Drivers"] },
      ],
      hygiene: {
        forbid_orphan_modules_layers: ["L1_Drivers"],
      },
    };
    const g = buildRepoGraph(tmp, contract, { useCache: false });
    const edge = g.edges.find((e) => e.from === "src/drivers/ops.mm" && e.to === "src/drivers/shaders/batch.metal");
    assert.ok(edge?.symbols.includes("k_batch_a") && edge.symbols.includes("k_batch_b"), JSON.stringify(g.edges));

    const runCall = g.callEdges.find((c) => c.fromFile === "src/drivers/ops.mm" && c.toFn === "Worker.run");
    assert.ok(runCall?.inLoop, `expected inLoop call to Worker.run: ${JSON.stringify(g.callEdges)}`);

    const res = evaluateContract(tmp, contract, { useCache: false });
    const orphans = res.violations.filter((v) => v.rule === "orphan_module").map((v) => v.detail);
    assert.ok(!orphans.some((d) => d.includes("batch.metal")), JSON.stringify(orphans));
    assert.ok(orphans.some((d) => d.includes("dead.metal")), JSON.stringify(orphans));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++ preprocessor split-header (#if ... { ... #else ... { ... #endif) and #if 0 dead branches preserve exact function boundaries", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-pp-split-"));
  try {
    const bigBody = Array.from({ length: 24 }, (_, idx) => `  acc += static_cast<int>(x + ${idx});`).join("\n");
    writeFiles(tmp, {
      "src/runtime/cache.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "namespace app::runtime {",
        "#if defined(APP_HAS_METAL)",
        "struct CacheBase { int a; };",
        "struct SplitHdr : public CacheBase {",
        "#else",
        "struct SplitHdr {",
        "#endif",
        "  int value = 0;",
        "};",
        "class SplitCache {",
        "public:",
        "  int initialize(int cfg, const void* drv) noexcept;",
        "  bool valid() const noexcept;",
        "  void reset() noexcept;",
        "  int oversized(int x) const noexcept;",
        "};",
        "}",
      ].join("\n"),
      "src/runtime/cache.cpp": [
        '#include "runtime/cache.hpp"',
        "namespace app::runtime {",
        "#if 0",
        "int dead_disabled_fn(int x) {",
        "  return x;",
        "#else",
        "static int live_after_if0(int x) {",
        "#endif",
        "  return x + 1;",
        "}",
        "#if defined(APP_HAS_METAL)",
        "int SplitCache::initialize(int cfg, const void* metal_drv) noexcept {",
        "#else",
        "int SplitCache::initialize(int cfg, const void* unused_drv) noexcept {",
        "  (void)unused_drv;",
        "#endif",
        "  if (cfg <= 0) { return -1; }",
        "#if defined(APP_HAS_METAL)",
        "  if (metal_drv != nullptr) { return live_after_if0(cfg); }",
        "#endif",
        "  return cfg;",
        "}",
        "bool SplitCache::valid() const noexcept {",
        "  return true;",
        "}",
        "void SplitCache::reset() noexcept {",
        "  (void)valid();",
        "}",
        "int SplitCache::oversized(int x) const noexcept {",
        "  int acc = 0;",
        bigBody,
        "  return acc;",
        "}",
        "}",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [{ id: "L0_Runtime", rank: 0, globs: ["src/**"], allow: [] }],
      hygiene: { max_function_loc: 20 },
    };

    const g = buildRepoGraph(tmp, contract, { useCache: false });
    const info = g.files["src/runtime/cache.cpp"]!;
    assert.equal(info.parseError, null, String(info.parseError));

    const names = info.functions.map((f) => f.name);
    assert.ok(!names.includes("dead_disabled_fn"), `dead #if 0 fn must be skipped: ${JSON.stringify(names)}`);
    assert.deepEqual(names, ["live_after_if0", "initialize", "valid", "reset", "oversized"]);

    const initFn = info.functions.find((f) => f.name === "initialize")!;
    assert.ok(initFn.bodyLoc <= 15, `expected initialize bodyLoc <= 15, got ${initFn.bodyLoc}`);
    // Without -DAPP_HAS_METAL, Clang's real preprocessor compiles out the APP_HAS_METAL branch.
    assert.ok(!initFn.calls.includes("live_after_if0"), JSON.stringify(initFn.calls));

    // With -DAPP_HAS_METAL in compile_commands.json, Clang activates the APP_HAS_METAL branch and resolves live_after_if0!
    writeFiles(tmp, {
      "compile_commands.json": JSON.stringify([
        {
          directory: tmp,
          arguments: ["clang++", "-std=c++20", "-I", "src", "-DAPP_HAS_METAL", "-c", "src/runtime/cache.cpp"],
          file: "src/runtime/cache.cpp",
        },
      ]),
    });
    const gMetal = buildRepoGraph(tmp, contract, { useCache: false });
    const initMetal = gMetal.files["src/runtime/cache.cpp"]!.functions.find((f) => f.name === "initialize")!;
    assert.ok(initMetal.bodyLoc <= 15, `expected initialize bodyLoc <= 15 with -DAPP_HAS_METAL, got ${initMetal.bodyLoc}`);
    assert.ok(initMetal.calls.includes("live_after_if0"), JSON.stringify(initMetal.calls));

    const hdrType = g.files["src/runtime/cache.hpp"]!.types.find((t) => t.simpleName === "SplitHdr");
    assert.ok(hdrType, "SplitHdr with split #if/#else class header must parse");

    // GREEN on initialize (<=20L) + RED on genuinely oversized function (>20L) after split-header initialize
    const res = evaluateContract(tmp, contract, { useCache: false });
    assert.equal(res.ok, false);
    const hyg = res.violations.filter((v) => v.rule === "hygiene");
    assert.equal(hyg.length, 1, JSON.stringify(hyg));
    assert.ok(hyg[0]!.detail.includes("SplitCache.oversized"), hyg[0]!.detail);
    assert.ok(!hyg.some((v) => v.detail.includes("SplitCache.initialize")), JSON.stringify(hyg));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++ namespaced free functions trace multi-hop doors & transitive effects, ternary Metal loaders link, thin Metal wrappers avoid clone FP, consumer-aware dedup FIX hints work, and cache is bit-for-bit identical", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-wave7-"));
  try {
    writeFiles(tmp, {
      "src/policies/sampling.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "namespace app::policies {",
        "struct SamplingParams {",
        "  float temperature = 0.0F;",
        "  std::uint32_t top_k = 0U;",
        "  float top_p = 1.0F;",
        "  std::uint64_t seed = 0ULL;",
        "};",
        "}",
      ].join("\n"),
      "src/contracts/model_contracts.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "namespace app::contracts {",
        "struct ModelSamplingConfig {",
        "  float temperature = 0.0F;",
        "  std::uint32_t top_k = 0U;",
        "  float top_p = 1.0F;",
        "  std::uint64_t seed = 0ULL;",
        "};",
        "}",
      ].join("\n"),
      "src/drivers/posix_io.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "namespace app::io {",
        "int read_exact(int fd, void* buf, std::size_t n);",
        "inline int internal_mix_check(int a, int b) { return a + b; }",
        "inline int call_internal_mix(int x) { return internal_mix_check(x, 1); }",
        "}",
      ].join("\n"),
      "src/drivers/posix_io.cpp": [
        '#include "drivers/posix_io.hpp"',
        "#include <unistd.h>",
        "namespace app::io {",
        "int read_exact(int fd, void* buf, std::size_t n) {",
        "  return static_cast<int>(::pread(fd, buf, n, 0));",
        "}",
        "}",
      ].join("\n"),
      "src/drivers/metal/shaders/ops.metal": [
        "#include <metal_stdlib>",
        "using namespace metal;",
        "struct P { uint m; uint h; uint d; uint r; uint cap; uint off; };",
        "inline void run_shared(device const float* a, device const float* b, device float* c, constant P& p, uint tok, uint hd, uint pos, uint rope) { c[tok] = a[hd] + b[pos] + float(p.m + rope); }",
        "kernel void k_ternary_full(",
        "    device const float* a [[buffer(0)]],",
        "    device const float* b [[buffer(1)]],",
        "    device float* c [[buffer(2)]],",
        "    device float* d [[buffer(3)]],",
        "    device float* e [[buffer(4)]],",
        "    device float* f [[buffer(5)]],",
        "    constant P& p [[buffer(6)]],",
        "    uint tid [[thread_index_in_threadgroup]],",
        "    uint sg [[simdgroup_index_in_threadgroup]],",
        "    uint2 tg [[threadgroup_position_in_grid]]) {",
        "  const uint hd = tg.x;",
        "  const uint tok = tg.y;",
        "  const uint total = p.h + p.d;",
        "  const uint pos = p.off + tok;",
        "  if (tok >= p.m || hd >= total || p.d == 0u || p.d > 256u ||",
        "      (p.d & 63u) != 0u || p.r > p.d || (p.r & 1u) != 0u ||",
        "      pos >= p.cap || sg >= 8u) {",
        "    return;",
        "  }",
        "  (void)d; (void)e; (void)f; (void)tid;",
        "  run_shared(a, b, c, p, tok, hd, pos, pos);",
        "}",
        "kernel void k_ternary_base(",
        "    device const float* a [[buffer(0)]],",
        "    device const float* b [[buffer(1)]],",
        "    device float* c [[buffer(2)]],",
        "    device float* d [[buffer(3)]],",
        "    device float* e [[buffer(4)]],",
        "    device float* f [[buffer(5)]],",
        "    constant P& p [[buffer(6)]],",
        "    constant uint* depth [[buffer(7)]],",
        "    uint tid [[thread_index_in_threadgroup]],",
        "    uint sg [[simdgroup_index_in_threadgroup]],",
        "    uint2 tg [[threadgroup_position_in_grid]]) {",
        "  const uint hd = tg.x;",
        "  const uint tok = tg.y;",
        "  const uint total = p.h + p.d;",
        "  const uint slot = p.off + tok;",
        "  if (tok >= p.m || tok >= 16u || hd >= total || p.d == 0u || p.d > 256u ||",
        "      (p.d & 63u) != 0u || p.r > p.d || (p.r & 1u) != 0u ||",
        "      slot >= p.cap || sg >= 8u) {",
        "    return;",
        "  }",
        "  const uint rope = p.off + depth[tok];",
        "  (void)d; (void)e; (void)f; (void)tid;",
        "  run_shared(a, b, c, p, tok, hd, slot, rope);",
        "}",
      ].join("\n"),
      "src/drivers/metal/loader.mm": [
        "@import Metal;",
        "namespace app::metal {",
        "static id<MTLComputePipelineState> load_with_const(id<MTLLibrary> lib, NSString* name) {",
        "  (void)[lib newFunctionWithName:name constantValues:nil error:nil];",
        "  return nil;",
        "}",
        "id<MTLComputePipelineState> pick_pipe(id<MTLLibrary> lib, bool full) {",
        '  NSString* const fn = full ? @"k_ternary_full" : @"k_ternary_base";',
        "  return load_with_const(lib, fn);",
        "}",
        "}",
      ].join("\n"),
      "src/runtime/runner.hpp": [
        "#pragma once",
        '#include "contracts/model_contracts.hpp"',
        "namespace app::rt {",
        "int load_weights(const app::contracts::ModelSamplingConfig& cfg);",
        "}",
      ].join("\n"),
      "src/runtime/runner.cpp": [
        '#include "runtime/runner.hpp"',
        '#include "drivers/posix_io.hpp"',
        "namespace app::rt {",
        "int load_weights(const app::contracts::ModelSamplingConfig& cfg) {",
        "  char buf[16]{};",
        "  return app::io::read_exact(0, buf, sizeof(buf)) + static_cast<int>(cfg.top_k);",
        "}",
        "}",
      ].join("\n"),
      "src/cli/main.cpp": [
        '#include "contracts/model_contracts.hpp"',
        '#include "runtime/runner.hpp"',
        "namespace app::cli {",
        "int run_generate(const app::contracts::ModelSamplingConfig& cfg) {",
        "  return app::rt::load_weights(cfg);",
        "}",
        "}",
        "int main() {",
        "  app::contracts::ModelSamplingConfig cfg{};",
        "  return app::cli::run_generate(cfg);",
        "}",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [
        { id: "L0_Policies", rank: 0, globs: ["src/policies/**"], allow: [] },
        { id: "L1_Contracts", rank: 1, globs: ["src/contracts/**"], allow: ["L0_Policies"] },
        { id: "L2_Drivers", rank: 2, globs: ["src/drivers/**"], allow: ["L0_Policies", "L1_Contracts"] },
        { id: "L3_Runtime", rank: 3, globs: ["src/runtime/**"], allow: ["L0_Policies", "L1_Contracts", "L2_Drivers"] },
        { id: "L4_CLI", rank: 4, globs: ["src/cli/**"], allow: ["L1_Contracts", "L3_Runtime"] },
      ],
      effects: [{ name: "no-getenv-in-pure", pattern: "\\bgetenv\\s*\\(", forbidden_layers: ["L0_Policies", "L1_Contracts"] }],
      dedup: { forbid_type_duplicates: true, forbid_function_clones: true },
    };

    // 1. Cold vs warm graph_ir.json vs warm cpp_ast_v1 shards bit-for-bit parity (with selective effects.pattern stripping!)
    const gNo = buildRepoGraph(tmp, contract, { useCache: false, keepStripped: true });
    const gCold = buildRepoGraph(tmp, contract, { useCache: true, keepStripped: true });
    const gWarm = buildRepoGraph(tmp, contract, { useCache: true, keepStripped: true });
    fs.rmSync(path.join(tmp, ".tectum/.cache/graph_ir.json.gz"), { force: true });
    fs.rmSync(path.join(tmp, ".tectum/.cache/graph_ir.json"), { force: true });
    const gWarmShards = buildRepoGraph(tmp, contract, { useCache: true, keepStripped: true });
    assert.equal(JSON.stringify(gNo), JSON.stringify(gCold), "noCache !== cold");
    assert.equal(JSON.stringify(gNo), JSON.stringify(gWarm), "noCache !== warmGraph");
    assert.equal(JSON.stringify(gNo), JSON.stringify(gWarmShards), "noCache !== warmShards");

    // 2. Multi-hop door trace & multi-hop transitive effects across namespaced C++ free functions
    const doorFlow = renderFlow(gNo, "main.cpp");
    assert.ok(doorFlow.includes("app::cli::run_generate") && doorFlow.includes("app::rt::load_weights") && doorFlow.includes("app::io::read_exact"), doorFlow);
    assert.ok(doorFlow.includes("app::cli::run_generate") && doorFlow.includes("[effects:fs_read]"), doorFlow);

    // 3. `ns::free_fn` flow finds Incoming Callers + Definitions without multi-token Symbol Importers flood
    const mixFlow = renderFlow(gNo, "app::io::internal_mix_check");
    assert.ok(mixFlow.includes("## Incoming Callers (1)") && mixFlow.includes("## Definitions (1)"), mixFlow);
    assert.ok(!mixFlow.includes("## Symbol Importers"), `intra-file ns::fn must not flood Symbol Importers:\n${mixFlow}`);

    // 4. Local-var ternary Metal shader links BOTH `k_ternary_full` and `k_ternary_base` (bool `full` does not taint loader)
    const metalEdge = gNo.edges.find((e) => e.from === "src/drivers/metal/loader.mm" && e.to === "src/drivers/metal/shaders/ops.metal");
    assert.ok(metalEdge?.symbols.includes("k_ternary_full") && metalEdge.symbols.includes("k_ternary_base"), JSON.stringify(gNo.edges));

    // 5. Thin Metal wrappers (<24 bodyLoc despite >=25 total loc) do NOT fire false function_clone,
    //    AND cross-layer consumer-blocked `type_duplicate` emits contract-legal Re-export/alias FIX hint!
    const res = evaluateContract(tmp, contract, { useCache: false });
    assert.ok(!res.violations.some((v) => v.rule === "function_clone" && v.detail.includes("k_ternary_")), JSON.stringify(res.violations));
    const td = res.violations.find((v) => v.rule === "type_duplicate" && v.detail.includes("ModelSamplingConfig"));
    assert.ok(
      td?.detail.includes("Re-export/alias 'app::policies::SamplingParams' from src/policies/sampling.hpp inside src/contracts/model_contracts.hpp") &&
      td.detail.includes("consumers in [L4_CLI] cannot import L0_Policies directly"),
      `unexpected type_duplicate FIX hint: ${td?.detail}`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CppExtractor fails closed with actionable error when libclang is unavailable (TECTUM_LIBCLANG)", () => {
  const prev = process.env.TECTUM_LIBCLANG;
  process.env.TECTUM_LIBCLANG = "/nonexistent/path/to/libclang.so";
  try {
    const ex = createCppExtractor();
    assert.throws(
      () => ex.parseSource("int main() { return 0; }\n", "main.cpp"),
      /libclang shared library not found/i,
    );
  } finally {
    if (prev === undefined) delete process.env.TECTUM_LIBCLANG;
    else process.env.TECTUM_LIBCLANG = prev;
  }
});

test("C++20/ObjC++/Metal supports all structural wiring gates: gateways, write_only_state/field, unused_export/method, dead_default_flag, duplicate_function_name, short exact clones, CMake entry_doors, and clean stdlib advisories", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-wiring-"));
  try {
    writeFiles(tmp, {
      "CMakeLists.txt": [
        "cmake_minimum_required(VERSION 3.24)",
        "project(demo)",
        "add_executable(demo_cli src/app/entry.cpp src/core/engine.cpp)",
      ].join("\n"),
      "src/models/metrics.hpp": [
        "#pragma once",
        "#include <cstdint>",
        "#include <vector>",
        "#include <thirdparty/sdk.h>",
        "namespace demo {",
        "struct Metrics {",
        "  int active_hits;",
        "  int dead_write_only;",
        "};",
        "struct WireHeader {",
        "  uint32_t magic;",
        "  uint32_t length;",
        "};",
        "} // namespace demo",
      ].join("\n"),
      "src/core/engine.hpp": [
        "#pragma once",
        "#include <atomic>",
        "#include <string>",
        "#include <vector>",
        "#include <thirdparty/sdk.h>",
        '#include "models/metrics.hpp"',
        "namespace demo {",
        "int compute_flag(int x, bool dead_opt = false);",
        "int compute_live_flag(int x, bool live_opt = false);",
        "int unused_public_fn(int x);",
        "int callback_fn(int x);",
        "int dup_shared(int x);",
        "struct Worker {",
        "  Worker() = default;",
        "  ~Worker() = default;",
        "  bool operator==(const Worker&) const { return true; }",
        "  virtual void hook() {}",
        "  int run(int x);",
        "  int dead_method(int x);",
        "};",
        "} // namespace demo",
        "namespace other_ns {",
        "int compute_flag(int x);",
        "} // namespace other_ns",
      ].join("\n"),
      "src/core/engine.cpp": [
        '#include "core/engine.hpp"',
        "#include <cstring>",
        "#include <vector>",
        "#include <thirdparty/sdk.h>",
        "namespace demo {",
        "static int g_write_only_counter = 0;",
        "static std::atomic<int> g_atomic_rmw{0};",
        "int compute_flag(int x, bool dead_opt) {",
        "  g_write_only_counter = x;",
        "  int id = g_atomic_rmw.fetch_add(1);",
        "  return dead_opt ? (x + id) : (x - id);",
        "}",
        "int compute_live_flag(int x, bool live_opt) {",
        "  return live_opt ? (x * 2) : x;",
        "}",
        "int unused_public_fn(int x) {",
        "  int a = x + 1;",
        "  int b = a * 2;",
        "  int c = b - 3;",
        "  if (c > 10) return c + 4;",
        "  return c - 1;",
        "}",
        "int callback_fn(int x) { return x + 7; }",
        "int dup_shared(int x) { return x + 1; }",
        "int Worker::run(int x) {",
        "  Metrics m{};",
        "  m.active_hits = x;",
        "  m.dead_write_only = x * 2;",
        "  WireHeader hdr{1u, 2u};",
        "  char buf[16];",
        "  std::memcpy(buf, &hdr, sizeof(hdr));",
        "  int (*cb)(int) = &callback_fn;",
        "  return m.active_hits + cb(x);",
        "}",
        "int Worker::dead_method(int x) {",
        "  int a = x + 1;",
        "  int b = a * 2;",
        "  int c = b - 3;",
        "  if (c > 10) return c + 4;",
        "  return c - 1;",
        "}",
        "} // namespace demo",
        "namespace other_ns {",
        "int compute_flag(int x) { return x; }",
        "} // namespace other_ns",
      ].join("\n"),
      "src/core/dup_fn.cpp": [
        "#include <vector>",
        "#include <thirdparty/sdk.h>",
        "namespace demo {",
        "int dup_shared(int x) { return x + 2; }",
        "} // namespace demo",
      ].join("\n"),
      "src/drivers/metal_gw.mm": [
        "#import <Metal/Metal.h>",
        "void metal_gw_ping() {}",
      ].join("\n"),
      "src/services/bad_metal.mm": [
        "#import <Metal/Metal.h>",
        "void bad_metal_call() {}",
      ].join("\n"),
      "src/app/entry.cpp": [
        '#include "core/engine.hpp"',
        "extern void metal_gw_ping();",
        "extern void bad_metal_call();",
        "int main() {",
        "  demo::Worker w;",
        "  int r = w.run(1);",
        "  r += demo::compute_flag(10);",
        "  r += demo::compute_flag(20, false);",
        "  r += demo::compute_live_flag(30, true);",
        "  r += other_ns::compute_flag(1);",
        "  metal_gw_ping();",
        "  bad_metal_call();",
        "  return r;",
        "}",
      ].join("\n"),
    });

    // 1. CMake add_executable auto-discovery in initProject({ strict: true })
    const init = initProject(tmp, { lang: "cpp", srcRoot: "src", strict: true });
    assert.ok(init.entryDoors.includes("src/app/entry.cpp"), `expected CMake entry door: ${JSON.stringify(init.entryDoors)}`);

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      entry_doors: ["src/app/entry.cpp"],
      layers: [
        { id: "L0_Models", rank: 0, globs: ["src/models/**"], allow: [] },
        { id: "L1_Core", rank: 1, globs: ["src/core/**"], allow: ["L0_Models"] },
        { id: "L1_Drivers", rank: 1, globs: ["src/drivers/**"], allow: ["L0_Models"] },
        { id: "L2_Services", rank: 2, globs: ["src/services/**"], allow: ["L0_Models", "L1_Core", "L1_Drivers"] },
        { id: "L3_App", rank: 3, globs: ["src/app/**"], allow: ["L0_Models", "L1_Core", "L1_Drivers", "L2_Services"] },
      ],
      gateways: [
        { name: "metal-only-in-driver", forbidden_imports: "^Metal/", owners: ["src/drivers/metal_gw.mm"], scopes: ["L1_Core", "L1_Drivers", "L2_Services", "L3_App"] },
      ],
      data_boundaries: {
        forbid_multi_writer_state: true,
        forbid_write_only_state: true,
        forbid_write_only_fields_layers: ["L0_Models"],
      },
      dedup: {
        forbid_function_clones: true,
        forbid_duplicate_function_names: true,
      },
      hygiene: {
        strict_entry_doors: true,
        forbid_unused_exports_layers: ["L1_Core"],
        forbid_unused_methods_layers: ["L1_Core"],
        forbid_dead_default_flags_layers: ["L1_Core"],
      },
    };

    const res = evaluateContract(tmp, contract, { useCache: false });
    const byRule = (r: string) => res.violations.filter((v) => v.rule === r).map((v) => v.detail);

    // Gateways: catches bad_metal.mm, allows metal_gw.mm
    assert.ok(byRule("gateway_bypass").some((d) => d.startsWith("src/services/bad_metal.mm")), JSON.stringify(res.violations));
    assert.ok(!byRule("gateway_bypass").some((d) => d.startsWith("src/drivers/metal_gw.mm")), JSON.stringify(byRule("gateway_bypass")));

    // Write-only state: catches g_write_only_counter, does NOT false-positive on RMW atomic fetch_add
    assert.ok(byRule("write_only_state").some((d) => d.includes("g_write_only_counter")), JSON.stringify(byRule("write_only_state")));
    assert.ok(!byRule("write_only_state").some((d) => d.includes("g_atomic_rmw")), JSON.stringify(byRule("write_only_state")));

    // Write-only fields: catches Metrics.dead_write_only, allows Metrics.active_hits and memcpy-serialized WireHeader
    assert.ok(byRule("write_only_field").some((d) => d.includes("Metrics.dead_write_only")), JSON.stringify(byRule("write_only_field")));
    assert.ok(!byRule("write_only_field").some((d) => d.includes("active_hits") || d.includes("WireHeader")), JSON.stringify(byRule("write_only_field")));

    // Unused exports: catches unused_public_fn, keeps live compute_flag + callback_fn
    assert.ok(byRule("unused_export").some((d) => d.includes("unused_public_fn")), JSON.stringify(byRule("unused_export")));
    assert.ok(!byRule("unused_export").some((d) => d.includes("compute_flag") || d.includes("callback_fn")), JSON.stringify(byRule("unused_export")));

    // Unused methods: catches Worker.dead_method, keeps Worker.run, virtual hook, operator==, ctor/dtor
    assert.ok(byRule("unused_method").some((d) => d.includes("Worker.dead_method")), JSON.stringify(byRule("unused_method")));
    assert.ok(!byRule("unused_method").some((d) => d.includes("Worker.run") || d.includes("hook") || d.includes("operator") || d.includes("~Worker")), JSON.stringify(byRule("unused_method")));

    // Dead default flags: catches compute_flag(dead_opt=false) inherited from .hpp -> .cpp, allows compute_live_flag
    assert.ok(byRule("dead_default_flag").some((d) => d.includes("compute_flag") && d.includes("dead_opt")), JSON.stringify(byRule("dead_default_flag")));
    assert.ok(!byRule("dead_default_flag").some((d) => d.includes("compute_live_flag")), JSON.stringify(byRule("dead_default_flag")));

    // Duplicate function names: catches demo::dup_shared across 2 files, does NOT collide demo::compute_flag vs other_ns::compute_flag
    assert.ok(byRule("duplicate_function_name").some((d) => d.includes("dup_shared")), JSON.stringify(byRule("duplicate_function_name")));
    assert.ok(!byRule("duplicate_function_name").some((d) => d.includes("compute_flag")), JSON.stringify(byRule("duplicate_function_name")));

    // Short exact clone (6-14 LOC via exactBodyHash): catches identical 7L unused_public_fn & dead_method
    assert.ok(byRule("function_clone").some((d) => d.includes("dead_method") && d.includes("unused_public_fn")), JSON.stringify(byRule("function_clone")));

    // Advisories: zero stdlib noise (<vector>/<cstdint>), catches scattered <thirdparty/sdk.h> across 4 files / 2 layers
    const advs = (res.advisories ?? []).filter((a) => a.kind === "scattered_external_import").map((a) => a.detail);
    assert.ok(advs.some((d) => d.includes("thirdparty")), JSON.stringify(advs));
    assert.ok(!advs.some((d) => d.includes("'vector'") || d.includes("'cstdint'")), JSON.stringify(advs));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++20/Metal AST precision: overloads, dispatch tables, dependent templates, anon unions, MSL §6, and <pthread/*>", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-ast-prec-"));
  try {
    writeFiles(tmp, {
      "src/models/types.hpp": [
        "#pragma once",
        "#include <pthread/qos.h>",
        "struct ParseCfg {",
        "  int first_opt;",
        "  int second_opt;",
        "  int dead_opt_field;",
        "};",
        "struct TileBuf {",
        "  union {",
        "    float q[4];",
        "    float k[4];",
        "    float dead_slot[4];",
        "  } u;",
        "};",
        "struct DotView {",
        "  float scale;",
        "  uint32_t pad0;",
        "  uint32_t reserved2;",
        "  float dot_blk(int i) const { return scale * float(i); }",
        "  static float static_dot(int i) { return float(i) * 2.0f; }",
        "  float unused_dot(int i) const { return float(i); }",
        "};",
      ].join("\n"),
      "src/core/dispatch.hpp": [
        "#pragma once",
        "#include <pthread/qos.h>",
        '#include "models/types.hpp"',
        "namespace ops {",
        "int read_cfg(const ParseCfg& c, int tag);",
        "int read_cfg(const ParseCfg& c);",
        "int dispatch_free(int x, bool opt = false);",
        "int unused_free(int x);",
        "template <int N> inline int stage_tile(int x) { return x + N; }",
        "template <int N> inline int scale_tile(int x) { return x * N; }",
        "template <typename Buf, typename View>",
        "inline float run_template_kernel(const Buf& sm, const View& view, int i) {",
        "  int s = stage_tile<4>(i) + ops::scale_tile<2>(i);",
        "  return sm.u.q[i] + sm.u.k[i] + view.dot_blk(s) + View::static_dot(s);",
        "}",
        "class Driver {",
        "public:",
        "  int dispatch_method(int x) const;",
        "  int dead_driver_method(int x) const;",
        "};",
        "struct OpTable {",
        "  int (*free_fn)(int, bool);",
        "  int (Driver::*meth_fn)(int) const;",
        "};",
        "constexpr OpTable kOpsTable{ .free_fn = &dispatch_free, .meth_fn = &Driver::dispatch_method };",
        "} // namespace ops",
      ].join("\n"),
      "src/core/dispatch.cpp": [
        '#include "core/dispatch.hpp"',
        "#include <pthread/qos.h>",
        "namespace ops {",
        "int read_cfg(const ParseCfg& c, int tag) { return c.first_opt + tag; }",
        "int read_cfg(const ParseCfg& c) { return c.second_opt; }",
        "int dispatch_free(int x, bool opt) { return opt ? x * 2 : x; }",
        "int unused_free(int x) { return x - 1; }",
        "int Driver::dispatch_method(int x) const { return x + 7; }",
        "int Driver::dead_driver_method(int x) const { return x + 9; }",
        "} // namespace ops",
      ].join("\n"),
      "src/shaders/gdn_ops.metalh": [
        "#pragma once",
        "struct MetalSmem {",
        "  atomic_uint hist[8];",
        "  float never_read_smem[4];",
        "};",
        "static inline float softplus_helper(float x) {",
        "  return metal::precise::log(1.0f + precise::exp(x));",
        "}",
        "inline float dead_metal_helper(float x) { return x * 0.5f; }",
        "inline float eval_gdn(threadgroup MetalSmem& sm, float x, uint idx) {",
        "  uint h = atomic_load_explicit(&sm.hist[idx], memory_order_relaxed);",
        "  float4 v = float4(x, float(h), 0.0f, 1.0f);",
        "  float g = softplus_helper(v.x + v.y);",
        "  return fma(g, 2.0f, 1.0f);",
        "}",
      ].join("\n"),
      "src/shaders/kernel.metal": [
        "#include <metal_stdlib>",
        "using namespace metal;",
        '#include "shaders/gdn_ops.metalh"',
        "kernel void gdn_main(device float* out [[buffer(0)]], uint tid [[thread_position_in_grid]]) {",
        "  threadgroup MetalSmem sm;",
        "  out[tid] = eval_gdn(sm, float(tid), tid & 7u);",
        "}",
      ].join("\n"),
      "src/app/main.cpp": [
        "#include <pthread/qos.h>",
        '#include "core/dispatch.hpp"',
        "int main() {",
        "  ParseCfg cfg{1, 2, 3};",
        "  TileBuf tb{};",
        "  DotView dv{1.5f, 0u, 0u};",
        "  ops::Driver drv;",
        "  int a = ops::read_cfg(cfg, 1) + ops::read_cfg(cfg);",
        "  float b = ops::run_template_kernel(tb, dv, a);",
        "  int c = ops::kOpsTable.free_fn(a, true) + (drv.*ops::kOpsTable.meth_fn)(a);",
        '  const char* kname = "gdn_main"; (void)kname;',
        "  return int(b) + c;",
        "}",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      entry_doors: ["src/app/main.cpp", "src/shaders/kernel.metal"],
      layers: [
        { id: "L0_Models", rank: 0, globs: ["src/models/**"], allow: [] },
        { id: "L1_Core", rank: 1, globs: ["src/core/**"], allow: ["L0_Models"] },
        { id: "L1_Shaders", rank: 1, globs: ["src/shaders/**"], allow: ["L0_Models"] },
        { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Models", "L1_Core", "L1_Shaders"] },
      ],
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models", "L1_Shaders"],
      },
      hygiene: {
        strict_entry_doors: true,
        forbid_unused_exports_layers: ["L1_Core", "L1_Shaders"],
        forbid_unused_methods_layers: ["L0_Models", "L1_Core"],
        forbid_dead_default_flags_layers: ["L1_Core"],
      },
    };

    const res = evaluateContract(tmp, contract, { useCache: false });
    const byRule = (r: string) => res.violations.filter((v) => v.rule === r).map((v) => v.detail);

    // 1. Overloaded functions preserve BOTH overloads' field reads; truly dead field still caught
    assert.ok(!byRule("write_only_field").some((d) => d.includes("first_opt") || d.includes("second_opt")), JSON.stringify(byRule("write_only_field")));
    assert.ok(byRule("write_only_field").some((d) => d.includes("dead_opt_field")), JSON.stringify(byRule("write_only_field")));

    // 2. Dependent MemberRefExpr + flattened anonymous union leaf names match reads; ABI padding skipped; dead slot caught
    assert.ok(!byRule("write_only_field").some((d) => d.includes("TileBuf.u.q") || d.includes("TileBuf.u.k") || d.includes("pad0") || d.includes("reserved2")), JSON.stringify(byRule("write_only_field")));
    assert.ok(byRule("write_only_field").some((d) => d.includes("TileBuf.u.dead_slot")), JSON.stringify(byRule("write_only_field")));

    // 3. Dependent template method call `view.dot_blk(...)` and static `View::static_dot(...)` mark methods live; dead method caught
    assert.ok(!byRule("unused_method").some((d) => d.includes("DotView.dot_blk") || d.includes("DotView.static_dot")), JSON.stringify(byRule("unused_method")));
    assert.ok(byRule("unused_method").some((d) => d.includes("DotView.unused_dot")), JSON.stringify(byRule("unused_method")));

    // 4. Explicit template-argument calls `stage_tile<4>` & `ops::scale_tile<2>` resolve cleanly
    assert.ok(!byRule("unused_export").some((d) => d.includes("stage_tile") || d.includes("scale_tile")), JSON.stringify(byRule("unused_export")));
    assert.ok(byRule("unused_export").some((d) => d.includes("unused_free")), JSON.stringify(byRule("unused_export")));

    // 5. constexpr dispatch table marks free & member function pointers live without fabricating dead_default_flag
    assert.ok(!byRule("unused_export").some((d) => d.includes("dispatch_free")), JSON.stringify(byRule("unused_export")));
    assert.ok(!byRule("unused_method").some((d) => d.includes("Driver.dispatch_method")), JSON.stringify(byRule("unused_method")));
    assert.ok(byRule("unused_method").some((d) => d.includes("Driver.dead_driver_method")), JSON.stringify(byRule("unused_method")));
    assert.ok(!byRule("dead_default_flag").some((d) => d.includes("dispatch_free")), JSON.stringify(byRule("dead_default_flag")));

    // 6. Standalone .metalh parses MSL §6 `precise::exp`, `atomic_load_explicit`, `float4(...)` cleanly
    assert.ok(!byRule("write_only_field").some((d) => d.includes("MetalSmem.hist")), JSON.stringify(byRule("write_only_field")));
    assert.ok(byRule("write_only_field").some((d) => d.includes("MetalSmem.never_read_smem")), JSON.stringify(byRule("write_only_field")));
    assert.ok(!byRule("unused_export").some((d) => d.includes("softplus_helper") || d.includes("eval_gdn")), JSON.stringify(byRule("unused_export")));
    assert.ok(byRule("unused_export").some((d) => d.includes("dead_metal_helper")), JSON.stringify(byRule("unused_export")));

    // 7. <pthread/qos.h> across 4 files / 2 layers emits zero scattered_external_import advisory
    const advs = (res.advisories ?? []).filter((a) => a.kind === "scattered_external_import").map((a) => a.detail);
    assert.ok(!advs.some((d) => d.includes("'pthread'")), JSON.stringify(advs));

    // 8. Anonymous nested structs/unions do not leak `(unnamed ... at /abs/path)` pseudo-types into GraphIR
    const g = buildRepoGraph(tmp, contract, { useCache: false });
    const badAnonTypes = Object.values(g.files).flatMap((f) => f.types.map((t) => t.name)).filter((n) => n.includes("(unnamed ") || n.includes("(anonymous "));
    assert.deepEqual(badAnonTypes, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++ class template explicit and partial specializations of the same template are not type_duplicate", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-tmpl-spec-"));
  try {
    writeFiles(tmp, {
      "src/core/accum.hpp": [
        "#pragma once",
        "template <unsigned M> struct TileAccum;",
        "template <> struct TileAccum<8u> {",
        "  float sums[8];",
        "  unsigned rows;",
        "  unsigned cols;",
        "  void zero() {}",
        "  void init() {}",
        "  void load() {}",
        "  void accum() {}",
        "  void store() {}",
        "};",
        "template <> struct TileAccum<16u> {",
        "  float sums[16];",
        "  unsigned rows;",
        "  unsigned cols;",
        "  void zero() {}",
        "  void init() {}",
        "  void load() {}",
        "  void accum() {}",
        "  void store() {}",
        "};",
        "template <typename T> struct CodecTraits {",
        "  T value;",
        "  int bits;",
        "  int scale;",
        "  void encode() {}",
        "  void decode() {}",
        "  void reset() {}",
        "  void flush() {}",
        "  void validate() {}",
        "};",
        "template <typename T> struct CodecTraits<T*> {",
        "  T* value;",
        "  int bits;",
        "  int scale;",
        "  void encode() {}",
        "  void decode() {}",
        "  void reset() {}",
        "  void flush() {}",
        "  void validate() {}",
        "};",
        "template <> struct CodecTraits<int> {",
        "  int value;",
        "  int bits;",
        "  int scale;",
        "  void encode() {}",
        "  void decode() {}",
        "  void reset() {}",
        "  void flush() {}",
        "  void validate() {}",
        "};",
        "// Distinct templates with identical structure MUST still be flagged as type_duplicate",
        "template <typename T> struct DupTemplateA {",
        "  T payload;",
        "  int stride;",
        "  int capacity;",
        "  int offset;",
        "};",
        "template <typename T> struct DupTemplateB {",
        "  T payload;",
        "  int stride;",
        "  int capacity;",
        "  int offset;",
        "};",
      ].join("\n"),
      // Cross-file explicit specialization of the same primary template MUST NOT flag type_duplicate
      "src/core/accum_extra.hpp": [
        "#pragma once",
        '#include "accum.hpp"',
        "template <> struct CodecTraits<float> {",
        "  float value;",
        "  int bits;",
        "  int scale;",
        "  void encode() {}",
        "  void decode() {}",
        "  void reset() {}",
        "  void flush() {}",
        "  void validate() {}",
        "};",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [{ id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] }],
      dedup: { forbid_type_duplicates: true },
    };

    const res = evaluateContract(tmp, contract, { useCache: false });
    const dups = res.violations.filter((v) => v.rule === "type_duplicate").map((v) => v.detail);
    assert.ok(!dups.some((d) => d.includes("TileAccum")), JSON.stringify(dups));
    assert.ok(!dups.some((d) => d.includes("CodecTraits")), JSON.stringify(dups));
    assert.ok(dups.some((d) => d.includes("DupTemplateB") && d.includes("DupTemplateA")), JSON.stringify(dups));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++ out-of-line private/protected methods and private PIMPL Impl methods respect libclang access specifiers", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-ool-access-"));
  try {
    writeFiles(tmp, {
      "src/core/engine.hpp": [
        "#pragma once",
        "namespace core {",
        "class Engine {",
        "public:",
        "  int run();",
        "  int dead_public_method();",
        "protected:",
        "  int protected_hook();",
        "private:",
        "  int private_helper();",
        "  struct Impl;",
        "};",
        "} // namespace core",
      ].join("\n"),
      "src/core/engine.cpp": [
        '#include "engine.hpp"',
        "namespace core {",
        "struct Engine::Impl {",
        "  int inline_pimpl_helper() { return 1; }",
        "  int ool_pimpl_helper();",
        "};",
        "int Engine::Impl::ool_pimpl_helper() { return 2; }",
        "int Engine::private_helper() { return 3; }",
        "int Engine::protected_hook() { return 4; }",
        "int Engine::run() { return 0; }",
        "int Engine::dead_public_method() { return 99; }",
        "} // namespace core",
      ].join("\n"),
      "src/app/main.cpp": [
        '#include "core/engine.hpp"',
        "int main() {",
        "  core::Engine e;",
        "  return e.run();",
        "}",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      entry_doors: ["src/app/main.cpp"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/app/**"], allow: ["L0_Core"] },
      ],
      hygiene: {
        strict_entry_doors: true,
        forbid_unused_methods_layers: ["L0_Core"],
      },
    };

    const res = evaluateContract(tmp, contract, { useCache: false });
    const um = res.violations.filter((v) => v.rule === "unused_method").map((v) => v.detail);
    assert.ok(!um.some((d) => d.includes("private_helper")), JSON.stringify(um));
    assert.ok(!um.some((d) => d.includes("protected_hook")), JSON.stringify(um));
    assert.ok(!um.some((d) => d.includes("inline_pimpl_helper")), JSON.stringify(um));
    assert.ok(!um.some((d) => d.includes("ool_pimpl_helper")), JSON.stringify(um));
    assert.ok(um.some((d) => d.includes("dead_public_method")), JSON.stringify(um));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("C++ write_only_field treats pointer subscript/arrow deref and RHS operator[] as reads while catching truly write-only fields", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-cpp-ptr-op-read-"));
  try {
    writeFiles(tmp, {
      "src/core/buf.hpp": [
        "#pragma once",
        "struct RingArr {",
        "  int data[8];",
        "  int& operator[](int i) { return data[i]; }",
        "};",
        "struct Rec { int status; int dead_status; };",
        "struct BufferSink {",
        "  int* out_ptr;",
        "  Rec* target_rec;",
        "  RingArr ring_read;",
        "  RingArr ring_write_only;",
        "  int arr_write_only[8];",
        "  int dead_scalar;",
        "  void run(int i) {",
        "    int v = ring_read[i];",
        "    ring_write_only[i] = v;",
        "    arr_write_only[i] = v;",
        "    out_ptr[i] = v;",
        "    target_rec->status = v;",
        "    dead_scalar = v;",
        "  }",
        "};",
      ].join("\n"),
      "src/app/main.cpp": [
        '#include "core/buf.hpp"',
        "int main() {",
        "  int buf[8] = {};",
        "  Rec r{0, 0};",
        "  BufferSink s{buf, &r, {}, {}, {}, 0};",
        "  s.run(0);",
        "  return r.status;",
        "}",
      ].join("\n"),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      entry_doors: ["src/app/main.cpp"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/app/**"], allow: ["L0_Core"] },
      ],
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Core"],
      },
      hygiene: { strict_entry_doors: true },
    };

    const res = evaluateContract(tmp, contract, { useCache: false });
    const wof = res.violations.filter((v) => v.rule === "write_only_field").map((v) => v.detail);
    // Pointer subscript (out_ptr[i]=v), arrow deref (target_rec->status=v), and RHS operator[] (ring_read[i]) ARE reads!
    assert.ok(!wof.some((d) => d.includes("BufferSink.out_ptr")), JSON.stringify(wof));
    assert.ok(!wof.some((d) => d.includes("BufferSink.target_rec")), JSON.stringify(wof));
    assert.ok(!wof.some((d) => d.includes("BufferSink.ring_read")), JSON.stringify(wof));
    // Truly write-only fields (LHS-only operator[], value-array subscript, scalar) MUST STILL be caught!
    assert.ok(wof.some((d) => d.includes("BufferSink.ring_write_only")), JSON.stringify(wof));
    assert.ok(wof.some((d) => d.includes("BufferSink.arr_write_only")), JSON.stringify(wof));
    assert.ok(wof.some((d) => d.includes("BufferSink.dead_scalar")), JSON.stringify(wof));
    assert.ok(wof.some((d) => d.includes("Rec.dead_status")), JSON.stringify(wof));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
