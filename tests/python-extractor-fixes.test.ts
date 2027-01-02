import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getHooksConfig, loadContract } from "../src/core/contract.ts";
import type { GraphIR, JsonObject, Violation } from "../src/core/ir.ts";
import { violationFingerprint } from "../src/core/ratchet.ts";
import { checkDedupRules } from "../src/engine/analysis/dedup-checks.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import {
  checkDataBoundaries,
  checkHygieneAndFunctionCaps,
  checkStructuralHygiene,
} from "../src/engine/quality-checks.ts";
import { renderArea, renderCatalogSummary, renderFlow } from "../src/engine/views.ts";
import { createPythonExtractor } from "../src/extractors/languages/python/index.ts";
import { initProject } from "../src/templates/scaffold.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");

function runPyGate(
  repoRoot: string,
  relFiles: readonly string[],
  contract: JsonObject,
): { readonly graph: GraphIR; readonly violations: readonly Violation[] } {
  const ex = createPythonExtractor();
  const batch = ex.extractBatch(repoRoot, relFiles, contract, { keepStripped: true });
  const graph: GraphIR = {
    schemaVersion: 2,
    repoRoot: path.resolve(repoRoot),
    ...batch,
    coupled: {},
  };
  const violations: Violation[] = [];
  const addV = (rule: string, detail: string) => {
    violations.push({ rule, detail });
  };
  for (const [rel, info] of Object.entries(graph.files)) {
    if (info.parseError) addV("parse_error", `${rel}: ${info.parseError} (fail-closed)`);
  }
  checkHygieneAndFunctionCaps(graph, contract, addV);
  checkStructuralHygiene(graph, contract, addV);
  checkDataBoundaries(graph, contract, new Map(), new Set(), addV);
  const layerRank: Record<string, number> = {};
  if (Array.isArray(contract.layers)) {
    contract.layers.forEach((l, idx) => {
      if (l && typeof l === "object" && "id" in l && typeof l.id === "string") {
        layerRank[l.id] = idx;
      }
    });
  }
  checkDedupRules(
    graph,
    contract,
    layerRank,
    {
      typeDups: new Map(),
      typeDupsUsed: new Set(),
      funcClones: new Map(),
      funcClonesUsed: new Set(),
      dupConsts: new Map(),
      dupConstsUsed: new Set(),
    },
    addV,
  );
  return { graph, violations };
}

test("Python bridge modularity: bridge modules stay under LOC caps and pass Tectum Python self-dogfooding with 0 violations", () => {
  const pyDir = path.join(REPO_ROOT, "src/extractors/languages/python");
  const pyFiles = fs.readdirSync(pyDir).filter((f) => f.endsWith(".py")).sort();
  assert.ok(pyFiles.includes("ast-bridge.py"), JSON.stringify(pyFiles));
  assert.ok(pyFiles.length >= 5, `expected modular sibling modules, got ${JSON.stringify(pyFiles)}`);

  // Every .py file < 550 LOC and index.ts < 500 LOC
  for (const f of pyFiles) {
    const loc = fs.readFileSync(path.join(pyDir, f), "utf-8").split("\n").length;
    assert.ok(loc < 550, `${f} has ${loc} LOC (must be < 550)`);
  }
  const indexLoc = fs.readFileSync(path.join(pyDir, "index.ts"), "utf-8").split("\n").length;
  assert.ok(indexLoc < 500, `python/index.ts has ${indexLoc} LOC (must be < 500)`);

  // Self-dogfood all Python bridge modules with strict Tectum rules
  const rels = pyFiles.map((f) => `src/extractors/languages/python/${f}`);
  const contract: JsonObject = {
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["src/extractors/languages/python"],
    scan_extensions: [".py"],
    layers: [{ id: "L1_PyBridge", rank: 1, globs: ["src/extractors/languages/python/**"], allow: ["L1_PyBridge"] }],
    data_boundaries: { forbid_multi_writer_state: true },
    dedup: {
      forbid_type_duplicates: true,
      forbid_function_clones: true,
      min_clone_loc: 15,
      min_clone_shingles: 25,
      min_clone_jaccard: 0.55,
      forbid_duplicate_constants: true,
    },
    hygiene: {
      max_function_loc: 130,
      max_file_loc: 550,
      forbid_silent_except: true,
      forbid_hardcoded_user_paths: true,
      forbid_inline_imports_layers: ["L1_PyBridge"],
      forbid_broken_calls: true,
      forbid_missing_context_manager: true,
      forbid_private_imports: true,
    },
  };
  const { graph, violations } = runPyGate(REPO_ROOT, rels, contract);
  assert.deepEqual(violations, [], JSON.stringify(violations, null, 2));

  // Verify every extracted Python function is strictly < 130 LOC and imports form a DAG
  for (const [rel, info] of Object.entries(graph.files)) {
    for (const fn of info.functions) {
      assert.ok(fn.loc < 130, `${rel}:${fn.name} has ${fn.loc} LOC (must be < 130)`);
    }
  }
  // Topological reachability check (acyclic DAG)
  const adj = new Map<string, string[]>();
  for (const e of graph.edges) {
    const arr = adj.get(e.from) ?? [];
    arr.push(e.to);
    adj.set(e.from, arr);
  }
  const color = new Map<string, number>();
  const hasCycle = (u: string): boolean => {
    color.set(u, 1);
    for (const v of adj.get(u) ?? []) {
      if (color.get(v) === 1 || (!color.has(v) && hasCycle(v))) return true;
    }
    color.set(u, 2);
    return false;
  };
  for (const f of rels) assert.equal(hasCycle(f), false, `cycle detected involving ${f}`);
});

test("Python extractor resilience: UTF-8 BOM parses cleanly, unreadable files fail per-file, and _is_untyped_dict survives null bytes & deep unions", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py02-"));
  const secretFile = path.join(tmp, "pkg/secret.py");
  try {
    fs.mkdirSync(path.join(tmp, "pkg"), { recursive: true });
    // 1. Valid PEP 263 UTF-8 BOM file
    fs.writeFileSync(
      path.join(tmp, "pkg/bom.py"),
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("# @capability: core.bom\ndef greet(name: str) -> str:\n    return f'hi {name}'\n", "utf-8"),
      ]),
    );
    // 2. Unreadable file (chmod 000) in the same batch
    fs.writeFileSync(secretFile, "def hidden() -> int:\n    return 1\n");
    fs.chmodSync(secretFile, 0o000);
    // 3. _is_untyped_dict adversarial annotations + nested/Annotated precision
    const deepUnion = Array.from({ length: 2000 }, () => "int").join(" | ");
    fs.writeFileSync(
      path.join(tmp, "pkg/anns.py"),
      [
        "from typing import Annotated, Any",
        'def null_ann(x: "a\\x00b") -> int:',
        "    return 1",
        `def deep_ann(x: "${deepUnion}") -> int:`,
        "    return 1",
        "def nested_bad(a: dict[str, dict[str, Any]], b: Annotated[dict[str, Any], 'meta'], c: dict[str, dict]) -> dict[str, list[Any]]:",
        "    return {}",
        "def nested_ok(a: dict[str, int], b: Annotated[int, 'meta']) -> int:",
        "    return 1",
      ].join("\n"),
    );

    const ex = createPythonExtractor();
    // Single-mode BOM parsing & stripping
    const singleBom = ex.parseSource("\ufeffdef hi(x: int) -> int:\n    return x\n", "pkg/bom.py");
    assert.equal(singleBom.parseError, null, String(singleBom.parseError));
    assert.equal(singleBom.functions[0]?.name, "hi");
    assert.equal(singleBom.loc, 2);
    const strippedBom = ex.stripCommentsAndStrings('\ufeffx = "secret"\n');
    assert.ok(!strippedBom.includes("secret"), strippedBom);

    // Batch extraction + stripBatch with unreadable file
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [{ id: "L0_Core", rank: 0, globs: ["pkg/**"], allow: [] }],
      data_boundaries: { forbid_untyped_dict_layers: ["L0_Core"] },
    };
    const rels = ["pkg/bom.py", "pkg/secret.py", "pkg/anns.py"];
    const { graph, violations } = runPyGate(tmp, rels, contract);

    // BOM file parsed cleanly with capabilities & functions
    const bomInfo = graph.files["pkg/bom.py"]!;
    assert.equal(bomInfo.parseError, null, String(bomInfo.parseError));
    assert.equal(bomInfo.functions[0]?.name, "greet");
    assert.equal(bomInfo.capabilities[0]?.id, "core.bom");

    // Unreadable file produced per-file parse_error (unless running as root where chmod 000 stays readable)
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      assert.ok(
        violations.some((v) => v.rule === "parse_error" && v.detail.includes("pkg/secret.py") && v.detail.includes("PermissionError")),
        JSON.stringify(violations),
      );
      const strippedMap = ex.stripBatch?.(tmp, rels) ?? {};
      assert.equal(strippedMap["pkg/secret.py"], "");
    }

    // Adversarial annotations did not crash; nested untyped dicts & Annotated ARE caught while typed ones pass
    const annsInfo = graph.files["pkg/anns.py"]!;
    assert.equal(annsInfo.parseError, null, String(annsInfo.parseError));
    const untypedVs = violations.filter((v) => v.rule === "untyped_dict");
    assert.equal(untypedVs.length, 1, JSON.stringify(untypedVs));
    assert.ok(untypedVs[0]!.detail.includes("nested_bad"), untypedVs[0]!.detail);
    for (const slot of ["a", "b", "c", "return"]) {
      assert.ok(untypedVs[0]!.detail.includes(slot), `missing slot ${slot} in ${untypedVs[0]!.detail}`);
    }
  } finally {
    if (fs.existsSync(secretFile)) fs.chmodSync(secretFile, 0o644);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Python hygiene: strips docstrings/Shared/.gemini FPs, masks PEP 750 t-strings & bare-\\r comments, and handles loc/null-byte diagnostics", () => {
  const ex = createPythonExtractor();

  // 1. USER_PATH_RE: .gemini, /Users/Shared, C:\Users\Public, docstrings, comments -> 0 FP; real paths -> caught
  const pathInfo = ex.parseSource(
    [
      'r"""Module docstring example: /Users/alice/docs and C:\\Users\\bob\\docs"""',
      "# Comment example: /Users/alice/comment",
      'SAFE_GEMINI = ".gemini/settings.json"',
      'SAFE_DOT_GEMINI = "foo.gemini/bar"',
      'SAFE_SHARED = "/Users/Shared/data"',
      'SAFE_WIN_PUB = "C:\\\\Users\\\\Public\\\\cfg"',
      'SAFE_WIN_DEF = "C:\\\\Users\\\\Default\\\\cfg"',
      "class DocClass:",
      '    """Class docstring: /Users/charlie/project"""',
      "    def method(self) -> None:",
      '        """Method docstring: /home/dave/app"""',
      "        pass",
      'BAD_MAC = "/Users/alice/secret"',
      'BAD_LIN = "/home/alice/secret"',
      'BAD_WIN = "C:\\\\Users\\\\alice\\\\secret"',
    ].join("\n"),
    "pkg/paths.py",
  );
  assert.equal(pathInfo.parseError, null);
  assert.equal(pathInfo.hardcodedUserPaths.length, 3, JSON.stringify(pathInfo.hardcodedUserPaths));
  assert.deepEqual(
    pathInfo.hardcodedUserPaths.map((h) => h.sample),
    ["/Users/alice/", "/home/alice/", "C:\\Users\\alice\\"],
  );

  // 2. Bare-\r line endings in parseSource and stripCommentsAndStrings
  const bareCr = "a = 1\r# @capability: foo.bar\rtry:\r    x()\rexcept Exception: # allow-swallow ok\r    pass\r# eval(1)\r";
  const crInfo = ex.parseSource(bareCr, "pkg/cr.py");
  assert.equal(crInfo.parseError, null);
  assert.equal(crInfo.loc, 7);
  assert.deepEqual(crInfo.capabilities, [{ id: "foo.bar", line: 2 }]);
  assert.equal(crInfo.silentExcepts.length, 0, JSON.stringify(crInfo.silentExcepts));
  assert.ok(!crInfo.stripped?.includes("eval(1)"), crInfo.stripped);
  assert.ok(!ex.stripCommentsAndStrings(bareCr).includes("eval(1)"));

  // 3. PEP 750 t-strings (Python 3.14+): literal text masked, interpolated runtime code preserved
  const tStrCode = 'def render(name: str):\n    return t"eval(x) {name}"\n';
  const tParsed = ex.parseSource(tStrCode, "pkg/tstr.py");
  if (tParsed.parseError === null) {
    assert.ok(!tParsed.stripped?.includes("eval(x)"), `t-string literal leaked into stripped: ${tParsed.stripped}`);
    assert.ok(tParsed.stripped?.includes("name"), `t-string interpolation lost: ${tParsed.stripped}`);
    const tRuntime = ex.stripCommentsAndStrings('x = t"safe {eval(y)}"\n');
    assert.ok(!tRuntime.includes("safe") && tRuntime.includes("eval(y)"), tRuntime);
  }

  // 4. LOC accuracy on \u2028/\u2029/\x0c and clean null-byte parseError (no "(line None)")
  const sepInfo = ex.parseSource('a = "x\u2028y\u2029z"\nb = 1\x0cc = 2\n', "pkg/sep.py");
  assert.equal(sepInfo.loc, 2, `expected 2 physical lines, got ${sepInfo.loc}`);
  const crlfInfo = ex.parseSource("a = 1\r\nb = 2\r\n", "pkg/crlf.py");
  assert.equal(crlfInfo.loc, 2);
  const nullInfo = ex.parseSource("x = 1\x00\n", "pkg/null.py");
  assert.ok(nullInfo.parseError !== null, "expected parseError on null byte");
  assert.ok(!nullInfo.parseError!.includes("(line None)"), `unexpected '(line None)' in ${nullInfo.parseError}`);
});

test("Python broken_call: precision/recall across generators, match/case, class scope, walrus, rebinds, await/dotted, nested defs, and RootModel", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py04-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pkg/__init__.py"), "");
    fs.writeFileSync(
      path.join(tmp, "pkg/sub.py"),
      [
        "def target(x: int) -> int:",
        "    return x",
        "async def async_pair() -> tuple[int, int]:",
        "    return 1, 2",
        "def pair() -> tuple[int, int]:",
        "    return 1, 2",
        "def compute(x: int) -> int:",
        "    return x",
        "def process(x: int) -> int:",
        "    return x",
        "def my_gen():",
        "    yield 1",
        "    yield 2",
        "    yield 3",
        '    return ("done", 3)',
        "def my_deleg(xs):",
        "    yield from xs",
        "    return (1, 2)",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/use_ok.py"),
      [
        "from pkg.sub import compute, my_deleg, my_gen, pair, target",
        "",
        "def dec(f):",
        "    return f",
        "",
        "def make_v2():",
        "    return lambda *a, **kw: 0",
        "",
        "# 1. Generator unpacks must NOT trigger broken_call",
        "def gen_caller(xs):",
        "    a, b, c = my_gen()",
        "    d, e, f = my_deleg(xs)",
        "    return a, b, c, d, e, f",
        "",
        "# 2. match/case bindings shadow imported target",
        "def match_shadow(obj):",
        "    match obj:",
        "        case [target]:",
        "            return target(bad_kw=1)",
        "        case [*target]:",
        "            return target(bad_kw=2)",
        '        case {"a": 1, **target}:',
        "            return target(bad_kw=3)",
        "        case int() as target:",
        "            return target(bad_kw=4)",
        "",
        "# 3. Walrus := inside comprehension hoists to function scope",
        "def walrus_shadow(items):",
        "    _ = [(pair := fn) for fn in items]",
        "    x, y, z = pair()",
        "    return x, y, z",
        "",
        "# 4. Class-body name shadowing",
        "def field(x: int) -> int:",
        "    return x",
        "class Model:",
        "    field = make_v2()",
        "    a = field(required=True)",
        "",
        "# 5. Decorated redefinition invalidates imported compute",
        "@dec",
        'def compute(x: int, *, mode: str = "fast") -> int:',
        "    return x",
        'R1 = compute(1, mode="fast")',
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/rebind_ok.py"),
      [
        "from pkg.sub import compute",
        "def make_v2():",
        "    return lambda *a, **kw: 0",
        "compute = make_v2()",
        'R2 = compute(1, mode="fast")',
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/use_bad.py"),
      [
        "import pkg.sub",
        "from pkg.sub import async_pair, process",
        "",
        "def field(x: int) -> int:",
        "    return x",
        "",
        "class BadClass:",
        "    field = lambda **kw: kw",
        "    ok_body = field(required=True)",
        "    def bad_method(self):",
        "        return field(bad_in_method=1)",
        "",
        "def bad_comp_iter():",
        "    return [process for process in [process(bad_iter_kw=1)]]",
        "",
        "async def bad_await_unpack():",
        "    a, b, c = await async_pair()",
        "    return a, b, c",
        "",
        "def bad_dotted():",
        "    return pkg.sub.target(bad_dotted_kw=1)",
        "",
        "def bad_default_arg(x=process(bad_default_kw=1)):",
        "    process = lambda **kw: kw",
        "    return x, process(ok_shadowed_kw=2)",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/branched.py"),
      [
        "import sys",
        "from dataclasses import dataclass",
        "from typing import Any, ClassVar",
        "import pydantic",
        "",
        "if sys.version_info >= (3, 10):",
        "    def compat_fn(payload: dict[str, Any]) -> int:",
        "        a = 1",
        "        b = 2",
        "        c = 3",
        "        d = 4",
        "        e = 5",
        "        return a + b + c + d + e",
        "match sys.platform:",
        '    case "linux":',
        "        async def platform_async() -> int:",
        "            return 1",
        "try:",
        "    class MyRoot(pydantic.RootModel[pkg.Item]):",
        "        pass",
        "except ImportError:",
        "    pass",
        "",
        "@dataclass(frozen=True)",
        "class Cfg:",
        "    VERSION: ClassVar[int] = 1",
        "    MUT_MAP: ClassVar[dict[str, int]] = {}",
      ].join("\n"),
    );

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Models", rank: 0, globs: ["pkg/sub.py"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["pkg/**"], allow: ["L0_Models", "L1_App"] },
      ],
      data_boundaries: {
        model_layers: ["L0_Models"],
        forbid_untyped_dict_layers: ["L1_App"],
      },
      hygiene: {
        forbid_broken_calls: true,
        forbid_stored_static_var_layers: ["L1_App"],
        max_function_loc: 5,
      },
    };
    const rels = ["pkg/__init__.py", "pkg/sub.py", "pkg/use_ok.py", "pkg/rebind_ok.py", "pkg/use_bad.py", "pkg/branched.py"];
    const { graph, violations } = runPyGate(tmp, rels, contract);

    // Zero broken_call false positives in use_ok.py and rebind_ok.py
    const broken = violations.filter((v) => v.rule === "broken_call");
    assert.ok(!broken.some((v) => v.detail.includes("use_ok.py") || v.detail.includes("rebind_ok.py")), JSON.stringify(broken));
    // All 5 real broken calls in use_bad.py MUST be caught (and ok_shadowed_kw in body NOT flagged)!
    for (const needle of ["bad_in_method", "bad_iter_kw", "unpacks 3 values", "bad_dotted_kw", "bad_default_kw"]) {
      assert.ok(broken.some((v) => v.detail.includes(needle)), `expected broken_call containing '${needle}', got ${JSON.stringify(broken)}`);
    }
    assert.ok(!broken.some((v) => v.detail.includes("ok_shadowed_kw")), JSON.stringify(broken));
    assert.equal(broken.length, 5, JSON.stringify(broken));

    // Generator fnSigs have null fixedReturnTupleLen
    assert.equal(graph.files["pkg/sub.py"]?.fnSigs.my_gen?.fixedReturnTupleLen, null);
    assert.equal(graph.files["pkg/sub.py"]?.fnSigs.my_deleg?.fixedReturnTupleLen, null);
    assert.equal(graph.files["pkg/sub.py"]?.fnSigs.pair?.fixedReturnTupleLen, 2);

    // Top-level def inside `if` and async def inside `match` extracted and checked!
    assert.ok(violations.some((v) => v.rule === "hygiene" && v.detail.includes("compat_fn")), JSON.stringify(violations));
    assert.ok(violations.some((v) => v.rule === "untyped_dict" && v.detail.includes("compat_fn")), JSON.stringify(violations));
    assert.ok(graph.files["pkg/branched.py"]?.functions.some((f) => f.name === "platform_async"), JSON.stringify(graph.files["pkg/branched.py"]?.functions));

    // RootModel[pkg.Item] inside `try:` recognized as isDataModel and caught by model_outside_layer
    const rootType = graph.files["pkg/branched.py"]?.types.find((t) => t.name === "MyRoot");
    assert.equal(rootType?.isDataModel, true, JSON.stringify(rootType));
    assert.ok(violations.some((v) => v.rule === "model_outside_layer" && v.detail.includes("MyRoot")), JSON.stringify(violations));

    // Immutable ClassVar[int] = 1 -> 0 FP; mutable ClassVar[dict[str, int]] = {} -> caught!
    const staticVs = violations.filter((v) => v.rule === "stored_static_var");
    assert.ok(!staticVs.some((v) => v.detail.includes("VERSION")), JSON.stringify(staticVs));
    assert.ok(staticVs.some((v) => v.detail.includes("MUT_MAP")), JSON.stringify(staticVs));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Python dataflow & resources: __init__ with-open 0-FP, state param/local shadowing 0-FP, nested subscript/attr writes, and state-holder modules", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py05-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pkg/__init__.py"), "");
    // 1. Resource context manager checks
    fs.writeFileSync(
      path.join(tmp, "pkg/resources.py"),
      [
        "import sqlite3",
        "class SafeWithConfig:",
        "    def __init__(self, p: str):",
        "        with open(p) as f:",
        "            self.raw = f.read()",
        "class SafeClosedConfig:",
        "    def __init__(self, p: str):",
        "        f = open(p)",
        "        self.raw = f.read()",
        "        f.close()",
        "class LeakyClient:",
        "    def __init__(self, p: str):",
        "        self.conn = sqlite3.connect(p)",
      ].join("\n"),
    );
    // 2. Single-writer store + parameter/local shadowing (0 FP) + nested writes (caught)
    fs.writeFileSync(
      path.join(tmp, "pkg/store.py"),
      [
        "registry: dict[str, int] = {}",
        "nested_cache: dict[str, dict[str, int]] = {}",
        "def write_reg(k: str, v: int) -> None:",
        "    registry[k] = v",
        "def shadow_local(registry: dict[str, int]) -> None:",
        "    registry.clear()",
        "def shadow_var() -> None:",
        "    registry = {}",
        '    registry["a"] = 1',
        "def write_nested_local(k1: str, k2: str, v: int) -> None:",
        "    nested_cache[k1][k2] = v",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/service.py"),
      [
        "from pkg.store import nested_cache, registry",
        "def merge(registry: dict[str, int], extra: dict[str, int]) -> None:",
        "    registry.update(extra)",
        "def read_reg(k: str) -> int:",
        "    return registry.get(k, 0)",
        "def mutate_nested(k1: str, k2: str, v: int) -> None:",
        "    nested_cache[k1][k2] = v",
      ].join("\n"),
    );
    // 3. Dedicated state-holder module (0 local writers, mutated by 2 other modules!)
    fs.writeFileSync(
      path.join(tmp, "pkg/state_holder.py"),
      [
        "active_session = None",
        "SHARED_CACHE: dict[str, int] = {}",
        "items: dict[str, list[int]] = {}",
        'READ_ONLY_TABLE = {"a": 1}',
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/writer_a.py"),
      [
        "from pkg import state_holder",
        "from pkg.state_holder import SHARED_CACHE",
        "def run_a() -> None:",
        '    state_holder.active_session = "a"',
        '    SHARED_CACHE["a"] = 1',
        '    state_holder.items["a"] = [1]',
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/writer_b.py"),
      [
        "from pkg import state_holder",
        "from pkg.state_holder import SHARED_CACHE",
        "def run_b() -> None:",
        '    state_holder.active_session = "b"',
        '    SHARED_CACHE["b"] = 2',
        '    state_holder.items["a"].append(2)',
      ].join("\n"),
    );

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [{ id: "L0", rank: 0, globs: ["pkg/**"], allow: ["L0"] }],
      data_boundaries: { forbid_multi_writer_state: true },
      hygiene: { forbid_missing_context_manager: true },
    };
    const rels = [
      "pkg/__init__.py",
      "pkg/resources.py",
      "pkg/store.py",
      "pkg/service.py",
      "pkg/state_holder.py",
      "pkg/writer_a.py",
      "pkg/writer_b.py",
    ];
    const { graph, violations } = runPyGate(tmp, rels, contract);

    // 1. missing_context_manager: SafeWithConfig & SafeClosedConfig 0-FP; LeakyClient caught
    const ctxVs = violations.filter((v) => v.rule === "missing_context_manager");
    assert.equal(ctxVs.length, 1, JSON.stringify(ctxVs));
    assert.ok(ctxVs[0]!.detail.includes("LeakyClient") && ctxVs[0]!.detail.includes("sqlite3.connect"), ctxVs[0]!.detail);

    // 2. Shadowed `registry` has ONLY 1 writer (`pkg/store.py:write_reg`), 0 multi_writer_state FP!
    const regState = graph.states.find((s) => s.name === "registry");
    assert.ok(regState, JSON.stringify(graph.states));
    assert.deepEqual(regState.writers.map((w) => `${w.file}:${w.fn}`), ["pkg/store.py:write_reg"]);

    // 3. Nested subscript write `nested_cache[k1][k2] = v` logged as write (NOT read) locally & cross-file!
    const nestedState = graph.states.find((s) => s.name === "nested_cache");
    assert.ok(nestedState, JSON.stringify(graph.states));
    assert.equal(nestedState.readers.length, 0, JSON.stringify(nestedState));
    assert.deepEqual(
      [...new Set(nestedState.writers.map((w) => w.file))].sort(),
      ["pkg/service.py", "pkg/store.py"],
    );

    // 4. Multi-writer violations: nested_cache, active_session, SHARED_CACHE, items caught; registry & READ_ONLY_TABLE NOT!
    const mwVs = violations.filter((v) => v.rule === "multi_writer_state");
    assert.ok(!mwVs.some((v) => v.detail.includes("'registry'")), JSON.stringify(mwVs));
    assert.ok(!graph.states.some((s) => s.name === "READ_ONLY_TABLE"), JSON.stringify(graph.states));
    for (const nm of ["nested_cache", "active_session", "SHARED_CACHE", "items"]) {
      assert.ok(mwVs.some((v) => v.detail.includes(`'${nm}'`)), `expected multi_writer_state for '${nm}', got ${JSON.stringify(mwVs)}`);
    }
    // Dedicated state-holder states materialized into localStates too
    const holderLocalNames = graph.files["pkg/state_holder.py"]!.localStates.map((s) => s.name);
    assert.ok(holderLocalNames.includes("active_session") && holderLocalNames.includes("SHARED_CACHE"), JSON.stringify(holderLocalNames));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Python imports: PEP 562 lazy __init__.py, scan_roots=['src/mypkg'] relative imports, and over-dotted relative import rejection", () => {
  // Part A: PEP 562 lazy vs eager __init__.py
  const tmpLazy = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py06-lazy-"));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py06-root-"));
  const tmpDots = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py06-dots-"));
  try {
    fs.mkdirSync(path.join(tmpLazy, "lazy_pkg"), { recursive: true });
    fs.mkdirSync(path.join(tmpLazy, "eager_pkg"), { recursive: true });
    fs.mkdirSync(path.join(tmpLazy, "app"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpLazy, "lazy_pkg/__init__.py"),
      [
        "def __getattr__(name: str):",
        '    if name == "heavy":',
        "        from .heavy import heavy",
        "        return heavy",
        "    raise AttributeError(name)",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(tmpLazy, "lazy_pkg/light.py"), "LIGHT = 1\n");
    fs.writeFileSync(path.join(tmpLazy, "lazy_pkg/heavy.py"), "heavy = 2\n");
    fs.writeFileSync(path.join(tmpLazy, "eager_pkg/__init__.py"), "from .heavy import heavy\n");
    fs.writeFileSync(path.join(tmpLazy, "eager_pkg/light.py"), "LIGHT = 1\n");
    fs.writeFileSync(path.join(tmpLazy, "eager_pkg/heavy.py"), "heavy = 2\n");
    fs.writeFileSync(
      path.join(tmpLazy, "app/main.py"),
      "from lazy_pkg.light import LIGHT as L1\nfrom eager_pkg.light import LIGHT as L2\n",
    );

    const ex = createPythonExtractor();
    const lazyBatch = ex.extractBatch(
      tmpLazy,
      [
        "lazy_pkg/__init__.py",
        "lazy_pkg/light.py",
        "lazy_pkg/heavy.py",
        "eager_pkg/__init__.py",
        "eager_pkg/light.py",
        "eager_pkg/heavy.py",
        "app/main.py",
      ],
      { languages: ["python"], scan_roots: ["lazy_pkg", "eager_pkg", "app"], layers: [{ id: "L0", globs: ["**"], allow: ["L0"] }] },
    );
    assert.ok(
      !lazyBatch.edges.some((e) => e.from === "app/main.py" && e.to === "lazy_pkg/__init__.py"),
      `lazy __init__.py must NOT inject synthetic edge: ${JSON.stringify(lazyBatch.edges)}`,
    );
    assert.ok(
      lazyBatch.edges.some((e) => e.from === "app/main.py" && e.to === "eager_pkg/__init__.py"),
      `eager __init__.py MUST inject synthetic edge: ${JSON.stringify(lazyBatch.edges)}`,
    );

    // Part B: scan_roots = ["src/mypkg"] resolves mypkg/__init__.py relative imports
    fs.mkdirSync(path.join(tmpRoot, "src/mypkg/sub"), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, "src/mypkg/__init__.py"), "def helper() -> int:\n    return 1\n");
    fs.writeFileSync(path.join(tmpRoot, "src/mypkg/core.py"), "from . import helper\nX = helper()\n");
    fs.writeFileSync(path.join(tmpRoot, "src/mypkg/sub/__init__.py"), "");
    fs.writeFileSync(path.join(tmpRoot, "src/mypkg/sub/a.py"), "from .. import helper\nY = helper()\n");
    const rootBatch = ex.extractBatch(
      tmpRoot,
      ["src/mypkg/__init__.py", "src/mypkg/core.py", "src/mypkg/sub/__init__.py", "src/mypkg/sub/a.py"],
      { languages: ["python"], scan_roots: ["src/mypkg"], layers: [{ id: "L0", globs: ["src/**"], allow: ["L0"] }] },
    );
    assert.equal(rootBatch.files["src/mypkg/__init__.py"]?.module, "mypkg");
    assert.equal(rootBatch.files["src/mypkg/core.py"]?.module, "mypkg.core");
    assert.equal(rootBatch.files["src/mypkg/sub/a.py"]?.module, "mypkg.sub.a");
    assert.ok(
      rootBatch.edges.some((e) => e.from === "src/mypkg/core.py" && e.to === "src/mypkg/__init__.py"),
      JSON.stringify(rootBatch.edges),
    );
    assert.ok(
      rootBatch.edges.some((e) => e.from === "src/mypkg/sub/a.py" && e.to === "src/mypkg/__init__.py"),
      JSON.stringify(rootBatch.edges),
    );

    // Part C: over-dotted invalid relative imports must NOT resolve to unrelated top-level modules
    fs.mkdirSync(path.join(tmpDots, "src/pkg/sub"), { recursive: true });
    fs.writeFileSync(path.join(tmpDots, "src/helper.py"), "def top() -> int:\n    return 1\n");
    fs.writeFileSync(path.join(tmpDots, "src/foo.py"), "def bar() -> int:\n    return 2\n");
    fs.writeFileSync(path.join(tmpDots, "src/pkg/__init__.py"), "");
    fs.writeFileSync(path.join(tmpDots, "src/pkg/pkg_helper.py"), "def ok() -> int:\n    return 3\n");
    fs.writeFileSync(path.join(tmpDots, "src/pkg/sub/__init__.py"), "");
    fs.writeFileSync(
      path.join(tmpDots, "src/pkg/sub/over_dots.py"),
      [
        "from ..... import helper",
        "from .....foo import bar",
        "from ... import helper as h2",
        "from .. import pkg_helper",
      ].join("\n"),
    );
    const dotsBatch = ex.extractBatch(
      tmpDots,
      [
        "src/helper.py",
        "src/foo.py",
        "src/pkg/__init__.py",
        "src/pkg/pkg_helper.py",
        "src/pkg/sub/__init__.py",
        "src/pkg/sub/over_dots.py",
      ],
      { languages: ["python"], scan_roots: ["src"], layers: [{ id: "L0", globs: ["src/**"], allow: ["L0"] }] },
    );
    const fromOver = dotsBatch.edges.filter((e) => e.from === "src/pkg/sub/over_dots.py");
    assert.ok(!fromOver.some((e) => e.to === "src/helper.py" || e.to === "src/foo.py"), JSON.stringify(fromOver));
    assert.ok(fromOver.some((e) => e.to === "src/pkg/pkg_helper.py"), JSON.stringify(fromOver));
  } finally {
    fs.rmSync(tmpLazy, { recursive: true, force: true });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(tmpDots, { recursive: true, force: true });
  }
});

test("Python Round 4 fixes (#29-#34): scaffold root JS config/vendor, OOP call graph, flow <file> defs, importer fan-in, __init__, and per-file cache", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py-r4-"));
  try {
    fs.mkdirSync(path.join(tmp, "openlib/executor"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "openlib/strategy"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "vendor/infogami"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    // Root JS tooling config + vendored Python lib must NOT collapse Python scaffold to ["."] or index vendor/
    fs.writeFileSync(path.join(tmp, "pyproject.toml"), "[project]\nname = 'openlib'\n");
    fs.writeFileSync(path.join(tmp, "webpack.config.js"), "module.exports = {};\n");
    fs.writeFileSync(path.join(tmp, "vendor/infogami/__init__.py"), "def vendored_hub() -> int:\n    return 1\n");
    fs.writeFileSync(path.join(tmp, "openlib/__init__.py"), "");
    fs.writeFileSync(
      path.join(tmp, "openlib/executor/play_iterator.py"),
      [
        "class FailedStates:",
        "    pass",
        "class BaseIter:",
        "    def reset_state(self) -> None:",
        "        pass",
        "class PlayIterator(BaseIter):",
        "    def __init__(self, play: str) -> None:",
        "        self.play = play",
        "    def get_host_state(self, host: str) -> str:",
        "        super().reset_state()",
        "        return host",
        "class LinearIterator(PlayIterator):",
        "    pass",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "openlib/strategy/__init__.py"),
      [
        "from openlib.executor.play_iterator import PlayIterator",
        "class StrategyBase:",
        "    def run(self, iterator, host: str) -> str:",
        "        return iterator.get_host_state(host)",
        "    @classmethod",
        "    def build(cls, play: str) -> PlayIterator:",
        "        it = PlayIterator(play)",
        "        return it",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "openlib/strategy/a.py"),
      "from openlib.executor.play_iterator import PlayIterator, FailedStates\ndef f() -> type:\n    return PlayIterator\n",
    );
    fs.writeFileSync(
      path.join(tmp, "openlib/strategy/b.py"),
      "from openlib.executor.play_iterator import PlayIterator\ndef g() -> type:\n    return PlayIterator\n",
    );
    fs.writeFileSync(
      path.join(tmp, "tests/test_iter.py"),
      "from openlib.executor.play_iterator import PlayIterator\ndef test_ok() -> None:\n    assert PlayIterator('p').get_host_state('h') == 'h'\n",
    );

    // #30: Scaffold stays pure Python, excludes vendor/, keeps scan_roots=["openlib"] and test_roots=["tests"]
    const initRes = initProject(tmp);
    assert.deepEqual(initRes.languages, ["python"]);
    assert.deepEqual(initRes.scanRoots, ["openlib"]);
    assert.deepEqual(initRes.testRoots, ["tests"]);
    const contract = loadContract(tmp);
    const graph = buildRepoGraph(tmp, contract, { useCache: true });
    assert.ok(!Object.keys(graph.files).some((f) => f.startsWith("vendor/")), `vendor/ must be excluded: ${Object.keys(graph.files)}`);

    // #29: Per-file Python AST cache created & survives single-file edit with exact results
    assert.ok(fs.existsSync(path.join(tmp, ".tectum/.cache/py_ast_v2")), "expected sharded per-file Python AST cache");
    assert.deepEqual(graph.files["tests/test_iter.py"]?.functions[0]?.tokenShingles, [], "test files must skip shingles");

    // #31: Untyped OOP `iterator.get_host_state(host)` and `super().reset_state()` tracked in callEdges
    assert.ok(
      graph.callEdges.some((e) => e.fromFile === "openlib/strategy/__init__.py" && e.toFile === "openlib/executor/play_iterator.py" && e.toFn === "PlayIterator.get_host_state"),
      `OOP iterator.get_host_state call must be tracked:\n${JSON.stringify(graph.callEdges)}`,
    );
    assert.ok(
      graph.callEdges.some((e) => e.fromFile === "openlib/executor/play_iterator.py" && e.toFn === "BaseIter.reset_state"),
      `super().reset_state() call must be tracked:\n${JSON.stringify(graph.callEdges)}`,
    );

    // #32 & #33: `flow <file>` lists Definitions & Subtypes, omits intra-file self-calls from Incoming Callers, and ranks Symbol Importers by fan-in
    const flowFile = renderFlow(graph, "openlib/executor/play_iterator.py");
    assert.ok(flowFile.includes("## Definitions") && flowFile.includes("class PlayIterator"), `flow <file> must render Definitions:\n${flowFile}`);
    assert.ok(flowFile.includes("## Subtypes / Implementations") && flowFile.includes("LinearIterator -> PlayIterator"), `flow <file> must render Subtypes:\n${flowFile}`);
    assert.ok(flowFile.includes("openlib/strategy/__init__.py:4 StrategyBase.run -> openlib/executor/play_iterator.py:PlayIterator.get_host_state"), flowFile);
    const idxPlayImp = flowFile.indexOf("play_iterator.py::PlayIterator <-");
    const idxFailImp = flowFile.indexOf("play_iterator.py::FailedStates <-");
    assert.ok(idxPlayImp > 0 && idxFailImp > 0 && idxPlayImp < idxFailImp, `PlayIterator (4 importers) must rank ahead of FailedStates (1 importer):\n${flowFile}`);

    // #34: Python `__init__` constructor signature appears in `tectum area`
    const areaIter = renderArea(graph, "PlayIterator");
    assert.ok(areaIter.includes("PlayIterator.__init__(play: str) -> None"), `area must surface Python __init__ signature:\n${areaIter}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Round 5 fixes (#35-#41): lazy Python import cycles, 2-field dataclass dedup, empty __init__ rank, prod importer sort, _vendor/docs/yarn excludes, and stacked doors", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-r5-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg/worksearch"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "pkg/_vendor/click"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs/src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "pkg/server/js/yarn/releases"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pyproject.toml"), "[project]\nname = 'pkg'\n");
    // #35/#39: Root setup.py, docs/src, _vendor/, and yarn/releases/ must not pollute scaffold or fail parse_error
    fs.writeFileSync(path.join(tmp, "setup.py"), "from setuptools import setup\nsetup()\n");
    fs.writeFileSync(path.join(tmp, "docs/src/site.ts"), "export const docsPage = 1;\n");
    fs.writeFileSync(path.join(tmp, "pkg/_vendor/click/__init__.py"), "def vendored() -> int:\n    return 1\n");
    fs.writeFileSync(path.join(tmp, "pkg/server/js/yarn/releases/yarn-4.9.1.cjs"), "function {{{ broken\n");
    fs.writeFileSync(path.join(tmp, "pkg/__init__.py"), "");
    // #36: Empty package marker __init__.py must NOT outrank real worksearch/search.py in `area worksearch`
    fs.writeFileSync(path.join(tmp, "pkg/worksearch/__init__.py"), "\n");
    fs.writeFileSync(
      path.join(tmp, "pkg/worksearch/search.py"),
      [
        "def run_solr_query(q: str) -> str:",
        "    return q",
        "def helper_only_tested(x: str) -> str:",
        "    return x",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/consumer.py"),
      "from pkg.worksearch.search import run_solr_query\ndef go() -> str:\n    return run_solr_query('hi')\n",
    );
    fs.writeFileSync(
      path.join(tmp, "tests/test_search.py"),
      "from pkg.worksearch.search import helper_only_tested\ndef test_h() -> None:\n    assert helper_only_tested('a') == 'a'\n",
    );
    // #38: Function-local lazy import breaks runtime module cycle (must NOT emit `cycle` violation)
    fs.writeFileSync(
      path.join(tmp, "pkg/json_schema.py"),
      "from pkg.core_types import CoreItem\ndef encode_default() -> int:\n    from pkg.type_adapter import adapt\n    return adapt(CoreItem())\n",
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/type_adapter.py"),
      "from pkg.json_schema import encode_default\ndef adapt(x: object) -> int:\n    return 1 if x else encode_default()\n",
    );
    fs.writeFileSync(path.join(tmp, "pkg/core_types.py"), "class CoreItem:\n    pass\n");
    // #40: Two 2-field sibling protocol dataclasses with dunder/private methods must NOT trigger `type_duplicate`
    fs.writeFileSync(
      path.join(tmp, "pkg/validators.py"),
      [
        "from dataclasses import dataclass",
        "@dataclass(frozen=True)",
        "class WrapValidator:",
        "    func: object",
        "    json_schema_input_type: object",
        "    def __get_pydantic_core_schema__(self) -> None: pass",
        "    @classmethod",
        "    def _from_decorator(cls) -> None: pass",
        "@dataclass(frozen=True)",
        "class BeforeValidator:",
        "    func: object",
        "    json_schema_input_type: object",
        "    def __get_pydantic_core_schema__(self) -> None: pass",
        "    @classmethod",
        "    def _from_decorator(cls) -> None: pass",
      ].join("\n"),
    );
    // #41: Stacked FastAPI route decorators must merge into 1 unique door instead of duplicate IDs
    fs.writeFileSync(
      path.join(tmp, "pkg/routes.py"),
      [
        "@app.get('/health')",
        "@app.get('/v1/health')",
        "def health() -> dict[str, str]:",
        "    return {'ok': '1'}",
      ].join("\n"),
    );

    const initRes = initProject(tmp);
    assert.deepEqual(initRes.languages, ["python"]);
    assert.deepEqual(initRes.scanRoots, ["pkg"]);
    assert.deepEqual(initRes.testRoots, ["tests"]);
    const contract = loadContract(tmp);
    const graph = buildRepoGraph(tmp, contract, { useCache: false });
    const gate = evaluateContract(tmp, contract, { useCache: false, useBaseline: false });
    assert.ok(!gate.violations.some((v) => v.rule === "cycle"), `lazy local import must not emit cycle: ${JSON.stringify(gate.violations)}`);
    assert.ok(!gate.violations.some((v) => v.rule === "type_duplicate"), `2-field protocol dataclasses must not emit type_duplicate: ${JSON.stringify(gate.violations)}`);
    assert.ok(!gate.violations.some((v) => v.rule === "parse_error"), `yarn release must be excluded: ${JSON.stringify(gate.violations)}`);
    assert.ok(!Object.keys(graph.files).some((f) => f.includes("_vendor/") || f.startsWith("docs/")), JSON.stringify(Object.keys(graph.files)));

    // #36 & #37: Empty __init__.py does NOT hijack rank #1; prod-imported symbol outranks test-only symbol
    const areaWs = renderArea(graph, "worksearch");
    const idxSearch = areaWs.indexOf("## pkg/worksearch/search.py");
    const idxEmptyInit = areaWs.indexOf("## pkg/worksearch/__init__.py");
    assert.ok(idxSearch > 0 && (idxEmptyInit === -1 || idxSearch < idxEmptyInit), `search.py must outrank empty __init__.py:\n${areaWs}`);
    const idxProdSym = areaWs.indexOf("search.py::run_solr_query <-");
    const idxTestSym = areaWs.indexOf("search.py::helper_only_tested <-");
    assert.ok(idxProdSym > 0 && idxTestSym > 0 && idxProdSym < idxTestSym, `prod-imported symbol must outrank test-only symbol:\n${areaWs}`);

    // #41: Stacked route decorators produce 1 deduplicated door with both routes
    const healthDoors = graph.doors.filter((d) => d.file === "pkg/routes.py" && d.symbol === "health");
    assert.equal(healthDoors.length, 1, JSON.stringify(healthDoors));
    assert.ok(healthDoors[0]?.routeOrCommand?.includes("GET /health") && healthDoors[0]?.routeOrCommand?.includes("GET /v1/health"), JSON.stringify(healthDoors));

    // #42: violationFingerprint stays stable when %, (NL), or (shared: ...) shifts on a baselined legacy pair
    assert.equal(
      violationFingerprint("type_duplicate", "a.py:10 ASTDecl vs b.py:20 ASTNested (80% similar, shared: a, b, c)"),
      violationFingerprint("type_duplicate", "a.py:14 ASTDecl vs b.py:25 ASTNested (76% similar, shared: a, b, d)"),
    );
    assert.equal(
      violationFingerprint("function_clone", "a.py:10 f1 (40L) vs b.py:20 f2 (42L) (72% Jaccard)"),
      violationFingerprint("function_clone", "a.py:15 f1 (44L) vs b.py:20 f2 (42L) (68% Jaccard)"),
    );

    // #43: Transitive shared base (ASTNested -> ASTBase -> ASTBaseBase vs ASTDecl -> ASTBaseBase) & dunder/private methods do not emit type_duplicate
    fs.mkdirSync(path.join(tmp, "pkg/domains/c"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "pkg/domains/cpp"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "pkg/domains/c/_ast.py"),
      [
        "class ASTBaseBase: pass",
        "class ASTBase(ASTBaseBase): pass",
        "class ASTDecl(ASTBaseBase):",
        "    def __eq__(self, o): return False",
        "    def __hash__(self): return 0",
        "    def _stringify(self): return ''",
        "    def get_id(self): return '1'",
        "    def describe(self): return 'd'",
        "class ASTNested(ASTBase):",
        "    def __eq__(self, o): return False",
        "    def __hash__(self): return 0",
        "    def _stringify(self): return ''",
        "    def get_id(self): return '2'",
        "    def describe(self): return 'n'",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(tmp, "pkg/domains/cpp/_ast.py"), "class CppAst:\n    def describe(self): return 'cpp'\n");
    const gate2 = evaluateContract(tmp, contract, { useCache: false, useBaseline: false });
    assert.ok(!gate2.violations.some((v) => v.rule === "type_duplicate"), `transitive base + dunder methods must not emit type_duplicate: ${JSON.stringify(gate2.violations)}`);

    // #44: Single-char token "C" in `area "C domain ast"` ranks `domains/c/_ast.py` ahead of `domains/cpp/_ast.py`
    const graph2 = buildRepoGraph(tmp, contract, { useCache: false });
    const areaC = renderArea(graph2, "C domain ast");
    const idxC = areaC.indexOf("## pkg/domains/c/_ast.py");
    const idxCpp = areaC.indexOf("## pkg/domains/cpp/_ast.py");
    assert.ok(idxC > 0 && (idxCpp === -1 || idxC < idxCpp), `domains/c/_ast.py must outrank domains/cpp/_ast.py:\n${areaC}`);

    // #45: Scaffold default check_command uses cached `tectum check` (not `--no-cache`)
    const hooksCfg = contract.hooks as { check_command?: string } | undefined;
    assert.equal(hooksCfg?.check_command, "tectum check");

    // #53: Co-located `pkg/worksearch/tests/test_ws.py` classifies into `L_Tests` (not `L2_App`)
    fs.mkdirSync(path.join(tmp, "pkg/worksearch/tests"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pkg/worksearch/tests/test_ws.py"), "def test_colocated() -> None:\n    assert True\n");
    const graphColoc = buildRepoGraph(tmp, contract, { useCache: false });
    assert.equal(graphColoc.files["pkg/worksearch/tests/test_ws.py"]?.layer, "L_Tests");

    // #54: Function-targeted `area` prints queried function BEFORE unrelated classes AND deduplicates full cards across multi-topic calls
    fs.writeFileSync(
      path.join(tmp, "pkg/worksearch/many_cls.py"),
      [
        "class UnrelatedA: pass",
        "class UnrelatedB: pass",
        "class UnrelatedC: pass",
        "class UnrelatedD: pass",
        "def find_exact_facet(q: str) -> str: return q",
        "def find_other_facet(q: str) -> str: return q",
      ].join("\n"),
    );
    const graphFn = buildRepoGraph(tmp, contract, { useCache: false });
    const seenFull = new Set<string>();
    const card1 = renderArea(graphFn, "find_exact_facet", { seenFullFiles: seenFull });
    const card2 = renderArea(graphFn, "find_other_facet", { seenFullFiles: seenFull });
    assert.ok(card1.indexOf("find_exact_facet") > 0 && card1.indexOf("find_exact_facet") < card1.indexOf("UnrelatedA"), `queried function must render before unrelated classes:\n${card1}`);
    assert.ok(!card1.includes("UnrelatedC"), `unrelated classes should be capped to 2 on function query:\n${card1}`);
    assert.ok(card2.includes("(uses=") && !card2.includes("  uses: "), `second topic matching same file must render compact rather than duplicate FULL card:\n${card2}`);

    // #56: Stdlib submodule calls (`os.path.basename`) must NOT resolve to unrelated repo class methods
    fs.writeFileSync(path.join(tmp, "pkg/datastore.py"), "class DataStore:\n    def basename(self, p: str) -> str:\n        return p\n");
    fs.writeFileSync(path.join(tmp, "pkg/stubgen.py"), "import os\ndef gen(p: str) -> str:\n    return os.path.basename(p)\n");
    const graph56 = buildRepoGraph(tmp, contract, { useCache: false });
    assert.ok(
      !graph56.callEdges.some((e) => e.fromFile === "pkg/stubgen.py" && e.toFile === "pkg/datastore.py"),
      `os.path.basename must not link to DataStore.basename: ${JSON.stringify(graph56.callEdges)}`,
    );

    // #57: PEP-562 lazy barrel (`__init__.py` with `__getattr__` + `__all__`) must NOT outrank defining module in `area`
    fs.mkdirSync(path.join(tmp, "pkg/pyd"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pkg/pyd/fields.py"), "class FieldInfo:\n    pass\n");
    fs.writeFileSync(
      path.join(tmp, "pkg/pyd/__init__.py"),
      "from .fields import FieldInfo\n__all__ = ['FieldInfo']\ndef __getattr__(name: str) -> object:\n    return globals()[name]\n",
    );
    fs.writeFileSync(path.join(tmp, "pkg/u1.py"), "from pkg.pyd import FieldInfo\nA = FieldInfo\n");
    fs.writeFileSync(path.join(tmp, "pkg/u2.py"), "from pkg.pyd import FieldInfo\nB = FieldInfo\n");
    const graph57 = buildRepoGraph(tmp, contract, { useCache: false });
    const areaFi = renderArea(graph57, "FieldInfo");
    const idxDef = areaFi.indexOf("## pkg/pyd/fields.py");
    const idxBarrel = areaFi.indexOf("## pkg/pyd/__init__.py");
    assert.ok(idxDef > 0 && (idxBarrel === -1 || idxDef < idxBarrel), `defining fields.py must outrank PEP-562 barrel __init__.py:\n${areaFi}`);

    // #58: Door flow trace deduplicates repeated calls to the same target function
    fs.writeFileSync(
      path.join(tmp, "pkg/helper_dup.py"),
      "def bump(x: int) -> int:\n    return x + 1\ndef finish(x: int) -> int:\n    return x\n",
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/routes_dup.py"),
      [
        "from pkg.helper_dup import bump, finish",
        "@app.post('/calc')",
        "def calc(n: int) -> int:",
        "    n = bump(n)",
        "    n = bump(n)",
        "    n = bump(n)",
        "    n = bump(n)",
        "    n = bump(n)",
        "    return finish(n)",
      ].join("\n"),
    );
    // #59: 10-LOC symmetric wrappers (`< 12` floor) respect `min_clone_loc=15`, while >=12-LOC identical clones still fire
    fs.writeFileSync(
      path.join(tmp, "pkg/axes.py"),
      [
        "def set_xlabels(ax, label: str, clear: bool = False):",
        "    if clear:",
        "        ax.xaxis.clear()",
        "    for item in ax.xaxis.items:",
        "        item.set_text(label)",
        "        item.set_visible(True)",
        "        item.refresh()",
        "    ax.redraw()",
        "    return ax",
        "def set_ylabels(ax, label: str, clear: bool = False):",
        "    if clear:",
        "        ax.yaxis.clear()",
        "    for item in ax.yaxis.items:",
        "        item.set_text(label)",
        "        item.set_visible(True)",
        "        item.refresh()",
        "    ax.redraw()",
        "    return ax",
      ].join("\n"),
    );
    const graph58 = buildRepoGraph(tmp, contract, { useCache: false });
    const flowCalc = renderFlow(graph58, "calc");
    assert.ok(flowCalc.includes("pkg/helper_dup.py:finish"), `deduped door trace must reach finish() after repeated bump() calls:\n${flowCalc}`);
    const bumpMatches = flowCalc.match(/pkg\/helper_dup\.py:bump/g) ?? [];
    assert.equal(bumpMatches.length, 1, `door trace must deduplicate repeated calls to bump():\n${flowCalc}`);
    const gate59 = evaluateContract(tmp, contract, { useCache: false, useBaseline: false });
    assert.ok(!gate59.violations.some((v) => v.rule === "function_clone" && v.detail.includes("set_xlabels")), `9L symmetric wrappers must respect min_clone_loc=15: ${JSON.stringify(gate59.violations)}`);

    // #60: Filtered type query omits unrelated classes/methods so #1 defining file stays compact & full under 3-topic budget
    fs.writeFileSync(
      path.join(tmp, "pkg/domains/cpp/_ast.py"),
      [
        "class ASTBase:",
        "    def describe(self) -> str: return 'base'",
        "class ASTIdentifier(ASTBase):",
        "    def get_id(self) -> str: return 'id'",
        "class ASTNestedName(ASTBase):",
        "    def nested(self) -> str: return 'n'",
        "class ASTDeclaration(ASTBase):",
        "    def get_newest_id(self) -> str: return 'decl'",
      ].join("\n"),
    );
    const graph60 = buildRepoGraph(tmp, contract, { useCache: false });
    const areaDecl = renderArea(graph60, "ASTDeclaration", { cardsBudget: 1266 });
    assert.ok(areaDecl.includes("class ASTDeclaration") && areaDecl.includes("ASTDeclaration.get_newest_id"), areaDecl);
    assert.ok(!areaDecl.includes("class ASTIdentifier") && !areaDecl.includes("ASTIdentifier.get_id"), `unrelated classes/methods must be pruned on exact type hit:\n${areaDecl}`);

    // #61: getHooksConfig fallback default matches scaffold `tectum check`
    assert.equal(getHooksConfig({}).checkCommand, "tectum check");

    // #63: Dotted Class.member (`CertificateErrorWrapper.html`, `PlayIterator._host_states`) never trips `isFileQuery` AND surfaces enclosing class callers/importers
    fs.writeFileSync(
      path.join(tmp, "pkg/cert.py"),
      "class CertificateErrorWrapper:\n    def html(self) -> str:\n        return '<err/>'\n",
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/iter_mod.py"),
      "class PlayIterator:\n    def __init__(self) -> None:\n        self._host_states = {}\n    def get_host_state(self, h: str) -> str:\n        return h\n",
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/strat.py"),
      "from pkg.iter_mod import PlayIterator\ndef run(it: PlayIterator, h: str) -> str:\n    return it.get_host_state(h)\n",
    );
    // #64: Leaf module test callers are capped to <= 2 per test file so `## Definitions` stays visible
    fs.writeFileSync(path.join(tmp, "pkg/leaf_mod.py"), "def main() -> int:\n    return 1\n");
    fs.writeFileSync(
      path.join(tmp, "tests/test_leaf_mod.py"),
      [
        "from pkg.leaf_mod import main",
        "def test_a(): return main()",
        "def test_b(): return main()",
        "def test_c(): return main()",
        "def test_d(): return main()",
        "def test_e(): return main()",
      ].join("\n"),
    );
    const graph63 = buildRepoGraph(tmp, contract, { useCache: false });
    const flowCertHtml = renderFlow(graph63, "CertificateErrorWrapper.html");
    assert.ok(flowCertHtml.includes("fn CertificateErrorWrapper.html"), `Class.html must not be misread as a file query:\n${flowCertHtml}`);
    const flowHostStates = renderFlow(graph63, "PlayIterator._host_states");
    assert.ok(flowHostStates.includes("field PlayIterator._host_states"), flowHostStates);
    assert.ok(flowHostStates.includes("Enclosing Class Callers ('PlayIterator'") && flowHostStates.includes("pkg/strat.py"), `Class.field flow must fall back to enclosing class callers:\n${flowHostStates}`);
    assert.ok(flowHostStates.includes("iter_mod.py::PlayIterator <- pkg/strat.py"), `Class.field flow must fall back to enclosing class importers:\n${flowHostStates}`);
    const flowLeaf = renderFlow(graph63, "pkg/leaf_mod.py");
    assert.ok(flowLeaf.includes("+3 more test callers in tests/test_leaf_mod.py"), `test callers per file must be capped at 2:\n${flowLeaf}`);
    assert.ok(flowLeaf.includes("## Definitions"), flowLeaf);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Python resource lifecycle: cleanup() + self-container ownership has 0 FP while leaks still fail", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py-cleanup-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pkg/__init__.py"), "");
    fs.writeFileSync(
      path.join(tmp, "pkg/stores.py"),
      [
        "import mmap",
        "",
        "class ManagedStore:",
        "    def __init__(self, path_a: str, path_b: str) -> None:",
        "        self._mmaps = {}",
        "        self._extra = []",
        '        fh = open(path_a, "w+b")',
        "        mm = mmap.mmap(fh.fileno(), 4096)",
        '        self._mmaps["a"] = (fh, mm)',
        '        fh2 = open(path_b, "rb")',
        "        self._extra.append(fh2)",
        "    def cleanup(self) -> None:",
        "        for fh, mm in self._mmaps.values():",
        "            mm.close(); fh.close()",
        "        for fh in self._extra:",
        "            fh.close()",
        "",
        "class LeakyStore:",
        "    def __init__(self, path_a: str) -> None:",
        "        self._mmaps = {}",
        '        fh = open(path_a, "w+b")',
        "        mm = mmap.mmap(fh.fileno(), 4096)",
        '        self._mmaps["a"] = (fh, mm)',
        "",
        "class PartialLeakyStore:",
        "    def __init__(self, path_a: str) -> None:",
        "        self._handles = []",
        '        stray = open(path_a, "rb")',
        "        _ = stray.read(4)",
        "    def cleanup(self) -> None:",
        "        for fh in self._handles:",
        "            fh.close()",
      ].join("\n"),
    );
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [{ id: "L0", rank: 0, globs: ["pkg/**"], allow: ["L0"] }],
      hygiene: { forbid_missing_context_manager: true },
    };
    const { violations } = runPyGate(tmp, ["pkg/__init__.py", "pkg/stores.py"], contract);
    const ctxVs = violations.filter((v) => v.rule === "missing_context_manager");
    const unclosedVs = violations.filter((v) => v.rule === "unclosed_resource");
    assert.equal(ctxVs.length, 1, JSON.stringify(ctxVs));
    assert.ok(ctxVs[0]!.detail.includes("LeakyStore"), ctxVs[0]!.detail);
    assert.ok(!unclosedVs.some((v) => v.detail.includes("ManagedStore")), `ManagedStore must have 0 unclosed_resource FP: ${JSON.stringify(unclosedVs)}`);
    assert.ok(unclosedVs.some((v) => v.detail.includes("LeakyStore.__init__")), JSON.stringify(unclosedVs));
    assert.ok(unclosedVs.some((v) => v.detail.includes("PartialLeakyStore.__init__")), JSON.stringify(unclosedVs));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Python duplicate_constant: conditional optional-import feature flags (HAS_*) have 0 FP while single-value and real duplicates still fail", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py-has-flags-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pkg/__init__.py"), "");
    fs.writeFileSync(
      path.join(tmp, "pkg/mod_a.py"),
      [
        "import sys",
        "try:",
        "    import mlx.core as mx",
        "    HAS_MLX = True",
        "except ImportError:",
        "    mx = None",
        "    HAS_MLX = False",
        "HAS_GPU = False",
        "try:",
        "    import torch",
        "    HAS_GPU = True",
        "except ImportError:",
        "    pass",
        "if sys.platform == 'darwin':",
        "    PLATFORM_PAGE = 16384",
        "else:",
        "    PLATFORM_PAGE = 4096",
        "if True:",
        "    EVADE_CONST = 99",
        "REAL_DUP = 42",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/mod_b.py"),
      [
        "import sys",
        "try:",
        "    import mlx.core as mx",
        "    HAS_MLX = True",
        "except ImportError:",
        "    mx = None",
        "    HAS_MLX = False",
        "HAS_GPU = False",
        "try:",
        "    import torch",
        "    HAS_GPU = True",
        "except ImportError:",
        "    pass",
        "if sys.platform == 'darwin':",
        "    PLATFORM_PAGE = 16384",
        "else:",
        "    PLATFORM_PAGE = 4096",
        "if True:",
        "    EVADE_CONST = 99",
        "REAL_DUP = 42",
      ].join("\n"),
    );
    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [{ id: "L0", rank: 0, globs: ["pkg/**"], allow: ["L0"] }],
      dedup: { forbid_duplicate_constants: true },
    };
    const { violations } = runPyGate(tmp, ["pkg/__init__.py", "pkg/mod_a.py", "pkg/mod_b.py"], contract);
    const dups = violations.filter((v) => v.rule === "duplicate_constant");
    assert.ok(!dups.some((v) => v.detail.includes("HAS_MLX")), `HAS_MLX optional-import guard must not fire duplicate_constant: ${JSON.stringify(dups)}`);
    assert.ok(!dups.some((v) => v.detail.includes("HAS_GPU")), `HAS_GPU pre-initialized try/except guard must not fire duplicate_constant: ${JSON.stringify(dups)}`);
    assert.ok(!dups.some((v) => v.detail.includes("PLATFORM_PAGE")), `multi-branch PLATFORM_PAGE must not fire duplicate_constant: ${JSON.stringify(dups)}`);
    assert.ok(dups.some((v) => v.detail.includes("EVADE_CONST")), `single-value conditional evasion must still fail closed: ${JSON.stringify(dups)}`);
    assert.ok(dups.some((v) => v.detail.includes("REAL_DUP")), `unconditional duplicate constant must still fail closed: ${JSON.stringify(dups)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Python Wave 7 precision: open() mode & POSIX os.pread/os.fsync effects, generic Base[T] subtypes, PEP 695 [T] sigs, cache parity, and <3.10 diagnostics", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py-wave7-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pkg/__init__.py"), "");
    fs.writeFileSync(
      path.join(tmp, "pkg/io_ops.py"),
      [
        "import os",
        "from pathlib import Path",
        "from typing import Generic, TypeVar",
        "T = TypeVar('T')",
        "class BaseStore(Generic[T]):",
        "    pass",
        "class IntStore(BaseStore[int]):",
        "    pass",
        "def write_manifest(path: str) -> None:",
        "    with open(path, 'w', encoding='utf-8') as fh:",
        "        fh.write('{}')",
        "    os.fsync(1)",
        "def write_path_obj(p: Path) -> None:",
        "    with p.open('wb') as fh:",
        "        fh.write(b'ok')",
        "def read_write_file(path: str) -> None:",
        "    with open(path, 'r+') as fh:",
        "        _ = fh.read()",
        "def pread_nvme(fd: int) -> bytes:",
        "    return os.pread(fd, 4096, 0)",
        "def open_wronly(path: str) -> int:",
        "    fd = os.open(path, os.O_WRONLY | os.O_CREAT)",
        "    os.pwrite(fd, b'x', 0)",
        "    os.close(fd)",
        "    return fd",
        "def identity[U](x: U) -> U:",
        "    return x",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/app.py"),
      "def pick(x: int) -> int:\n    match x:\n        case 1:\n            return 10\n        case _:\n            return 0\n",
    );

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      layers: [
        { id: "L0_IO", rank: 0, globs: ["pkg/io_ops.py"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["pkg/**"], allow: ["L0_IO"] },
      ],
      effects: [{ name: "no-eval-in-io", pattern: "\\beval\\s*\\(", forbidden_layers: ["L0_IO"] }],
    };

    // 1. Cold vs warm cache bit-for-bit parity with layer-scoped effects.pattern
    const gNo = buildRepoGraph(tmp, contract, { useCache: false, keepStripped: true });
    const gCold = buildRepoGraph(tmp, contract, { useCache: true, keepStripped: true });
    const gWarm = buildRepoGraph(tmp, contract, { useCache: true, keepStripped: true });
    fs.rmSync(path.join(tmp, ".tectum/.cache/graph_ir.json.gz"), { force: true });
    fs.rmSync(path.join(tmp, ".tectum/.cache/graph_ir.json"), { force: true });
    const gWarmShards = buildRepoGraph(tmp, contract, { useCache: true, keepStripped: true });
    assert.equal(JSON.stringify(gNo), JSON.stringify(gCold), "noCache !== cold");
    assert.equal(JSON.stringify(gNo), JSON.stringify(gWarm), "noCache !== warmGraph");
    assert.equal(JSON.stringify(gNo), JSON.stringify(gWarmShards), "noCache !== warmShards");

    // 2. Effect precision: write-mode open -> fs_write only; r+ -> both; os.pread -> fs_read; os.open(O_WRONLY) -> fs_write
    const effOf = (nm: string) => gNo.files["pkg/io_ops.py"]!.functions.find((f) => f.name === nm)?.effects ?? [];
    assert.deepEqual(effOf("write_manifest"), ["fs_write"]);
    assert.deepEqual(effOf("write_path_obj"), ["fs_write"]);
    assert.deepEqual(effOf("read_write_file"), ["fs_read", "fs_write"]);
    assert.deepEqual(effOf("pread_nvme"), ["fs_read"]);
    assert.deepEqual(effOf("open_wronly"), ["fs_write"]);

    // 3. Generic Python Base[int] subtypes & PEP 695 generic function name in catalog/area
    const baseFlow = renderFlow(gNo, "BaseStore");
    assert.ok(baseFlow.includes("## Subtypes / Implementations (1)") && baseFlow.includes("IntStore -> BaseStore"), baseFlow);
    const catalog = renderCatalogSummary(gNo);
    assert.ok(catalog.includes("fn identity[U](x: U) -> U"), catalog);
    const areaOut = renderArea(gNo, "identity");
    assert.ok(areaOut.includes("identity[U](x: U) -> U"), areaOut);

    // 4. Python < 3.10 diagnostic + cache invalidation when switching to Python 3.10+ (when /usr/bin/python3 is < 3.10)
    const sysPy = "/usr/bin/python3";
    const probe = fs.existsSync(sysPy)
      ? spawnSync(sysPy, ["-c", "import sys;print(f'{sys.version_info[0]}.{sys.version_info[1]}')"], { encoding: "utf-8" })
      : null;
    const vm = probe && probe.status === 0 ? /^(\d+)\.(\d+)/.exec((probe.stdout ?? "").trim()) : null;
    if (vm && (Number(vm[1]) < 3 || (Number(vm[1]) === 3 && Number(vm[2]) < 10))) {
      const prevEnv = process.env.TECTUM_PYTHON;
      try {
        fs.rmSync(path.join(tmp, ".tectum/.cache"), { recursive: true, force: true });
        process.env.TECTUM_PYTHON = sysPy;
        const gOld = buildRepoGraph(tmp, contract, { useCache: true });
        const err = gOld.files["pkg/app.py"]?.parseError ?? "";
        assert.ok(err.includes("SyntaxError:") && err.includes("set TECTUM_PYTHON to Python 3.10+"), `expected <3.10 hint, got: ${err}`);
        if (prevEnv === undefined) delete process.env.TECTUM_PYTHON;
        else process.env.TECTUM_PYTHON = prevEnv;
        // Switching back to 3.10+ MUST invalidate both py_ast_v2 and graph_ir.json caches and parse cleanly!
        const gNew = buildRepoGraph(tmp, contract, { useCache: true });
        assert.equal(gNew.files["pkg/app.py"]?.parseError, null, String(gNew.files["pkg/app.py"]?.parseError));
      } finally {
        if (prevEnv === undefined) delete process.env.TECTUM_PYTHON;
        else process.env.TECTUM_PYTHON = prevEnv;
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
