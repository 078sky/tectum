import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import {
  buildRepoGraph,
  checkBaselineRatchet,
  DEFAULT_BASELINE_REL,
  evaluateContract,
  initProject,
  type JsonObject,
  loadContract,
  parseBaselineJson,
} from "../src/index.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_PATH = path.join(REPO_ROOT, "src/cli.ts");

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

function runTectumCli(args: readonly string[]): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
  const cp = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf-8",
    timeout: 30_000,
  });
  return { status: cp.status, stdout: cp.stdout ?? "", stderr: cp.stderr ?? "" };
}

test("v0.2.0 audit fix 1A & 1B: stdlib imports ignored in scattered_external_import and benchmark/example scripts ignored in competing_entrypoints", () => {
  const dir = makeTempDir("tectum-v020-adv-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/core/__init__.py": "",
      "pkg/core/a.py": "import numbers\nimport tokenize\nimport importlib\nimport subprocess\nimport httpx\ndef a() -> int:\n    return 1 if (numbers and tokenize and importlib and subprocess and httpx) else 0\n",
      "pkg/core/b.py": "import numbers\nimport tokenize\nimport importlib\nimport subprocess\nimport httpx\ndef b() -> int:\n    return 2 if (numbers and tokenize and importlib and subprocess and httpx) else 0\n",
      "pkg/services/__init__.py": "",
      "pkg/services/s1.py": "import numbers\nimport tokenize\nimport importlib\nimport subprocess\nimport httpx\nfrom pkg.core.a import a\ndef s1() -> int:\n    return a() if (numbers and tokenize and importlib and subprocess and httpx) else 0\n",
      "pkg/services/s2.py": "import numbers\nimport tokenize\nimport importlib\nimport subprocess\nimport httpx\nfrom pkg.core.b import b\ndef s2() -> int:\n    return b() if (numbers and tokenize and importlib and subprocess and httpx) else 0\n",
      // Benchmark & example scripts sharing downstream modules must NOT trigger competing_entrypoints
      "pkg/benchmarks/bench_one.py": "from pkg.services.s1 import s1\nfrom pkg.services.s2 import s2\ndef main() -> int:\n    return s1() + s2()\nif __name__ == '__main__':\n    main()\n",
      "pkg/benchmarks/bench_two.py": "from pkg.services.s1 import s1\nfrom pkg.services.s2 import s2\ndef main() -> int:\n    return s1() + s2()\nif __name__ == '__main__':\n    main()\n",
      "pkg/examples/demo_a.py": "from pkg.services.s1 import s1\nfrom pkg.services.s2 import s2\ndef main() -> int:\n    return s1() + s2()\nif __name__ == '__main__':\n    main()\n",
      // Real competing production entrypoints MUST still fire
      "pkg/cli_v1.py": "from pkg.services.s1 import s1\nfrom pkg.services.s2 import s2\ndef main() -> int:\n    return s1() + s2()\nif __name__ == '__main__':\n    main()\n",
      "pkg/cli_v2.py": "from pkg.services.s1 import s1\nfrom pkg.services.s2 import s2\ndef main() -> int:\n    return s1() + s2()\nif __name__ == '__main__':\n    main()\n",
      // TS node:* and bare Node builtins must NOT fire scattered_external_import, while axios still fires
      "pkg/core/ts_a.ts": "import { gzipSync } from 'node:zlib';\nimport http from 'http';\nimport axios from 'axios';\nexport const ta = () => (gzipSync && http && axios ? 1 : 0);\n",
      "pkg/core/ts_b.ts": "import { gzipSync } from 'node:zlib';\nimport http from 'http';\nimport axios from 'axios';\nexport const tb = () => (gzipSync && http && axios ? 2 : 0);\n",
      "pkg/services/ts_s1.ts": "import { gzipSync } from 'node:zlib';\nimport http from 'http';\nimport axios from 'axios';\nexport const ts1 = () => (gzipSync && http && axios ? 3 : 0);\n",
      "pkg/services/ts_s2.ts": "import { gzipSync } from 'node:zlib';\nimport http from 'http';\nimport axios from 'axios';\nexport const ts2 = () => (gzipSync && http && axios ? 4 : 0);\n",
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["pkg"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["pkg/core/**"], allow: [] },
        { id: "L1_Services", rank: 1, globs: ["pkg/services/**"], allow: ["L0_Core"] },
        { id: "L2_App", rank: 2, globs: ["pkg/**"], allow: ["L0_Core", "L1_Services"] },
      ],
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, true, JSON.stringify(res.violations));
    const advs = res.advisories ?? [];

    // Python stdlib + Node builtins must NOT trigger scattered_external_import
    for (const stdMod of ["numbers", "tokenize", "importlib", "subprocess", "node:zlib", "zlib", "http"]) {
      assert.ok(
        !advs.some((a) => a.kind === "scattered_external_import" && a.detail.includes(`'${stdMod}'`)),
        `stdlib '${stdMod}' must not trigger scattered_external_import: ${JSON.stringify(advs)}`,
      );
    }
    // RED proof: real third-party scattered imports MUST still fire
    assert.ok(advs.some((a) => a.kind === "scattered_external_import" && a.detail.includes("'httpx'")), JSON.stringify(advs));
    assert.ok(advs.some((a) => a.kind === "scattered_external_import" && a.detail.includes("'axios'")), JSON.stringify(advs));

    // Benchmark and example scripts must NOT trigger competing_entrypoints
    const competing = advs.filter((a) => a.kind === "competing_entrypoints");
    assert.ok(
      !competing.some((a) => a.detail.includes("bench_one") || a.detail.includes("bench_two") || a.detail.includes("demo_a")),
      `benchmark/example scripts must not trigger competing_entrypoints: ${JSON.stringify(competing)}`,
    );
    // RED proof: real competing production CLIs MUST still fire
    assert.ok(
      competing.some((a) => a.detail.includes("'pkg/cli_v1.py'") && a.detail.includes("'pkg/cli_v2.py'")),
      JSON.stringify(competing),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.2.0 audit fix 1C: brownfield baseline silences pre-existing advisories while surfacing newly introduced advisories and enforcing ratchet", () => {
  const dir = makeTempDir("tectum-v020-adv-base-");
  try {
    // Brownfield repo with a pre-existing violation (duplicate constant) + pre-existing scattered numpy advisory
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/models/__init__.py": "",
      "pkg/models/item.py": "from dataclasses import dataclass\n\n@dataclass(frozen=True)\nclass Item:\n    id: int\n",
      "pkg/core/__init__.py": "",
      "pkg/core/a.py": "import numpy\nMAX_LIMIT = 9999\ndef a() -> int:\n    return 1 if numpy else 0\n",
      "pkg/core/b.py": "import numpy\nMAX_LIMIT = 9999\ndef b() -> int:\n    return 2 if numpy else 0\n",
      "pkg/services/__init__.py": "",
      "pkg/services/s1.py": "import numpy\nfrom pkg.core.a import a\ndef s1() -> int:\n    return a() if numpy else 0\n",
      "pkg/services/s2.py": "import numpy\nfrom pkg.core.b import b\ndef s2() -> int:\n    return b() if numpy else 0\n",
    });

    const initCp = runTectumCli(["init", "--lang", "python", "--root", dir]);
    assert.equal(initCp.status, 0, `${initCp.stdout}\n${initCp.stderr}`);
    // On init, advisory is still shown once to the developer
    assert.ok(initCp.stdout.includes("Advisory [scattered_external_import]:"), initCp.stdout);
    const baselinePath = path.join(dir, DEFAULT_BASELINE_REL);
    assert.ok(fs.existsSync(baselinePath), "brownfield repo must create .tectum/baseline.json");

    const rawBaseline = fs.readFileSync(baselinePath, "utf-8");
    const parsed = parseBaselineJson(rawBaseline);
    assert.equal(parsed.error, null);
    assert.ok((parsed.advisories?.length ?? 0) >= 1, `expected baselined advisories in baseline.json: ${rawBaseline}`);

    // Subsequent check with baseline silences legacy numpy advisory
    const contract = loadContract(dir);
    const quiet = evaluateContract(dir, contract, { useCache: false, useBaseline: true });
    assert.equal(quiet.ok, true, JSON.stringify(quiet.violations));
    assert.equal(quiet.advisories, undefined, `pre-existing baselined advisory must stay silent: ${JSON.stringify(quiet.advisories)}`);

    // Even adding 1 more numpy file inside an already-baselined layer keeps legacy advisory silent
    writeFiles(dir, { "pkg/core/c.py": "import numpy\ndef c() -> int:\n    return 3 if numpy else 0\n" });
    const sameLayers = evaluateContract(dir, contract, { useCache: false, useBaseline: true });
    assert.equal(sameLayers.advisories, undefined, `same-layer count bump must stay baselined: ${JSON.stringify(sameLayers.advisories)}`);

    // --no-baseline still reports all legacy advisories
    const noBase = evaluateContract(dir, contract, { useCache: false, useBaseline: false });
    assert.ok(noBase.advisories?.some((a) => a.kind === "scattered_external_import" && a.detail.includes("'numpy'")), JSON.stringify(noBase.advisories));

    // RED proof 1: leaking numpy into a NEW layer (L0_Models) surfaces a NEW advisory immediately
    writeFiles(dir, {
      "pkg/models/item.py": "from dataclasses import dataclass\nimport numpy\n\n@dataclass(frozen=True)\nclass Item:\n    id: int\n    scale: int = 1 if numpy else 0\n",
    });
    const newLayerRes = evaluateContract(dir, contract, { useCache: false, useBaseline: true });
    assert.ok(
      newLayerRes.advisories?.some((a) => a.kind === "scattered_external_import" && a.detail.includes("'numpy'") && a.detail.includes("L0_Models")),
      `new layer leak must bypass old baseline and fire advisory: ${JSON.stringify(newLayerRes.advisories)}`,
    );

    // RED proof 2: ratchet rejects adding any new advisory to baseline.json, and parseBaselineJson fails closed on invalid advisories
    const tampered = JSON.parse(rawBaseline) as { schema_version: 1; violations: Record<string, number>; advisories: string[] };
    tampered.advisories.push("scattered_external_import::Scattered external import 'requests' used directly in N files across 2 layers (L0_Core, L1_Services)");
    const ratchetErrs = checkBaselineRatchet(rawBaseline, JSON.stringify(tampered), true);
    assert.ok(ratchetErrs.some((e) => e.includes("new baselined advisory") && e.includes("ratchet-only")), JSON.stringify(ratchetErrs));

    const badSchema = parseBaselineJson(JSON.stringify({ schema_version: 1, violations: {}, advisories: [123] }));
    assert.ok(badSchema.error?.includes("advisories must be a JSON array"), String(badSchema.error));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.2.0 audit fix 2: gzipped graph_ir.json.gz and sharded AST caches compress cleanly, preserve parity, and recover from corruption", () => {
  const dir = makeTempDir("tectum-v020-gzcache-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/core.py": Array.from({ length: 40 }, (_, i) => `def helper_${i}(x: int) -> int:\n    total = x + ${i}\n    if total > 10:\n        return total * 2\n    return total + 1\n`).join("\n"),
    });
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [{ id: "L0_Core", rank: 0, globs: ["pkg/**"], allow: [] }],
    };

    // Place stale legacy uncompressed graph_ir.json to confirm upgrade removes it
    const legacyGraph = path.join(dir, ".tectum/.cache/graph_ir.json");
    writeFiles(dir, { ".tectum/.cache/graph_ir.json": '{"version":0,"fingerprint":"stale","graph":{}}' });

    const gNo = buildRepoGraph(dir, contract, { useCache: false });
    const gWarmBuild = buildRepoGraph(dir, contract, { useCache: true });
    assert.equal(JSON.stringify(gNo), JSON.stringify(gWarmBuild));

    const gzGraph = path.join(dir, ".tectum/.cache/graph_ir.json.gz");
    assert.ok(fs.existsSync(gzGraph), "expected gzipped .tectum/.cache/graph_ir.json.gz");
    assert.equal(fs.existsSync(legacyGraph), false, "stale legacy graph_ir.json must be removed on gzip cache write");

    const gzBytes = fs.readFileSync(gzGraph);
    assert.equal(gzBytes[0], 0x1f, "graph_ir.json.gz must have gzip magic byte 0");
    assert.equal(gzBytes[1], 0x8b, "graph_ir.json.gz must have gzip magic byte 1");
    const rawJson = gunzipSync(gzBytes);
    assert.ok(gzBytes.length < rawJson.length, `expected gzip (${gzBytes.length}B) < raw JSON (${rawJson.length}B)`);

    // Sharded Python AST cache must also be gzipped
    const pyShardsDir = path.join(dir, ".tectum/.cache/py_ast_v2");
    const shardFiles = fs.readdirSync(pyShardsDir).filter((f) => f.endsWith(".json.gz"));
    assert.ok(shardFiles.length >= 1, `expected .json.gz shard(s) in py_ast_v2, got ${fs.readdirSync(pyShardsDir)}`);
    const sBytes = fs.readFileSync(path.join(pyShardsDir, shardFiles[0]!));
    assert.equal(sBytes[0], 0x1f);
    assert.equal(sBytes[1], 0x8b);

    // Warm read from gzipped cache matches cold build bit-for-bit
    const gWarmRead = buildRepoGraph(dir, contract, { useCache: true });
    assert.equal(JSON.stringify(gNo), JSON.stringify(gWarmRead));

    // Legacy uncompressed fallback still loads cleanly when .json.gz is absent
    fs.rmSync(gzGraph, { force: true });
    fs.writeFileSync(legacyGraph, rawJson);
    const gLegacyRead = buildRepoGraph(dir, contract, { useCache: true });
    assert.equal(JSON.stringify(gNo), JSON.stringify(gLegacyRead));

    // RED proof: corrupted .json.gz bytes recover cleanly via rebuild
    fs.rmSync(legacyGraph, { force: true });
    fs.writeFileSync(gzGraph, Buffer.from([0x1f, 0x8b, 0x00, 0xff, 0xde, 0xad]));
    const gRecovered = buildRepoGraph(dir, contract, { useCache: true });
    assert.equal(JSON.stringify(gNo), JSON.stringify(gRecovered));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.2.0 audit fix 3: tectum init detects Python t/ test root (Celery layout) without misclassifying non-test t/ dirs or firing untestable_layer", () => {
  const celeryDir = makeTempDir("tectum-v020-celery-t-");
  const nonTestDir = makeTempDir("tectum-v020-nontest-t-");
  try {
    writeFiles(celeryDir, {
      "celery/__init__.py": "",
      "celery/app.py": "def run() -> int:\n    return 1\n",
      "t/unit/test_app.py": "from celery.app import run\ndef test_run() -> None:\n    assert run() == 1\n",
    });
    const initRes = initProject(celeryDir, { lang: "python" });
    assert.deepEqual(initRes.scanRoots, ["celery"]);
    assert.deepEqual(initRes.testRoots, ["t"]);
    const contract = loadContract(celeryDir);
    assert.deepEqual(contract.test_roots, ["t"]);
    const layers = contract.layers as { id: string; globs: string[] }[];
    const testLayer = layers.find((l) => l.id === "L_Tests");
    assert.ok(testLayer?.globs.includes("t/**"), JSON.stringify(layers));

    const gate = evaluateContract(celeryDir, contract, { useCache: false });
    assert.equal(gate.ok, true, JSON.stringify(gate.violations));
    assert.ok(
      !(gate.advisories ?? []).some((a) => a.kind === "untestable_layer"),
      `L_Tests with t/** must be recognized as test layer (no untestable_layer): ${JSON.stringify(gate.advisories)}`,
    );

    // RED proof: a `t/` dir containing non-test helper files must NOT be misclassified as test_roots
    writeFiles(nonTestDir, {
      "app/__init__.py": "",
      "app/main.py": "def run() -> int:\n    return 1\n",
      "t/notes.py": "VALUE = 42\n",
    });
    const nonTestInit = initProject(nonTestDir, { lang: "python" });
    assert.deepEqual(nonTestInit.testRoots, []);
  } finally {
    fs.rmSync(celeryDir, { recursive: true, force: true });
    fs.rmSync(nonTestDir, { recursive: true, force: true });
  }
});
