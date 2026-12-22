import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { GraphIR, JsonObject, Violation } from "../src/core/ir.ts";
import {
  checkDataBoundaries,
  checkDedupRules,
  checkHygieneAndFunctionCaps,
  checkStructuralHygiene,
} from "../src/engine/quality-checks.ts";
import { createPythonExtractor } from "../src/extractors/languages/python/index.ts";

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
