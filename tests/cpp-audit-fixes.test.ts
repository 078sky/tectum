import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";

function writeFiles(root: string, files: Record<string, string | Buffer>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) fs.writeFileSync(abs, content);
    else fs.writeFileSync(abs, content, "utf-8");
  }
}

test("Audit F2: unclosed_resource catches used fopen/dlopen leaks and return-value leaks while honoring multi-line RAII and explicit transfer", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-audit-f2-"));
  try {
    writeFiles(tmp, {
      "src/res.cpp": [
        "#include <cstdio>",
        "#include <dlfcn.h>",
        "#include <memory>",
        "#include <utility>",
        "void sink(FILE* fp);",
        "struct FileOwner { explicit FileOwner(FILE* fp) : fp_(fp) {} ~FileOwner() { if (fp_) fclose(fp_); } FILE* fp_; };",
        "void leak_used_fopen() {",
        '  FILE* f = fopen("a.txt", "r");',
        "  char buf[8];",
        "  fread(buf, 1, 8, f);",
        "}",
        "int leak_return_read() {",
        '  FILE* f = fopen("r.txt", "r");',
        "  return fgetc(f);",
        "}",
        "void leak_used_dlopen() {",
        '  void* h = dlopen("libx.so", 1);',
        '  (void)dlsym(h, "sym");',
        "}",
        "void ok_multiline_raii() {",
        "  std::unique_ptr<FILE, decltype(&fclose)> f(",
        '    fopen("b.txt", "r"),',
        "    &fclose",
        "  );",
        "  (void)f;",
        "}",
        "FILE* ok_direct_return() {",
        '  FILE* f = fopen("c.txt", "r");',
        "  return f;",
        "}",
        "FileOwner ok_wrapper_return() {",
        '  FILE* f = fopen("d.txt", "r");',
        "  return FileOwner(f);",
        "}",
        "void ok_explicit_move() {",
        '  FILE* f = fopen("e.txt", "r");',
        "  sink(std::move(f));",
        "}",
      ].join("\n"),
    });
    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }],
      hygiene: { forbid_unclosed_resources: true },
    };
    const res = evaluateContract(tmp, contract, { useCache: false });
    const ur = res.violations.filter((v) => v.rule === "unclosed_resource").map((v) => v.detail);
    // RED: real leaks MUST fire even when the handle is read/queried or returned through a read call.
    assert.ok(ur.some((d) => d.includes("leak_used_fopen") && d.includes("fopen")), JSON.stringify(ur));
    assert.ok(ur.some((d) => d.includes("leak_return_read") && d.includes("fopen")), JSON.stringify(ur));
    assert.ok(ur.some((d) => d.includes("leak_used_dlopen") && d.includes("dlopen")), JSON.stringify(ur));
    // GREEN: multi-line smart pointer, direct/wrapper return, and std::move transfer MUST stay clean.
    assert.ok(!ur.some((d) => d.includes("ok_multiline_raii")), JSON.stringify(ur));
    assert.ok(!ur.some((d) => d.includes("ok_direct_return")), JSON.stringify(ur));
    assert.ok(!ur.some((d) => d.includes("ok_wrapper_return")), JSON.stringify(ur));
    assert.ok(!ur.some((d) => d.includes("ok_explicit_move")), JSON.stringify(ur));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Audit F3: CRLF and UTF-8 BOM C++ files keep exact stripped byte offsets, capabilities, and pattern gates", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-audit-f3-"));
  try {
    const lines = [
      "// @capability: core.crlf",
      "int alpha() { return 1; }",
      "int beta() { return 2; }",
      "int gamma() { return 3; }",
      "int delta() { return 4; }",
      "// forbidden_tok in comment must stay masked",
      'const char* s = "forbidden_tok in string must stay masked";',
      "int real_token_call() { return 99; }",
      "// @capability: core.bottom",
      "// COUPLED: crlf.wire bottom wire",
    ];
    const bomCrlf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(`${lines.join("\r\n")}\r\n`, "utf-8")]);
    writeFiles(tmp, { "src/crlf.cpp": bomCrlf });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }],
      effects: [
        { name: "no-forbidden-comment-leak", pattern: "forbidden_tok", forbidden_layers: ["L0"] },
        { name: "must-catch-real-code", pattern: "real_token_call", forbidden_layers: ["L0"] },
      ],
    };
    const g = buildRepoGraph(tmp, contract, { useCache: false, keepStripped: true });
    const info = g.files["src/crlf.cpp"]!;
    assert.equal(info.parseError, null);
    assert.deepEqual(
      info.capabilities.map((c) => c.id),
      ["core.crlf", "core.bottom"],
    );
    assert.equal(info.coupled.length, 1);
    assert.equal(info.coupled[0]!.id, "crlf.wire");
    const stripped = g.stripped?.["src/crlf.cpp"];
    assert.ok(stripped && !stripped.includes("forbidden_tok"), stripped);
    assert.ok(stripped?.includes("int real_token_call()"), stripped);

    const res = evaluateContract(tmp, contract, { useCache: false });
    assert.ok(
      res.violations.some((v) => v.rule === "effect" && v.detail.includes("must-catch-real-code")),
      JSON.stringify(res.violations),
    );
    assert.ok(
      !res.violations.some((v) => v.rule === "effect" && v.detail.includes("no-forbidden-comment-leak")),
      JSON.stringify(res.violations),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Audit F4: same-basename static functions and TU-private static states never collide across TUs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-audit-f4-"));
  try {
    writeFiles(tmp, {
      "src/a/util.cpp": "static int g_cnt = 0;\nstatic int helper() { return ++g_cnt; }\nint run_a() { return helper(); }\n",
      "src/b/util.cpp": "static int g_cnt = 0;\nstatic int helper() { g_cnt = 7; return 1; }\nint run_b() { return helper(); }\n",
    });
    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [
        { id: "L0_A", rank: 0, globs: ["src/a/**"], allow: [] },
        { id: "L0_B", rank: 0, globs: ["src/b/**"], allow: [] },
      ],
      data_boundaries: {
        forbid_multi_writer_state: true,
        forbid_write_only_state: true,
      },
    };
    const g = buildRepoGraph(tmp, contract, { useCache: false });
    // No phantom cross-layer call edge between same-basename `util.cpp` files.
    assert.ok(!g.callEdges.some((e) => e.fromFile !== e.toFile), JSON.stringify(g.callEdges));
    assert.equal(g.states.length, 2, JSON.stringify(g.states));

    const res = evaluateContract(tmp, contract, { useCache: false });
    // RED: `src/b/util.cpp` write-only static `g_cnt` MUST be caught (not dropped by global name dedup).
    assert.ok(
      res.violations.some((v) => v.rule === "write_only_state" && v.detail.includes("src/b/util.cpp") && v.detail.includes("g_cnt")),
      JSON.stringify(res.violations),
    );
    // GREEN: independent TU-private statics MUST NOT trigger false `multi_writer_state`.
    assert.ok(!res.violations.some((v) => v.rule === "multi_writer_state"), JSON.stringify(res.violations));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Audit F5: compile_commands.json handles relative entry paths, wrappers, repo -include, allowlists unsafe flags, and blocks test -D leakage", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-audit-f5-"));
  try {
    writeFiles(tmp, {
      "src/defs.hpp": "#define INC_MACRO_FN_ENABLED 1\n",
      "src/relpath.cpp": "int rel_ok() { return 1; }\n",
      "src/ccache_file.cpp": "#ifdef INC_MACRO_FN_ENABLED\nint from_rel_include() { return 2; }\n#endif\n",
      "src/hdr.hpp": "#pragma once\n#ifdef PROD_COMMON\ninline int common_ok() { return 3; }\n#endif\n#ifdef TEST_ONLY_FLAG\ninline int leaked_test_macro() { return 9; }\n#endif\n#ifdef SINGLE_TU_ONLY\ninline int leaked_single_tu() { return 8; }\n#endif\n",
      "tests/unit_test.cpp": "int t() { return 0; }\n",
      "build/compile_commands.json": JSON.stringify([
        {
          directory: path.join(tmp, "build"),
          file: path.join(tmp, "src/relpath.cpp"),
          arguments: ["clang++", "-std=c++20", "-DPROD_COMMON=1", "-DSINGLE_TU_ONLY=1", "-Werror", "@/nonexistent.rsp", "-c", "../src/relpath.cpp"],
        },
        {
          directory: path.join(tmp, "build"),
          file: path.join(tmp, "src/ccache_file.cpp"),
          arguments: ["/usr/bin/env", "ccache", "clang++", "-std=c++20", "-DPROD_COMMON=1", "-include", "../src/defs.hpp", "-c", path.join(tmp, "src/ccache_file.cpp")],
        },
        {
          directory: path.join(tmp, "build"),
          file: path.join(tmp, "tests/unit_test.cpp"),
          arguments: ["clang++", "-std=c++20", "-DTEST_ONLY_FLAG=1", "-c", path.join(tmp, "tests/unit_test.cpp")],
        },
      ]),
    });
    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["src"],
      layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }],
    };
    const g = buildRepoGraph(tmp, contract, { useCache: false });
    assert.equal(g.files["src/relpath.cpp"]?.parseError, null);
    assert.equal(g.files["src/ccache_file.cpp"]?.parseError, null);
    assert.ok(g.files["src/ccache_file.cpp"]?.functions.some((f) => f.name === "from_rel_include"));
    const hdrFns = g.files["src/hdr.hpp"]?.functions.map((f) => f.name) ?? [];
    assert.ok(hdrFns.includes("common_ok"), JSON.stringify(hdrFns));
    assert.ok(!hdrFns.includes("leaked_test_macro"), JSON.stringify(hdrFns));
    assert.ok(!hdrFns.includes("leaked_single_tu"), JSON.stringify(hdrFns));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Audit F6 + F8: ctor member initializers, smart-ptr deref, structured bindings, and unnamed anonymous unions", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-audit-f6-f8-"));
  try {
    writeFiles(tmp, {
      "src/core/models.hpp": [
        "#pragma once",
        "#include <cstdio>",
        "#include <memory>",
        "int helper_in_ctor();",
        "struct CtorCfg { int used_in_ctor; int dead_ctor_field; };",
        "struct Pair { int first_sb; int second_sb; };",
        "struct Holder { std::unique_ptr<int> uptr; };",
        "struct Packet {",
        "  int tag;",
        "  union {",
        "    int as_int;",
        "    float as_float;",
        "  };",
        "};",
        "class LeakyCtor {",
        "  int val_;",
        "  FILE* fp_;",
        "public:",
        '  LeakyCtor(const CtorCfg& c) : val_(c.used_in_ctor + helper_in_ctor()), fp_(fopen("x.txt", "r")) {}',
        "  int get() const { return val_; }",
        "};",
      ].join("\n"),
      "src/core/models.cpp": [
        '#include "core/models.hpp"',
        "int helper_in_ctor() { return 5; }",
      ].join("\n"),
      "src/app/main.cpp": [
        '#include "core/models.hpp"',
        "int main() {",
        "  CtorCfg c{1, 2};",
        "  LeakyCtor svc(c);",
        "  Pair p{3, 4};",
        "  auto [a, b] = p;",
        "  Holder h{std::make_unique<int>(0)};",
        "  *(h.uptr) = 7;",
        "  Packet pkt{1, {42}};",
        "  return svc.get() + a + b + pkt.tag + pkt.as_int;",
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
      data_boundaries: { forbid_write_only_fields_layers: ["L0_Core"] },
      hygiene: {
        forbid_missing_context_manager: true,
        forbid_unused_exports_layers: ["L0_Core"],
      },
    };
    const res = evaluateContract(tmp, contract, { useCache: false });
    const wof = res.violations.filter((v) => v.rule === "write_only_field").map((v) => v.detail);
    // GREEN: ctor init read, structured binding fields, smart-ptr deref, and read union leaf MUST NOT fire.
    assert.ok(!wof.some((d) => d.includes("CtorCfg.used_in_ctor")), JSON.stringify(wof));
    assert.ok(!wof.some((d) => d.includes("Pair.first_sb") || d.includes("Pair.second_sb")), JSON.stringify(wof));
    assert.ok(!wof.some((d) => d.includes("Holder.uptr")), JSON.stringify(wof));
    assert.ok(!wof.some((d) => d.includes("Packet.as_int")), JSON.stringify(wof));
    // RED: unread fields (including unread unnamed-union leaf `as_float`) MUST fire.
    assert.ok(wof.some((d) => d.includes("CtorCfg.dead_ctor_field")), JSON.stringify(wof));
    assert.ok(wof.some((d) => d.includes("Packet.as_float")), JSON.stringify(wof));
    // GREEN: `helper_in_ctor` called only from ctor initializer list is live (0 unused_export).
    assert.ok(!res.violations.some((v) => v.rule === "unused_export" && v.detail.includes("helper_in_ctor")), JSON.stringify(res.violations));
    // RED: `fopen` inside ctor initializer list without destructor MUST fire `missing_context_manager`.
    assert.ok(
      res.violations.some((v) => v.rule === "missing_context_manager" && v.detail.includes("LeakyCtor") && v.detail.includes("fopen")),
      JSON.stringify(res.violations),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Audit F7: cpp-reachability closes cross-dir stem and cross-namespace orphan_module bypasses while preserving include/src pairs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-audit-f7-"));
  try {
    writeFiles(tmp, {
      "include/core/utils.hpp": "namespace core { int parse(); }\n",
      "src/core/utils.cpp": '#include "core/utils.hpp"\nnamespace core { int parse() { return 1; } }\n',
      "src/dead/utils.cpp": '#include "core/utils.hpp"\nnamespace dead { int totally_unrelated() { return 99; } }\n',
      "src/dead/zombie.cpp": '#include "core/utils.hpp"\nnamespace zombie { int parse() { return 42; } }\n',
      "src/entry/main.cpp": '#include "core/utils.hpp"\nint main() { return core::parse(); }\n',
    });
    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["include", "src"],
      entry_doors: ["src/entry/main.cpp"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["include/core/**", "src/core/**"], allow: [] },
        { id: "L1_Dead", rank: 1, globs: ["src/dead/**"], allow: ["L0_Core"] },
        { id: "L2_Entry", rank: 2, globs: ["src/entry/**"], allow: ["L0_Core", "L1_Dead"] },
      ],
      hygiene: { forbid_orphan_modules_layers: ["L0_Core", "L1_Dead"] },
    };
    const res = evaluateContract(tmp, contract, { useCache: false });
    const orphans = res.violations.filter((v) => v.rule === "orphan_module").map((v) => v.detail);
    // RED: BOTH dead files MUST be caught as orphans.
    assert.ok(orphans.some((d) => d.includes("src/dead/utils.cpp")), JSON.stringify(orphans));
    assert.ok(orphans.some((d) => d.includes("src/dead/zombie.cpp")), JSON.stringify(orphans));
    // GREEN: genuine `include/core/utils.hpp` <-> `src/core/utils.cpp` pair stays reachable.
    assert.ok(!orphans.some((d) => d.includes("src/core/utils.cpp")), JSON.stringify(orphans));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Audit F9 + F10 + F11 + F12 + F13: file-scope paths/brace constants, C17/ObjC .c/.m, C++20 modules/Metal 3, external header cache invalidation, and unary/private-header precision", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-audit-f9-f13-"));
  try {
    // 1) F9: file-scope const char*, std::string, adjacent literals, and brace/paren constants
    writeFiles(tmp, {
      "src/a.hpp": [
        "#pragma once",
        "#include <string>",
        "constexpr int kBraceVal{4096};",
        "inline constexpr int kParenVal(10);",
        'const char* kBadPath1 = "/Users/alice/secret.txt";',
        'std::string gBadPath2 = "/Users/bob/private.db";',
        'constexpr const char* kMultiLit = "/Users/carol/" "token.json";',
      ].join("\n"),
      "src/b.hpp": [
        "#pragma once",
        "constexpr int kBraceVal{8192};",
        "inline constexpr int kParenVal(20);",
      ].join("\n"),
      // 2) F10: pure C17 (.c) and pure ObjC (.m) using C++ keywords as identifiers
      "src/legacy.c": "int add_c(int class, int template) { return class + template; }\n",
      "src/legacy.m": "int objc_c_helper(int template) { return template + 1; }\n",
      // 3) F11: C++20 export block, comment before export, private module fragment, and Metal 3 identifiers/attributes
      "src/mod.cppm": [
        "export module demo;",
        "export {",
        "  int exported_block_fn() { return 1; }",
        "}",
        "/* export */ export int comment_export() { return 2; }",
        "module :private;",
        "int priv_impl() { return 3; }",
      ].join("\n"),
      "src/k.metal": [
        "#include <metal_stdlib>",
        "using namespace metal;",
        "struct Obj { int object; int visible; };",
        "[[ kernel ]] void spaced_kernel(device float* out [[buffer(0)]]) {",
        "  int object = 1;",
        "  out[0] = float(object);",
        "}",
        'template [[host_name("my_inst_k")]]',
        "kernel void templ_k<float>(device float* out [[buffer(0)]]);",
      ].join("\n"),
      // 4) F13: unary !(g_flag && ++local_i) must only READ g_flag; split include/pkg/eng_internal.h vs src/pkg/eng.cpp
      "include/pkg/eng_internal.h": "#pragma once\nint eng_priv();\n",
      "src/pkg/eng.cpp": [
        '#include "pkg/eng_internal.h"',
        "int g_flag = 0;",
        "int eng_priv() {",
        "  int local_i = 0;",
        "  return !(g_flag && ++local_i) ? 1 : 0;",
        "}",
      ].join("\n"),
      "src/other/bad_inc.cpp": '#include "pkg/eng_internal.h"\nint steal() { return eng_priv(); }\n',
      // 5) F13: same-line inline functions keep distinct qualified names in dedup-symbols
      "src/ns1.hpp": "#pragma once\nnamespace ns1 { inline int f1() { return 1; } inline int f2() { return 2; } }\n",
      "src/ns2.hpp": "#pragma once\nnamespace ns2 { inline int f2() { return 2; } }\n",
    });

    const contract = {
      schema_version: 2,
      languages: ["c"],
      scan_roots: ["include", "src"],
      layers: [
        { id: "L0_Pkg", rank: 0, globs: ["include/pkg/**", "src/pkg/**"], allow: [] },
        { id: "L1_Other", rank: 1, globs: ["src/**"], allow: ["L0_Pkg"] },
      ],
      dedup: { forbid_duplicate_constants: true, forbid_duplicate_function_names: true },
      hygiene: { forbid_hardcoded_user_paths: true, forbid_private_imports: true },
    };
    const g = buildRepoGraph(tmp, contract, { useCache: false });
    assert.equal(g.files["src/legacy.c"]?.parseError, null);
    assert.equal(g.files["src/legacy.m"]?.parseError, null);
    assert.equal(g.files["src/mod.cppm"]?.parseError, null);
    assert.equal(g.files["src/k.metal"]?.parseError, null);
    assert.ok(g.files["src/mod.cppm"]?.functions.some((f) => f.name === "exported_block_fn"));
    assert.ok(g.files["src/mod.cppm"]?.functions.some((f) => f.name === "comment_export"));
    assert.ok(!g.files["src/mod.cppm"]?.imports.some((im) => im.module === ":private"));
    const metalDecls = g.files["src/k.metal"]?.publicDecls.map((d) => d.name) ?? [];
    assert.ok(metalDecls.includes("spaced_kernel") && metalDecls.includes("my_inst_k"), JSON.stringify(metalDecls));
    assert.ok(!metalDecls.includes("templ_k"), JSON.stringify(metalDecls));

    const gFlagState = g.states.find((s) => s.name === "g_flag");
    assert.ok(gFlagState, JSON.stringify(g.states));
    assert.equal(gFlagState.writers.length, 0, JSON.stringify(gFlagState));
    assert.equal(gFlagState.readers.length, 1, JSON.stringify(gFlagState));

    const res = evaluateContract(tmp, contract, { useCache: false });
    const paths = res.violations.filter((v) => v.rule === "hardcoded_user_path").map((v) => v.detail);
    assert.ok(paths.some((d) => d.includes("/Users/alice/")), JSON.stringify(paths));
    assert.ok(paths.some((d) => d.includes("/Users/bob/")), JSON.stringify(paths));
    assert.ok(paths.some((d) => d.includes("/Users/carol/")), JSON.stringify(paths));

    const dconsts = res.violations.filter((v) => v.rule === "duplicate_constant").map((v) => v.detail);
    assert.ok(dconsts.some((d) => d.includes("kBraceVal")), JSON.stringify(dconsts));
    assert.ok(dconsts.some((d) => d.includes("kParenVal")), JSON.stringify(dconsts));

    // Split `include/pkg/eng_internal.h` <-> `src/pkg/eng.cpp` is allowed, `src/other/bad_inc.cpp` is flagged.
    const privs = res.violations.filter((v) => v.rule === "private_import").map((v) => v.detail);
    assert.ok(!privs.some((d) => d.includes("src/pkg/eng.cpp")), JSON.stringify(privs));
    assert.ok(privs.some((d) => d.includes("src/other/bad_inc.cpp") && d.includes("eng_internal.h")), JSON.stringify(privs));

    // Same-line inline `ns1::f2` vs `ns2::f2` are in different namespaces -> 0 duplicate_function_name FP.
    assert.ok(!res.violations.some((v) => v.rule === "duplicate_function_name"), JSON.stringify(res.violations));

    // 6) F12: Cache invalidates when an included header OUTSIDE scan_roots changes!
    const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-audit-f12-"));
    try {
      writeFiles(tmpCache, {
        "include/cfg.hpp": "#define ENABLE_EXTRA 0\n",
        "src/app.cpp": '#include "cfg.hpp"\n#if ENABLE_EXTRA\nint extra_fn() { return 1; }\n#endif\nint main() { return 0; }\n',
      });
      const cacheContract = {
        schema_version: 2,
        languages: ["cpp"],
        scan_roots: ["src"],
        layers: [{ id: "L0", rank: 0, globs: ["src/**"], allow: [] }],
      };
      const g1 = buildRepoGraph(tmpCache, cacheContract, { useCache: true });
      assert.deepEqual(g1.files["src/app.cpp"]?.functions.map((f) => f.name), ["main"]);
      fs.writeFileSync(path.join(tmpCache, "include/cfg.hpp"), "#define ENABLE_EXTRA 1\n", "utf-8");
      const g2 = buildRepoGraph(tmpCache, cacheContract, { useCache: true });
      assert.deepEqual(g2.files["src/app.cpp"]?.functions.map((f) => f.name), ["extra_fn", "main"]);
    } finally {
      fs.rmSync(tmpCache, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Verifier hardening: compile-db -Xclang/-U/-mavx2, contextual module/import vars, #elif 0, Metal mesh/multi-attr, RAII/ctor/macro unary, range-for/base SB, and state/reachability edge cases", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-verifier-"));
  try {
    writeFiles(tmp, {
      // 1) compile-db: -Xclang pair skip, -mavx2, joined -include, -U undefine + -D override
      "src/inc_defs.hpp": "#define FROM_JOINED_INC 1\n",
      "src/flags.cpp": [
        "#ifdef FROM_JOINED_INC",
        "int joined_inc_ok() { return 1; }",
        "#endif",
        "#ifdef __AVX2__",
        "int avx2_ok() { return 2; }",
        "#endif",
        "int base_ok() { return 0; }",
      ].join("\n"),
      "src/hdr_defs.hpp": [
        "#pragma once",
        "#ifdef UNDEFD_FLAG",
        "inline int should_not_exist() { return 9; }",
        "#endif",
        "#if OVERRIDE_VAL == 2",
        "inline int override_v2_ok() { return 2; }",
        "#endif",
      ].join("\n"),
      // 2) Contextual `module`/`import` identifiers inside plain `.cpp` functions + `#elif 0` after `#if 1`
      "src/context.cpp": [
        "#if 1",
        "int live_branch() { return 1; }",
        "#elif 0",
        '#include "dead_never_included.hpp"',
        "int dead_branch() { return 0; }",
        "#endif",
        "int sink_val(int v) { return v; }",
        "int plain_fn(int& module, int& import) {",
        "  module = 10;",
        "  import = 20;",
        "  return sink_val(module + import);",
        "}",
      ].join("\n"),
      // 3) Metal 3: struct mesh return type (not a shader), namespace/template mesh shader, [[kernel, ...]], multi-line vertex host_name
      "src/shaders.metal": [
        "#include <metal_stdlib>",
        "using namespace metal;",
        "struct mesh { int id; };",
        "mesh make_mesh() { return {1}; }",
        "namespace ns { mesh void ns_mesh_shader(device float* o [[buffer(0)]]) { o[0] = 1.0f; } }",
        "[[kernel, max_total_threads_per_threadgroup(256)]] void multi_attr_kernel(device float* o [[buffer(0)]]) { o[0] = 2.0f; }",
        'template [[host_name("my_vertex_inst")]]',
        "vertex float4 templ_v<float>(device float* o [[buffer(0)]]);",
      ].join("\n"),
      // 4) Resource leak FNs (`ReadHeader(f)`, `push_back(fgetc(f))`) & FPs (`make_unique`, `using FilePtr`, `return FileOwner(fopen)`, `p.reset(fopen)`, `static_cast`, SafeRAII/DelegOk/DerivedOk ctors)
      "src/resources.cpp": [
        "#include <cstdio>",
        "#include <memory>",
        "#include <vector>",
        "int ReadHeader(FILE* fp);",
        "struct FileOwner { explicit FileOwner(FILE* fp) : fp_(fp) {} ~FileOwner() { if (fp_) fclose(fp_); } FILE* fp_; };",
        "using FilePtr = std::unique_ptr<FILE, decltype(&fclose)>;",
        "void leak_pascal_fn() { FILE* f = fopen(\"a\", \"r\"); ReadHeader(f); }",
        "void leak_push_fgetc(std::vector<int>& out) { FILE* f = fopen(\"a\", \"r\"); out.push_back(fgetc(f)); }",
        "void ok_make_unique() { auto p = std::make_unique<FileOwner>(fopen(\"a\", \"r\")); (void)p; }",
        "void ok_alias_ptr() { FilePtr f(fopen(\"a\", \"r\"), &fclose); (void)f; }",
        "FileOwner ok_inline_return_ctor() { return FileOwner(fopen(\"a\", \"r\")); }",
        "void ok_reset(FilePtr& p) { p.reset(fopen(\"a\", \"r\")); }",
        "void* ok_static_cast_ret() { FILE* f = fopen(\"a\", \"r\"); return static_cast<void*>(f); }",
        "class SafeRAII { FilePtr fp_; public: SafeRAII() : fp_(fopen(\"a\", \"r\"), &fclose) {} };",
        "class DelegOk { FILE* fp_; public: explicit DelegOk(FILE* f) : fp_(f) {} ~DelegOk() { if (fp_) fclose(fp_); } DelegOk() : DelegOk(fopen(\"a\", \"r\")) {} };",
        "struct DerivedOk : FileOwner { DerivedOk() : FileOwner(fopen(\"a\", \"r\")) {} };",
      ].join("\n"),
      // 5) Macro unary ++ in header, paren-init nested `(...)`, split paths in fn/macro/default field, header-static state
      "include/core/macros.hpp": "#pragma once\n#define HDR_BUMP(x) (++(x))\n#define BAD_MACRO_SPLIT \"/Users/\" \"frank/secret.txt\"\n",
      "include/core/hdr_stat.hpp": "#pragma once\nstatic int g_hdr_static = 0;\ninline void write_hdr_static() { g_hdr_static = 1; }\n",
      "include/core/reg.hpp": "#pragma once\nnamespace core { struct Reg { static int count; }; }\n",
      "src/core/reg_def.cpp": '#include "core/reg.hpp"\nnamespace core { int Reg::count = 0; }\n',
      "src/core/w1.cpp": '#include "core/reg.hpp"\nvoid bump1() { core::Reg::count += 1; }\n',
      "src/core/w2.cpp": '#include "core/reg.hpp"\nvoid bump2() { core::Reg::count += 2; }\n',
      "src/core/misc.cpp": [
        '#include "core/macros.hpp"',
        '#include "core/hdr_stat.hpp"',
        "#include <vector>",
        "int g_hdr_bump = 0;",
        "constexpr int func_const(int x) { return x; }",
        "constexpr int kCallA = func_const(1);",
        "constexpr int kCallB(func_const(1));",
        "struct BasePair { int base_a; int base_b; };",
        "struct DerivedPair : BasePair {};",
        "struct RangePair { int rf_a; int rf_b; };",
        "struct DefaultPath { const char* p = \"/Users/eve/secret.txt\"; };",
        "int use_all(const std::vector<RangePair>& rvec, DerivedPair dp) {",
        "  HDR_BUMP(g_hdr_bump);",
        "  const char* split_p = \"/Users/\" \"grace/secret.txt\";",
        "  (void)split_p;",
        "  int sum = g_hdr_static;",
        "  for (auto [ra, rb] : rvec) sum += ra + rb;",
        "  auto [da, db] = dp;",
        "  return sum + da + db + kCallA + kCallB;",
        "}",
      ].join("\n"),
      // 6) Cross-namespace class/fn orphan bypass + private detail header under include/ vs app/ cross-root bypass
      "include/core/engine.hpp": "#pragma once\nnamespace core { struct Parser { int parse(); }; int api_run(); }\n",
      "include/core/detail/priv.hpp": "#pragma once\ninline int priv_ok() { return 1; }\n",
      "src/core/engine.cpp": '#include "core/engine.hpp"\n#include "core/detail/priv.hpp"\nnamespace core { int Parser::parse() { return priv_ok(); } int api_run() { return 1; } }\n',
      "src/dead/zombie_cls.cpp": '#include "core/engine.hpp"\nnamespace zombie { struct Parser { int dead_fn() { return 99; } }; int api_run() { return 2; } }\n',
      "app/engine.cpp": '#include "core/engine.hpp"\nnamespace dead_app { int totally_dead() { return 7; } }\n',
      "src/entry/main.cpp": '#include "core/engine.hpp"\nint main() { core::Parser p; return p.parse() + core::api_run(); }\n',
      "src/entry/smoke_test.c": "int test_c_ok(void) { return 0; }\n",
      "build/compile_commands.json": JSON.stringify([
        {
          directory: path.join(tmp, "build"),
          file: path.join(tmp, "src/flags.cpp"),
          arguments: [
            "clang++", "-std=c++20", "-target", "x86_64-linux-gnu", "-mavx2",
            "-Xclang", "-include", "-Xclang", "../src/bogus.hpp",
            "-include../src/inc_defs.hpp",
            "-DUNDEFD_FLAG=1", "-UUNDEFD_FLAG",
            "-DOVERRIDE_VAL=1", "-DOVERRIDE_VAL=2",
            "-c", "../src/flags.cpp",
          ],
        },
      ]),
    });

    const contract = {
      schema_version: 2,
      languages: ["cpp"],
      scan_roots: ["include", "src", "app"],
      entry_doors: ["src/entry/main.cpp"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["include/core/**", "src/core/**"], allow: [] },
        { id: "L1_Dead", rank: 1, globs: ["src/dead/**", "app/**"], allow: ["L0_Core"] },
        { id: "L2_Rest", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Dead"] },
      ],
      data_boundaries: {
        forbid_multi_writer_state: true,
        forbid_write_only_state: true,
        forbid_write_only_fields_layers: ["L0_Core"],
      },
      dedup: { forbid_duplicate_constants: true },
      hygiene: {
        forbid_unclosed_resources: true,
        forbid_hardcoded_user_paths: true,
        forbid_private_imports: true,
        forbid_orphan_modules_layers: ["L1_Dead"],
      },
    };

    const g = buildRepoGraph(tmp, contract, { useCache: false });
    // 1) compile-db assertions
    const flagFns = g.files["src/flags.cpp"]?.functions.map((f) => f.name) ?? [];
    assert.ok(flagFns.includes("joined_inc_ok") && flagFns.includes("avx2_ok"), JSON.stringify(flagFns));
    const hdrDefFns = g.files["src/hdr_defs.hpp"]?.functions.map((f) => f.name) ?? [];
    assert.ok(hdrDefFns.includes("override_v2_ok") && !hdrDefFns.includes("should_not_exist"), JSON.stringify(hdrDefFns));

    // 2) Contextual module/import preserved & #elif 0 ignored
    const ctxFile = g.files["src/context.cpp"]!;
    assert.equal(ctxFile.parseError, null);
    assert.ok(!ctxFile.imports.some((im) => im.module.includes("dead_never_included") || im.module.includes("=10")), JSON.stringify(ctxFile.imports));
    const plainFn = ctxFile.functions.find((f) => f.name === "plain_fn");
    assert.ok(plainFn && plainFn.bodyStmts >= 3, JSON.stringify(plainFn));

    // 3) Metal 3 precision
    const metalDecls = g.files["src/shaders.metal"]?.publicDecls.map((d) => `${d.name}:${d.sig}`) ?? [];
    assert.ok(!metalDecls.some((s) => s.startsWith("make_mesh:mesh")), JSON.stringify(metalDecls));
    assert.ok(metalDecls.some((s) => s.includes("ns_mesh_shader")), JSON.stringify(metalDecls));
    assert.ok(metalDecls.some((s) => s.includes("multi_attr_kernel")), JSON.stringify(metalDecls));
    assert.ok(metalDecls.some((s) => s === "my_vertex_inst:vertex my_vertex_inst"), JSON.stringify(metalDecls));

    // 4) Macro unary ++ writes g_hdr_bump
    const bumpState = g.states.find((s) => s.name === "g_hdr_bump");
    assert.ok(bumpState && bumpState.writers.length >= 1, JSON.stringify(bumpState));

    // 5) Qualified free-fn call `core::api_run()` must not resolve to `zombie::api_run`
    assert.ok(!g.callEdges.some((e) => e.toFile === "src/dead/zombie_cls.cpp"), JSON.stringify(g.callEdges));

    // Gate assertions
    const res = evaluateContract(tmp, contract, { useCache: false });
    const ur = res.violations.filter((v) => v.rule === "unclosed_resource").map((v) => v.detail);
    assert.ok(ur.some((d) => d.includes("leak_pascal_fn")), JSON.stringify(ur));
    assert.ok(ur.some((d) => d.includes("leak_push_fgetc")), JSON.stringify(ur));
    for (const okName of ["ok_make_unique", "ok_alias_ptr", "ok_inline_return_ctor", "ok_reset", "ok_static_cast_ret", "SafeRAII", "DelegOk", "DerivedOk"]) {
      assert.ok(!ur.some((d) => d.includes(okName)), `Unexpected FP on ${okName}: ${JSON.stringify(ur)}`);
    }

    // Class static defined in separate `reg_def.cpp` catches `multi_writer_state` across w1.cpp & w2.cpp
    assert.ok(
      res.violations.some((v) => v.rule === "multi_writer_state" && v.detail.includes("Reg::count")),
      JSON.stringify(res.violations),
    );
    // Header-defined static read in consumer does NOT fire `write_only_state`
    assert.ok(
      !res.violations.some((v) => v.rule === "write_only_state" && v.detail.includes("g_hdr_static")),
      JSON.stringify(res.violations),
    );
    // Range-for & base-class structured bindings do NOT fire `write_only_field`
    const wof = res.violations.filter((v) => v.rule === "write_only_field").map((v) => v.detail);
    assert.ok(!wof.some((d) => d.includes("rf_a") || d.includes("rf_b") || d.includes("base_a") || d.includes("base_b")), JSON.stringify(wof));

    // Hardcoded paths caught in split fn literal, split macro, and default member initializer
    const hup = res.violations.filter((v) => v.rule === "hardcoded_user_path").map((v) => v.detail);
    assert.ok(hup.some((d) => d.includes("/Users/grace/")), JSON.stringify(hup));
    assert.ok(hup.some((d) => d.includes("/Users/frank/")), JSON.stringify(hup));
    assert.ok(hup.some((d) => d.includes("/Users/eve/")), JSON.stringify(hup));

    // Companion include/core/detail/priv.hpp <-> src/core/engine.cpp has 0 private_import FP
    assert.ok(!res.violations.some((v) => v.rule === "private_import" && v.detail.includes("src/core/engine.cpp")), JSON.stringify(res.violations));

    // Both cross-namespace class collision (`zombie_cls.cpp`) and cross-root stem collision (`app/engine.cpp`) caught as `orphan_module`
    const orph = res.violations.filter((v) => v.rule === "orphan_module").map((v) => v.detail);
    assert.ok(orph.some((d) => d.includes("src/dead/zombie_cls.cpp")), JSON.stringify(orph));
    assert.ok(orph.some((d) => d.includes("app/engine.cpp")), JSON.stringify(orph));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
