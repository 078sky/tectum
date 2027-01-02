import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import { loadContract } from "../src/core/contract.ts";
import { emptyFileInfo, type GraphIR, type JsonObject, type Violation } from "../src/core/ir.ts";
import { checkContractRatchet } from "../src/core/ratchet.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { checkStructuralHygiene } from "../src/engine/quality-checks.ts";
import { matchAreaFiles, matchFlowData, renderArea, renderFlow } from "../src/engine/views.ts";
import { emptyBatchResult, type LanguageExtractor } from "../src/extractors/protocol.ts";
import * as publicApi from "../src/index.ts";
import { initProject } from "../src/templates/scaffold.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");
const CLI_SRC = path.join(REPO_ROOT, "src/cli.ts");

function runCliProc(
  args: readonly string[],
  opts: { readonly cwd?: string; readonly input?: string } = {},
): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  const cp = spawnSync(process.execPath, [CLI_SRC, ...args], {
    cwd: opts.cwd ?? REPO_ROOT,
    input: opts.input,
    encoding: "utf-8",
  });
  return { status: cp.status ?? 1, stdout: cp.stdout ?? "", stderr: cp.stderr ?? "" };
}

test("gate & engine: prototype-named layer IDs, COUPLED: toString, and symlink named toString neither bypass gates nor crash", () => {
  // 1a. Direct checkStructuralHygiene with prototype-named layer IDs cannot evaluate NaN and bypass max_file_loc
  for (const protoLayer of ["constructor", "valueOf", "toString", "__proto__"]) {
    const fi = emptyFileInfo("src/core/huge.ts", 120, "", "typescript");
    fi.layer = protoLayer;
    const graph: GraphIR = {
      schemaVersion: 2,
      repoRoot: "/tmp/fake",
      files: { "src/core/huge.ts": fi },
      edges: [],
      uses: {},
      usedBy: {},
      symbolUsedBy: {},
      doors: [],
      callEdges: [],
      states: [],
      coupled: {},
    };
    const vios: Violation[] = [];
    checkStructuralHygiene(
      graph,
      {
        layers: [{ id: protoLayer, globs: ["src/core/**"], allow: [] }],
        hygiene: { max_file_loc: 50 },
      },
      (rule, detail) => vios.push({ rule, detail }),
    );
    assert.ok(
      vios.some((v) => v.rule === "file_too_large" && v.detail.includes("120 LOC (limit 50)")),
      `expected file_too_large for layer '${protoLayer}', got ${JSON.stringify(vios)}`,
    );
  }

  // 1b. End-to-end: prototype-named layers, // COUPLED: toString / __proto__, and dir symlink named toString
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-eng01-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/core"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/app"), { recursive: true });
    const hugeLines = Array.from({ length: 65 }, (_, i) => `export const V_${i} = ${i};`).join("\n");
    fs.writeFileSync(
      path.join(tmp, "src/core/huge.ts"),
      `// COUPLED: toString\n// COUPLED: __proto__\n${hugeLines}\n`,
    );
    fs.writeFileSync(path.join(tmp, "src/app/secret.ts"), "export const SECRET = 1;\n");
    // Dir symlink literally named `toString` at repo root inside scan_roots: ["."]
    fs.symlinkSync(path.join(tmp, "src/app"), path.join(tmp, "toString"));

    const protoContract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [
        { id: "constructor", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "valueOf", rank: 1, globs: ["src/app/**"], allow: [] },
      ],
      hygiene: { max_file_loc: 50 },
    };
    const protoRes = evaluateContract(tmp, protoContract, { useCache: false });
    assert.equal(protoRes.ok, false);
    assert.ok(protoRes.violations.some((v) => v.rule === "contract_schema" && v.detail.includes("constructor")), JSON.stringify(protoRes.violations));
    assert.ok(protoRes.violations.some((v) => v.rule === "file_too_large" && v.detail.includes("src/core/huge.ts")), JSON.stringify(protoRes.violations));
    assert.ok(protoRes.violations.some((v) => v.rule === "naming" && v.detail.includes("COUPLED id 'toString'")), JSON.stringify(protoRes.violations));
    assert.ok(protoRes.violations.some((v) => v.rule === "naming" && v.detail.includes("COUPLED id '__proto__'")), JSON.stringify(protoRes.violations));

    // Symlink named `toString` inside scan_roots: ["."] must not crash checkLayerEdges
    const symContract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["."],
      scan_extensions: [".ts"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**", "toString/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/app/**"], allow: ["L0_Core"] },
      ],
    };
    const symRes = evaluateContract(tmp, symContract, { useCache: false });
    assert.equal(symRes.ok, false);
    assert.ok(
      symRes.violations.some((v) => v.rule === "layer_edge" && v.detail.includes("toString") && v.detail.includes("src/app/secret.ts")),
      JSON.stringify(symRes.violations),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("graph cache: corrupted wrong-schema graph_ir.json cache with matching fingerprint recovers cleanly across all commands", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-eng02-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/core"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/core/math.ts"), "export function add(a: number, b: number): number { return a + b; }\n");
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [{ id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] }],
    };
    fs.mkdirSync(path.join(tmp, ".tectum"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".tectum/contract.json"), `${JSON.stringify(contract, null, 2)}\n`);

    // Warm valid cache first
    const warm = buildRepoGraph(tmp, contract, { useCache: true });
    assert.equal(Object.keys(warm.files).length, 1);
    const cachePath = path.join(tmp, ".tectum/.cache/graph_ir.json.gz");
    const validRaw = JSON.parse(gunzipSync(fs.readFileSync(cachePath)).toString("utf-8")) as { version: number; fingerprint: string };

    const corruptGraphs: unknown[] = [
      {},
      { files: null, edges: [] },
      [],
      "corrupt",
      { schemaVersion: 2, files: {} },
      {
        schemaVersion: 2,
        repoRoot: tmp,
        files: { "src/core/math.ts": { path: "src/core/math.ts", language: "typescript" } },
        edges: [],
        uses: {},
        usedBy: {},
        symbolUsedBy: {},
        doors: [],
        callEdges: [],
        states: [],
        coupled: {},
      },
      {
        schemaVersion: 2,
        repoRoot: tmp,
        files: {},
        edges: [],
        uses: { "src/core/math.ts": 123 },
        usedBy: {},
        symbolUsedBy: {},
        doors: [],
        callEdges: [],
        states: [],
        coupled: {},
      },
    ];

    for (const badGraph of corruptGraphs) {
      fs.writeFileSync(
        cachePath,
        gzipSync(Buffer.from(JSON.stringify({ version: validRaw.version, fingerprint: validRaw.fingerprint, graph: badGraph }), "utf-8")),
      );
      const res = evaluateContract(tmp, contract, { useCache: true });
      assert.equal(res.ok, true, `failed to recover from ${JSON.stringify(badGraph)}: ${JSON.stringify(res.violations)}`);
      assert.equal(res.filesChecked, 1, `expected rebuild for ${JSON.stringify(badGraph)}`);
    }

    // Verify all 5 CLI graph commands recover cleanly with --json when cache is corrupted
    for (const cmdArgs of [
      ["check", "--root", tmp, "--json"],
      ["compact", "--root", tmp, "--json"],
      ["area", "math", "--root", tmp, "--json"],
      ["flow", "add", "--root", tmp, "--json"],
      ["catalog", "--root", tmp, "--json"],
    ]) {
      fs.writeFileSync(
        cachePath,
        gzipSync(Buffer.from(JSON.stringify({ version: validRaw.version, fingerprint: validRaw.fingerprint, graph: { schemaVersion: 2, files: {} } }), "utf-8")),
      );
      const cp = runCliProc(cmdArgs);
      assert.equal(cp.status, 0, `${cmdArgs.join(" ")} failed: ${cp.stderr}`);
      assert.doesNotThrow(() => JSON.parse(cp.stdout), `${cmdArgs.join(" ")} did not emit valid JSON: ${cp.stdout}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("gate security: external/out-of-scan-root symlink escapes fail closed; effects catch 'from urllib import request'; Python public_internal_pin", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-eng03-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-eng03-ext-"));
  try {
    fs.writeFileSync(path.join(outside, "evil.ts"), "export const EVIL = 1;\n");
    fs.mkdirSync(path.join(outside, "extsub"), { recursive: true });
    fs.writeFileSync(path.join(outside, "extsub/a.ts"), "export const A = 1;\n");

    fs.mkdirSync(path.join(tmp, "src/core/sub"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/app"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/ignored"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "outside_scan"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/core/sub/ok.ts"), "export const OK = 1;\n");
    fs.writeFileSync(path.join(tmp, "src/core/a.ts"), "export const A = 1;\n");
    fs.writeFileSync(path.join(tmp, "src/app/secret.ts"), "export const SECRET = 1;\n");
    fs.writeFileSync(
      path.join(tmp, "outside_scan/bridge.ts"),
      'import { SECRET } from "../src/app/secret";\nimport { execSync } from "node:child_process";\nexport const X = SECRET + String(typeof execSync).length;\n',
    );

    // 1. External file, external dir, dangling external, excluded external, internal out-of-scan-root dir & file symlinks, internal allowed dir symlink
    fs.symlinkSync(path.join(outside, "evil.ts"), path.join(tmp, "src/core/ext_file.ts"));
    fs.symlinkSync(path.join(outside, "extsub"), path.join(tmp, "src/core/ext_dir"));
    fs.symlinkSync(path.join(outside, "missing.ts"), path.join(tmp, "src/core/dangling_ext.ts"));
    fs.symlinkSync(path.join(outside, "evil.ts"), path.join(tmp, "src/ignored/ok_excluded.ts"));
    fs.symlinkSync("../../outside_scan", path.join(tmp, "src/core/outlink"));
    fs.symlinkSync("../../outside_scan/bridge.ts", path.join(tmp, "src/core/file_outlink.ts"));
    fs.symlinkSync("./sub", path.join(tmp, "src/core/ok_same_layer"));

    const symContract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      scan_excludes: ["src/ignored/**"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/app/**"], allow: ["L0_Core"] },
      ],
    };
    const symRes = evaluateContract(tmp, symContract, { useCache: false });
    const escapes = symRes.violations.filter((v) => v.rule === "symlink_escape").map((v) => v.detail);
    for (const expected of [
      "src/core/ext_file.ts",
      "src/core/ext_dir",
      "src/core/dangling_ext.ts",
      "src/core/outlink",
      "src/core/file_outlink.ts",
    ]) {
      assert.ok(escapes.some((d) => d.includes(expected)), `expected symlink_escape for ${expected}, got ${JSON.stringify(escapes)}`);
    }
    assert.ok(!escapes.some((d) => d.includes("ok_excluded.ts")), JSON.stringify(escapes));
    assert.ok(!escapes.some((d) => d.includes("ok_same_layer")), JSON.stringify(escapes));

    // 2. Python effects: `from urllib import request` caught by `^urllib\.request$`, benign `from urllib import parse` allowed, `allowed_imports` works
    const pyTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-eng03-py-"));
    try {
      fs.mkdirSync(path.join(pyTmp, "pkg/core"), { recursive: true });
      fs.mkdirSync(path.join(pyTmp, "pkg/api"), { recursive: true });
      fs.writeFileSync(path.join(pyTmp, "pkg/__init__.py"), "");
      fs.writeFileSync(path.join(pyTmp, "pkg/core/__init__.py"), "");
      fs.writeFileSync(path.join(pyTmp, "pkg/core/bad_net.py"), "from urllib import request\nX = request\n");
      fs.writeFileSync(path.join(pyTmp, "pkg/core/ok_parse.py"), "from urllib import parse\nY = parse\n");
      fs.writeFileSync(path.join(pyTmp, "pkg/core/exc_net.py"), "from urllib import request\nZ = request\n");
      fs.writeFileSync(path.join(pyTmp, "pkg/api/__init__.py"), "");
      fs.writeFileSync(path.join(pyTmp, "pkg/api/_internal.py"), "class _HiddenModel:\n    pass\n");
      fs.writeFileSync(
        path.join(pyTmp, "pkg/api/public.py"),
        [
          "from typing import Literal",
          "from pkg.api._internal import _HiddenModel",
          'def ok_lit(mode: Literal["ForbiddenType"]) -> int:',
          "    return 1",
          "def leak_pin() -> _HiddenModel:",
          "    return _HiddenModel()",
        ].join("\n"),
      );

      const pyContract: JsonObject = {
        schema_version: 2,
        languages: ["python"],
        scan_roots: ["pkg"],
        scan_extensions: [".py"],
        layers: [
          { id: "L0_Core", rank: 0, globs: ["pkg/core/**"], allow: [] },
          { id: "L1_Api", rank: 1, globs: ["pkg/api/**"], allow: ["L0_Core"] },
        ],
        effects: [
          { name: "no-urllib-request", forbidden_imports: "^urllib\\.request$", forbidden_layers: ["L0_Core"] },
          { name: "no-urllib-broad", forbidden_imports: "^urllib", forbidden_layers: ["L0_Core"] },
        ],
        public_api_boundary: {
          module_root: "pkg/api",
          allowed_public_globs: ["pkg/api/public.py"],
          forbidden_public_types: ["ForbiddenType"],
        },
        exceptions: {
          effects: [
            { rule: "no-urllib-request", file: "pkg/core/exc_net.py", allowed_imports: ["urllib.request"] },
            { rule: "no-urllib-broad", file: "pkg/core/bad_net.py", allowed_imports: ["urllib"] },
            { rule: "no-urllib-broad", file: "pkg/core/ok_parse.py", allowed_imports: ["urllib"] },
            { rule: "no-urllib-broad", file: "pkg/core/exc_net.py", allowed_imports: ["urllib"] },
          ],
        },
      };
      const pyRes = evaluateContract(pyTmp, pyContract, { useCache: false });
      const effVs = pyRes.violations.filter((v) => v.rule === "effect");
      assert.equal(effVs.length, 1, JSON.stringify(effVs));
      assert.ok(effVs[0]!.detail.includes("pkg/core/bad_net.py") && effVs[0]!.detail.includes("urllib.request"), effVs[0]!.detail);
      assert.equal(pyRes.violations.filter((v) => v.rule === "stale_exception").length, 0, JSON.stringify(pyRes.violations));

      // Python public_internal_pin catches `_HiddenModel` while `Literal["ForbiddenType"]` triggers 0 public_api_leak
      assert.ok(
        pyRes.violations.some((v) => v.rule === "public_internal_pin" && v.detail.includes("_HiddenModel")),
        JSON.stringify(pyRes.violations),
      );
      assert.ok(
        !pyRes.violations.some((v) => v.rule === "public_api_leak" && v.detail.includes("ForbiddenType")),
        JSON.stringify(pyRes.violations),
      );
    } finally {
      fs.rmSync(pyTmp, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test("broken_call & naming: avoids third-party collisions, merges conditional re-exports, honors reboundLine & __all__, and skips TypeAlias docstrings", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-eng04-"));
  try {
    fs.mkdirSync(path.join(tmp, "myapp"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "myapp/__init__.py"), "");
    fs.writeFileSync(path.join(tmp, "myapp/utils.py"), '"""Utils module."""\ndef parse(text: str) -> str:\n    """Parse text."""\n    return text\n');
    fs.writeFileSync(path.join(tmp, "config.py"), '"""Config module."""\ndef load(path: str) -> str:\n    """Load config."""\n    return path\n');
    fs.writeFileSync(path.join(tmp, "myapp/v1.py"), 'def build(x: int) -> int:\n    """Build v1."""\n    return x\n');
    fs.writeFileSync(path.join(tmp, "myapp/v2.py"), 'def build(x: int, *, mode: str = "fast") -> int:\n    """Build v2."""\n    return x\n');
    fs.writeFileSync(
      path.join(tmp, "myapp/facade.py"),
      [
        "USE_V2 = True",
        "if USE_V2:",
        "    from .v2 import build",
        "else:",
        "    from .v1 import build",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "myapp/rebound_facade.py"),
      [
        "from .v1 import build",
        "def make_v2():",
        '    """Factory."""',
        "    return lambda *a, **kw: 0",
        "build = make_v2()",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "myapp/star_src.py"),
      [
        '__all__ = ["exported_fn"]',
        "def exported_fn(x: int) -> int:",
        '    """Exported."""',
        "    return x",
        "def hidden_helper(x: int) -> int:",
        '    """Not in __all__."""',
        "    return x",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "app.py"),
      [
        "from typing import TypeAlias",
        "from config import load",
        "from thirdparty.config import load as ext_load",
        "from myapp import utils",
        "import requests.utils as req_utils",
        "from myapp.facade import build as cond_build",
        "from myapp.rebound_facade import build as reb_build",
        "def hidden_helper(x: int, *, extra: int = 1) -> int:",
        '    """Local helper not shadowed by star import because of __all__."""',
        "    return x + extra",
        "from myapp.star_src import *",
        "",
        "MyAlias: TypeAlias = int",
        "",
        "def run_ok() -> int:",
        '    """Valid calls that must not trigger broken_call."""',
        '    _a = req_utils.parse("x", strict=True)',
        '    _b = ext_load("cfg", strict=True)',
        '    _c = cond_build(1, mode="fast")',
        "    _d = reb_build(1, arbitrary_kw=2)",
        "    _e = hidden_helper(1, extra=2)",
        '    _f = utils.parse("ok")',
        '    _g = load("ok")',
        "    return exported_fn(1)",
        "",
        "def run_bad() -> int:",
        '    """Genuine broken calls that MUST trigger broken_call."""',
        '    _x = utils.parse("x", bad_local_kw=1)',
        "    _y = cond_build(1, bad_cond_kw=2)",
        "    return 0",
      ].join("\n"),
    );

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["."],
      scan_extensions: [".py"],
      layers: [{ id: "L0_All", rank: 0, globs: ["**"], allow: ["L0_All"] }],
      naming: { require_public_docstrings: true },
      hygiene: { forbid_broken_calls: true },
    };
    const res = evaluateContract(tmp, contract, { useCache: false });
    const broken = res.violations.filter((v) => v.rule === "broken_call");
    assert.equal(broken.length, 2, JSON.stringify(broken));
    assert.ok(broken.some((v) => v.detail.includes("bad_local_kw")), JSON.stringify(broken));
    assert.ok(broken.some((v) => v.detail.includes("bad_cond_kw")), JSON.stringify(broken));
    assert.ok(!broken.some((v) => v.detail.includes("strict") || v.detail.includes("arbitrary_kw") || v.detail.includes("extra")), JSON.stringify(broken));
    assert.equal(
      res.violations.filter((v) => v.rule === "missing_docstring" && v.detail.includes("MyAlias")).length,
      0,
      JSON.stringify(res.violations),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("views & modularity: Unicode identifiers and spaced filenames work in file:sym queries; engine/template/cli files stay < 550 LOC", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-eng05-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/core"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/app"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src/core/café helper.ts"),
      "export function 日本語(x: number): number { return x + 1; }\nexport function résumé(): string { return 'ok'; }\n",
    );
    fs.writeFileSync(
      path.join(tmp, "src/app/caller.ts"),
      'import { 日本語 } from "../core/café helper";\nexport function run(): number { return 日本語(41); }\n',
    );

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/app/**"], allow: ["L0_Core"] },
      ],
    };
    const graph = buildRepoGraph(tmp, contract, { useCache: false });

    const areaFiles = matchAreaFiles(graph, "src/core/café helper.ts:日本語");
    assert.equal(areaFiles.length, 1);
    assert.equal(areaFiles[0]!.path, "src/core/café helper.ts");

    const areaText = renderArea(graph, "src/core/café helper.ts:日本語");
    assert.ok(areaText.includes("src/core/café helper.ts"), areaText);
    assert.ok(areaText.includes("日本語"), areaText);
    assert.ok(areaText.includes("src/app/caller.ts"), areaText);

    const flowData = matchFlowData(graph, "src/core/café helper.ts:日本語");
    assert.ok(flowData.callEdges.length >= 1, JSON.stringify(flowData));
    assert.equal(flowData.callEdges[0]!.toFn, "日本語");

    const flowText = renderFlow(graph, "src/core/café helper.ts:日本語");
    assert.ok(flowText.includes("Incoming Callers") && flowText.includes("src/app/caller.ts"), flowText);
    assert.ok(flowText.includes("Definitions") && flowText.includes("fn 日本語"), flowText);

    // `::` separator continues to match identically; numeric `:42` is NOT misparsed as file:sym
    assert.equal(matchFlowData(graph, "src/core/café helper.ts::日本語").callEdges.length, flowData.callEdges.length);
    assert.equal(matchAreaFiles(graph, "src/core/café helper.ts:42").length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Verify every owned file is < 550 LOC and capability tags are unique
  const engineDir = path.join(REPO_ROOT, "src/engine");
  const ownedFiles = [
    ...fs.readdirSync(engineDir).filter((f) => f.endsWith(".ts")).map((f) => path.join(engineDir, f)),
    path.join(REPO_ROOT, "src/templates/scaffold.ts"),
    path.join(REPO_ROOT, "src/cli.ts"),
    path.join(REPO_ROOT, "src/index.ts"),
  ];
  const seenCaps = new Map<string, string>();
  for (const abs of ownedFiles) {
    const text = fs.readFileSync(abs, "utf-8");
    const loc = text.split("\n").length;
    assert.ok(loc < 550, `${path.relative(REPO_ROOT, abs)} has ${loc} LOC (must be < 550)`);
    for (const m of text.matchAll(/\/\/\s*@capability:\s*([^\s]+)/g)) {
      const cid = m[1]!;
      assert.equal(seenCaps.has(cid), false, `duplicate @capability '${cid}' in ${abs} and ${seenCaps.get(cid)}`);
      seenCaps.set(cid, abs);
    }
  }
});

test("scaffold: keeps root+subdir sources, deep PEP 420, ratchet-safe srcRoot='.', worktree-safe hooks, and no silent misses ledger", () => {
  const mk = (pfx: string) => fs.mkdtempSync(path.join(os.tmpdir(), pfx));
  const tmpMix1 = mk("tectum-eng06-mix1-");
  const tmpMix2 = mk("tectum-eng06-mix2-");
  const tmpPyScripts = mk("tectum-eng06-pyscr-");
  const tmpPepDeep = mk("tectum-eng06-pep4-");
  const tmpDot = mk("tectum-eng06-dot-");
  try {
    // 1. Mixed root TS + subdir Python: index.ts + backend/main.py
    fs.mkdirSync(path.join(tmpMix1, "backend"), { recursive: true });
    fs.writeFileSync(path.join(tmpMix1, "index.ts"), "export const rootTs = 1;\n");
    fs.writeFileSync(path.join(tmpMix1, "backend/main.py"), "def serve() -> int:\n    return 200\n");
    const m1 = initProject(tmpMix1);
    assert.deepEqual(m1.languages, ["typescript", "python"]);
    assert.deepEqual(m1.scanRoots, ["."]);
    const g1 = evaluateContract(tmpMix1, loadContract(tmpMix1), { useCache: false });
    assert.equal(g1.ok, true, JSON.stringify(g1.violations));
    assert.equal(g1.filesChecked, 2);

    // 2. Reverse mixed: main.py (root) + src/index.ts
    fs.mkdirSync(path.join(tmpMix2, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpMix2, "main.py"), "def run() -> int:\n    return 1\n");
    fs.writeFileSync(path.join(tmpMix2, "src/index.ts"), "export const ok = true;\n");
    const m2 = initProject(tmpMix2);
    assert.deepEqual(m2.languages, ["typescript", "python"]);
    assert.deepEqual(m2.scanRoots, ["."]);
    const g2 = evaluateContract(tmpMix2, loadContract(tmpMix2), { useCache: false });
    assert.equal(g2.ok, true, JSON.stringify(g2.violations));
    assert.equal(g2.filesChecked, 2);

    // 3. Python app.py (root) + scripts/tool.py -> must NOT drop app.py
    fs.mkdirSync(path.join(tmpPyScripts, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(tmpPyScripts, "app.py"), "def main() -> int:\n    return 0\n");
    fs.writeFileSync(path.join(tmpPyScripts, "scripts/tool.py"), "def tool() -> int:\n    return 1\n");
    const m3 = initProject(tmpPyScripts);
    assert.deepEqual(m3.languages, ["python"]);
    assert.deepEqual(m3.scanRoots, ["."]);
    const g3 = evaluateContract(tmpPyScripts, loadContract(tmpPyScripts), { useCache: false });
    assert.equal(g3.ok, true, JSON.stringify(g3.violations));
    assert.equal(g3.filesChecked, 2);

    // 4. Deep PEP 420 namespace package (depth 4): ns/a/b/c/mod.py + package.json
    fs.mkdirSync(path.join(tmpPepDeep, "ns/a/b/c"), { recursive: true });
    fs.writeFileSync(path.join(tmpPepDeep, "package.json"), '{"name":"py-deep-ns"}\n');
    fs.writeFileSync(path.join(tmpPepDeep, "ns/a/b/c/mod.py"), "def deep() -> int:\n    return 42\n");
    const m4 = initProject(tmpPepDeep);
    assert.deepEqual(m4.languages, ["python"]);
    assert.deepEqual(m4.scanRoots, ["ns"]);
    const g4 = evaluateContract(tmpPepDeep, loadContract(tmpPepDeep), { useCache: false });
    assert.equal(g4.ok, true, JSON.stringify(g4.violations));
    assert.equal(g4.filesChecked, 1);

    // 5. initProject(..., { srcRoot: "." }) passes BOTH evaluateContract AND checkContractRatchet on tightening edits,
    //    does NOT create docs/tectum-misses.jsonl, sets append_only_files: [], and generates worktree-safe POSIX hooks
    fs.writeFileSync(path.join(tmpDot, "index.ts"), "export const x = 1;\n");
    const m5 = initProject(tmpDot, { lang: "typescript", srcRoot: "." });
    assert.equal(fs.existsSync(path.join(tmpDot, "docs/tectum-misses.jsonl")), false);
    assert.ok(!m5.created.includes("docs/tectum-misses.jsonl"), JSON.stringify(m5.created));

    const baseText = fs.readFileSync(path.join(tmpDot, ".tectum/contract.json"), "utf-8");
    const baseObj = JSON.parse(baseText) as JsonObject;
    assert.deepEqual((baseObj.hooks as JsonObject).append_only_files, []);
    assert.equal(evaluateContract(tmpDot, baseObj, { useCache: false }).ok, true);

    const tightened: JsonObject = {
      ...baseObj,
      hygiene: { ...(baseObj.hygiene as JsonObject), max_function_loc: 100, max_file_loc: 500 },
      data_boundaries: { ...(baseObj.data_boundaries as JsonObject), model_layers: ["L0_Models"], require_frozen_models: true },
    };
    const ratchetErrs = checkContractRatchet(baseText, JSON.stringify(tightened, null, 2));
    assert.deepEqual(ratchetErrs, [], `tightening srcRoot='.' contract failed ratchet: ${JSON.stringify(ratchetErrs)}`);

    // Worktree-safe hooks: valid sh syntax, resolves REPO from $PWD (not -C HOOK_REPO), includes MAIN_REPO --git-common-dir
    for (const hook of ["pre-commit", "pre-applypatch", "pre-merge-commit", "pre-push"]) {
      const hp = path.join(tmpDot, ".githooks", hook);
      const body = fs.readFileSync(hp, "utf-8");
      const shCheck = spawnSync("sh", ["-n", hp], { encoding: "utf-8" });
      assert.equal(shCheck.status, 0, `${hook} syntax error: ${shCheck.stderr}`);
      assert.ok(!body.includes(`git -C "\${HOOK_REPO}" rev-parse --show-toplevel`), `${hook} still resolves REPO from HOOK_REPO`);
      assert.ok(body.includes("git rev-parse --show-toplevel") && body.includes("--git-common-dir") && body.includes("MAIN_REPO"), body);
    }
  } finally {
    for (const d of [tmpMix1, tmpMix2, tmpPyScripts, tmpPepDeep, tmpDot]) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

test("CLI & API: friendly missing-contract error, unknown command hint, agent-guard --format cursor, curated src/index.ts, and custom extractors", () => {
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-eng07-empty-"));
  try {
    // 1. Friendly missing contract error (no raw ENOENT stack trace) across graph subcommands
    for (const args of [
      ["check", "--root", emptyDir],
      ["compact", "--root", emptyDir],
      ["area", "foo", "--root", emptyDir],
      ["flow", "--root", emptyDir],
      ["catalog", "--root", emptyDir],
      ["check", "--root", emptyDir, "--contract", path.join(emptyDir, "missing.json")],
    ]) {
      const cp = runCliProc(args);
      assert.equal(cp.status, 1, `expected exit 1 for ${args.join(" ")}`);
      assert.ok(cp.stderr.includes("Contract not found at") && cp.stderr.includes("npx tectum init"), cp.stderr);
      assert.ok(!cp.stderr.includes("ENOENT"), `unexpected raw ENOENT in stderr: ${cp.stderr}`);
    }

    // 2. Unknown command hint
    const unk = runCliProc(["bogus-cmd"]);
    assert.equal(unk.status, 2);
    assert.ok(unk.stderr.includes("Unknown command 'bogus-cmd'. Run 'tectum --help' for usage."), unk.stderr);

    // 3. agent-guard --format <auto|claude|cursor> CLI protocol + help text
    const cursorDeny = runCliProc(["agent-guard", "--format", "cursor"], {
      input: JSON.stringify({ tool_name: "Shell", tool_input: { command: "git commit --no-verify -m x" } }),
    });
    assert.equal(cursorDeny.status, 0, cursorDeny.stderr);
    const cdJson = JSON.parse(cursorDeny.stdout) as Record<string, unknown>;
    assert.equal(cdJson.decision, "deny");
    assert.equal(cdJson.permission, "deny");
    assert.ok(typeof cdJson.user_message === "string" && cdJson.user_message.length > 0);
    assert.ok(typeof cdJson.agent_message === "string" && cdJson.agent_message.length > 0);

    const autoCursorDeny = runCliProc(["agent-guard"], {
      input: JSON.stringify({ hook_event_name: "preToolUse", tool_name: "Shell", tool_input: { command: "rm -rf .githooks" } }),
    });
    assert.equal(autoCursorDeny.status, 0, autoCursorDeny.stderr);
    const acdJson = JSON.parse(autoCursorDeny.stdout) as Record<string, unknown>;
    assert.equal(acdJson.permission, "deny");
    assert.ok(typeof acdJson.agent_message === "string" && acdJson.agent_message.length > 0);

    const cursorAllow = runCliProc(["agent-guard", "--format", "cursor"], {
      input: JSON.stringify({ tool_name: "Shell", tool_input: { command: "git status" } }),
    });
    assert.equal(cursorAllow.status, 0);
    assert.deepEqual(JSON.parse(cursorAllow.stdout), { decision: "allow", permission: "allow" });

    const claudeAllow = runCliProc(["agent-guard", "--format", "claude"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "git status" } }),
    });
    assert.equal(claudeAllow.status, 0);
    assert.deepEqual(JSON.parse(claudeAllow.stdout), {
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
    });

    const claudeDeny = runCliProc(["agent-guard", "--format", "claude"], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm .githooks/pre-commit" } }),
    });
    assert.equal(claudeDeny.status, 0);
    const cdClaude = JSON.parse(claudeDeny.stdout) as Record<string, unknown>;
    assert.equal(Object.hasOwn(cdClaude, "decision"), false, "Claude wire format must NOT emit invalid top-level decision");
    assert.equal((cdClaude.hookSpecificOutput as Record<string, unknown>)?.permissionDecision, "deny");

    const cursorBadJson = runCliProc(["agent-guard", "--format", "cursor"], { input: "{not json" });
    assert.equal(cursorBadJson.status, 0);
    const cbj = JSON.parse(cursorBadJson.stdout) as Record<string, unknown>;
    assert.equal(cbj.decision, "deny");
    assert.equal(cbj.permission, "deny");

    assert.equal(runCliProc(["agent-guard", "--format", "bogus"]).status, 2);

    const agHelp = runCliProc(["agent-guard", "--help"]);
    assert.equal(agHelp.status, 0);
    assert.ok(agHelp.stdout.includes("--format <auto|claude|cursor>"), agHelp.stdout);
    const ggHelp = runCliProc(["git-guard", "--help"]);
    assert.equal(ggHelp.status, 0);
    assert.ok(ggHelp.stdout.includes("Subcommands:") && ggHelp.stdout.includes("stamp-status"), ggHelp.stdout);

    // 4. Explicit curated src/index.ts (0 `export *`, intentional public API, no leaked internals)
    const idxSrc = fs.readFileSync(path.join(REPO_ROOT, "src/index.ts"), "utf-8");
    assert.ok(!/^\s*export\s+\*\s+from\b/m.test(idxSrc), `src/index.ts must not contain wildcard export *: \n${idxSrc}`);
    for (const required of [
      "runCli", "loadContract", "findRepoRoot", "classifyLayer", "collectExternalSymlinks",
      "checkContractRatchet", "buildRepoGraph", "evaluateContract",
      "renderCompact", "renderArea", "renderFlow", "matchAreaFiles", "matchFlowData",
      "emptyBatchResult", "emptyFileInfo", "evaluatePreToolUse", "initProject",
    ]) {
      assert.equal(typeof (publicApi as Record<string, unknown>)[required], "function", `missing public export '${required}'`);
    }
    for (const leaked of ["cmpStr", "isPlainObject", "isStrictInt", "escapeRegex", "runGit", "realpathClosest", "stripTsSignatureLiterals", "normGlobKey"]) {
      assert.equal(leaked in publicApi, false, `internal helper '${leaked}' leaked in src/index.ts`);
    }

    // 5. Custom LanguageExtractor threaded into buildRepoGraph & evaluateContract
    fs.mkdirSync(path.join(emptyDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(emptyDir, "src/hello.demo"), "demo\n");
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
        return emptyFileInfo(rel, src.split("\n").length, src, "demo");
      },
      stripCommentsAndStrings(src) {
        return src;
      },
    };
    const customContract: JsonObject = {
      schema_version: 2,
      languages: ["demo"],
      scan_roots: ["src"],
      scan_extensions: [".demo"],
      layers: [{ id: "L0_Demo", rank: 0, globs: ["src/**"], allow: [] }],
    };
    const customGate = evaluateContract(emptyDir, customContract, { useCache: false, extractors: [customEx] });
    assert.equal(customGate.ok, true, JSON.stringify(customGate.violations));
    assert.equal(customGate.filesChecked, 1);
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
});
