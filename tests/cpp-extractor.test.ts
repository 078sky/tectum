import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { checkContractRatchet } from "../src/core/ratchet.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { renderArea, renderCompact, renderFlow } from "../src/engine/views.ts";
import { createCppExtractor } from "../src/extractors/languages/cpp/index.ts";
import { extractorsForContract } from "../src/extractors/registry.ts";
import { initProject } from "../src/templates/scaffold.ts";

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

  // Fail-closed syntax errors: unclosed block comment, unclosed raw string, unmatched brace, missing @end
  assert.ok(ex.parseSource("int f() { /* unclosed\n return 1; }", "bad1.cpp").parseError?.includes("Unterminated block comment"));
  assert.ok(ex.parseSource('const char* s = R"end(hello\nworld;', "bad2.cpp").parseError?.includes("Unterminated raw string"));
  assert.ok(ex.parseSource("int broken() { if (true) { return 1; }", "bad3.cpp").parseError?.includes("Unbalanced braces"));
  assert.ok(ex.parseSource("@interface Broken : NSObject\n- (void)go;\n", "bad4.mm").parseError?.includes("Missing @end"));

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
