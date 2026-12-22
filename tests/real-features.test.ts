import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runCli } from "../src/cli.ts";
import { loadContract, scanExtraCoupledFiles } from "../src/core/contract.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { renderArea, renderCatalogSummary, renderCompact, renderFlow } from "../src/engine/views.ts";
import { createPythonExtractor } from "../src/extractors/languages/python/index.ts";
import { createTypeScriptExtractor } from "../src/extractors/languages/typescript/index.ts";
import { evaluatePreToolUse } from "../src/guards/agent-guard.ts";
import { initProject } from "../src/templates/scaffold.ts";

test("real-world regression: COUPLED inside string literal is ignored while real comments are extracted", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-coupled-"));
  try {
    fs.writeFileSync(
      path.join(tmp, "README.swift"),
      [
        'let sample = "// COUPLED: fake.in.string should NOT match";',
        "// COUPLED: real.wire must match",
      ].join("\n"),
    );
    const hits = scanExtraCoupledFiles(tmp, { coupled_extra_globs: ["**/*.swift"] });
    assert.equal(hits.length, 1, JSON.stringify(hits));
    assert.equal(hits[0]!.id, "real.wire");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("real-world regression: TypeScript 0-FP controls (void reportError, Zod .catch) and $ API boundary", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-ts-reg-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/core"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/api"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/core/types.ts"), "export interface $InternalRow { readonly id: string; }\n");
    fs.writeFileSync(
      path.join(tmp, "src/api/handler.ts"),
      [
        'import type { $InternalRow } from "../core/types";',
        "declare const z: { object: (x: unknown) => { catch: (v: unknown) => unknown }; string: () => { catch: (v: string) => unknown } };",
        "declare function reportError(err: unknown): Promise<void>;",
        "export const UserSchema = z.object({ name: z.string().catch('') });",
        "export function safeCatch(): void {",
        "  try { throw new Error('boom'); } catch (e) { void reportError(e); }",
        "}",
        "export function leaked(): $InternalRow { return { id: '1' }; }",
      ].join("\n"),
    );
    const contract = {
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [
        { id: "L0_Core", globs: ["src/core/**"], allow: [] },
        { id: "L1_Api", globs: ["src/api/**"], allow: ["L0_Core"] },
      ],
      public_api_boundary: { module_root: "src/api", allowed_public_globs: ["src/api/**"], forbidden_public_types: ["$InternalRow"] },
      hygiene: { forbid_silent_except: true },
    };
    const res = evaluateContract(tmp, contract, { useCache: false });
    assert.ok(!res.violations.some((v) => v.rule === "silent_except"), JSON.stringify(res.violations));
    assert.ok(res.violations.some((v) => v.rule === "public_api_leak" && v.detail.includes("$InternalRow")), JSON.stringify(res.violations));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("real-world regression: Python star-barrel respects __all__, catches re-exported leaks, Pydantic frozen & broken_call", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py-reg-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg/internal"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "pkg/api"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "pkg/internal/models.py"),
      [
        "from pydantic import BaseModel",
        "class SecretConn: pass",
        "class SafeUser(BaseModel):",
        "    model_config = {'frozen': True}",
        "    name: str",
        "def compute(x: int) -> tuple[int, int]:",
        "    return x, x + 1",
        "def leaked_fn(conn: SecretConn) -> None:",
        "    pass",
        "__all__ = ['SafeUser', 'compute']",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/api/barrel.py"),
      [
        "from pkg.internal.models import *",
        "from pkg.internal.models import compute",
        "def bad_caller() -> None:",
        "    a, b, c = compute(x=1, bogus=2)",
      ].join("\n"),
    );
    const contract = {
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Internal", globs: ["pkg/internal/**"], allow: [] },
        { id: "L1_Api", globs: ["pkg/api/**"], allow: ["L0_Internal"] },
      ],
      public_api_boundary: { module_root: "pkg/api", allowed_public_globs: ["pkg/api/**"], forbidden_public_types: ["SecretConn"] },
      data_boundaries: { model_layers: ["L0_Internal"], require_frozen_models: true },
      hygiene: { forbid_broken_calls: true },
    };
    const res = evaluateContract(tmp, contract, { useCache: false });
    // SafeUser is frozen -> no mutable_model; leaked_fn is excluded by __all__ -> no public_api_leak!
    assert.ok(!res.violations.some((v) => v.rule === "mutable_model"), JSON.stringify(res.violations));
    assert.ok(!res.violations.some((v) => v.rule === "public_api_leak"), JSON.stringify(res.violations));
    // bad_caller passes bogus=2 AND unpacks 3 values from 2-tuple -> broken_call caught!
    assert.ok(res.violations.some((v) => v.rule === "broken_call" && v.detail.includes("bogus")), JSON.stringify(res.violations));
    assert.ok(res.violations.some((v) => v.rule === "broken_call" && v.detail.includes("unpack")), JSON.stringify(res.violations));

    // Now add leaked_fn to __all__ -> star-barrel MUST detect public_api_leak!
    fs.writeFileSync(
      path.join(tmp, "pkg/internal/models.py"),
      fs.readFileSync(path.join(tmp, "pkg/internal/models.py"), "utf-8").replace(
        "__all__ = ['SafeUser', 'compute']",
        "__all__ = ['SafeUser', 'compute', 'leaked_fn']",
      ),
    );
    const resLeak = evaluateContract(tmp, contract, { useCache: false });
    assert.ok(resLeak.violations.some((v) => v.rule === "public_api_leak" && v.detail.includes("SecretConn")), JSON.stringify(resLeak.violations));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("views render compact, area, flow, and catalog cleanly on a TypeScript project", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-views-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/core"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src/core/calc.ts"),
      [
        "// @capability: core.calc",
        "/** Adds two numbers. */",
        "export function add(a: number, b: number): number { return a + b; }",
      ].join("\n"),
    );
    const contract = {
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [{ id: "L0_Core", globs: ["src/core/**"], allow: [] }],
    };
    const graph = buildRepoGraph(tmp, contract, { useCache: false });
    assert.ok(renderCompact(graph, contract).includes("L0_Core"));
    assert.ok(renderArea(graph, "core.calc").includes("src/core/calc.ts"));
    assert.ok(renderCatalogSummary(graph).includes("add"));
    assert.ok(typeof renderFlow(graph) === "string");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractors expose clean parseSource for both TypeScript and Python", () => {
  const tsEx = createTypeScriptExtractor();
  const pyEx = createPythonExtractor();
  assert.equal(tsEx.parseSource("export const x: number = 1;\n", "a.ts").parseError, null);
  assert.equal(pyEx.parseSource("def f(x: int) -> int:\n    return x\n", "a.py").parseError, null);
});

test("views formatting: never duplicates function names or type kinds, and TS infers return types cleanly", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-p0-views-"));
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src/math.ts"),
      [
        "// @capability: math",
        "export interface Pair { readonly a: number; readonly b: number; }",
        "export function sumPair(p: Pair) { return p.a + p.b; }",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/helper.py"),
      ["# @capability: pymath", "def double(x: int) -> int:", "    return x * 2"].join("\n"),
    );
    const contract = {
      languages: ["typescript", "python"],
      scan_roots: ["src"],
      scan_extensions: [".ts", ".py"],
      layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
    };
    const graph = buildRepoGraph(tmp, contract, { useCache: false });
    const area = renderArea(graph, "math");
    const cat = renderCatalogSummary(graph);
    assert.ok(!cat.includes("sumPairsumPair"), cat);
    assert.ok(!cat.includes("doubledef double"), cat);
    assert.ok(!cat.includes("type interface Pair"), cat);
    assert.ok(cat.includes("  interface Pair"), cat);
    assert.ok(cat.includes("  fn sumPair(p: Pair) -> number"), cat);
    assert.ok(cat.includes("  fn double(x: int) -> int"), cat);
    assert.ok(!area.includes("sumPairsumPair") && !area.includes("doubledef double"), area);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TS extractor: workspace callEdges, error-type filtering, multi-line allow-swallow, and door handler scoping", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-p0-ts-"));
  try {
    fs.mkdirSync(path.join(tmp, "packages/shared/src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "apps/api/src/routes"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "packages/shared/package.json"),
      JSON.stringify({ name: "@demo/shared", exports: { ".": "./src/index.ts" } }),
    );
    fs.writeFileSync(
      path.join(tmp, "packages/shared/src/index.ts"),
      `export function formatUser(id: string): string { return \`u:\${id}\`; }\n`,
    );
    fs.writeFileSync(
      path.join(tmp, "apps/api/src/server.ts"),
      [
        'import { formatUser } from "@demo/shared";',
        'import { nonexistentExternal } from "missing-pkg-xyz";',
        "declare const app: { get: (p: string, h: () => unknown) => void };",
        "declare const ipcMain: { handle: (ch: string, h: () => unknown) => void };",
        "export function createServer(p: Promise<void>) {",
        "  // allow-swallow: intentional cleanup",
        "  // second line of explanation",
        "  // third line of explanation",
        "  p.catch(() => {});",
        "  const boot = formatUser('boot');",
        '  app.get("/healthz", () => ({ ok: true, ext: nonexistentExternal() }));',
        '  app.get("/user", () => formatUser("42"));',
        '  ipcMain.handle("ping", () => "pong");',
        "  return boot;",
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "apps/api/src/routes/items.ts"),
      "export async function loader() { return []; }\n",
    );
    const contract = {
      languages: ["typescript"],
      scan_roots: ["packages", "apps"],
      scan_extensions: [".ts"],
      layers: [
        { id: "L0", globs: ["packages/**"], allow: [] },
        { id: "L1", globs: ["apps/**"], allow: ["L0"] },
      ],
      hygiene: { forbid_silent_except: true },
    };
    const graph = buildRepoGraph(tmp, contract, { useCache: false });
    const res = evaluateContract(tmp, contract, { useCache: false });
    // Multi-line allow-swallow respected
    assert.ok(!res.violations.some((v) => v.rule === "silent_except"), JSON.stringify(res.violations));
    // Cross-workspace callEdge resolved!
    assert.ok(
      graph.callEdges.some((c) => c.fromFile === "apps/api/src/server.ts" && c.toFile === "packages/shared/src/index.ts" && c.toFn === "formatUser"),
      JSON.stringify(graph.callEdges),
    );
    // Unresolved external package does NOT leak as TYPE-HOLE:any
    assert.ok(!graph.callEdges.some((c) => c.returnType === "any" || c.argTypes.includes("any")), JSON.stringify(graph.callEdges));
    // Remix loader + Electron ipcMain doors detected
    assert.ok(graph.doors.some((d) => d.kind === "api" && d.symbol === "loader"), JSON.stringify(graph.doors));
    assert.ok(graph.doors.some((d) => d.kind === "rpc" && d.routeOrCommand === "ipc:ping"), JSON.stringify(graph.doors));
    // Door call scoping: /healthz must NOT inherit createServer's formatUser call, /user MUST!
    const flow = renderFlow(graph);
    const healthzSec = flow.split("GET /healthz")[1]?.split("GET /user")[0] ?? "";
    const userSec = flow.split("GET /user")[1]?.split("ipc:ping")[0] ?? "";
    assert.ok(!healthzSec.includes("formatUser"), healthzSec);
    assert.ok(userSec.includes("formatUser"), userSec);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TS dataflow & dedup: Zustand/nanostores multi-writer, facade/emit 0-FP, loop iterable, multiline path, and dedup precision", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-p1-ts-"));
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src/stores.ts"),
      [
        'import { create } from "zustand";',
        'import { map } from "nanostores";',
        "declare const persist: <T>(fn: T) => T;",
        "declare const initTRPC: { create: () => { router: () => void } };",
        "export const t = initTRPC.create();",
        "function doKill() {} function doClear() {}",
        "export const WorkerManage = { doKill, doClear };",
        "export const emitter = { emit: (_ev: string) => {} };",
        "export const useAppStore = create<{ count: number; inc: () => void }>()(persist(() => ({ count: 0, inc: () => {} })));",
        "export const chatMap = map<{ status: string }>({ status: 'idle' });",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/writerA.ts"),
      [
        'import { useAppStore, chatMap, WorkerManage, emitter } from "./stores";',
        "export function a() {",
        "  useAppStore.getState().inc();",
        "  chatMap.setKey('status', 'a');",
        "  WorkerManage.doClear();",
        "  emitter.emit('hi');",
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/writerB.ts"),
      [
        'import { useAppStore, chatMap, WorkerManage, emitter } from "./stores";',
        "export async function fetchList(): Promise<string[]> { return (await fetch('https://x')).json(); }",
        "export function b() {",
        "  useAppStore.getState().inc();",
        "  chatMap.setKey('status', 'b');",
        "  WorkerManage.doClear();",
        "  emitter.emit('bye');",
        "  for (const x of fetchList() as unknown as string[]) { void x; }",
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/hyg.ts"),
      [
        "declare const z: { object: (o: unknown) => unknown; literal: (s: string) => unknown; string: () => unknown; number: () => unknown };",
        "export const SseCfg = z.object({ kind: z.literal('sse'), url: z.string(), port: z.number() });",
        "export const HttpCfg = z.object({ kind: z.literal('http'), url: z.string(), port: z.number() });",
        "export interface Port<T> { a(): T; b(): void; c(): void; d(): void; e(): void; }",
        "export class Impl implements Port<string> { a() { return ''; } b() {} c() {} d() {} e() {} }",
        "export const webContainerPath = '/home/project/app';",
        "export const realPath = `line1\nline2\n/Users/alice/secret`;",
      ].join("\n"),
    );
    const contract = {
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
      data_boundaries: { forbid_multi_writer_state: true },
      hygiene: { forbid_hardcoded_user_paths: true },
      dedup: { forbid_type_duplicates: true },
    };
    const graph = buildRepoGraph(tmp, contract, { useCache: false });
    const res = evaluateContract(tmp, contract, { useCache: false });
    // Real Zustand + nanostores multi-writer caught!
    assert.ok(res.violations.some((v) => v.rule === "multi_writer_state" && v.detail.includes("useAppStore")), JSON.stringify(res.violations));
    assert.ok(res.violations.some((v) => v.rule === "multi_writer_state" && v.detail.includes("chatMap")), JSON.stringify(res.violations));
    // Facade, emitter, and initTRPC.create() are NOT flagged!
    assert.ok(!res.violations.some((v) => v.rule === "multi_writer_state" && (v.detail.includes("WorkerManage") || v.detail.includes("emitter"))), JSON.stringify(res.violations));
    assert.ok(!graph.states.some((s) => s.name === "t" || s.name === "WorkerManage"), JSON.stringify(graph.states));
    // Iterable in `for (const x of fetchList())` is NOT inLoop!
    const iterCall = graph.callEdges.find((c) => c.toFn === "fetchList");
    assert.ok(iterCall && iterCall.inLoop === false, JSON.stringify(iterCall));
    // Zod discriminated union + class implements Port<T> -> 0 type_duplicate FP!
    assert.ok(!res.violations.some((v) => v.rule === "type_duplicate"), JSON.stringify(res.violations));
    // WebContainer /home/project ignored; real /Users/alice reported on exact line 9 (not line 7)!
    const pathVs = res.violations.filter((v) => v.rule === "hardcoded_user_path");
    assert.equal(pathVs.length, 1, JSON.stringify(pathVs));
    assert.ok(pathVs[0]!.detail.includes("src/hyg.ts:9"), pathVs[0]!.detail);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Python extractor: nested def return pruning, unclosed_resource precision/recall, global states, and factory doors", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-p0-py-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "pkg/provider.py"),
      [
        "import json",
        "from pathlib import Path",
        "LOOKUP_TABLE = {'a': 1, 'b': 2}",
        "_MODEL_CACHE = None",
        "def load_all(x: int):",
        "    def _nested_check() -> bool:",
        "        return False",
        "    if _nested_check():",
        "        return 1, 2, 3",
        "    return x, x + 1, x + 2",
        "def get_model():",
        "    global _MODEL_CACHE",
        "    if _MODEL_CACHE is None:",
        "        _MODEL_CACHE = 'loaded'",
        "    return _MODEL_CACHE",
        "class SafeWriter:",
        "    def __init__(self, p: str):",
        "        self._f = open(p, 'w')",
        "    def close(self):",
        "        self._f.close()",
        "def leaky(p: Path):",
        "    data = json.load(open('cfg.json'))",
        "    for line in p.open('r'):",
        "        pass",
        "    return data",
        "def build_mcp(mcp):",
        "    @mcp.tool()",
        "    async def run_query(q: str) -> str:",
        "        return q",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/caller.py"),
      [
        "from pkg.provider import load_all",
        "def use_it():",
        "    a, b = load_all(1)",
      ].join("\n"),
    );
    const contract = {
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [{ id: "L0", globs: ["pkg/**"], allow: [] }],
      hygiene: { forbid_broken_calls: true, forbid_missing_context_manager: true },
    };
    const graph = buildRepoGraph(tmp, contract, { useCache: false });
    const res = evaluateContract(tmp, contract, { useCache: false });
    // Nested helper return False no longer blinds 2-vs-3 tuple unpack check!
    assert.ok(res.violations.some((v) => v.rule === "broken_call" && v.detail.includes("unpacks 2")), JSON.stringify(res.violations));
    // SafeWriter.__init__ is NOT flagged; leaky json.load(open(...)) and p.open('r') ARE caught!
    const unclosed = res.violations.filter((v) => v.rule === "unclosed_resource");
    assert.ok(!unclosed.some((v) => v.detail.includes("SafeWriter")), JSON.stringify(unclosed));
    assert.equal(unclosed.length, 2, JSON.stringify(unclosed));
    // Read-only LOOKUP_TABLE NOT a state; _MODEL_CACHE mutated via global IS a state with 1 write!
    assert.ok(!graph.states.some((s) => s.name === "LOOKUP_TABLE"), JSON.stringify(graph.states));
    const mc = graph.states.find((s) => s.name === "_MODEL_CACHE");
    assert.ok(mc && mc.writers.length === 1 && mc.readers.length >= 1, JSON.stringify(mc));
    // Factory @mcp.tool() door detected!
    assert.ok(graph.doors.some((d) => d.kind === "rpc" && d.symbol === "run_query"), JSON.stringify(graph.doors));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TS dedup & hygiene: sibling interface impls 0-FP, for-await createReadStream 0-FP, compact duplicate_constant, and tests/ exclusion", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-berry-reg-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/adapters"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/tests/reference"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src/adapters/port.ts"),
      "export interface SearchPath { readonly name: string; readonly variables: readonly string[]; directories(): Promise<string[]>; }\n",
    );
    fs.writeFileSync(
      path.join(tmp, "src/adapters/impls.ts"),
      [
        'import type { SearchPath } from "./port";',
        "export class PathA implements SearchPath { readonly name = 'a'; readonly variables = ['A']; async directories() { return []; } }",
        "export class PathB implements SearchPath { readonly name = 'b'; readonly variables = ['B']; async directories() { return []; } }",
        "declare function createReadStream(p: string): AsyncIterable<string>;",
        "export async function safeHash(p: string): Promise<string> {",
        "  let out = '';",
        "  for await (const chunk of createReadStream(p)) out += chunk;",
        "  return out;",
        "}",
        "export async function safeVarHash(p: string): Promise<string> {",
        "  const s = createReadStream(p);",
        "  let out = '';",
        "  for await (const chunk of s) out += chunk;",
        "  return out;",
        "}",
        "export function leakyStream(p: string): void { createReadStream(p); }",
        "export const LONG_SCRIPT = 'line1\\nline2\\nline3\\nline4\\n' + 'x';",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/adapters/constA.ts"),
      `export const BIG_CONST = ${JSON.stringify("a".repeat(120))};\n`,
    );
    fs.writeFileSync(
      path.join(tmp, "src/adapters/constB.ts"),
      `export const BIG_CONST = ${JSON.stringify("b".repeat(120))};\n`,
    );
    fs.writeFileSync(
      path.join(tmp, "src/tests/reference/population.ts"),
      "export const fixtureDir = '/tmp/berry-reference-1';\n",
    );
    const contract = {
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
      hygiene: { forbid_missing_context_manager: true, forbid_hardcoded_user_paths: true },
      dedup: { forbid_type_duplicates: true, forbid_duplicate_constants: true },
    };
    const res = evaluateContract(tmp, contract, { useCache: false });
    // Sibling classes implementing SearchPath -> 0 type_duplicate FP!
    assert.ok(!res.violations.some((v) => v.rule === "type_duplicate"), JSON.stringify(res.violations));
    // for-await createReadStream -> 0 FP, while real leakyStream IS caught!
    const unclosed = res.violations.filter((v) => v.rule === "unclosed_resource");
    assert.equal(unclosed.length, 1, JSON.stringify(unclosed));
    assert.ok(unclosed[0]!.detail.includes("leakyStream"), unclosed[0]!.detail);
    // Long drifted constant message stays compact (< 300 chars, truncated with '...')
    const dupC = res.violations.find((v) => v.rule === "duplicate_constant");
    assert.ok(dupC?.detail.includes("...") && dupC.detail.length < 300, JSON.stringify(dupC));
    // Helper file under `tests/reference/` treated as test path -> 0 hardcoded_user_path FP!
    assert.ok(!res.violations.some((v) => v.rule === "hardcoded_user_path"), JSON.stringify(res.violations));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Python dataflow: cross-file callEdges, loop-I/O, and multi_writer_state parity", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py-df-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "pkg/store.py"),
      [
        "session_cache: dict[str, str] = {}",
        "def save_session(uid: str, token: str) -> None:",
        "    session_cache[uid] = token",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/service.py"),
      [
        "import httpx, shutil",
        "from pkg.store import save_session, session_cache",
        "def normalize_name(uid: str) -> str:",
        "    _ = shutil.which('git')",
        "    return uid.replace('-', '_')",
        "def fetch_user(uid: str) -> str:",
        "    res = httpx.get('https://example.com/' + normalize_name(uid))",
        "    save_session(uid, res.text)",
        "    return res.text",
        "def list_ids() -> list[str]:",
        "    return list(session_cache.keys())",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "pkg/routes.py"),
      [
        "from pkg import store",
        "from pkg.service import fetch_user, list_ids",
        "@app.get('/sync')",
        "def sync_all() -> int:",
        "    count = 0",
        "    for uid in list_ids():",
        "        fetch_user(uid)",
        "        count += 1",
        "    store.session_cache.clear()",
        "    return count",
      ].join("\n"),
    );
    const contract = {
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [{ id: "L0", globs: ["pkg/**"], allow: [] }],
      data_boundaries: { forbid_multi_writer_state: true },
    };
    const graph = buildRepoGraph(tmp, contract, { useCache: false });
    const res = evaluateContract(tmp, contract, { useCache: false });
    // Cross-file CallEdges resolved with loop-I/O and effects!
    const loopCall = graph.callEdges.find((c) => c.fromFile === "pkg/routes.py" && c.toFile === "pkg/service.py" && c.toFn === "fetch_user");
    assert.ok(loopCall, JSON.stringify(graph.callEdges));
    assert.equal(loopCall.inLoop, true);
    assert.ok(loopCall.effects.includes("http"), JSON.stringify(loopCall.effects));
    assert.equal(loopCall.returnType, "str");
    // `for uid in list_ids():` iterable is NOT inLoop, and str.replace/shutil.which is NOT fs_write!
    const iterCall = graph.callEdges.find((c) => c.fromFile === "pkg/routes.py" && c.toFn === "list_ids");
    assert.ok(iterCall && iterCall.inLoop === false, JSON.stringify(iterCall));
    const normFn = graph.files["pkg/service.py"]?.functions.find((f) => f.name === "normalize_name");
    assert.ok(normFn && !normFn.effects.includes("fs_write"), JSON.stringify(normFn));
    // Cross-file multi_writer_state caught (store.py + routes.py)!
    assert.ok(
      res.violations.some((v) => v.rule === "multi_writer_state" && v.detail.includes("session_cache") && v.detail.includes("pkg/routes.py")),
      JSON.stringify(res.violations),
    );
    // `flow` renders the Python door -> cross-file call chain -> LOOP-IO! + MULTI-WRITER!
    const flow = renderFlow(graph);
    assert.ok(flow.includes("GET /sync") && flow.includes("pkg/service.py:fetch_user") && flow.includes("LOOP-IO!") && flow.includes("[MULTI-WRITER!]"), flow);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("data boundaries: private file-local helper structs are exempt from model_outside_layer/mutable_model while exported models are checked", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-priv-model-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/models"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/core"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src/models/order.ts"),
      "export interface Order { readonly id: string; readonly total: number; }\n",
    );
    fs.writeFileSync(
      path.join(tmp, "src/core/calc.ts"),
      [
        "interface LocalAcc { count: number; sum: number; }",
        "export interface LeakedDto { id: string; amount: number; }",
        "export function run(x: number): LeakedDto { const a: LocalAcc = { count: 1, sum: x }; return { id: String(a.count), amount: a.sum }; }",
      ].join("\n"),
    );
    const contract = {
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [
        { id: "L0_Models", globs: ["src/models/**"], allow: [] },
        { id: "L1_Core", globs: ["src/core/**"], allow: ["L0_Models"] },
      ],
      data_boundaries: { model_layers: ["L0_Models"], require_frozen_models: true },
    };
    const res = evaluateContract(tmp, contract, { useCache: false });
    assert.ok(!res.violations.some((v) => v.detail.includes("LocalAcc")), JSON.stringify(res.violations));
    assert.ok(res.violations.some((v) => v.rule === "model_outside_layer" && v.detail.includes("LeakedDto")), JSON.stringify(res.violations));
    assert.ok(res.violations.some((v) => v.rule === "mutable_model" && v.detail.includes("LeakedDto")), JSON.stringify(res.violations));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI, scaffold & agent-guard: Claude Code protocol, chained bypasses, flag order, feature branches, JS/Python auto-detect, and --help", () => {
  // 1. agent-guard fixes
  const chained = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "ls && rm -rf .githooks" } });
  assert.equal(chained.decision, "deny");
  assert.equal(chained.hookSpecificOutput?.permissionDecision, "deny");
  const piped = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "cat .tectum/contract.json | tee .githooks/pre-commit" } });
  assert.equal(piped.decision, "deny");
  const lateForce = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "git push origin main --force" } });
  assert.equal(lateForce.decision, "deny");
  // Feature branches containing 'main' MUST NOT false-block!
  const featPush = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "git push --force-with-lease origin fix/main-nav" } });
  assert.equal(featPush.decision, "allow");
  assert.equal(featPush.hookSpecificOutput, undefined);
  const featDel = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "git branch -D feat/main" } });
  assert.equal(featDel.decision, "allow");

  // 2. scaffold JS repo & Python repo with package.json & --src-root .
  const tmpJs = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-init-js-"));
  const tmpPy = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-init-py-"));
  try {
    fs.mkdirSync(path.join(tmpJs, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpJs, "package.json"), '{"name":"js-app","type":"module"}\n');
    fs.writeFileSync(path.join(tmpJs, "src/app.js"), `export function greet(name) { return \`hi \${name}\`; }\n`);
    const rJs = initProject(tmpJs);
    assert.equal(rJs.lang, "typescript");
    const cJs = loadContract(tmpJs);
    const evJs = evaluateContract(tmpJs, cJs, { useCache: false });
    assert.equal(evJs.ok, true, JSON.stringify(evJs.violations));
    assert.ok(evJs.filesChecked >= 1);

    // Python repo with package.json created by `npm install -D tectum`!
    fs.mkdirSync(path.join(tmpPy, "app"), { recursive: true });
    fs.writeFileSync(path.join(tmpPy, "package.json"), '{"devDependencies":{"tectum":"^0.2.0"}}\n');
    fs.writeFileSync(path.join(tmpPy, "pyproject.toml"), '[project]\nname = "pyapp"\n');
    fs.writeFileSync(path.join(tmpPy, "app/main.py"), "def hello(x: str) -> str:\n    return x\n");
    const rPy = initProject(tmpPy, { srcRoot: "." });
    assert.equal(rPy.lang, "python");
    assert.deepEqual(rPy.scanRoots, ["."]);
    const cPy = loadContract(tmpPy);
    const evPy = evaluateContract(tmpPy, cPy, { useCache: false });
    assert.equal(evPy.ok, true, JSON.stringify(evPy.violations));
    assert.ok(evPy.filesChecked >= 1);
  } finally {
    fs.rmSync(tmpJs, { recursive: true, force: true });
    fs.rmSync(tmpPy, { recursive: true, force: true });
  }

  // 3. CLI --help exits 0 across all subcommands without crashing or reading stdin
  for (const argv of [["--help"], ["check", "--help"], ["init", "--help"], ["area", "--help"], ["flow", "--help"], ["git-guard", "--help"], ["agent-guard", "--help"], ["--version"]]) {
    assert.equal(runCli(argv), 0, `expected exit 0 for ${JSON.stringify(argv)}`);
  }
});

test("views: area surfaces exact Symbol Importers + non-silent truncation; flow surfaces Incoming Callers", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-views-callers-"));
  try {
    fs.mkdirSync(path.join(tmp, "pkg/callers"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "pkg/__init__.py"), "");
    fs.writeFileSync(path.join(tmp, "pkg/callers/__init__.py"), "");
    fs.writeFileSync(
      path.join(tmp, "pkg/crypto.py"),
      "def constant_time_compare(a: str, b: str) -> bool:\n    return a == b\n\ndef other_helper() -> int:\n    return 1\n",
    );
    // Create 18 callers so used_by exceeds 15 and exercises explicit (+N more) truncation + Symbol Importers
    for (let i = 0; i < 18; i++) {
      const useTarget = i === 17;
      fs.writeFileSync(
        path.join(tmp, `pkg/callers/m${String(i).padStart(2, "0")}.py`),
        useTarget
          ? "from pkg.crypto import constant_time_compare\n\ndef verify_token(x: str, y: str) -> bool:\n    return constant_time_compare(x, y)\n"
          : "from pkg.crypto import other_helper\n\ndef run() -> int:\n    return other_helper()\n",
      );
    }
    const contract = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg"],
      scan_extensions: [".py"],
      layers: [{ id: "L0_All", rank: 0, globs: ["pkg/**"], allow: ["L0_All"] }],
    };
    const graph = buildRepoGraph(tmp, contract, { useCache: false });
    const areaOut = renderArea(graph, "constant_time_compare");
    assert.ok(areaOut.includes("(+3 more)"), `expected explicit truncation notice in used_by, got:\n${areaOut}`);
    assert.ok(areaOut.includes("## Symbol Importers"), `expected Symbol Importers section, got:\n${areaOut}`);
    assert.ok(areaOut.includes("pkg/crypto.py::constant_time_compare <- pkg/callers/m17.py"), `expected exact symbol importer m17.py, got:\n${areaOut}`);

    const flowOut = renderFlow(graph, "constant_time_compare");
    assert.ok(flowOut.includes("## Incoming Callers (1)"), `expected Incoming Callers section, got:\n${flowOut}`);
    assert.ok(flowOut.includes("pkg/callers/m17.py:4 verify_token -> pkg/crypto.py:constant_time_compare"), `expected exact call site in flow, got:\n${flowOut}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("views & scaffold: Python root-pkg init, area ranking/constants/compact/file:line, and TS+Py class and test callers in flow", () => {
  const tmpPy = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-univ-py-"));
  const tmpTs = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-univ-ts-"));
  try {
    // 1. Python root package auto-detect without src/ (ignoring scripts/ and tests/)
    fs.mkdirSync(path.join(tmpPy, "conan"), { recursive: true });
    fs.mkdirSync(path.join(tmpPy, "conans"), { recursive: true });
    fs.mkdirSync(path.join(tmpPy, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(tmpPy, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmpPy, "pyproject.toml"), "[project]\nname = 'demo'\n");
    fs.writeFileSync(path.join(tmpPy, "conan/__init__.py"), "");
    fs.writeFileSync(
      path.join(tmpPy, "conan/auth.py"),
      "EX_CANTCREAT = 73\n\nclass AuthError(Exception):\n    def __init__(self, msg: str) -> None:\n        self.msg = msg\n\ndef verify() -> bool:\n    return True\n",
    );
    fs.writeFileSync(path.join(tmpPy, "conan/git_hook.py"), "def install_hook() -> None:\n    pass\n");
    fs.writeFileSync(path.join(tmpPy, "conans/__init__.py"), "");
    fs.writeFileSync(
      path.join(tmpPy, "conans/service.py"),
      "from conan.auth import AuthError, EX_CANTCREAT\n\ndef run_service(flag: bool) -> int:\n    if flag:\n        raise AuthError('denied')\n    return EX_CANTCREAT\n",
    );
    fs.writeFileSync(path.join(tmpPy, "scripts/build_release.py"), "print('ok')\n");
    fs.writeFileSync(
      path.join(tmpPy, "tests/test_auth.py"),
      "from conan.auth import AuthError\n\ndef test_error() -> None:\n    for _ in range(2):\n        AuthError('loop-in-test')\n",
    );
    // Add 6 extra files mentioning 'auth' to verify compact mode + prod-before-test ranking
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(
        path.join(tmpPy, `conans/auth_extra_${i}.py`),
        `def auth_handler_${i}() -> int:\n    return ${i}\n\ndef unrelated_noise_${i}() -> int:\n    return 99\n`,
      );
    }

    const initRes = initProject(tmpPy);
    assert.equal(initRes.lang, "python");
    assert.deepEqual(initRes.scanRoots, ["conan", "conans"]);

    const pyContract = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["conan", "conans", "tests"],
      scan_extensions: [".py"],
      test_roots: ["tests"],
      layers: [
        { id: "L1_Tests", rank: 1, globs: ["tests/**"], allow: ["L0_Src", "L1_Tests"] },
        { id: "L0_Src", rank: 0, globs: ["conan/**", "conans/**"], allow: ["L0_Src"] },
      ],
    };
    const pyGraph = buildRepoGraph(tmpPy, pyContract, { useCache: false });

    // Area: constant lookup, hyphen normalization, prod-first exact ranking, compact mode, file:line Symbol Importers
    const constArea = renderArea(pyGraph, "EX_CANTCREAT");
    assert.ok(constArea.includes("conan/auth.py") && constArea.includes("const EX_CANTCREAT"), constArea);
    assert.ok(constArea.includes("conan/auth.py::EX_CANTCREAT <- conans/service.py:1"), constArea);

    const hyphenArea = renderArea(pyGraph, "git-hook");
    assert.ok(hyphenArea.includes("conan/git_hook.py"), hyphenArea);

    const rankedArea = renderArea(pyGraph, "auth");
    const idxExact = rankedArea.indexOf("## conan/auth.py");
    const idxTest = rankedArea.indexOf("## tests/test_auth.py");
    assert.ok(idxExact > 0 && idxTest > idxExact, `expected exact prod file before test file:\n${rankedArea}`);
    assert.ok(!rankedArea.includes("unrelated_noise_0"), `expected compact mode to hide unrelated functions:\n${rankedArea}`);

    // Flow: class/exception callers (prod + [test]), file::symbol query, Definitions + Symbol Importers, prod-only loop-I/O
    const pyFlow = renderFlow(pyGraph, "conan/auth.py::AuthError");
    assert.ok(pyFlow.includes("conans/service.py:5 run_service -> conan/auth.py:AuthError"), pyFlow);
    assert.ok(pyFlow.includes("tests/test_auth.py:5 test_error -> conan/auth.py:AuthError") && pyFlow.includes("[test]"), pyFlow);
    assert.ok(pyFlow.includes("## Definitions") && pyFlow.includes("conan/auth.py:3 class AuthError"), pyFlow);
    assert.ok(pyFlow.includes("## Symbol Importers") && pyFlow.includes("conans/service.py:1"), pyFlow);

    // 2. TypeScript class constructor (`new ServiceError`) + test caller tagging without false prod loop-I/O
    fs.mkdirSync(path.join(tmpTs, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmpTs, "tests"), { recursive: true });
    fs.writeFileSync(path.join(tmpTs, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true } }));
    fs.writeFileSync(
      path.join(tmpTs, "src/errors.ts"),
      "export class ServiceError extends Error {\n  constructor(public readonly code: number) { super(String(code)); }\n}\nexport const MAX_RETRIES = 5;\n",
    );
    fs.writeFileSync(
      path.join(tmpTs, "src/worker.ts"),
      "import { MAX_RETRIES, ServiceError } from './errors.ts';\nexport function fail(): never {\n  throw new ServiceError(MAX_RETRIES);\n}\n",
    );
    fs.writeFileSync(
      path.join(tmpTs, "tests/errors.test.ts"),
      "import { ServiceError } from '../src/errors.ts';\nexport function check(): ServiceError {\n  return new ServiceError(1);\n}\n",
    );
    const tsContract = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src", "tests"],
      scan_extensions: [".ts"],
      test_roots: ["tests"],
      layers: [
        { id: "L1_Tests", rank: 1, globs: ["tests/**"], allow: ["L0_Src", "L1_Tests"] },
        { id: "L0_Src", rank: 0, globs: ["src/**"], allow: ["L0_Src"] },
      ],
    };
    const tsGraph = buildRepoGraph(tmpTs, tsContract, { useCache: false });
    const tsConstArea = renderArea(tsGraph, "MAX_RETRIES");
    assert.ok(tsConstArea.includes("src/errors.ts") && tsConstArea.includes("const MAX_RETRIES"), tsConstArea);
    const tsFlow = renderFlow(tsGraph, "ServiceError");
    assert.ok(tsFlow.includes("src/worker.ts:3 fail -> src/errors.ts:ServiceError"), tsFlow);
    assert.ok(tsFlow.includes("tests/errors.test.ts:3 check -> src/errors.ts:ServiceError") && tsFlow.includes("[test]"), tsFlow);
  } finally {
    fs.rmSync(tmpPy, { recursive: true, force: true });
    fs.rmSync(tmpTs, { recursive: true, force: true });
  }
});

test("views & search: singular test/, module exports and dotted queries, file:symbol, compact/flow budgets, __init__ dedup, and typeStoredProps search", () => {
  const tmpPy = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-audit-py-"));
  const tmpTs = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-audit-ts-"));
  try {
    // --- Python fixture covering #1, #2, #3, #4, #5, #6, #7, #8 ---
    fs.mkdirSync(path.join(tmpPy, "pkg/sub"), { recursive: true });
    fs.mkdirSync(path.join(tmpPy, "pkg/fan"), { recursive: true });
    fs.mkdirSync(path.join(tmpPy, "test/pkg"), { recursive: true });
    fs.writeFileSync(path.join(tmpPy, "pkg/__init__.py"), "");
    fs.writeFileSync(path.join(tmpPy, "pkg/sub/__init__.py"), "");
    fs.writeFileSync(path.join(tmpPy, "pkg/fan/__init__.py"), "");

    // #1 + #3: prod data.py vs singular test/pkg/data.py + data_loader.py + dotted module pkg.sub.spiders
    fs.writeFileSync(
      path.join(tmpPy, "pkg/sub/data.py"),
      "def recursive_diff(a, b):\n    return a != b\n",
    );
    fs.writeFileSync(
      path.join(tmpPy, "pkg/sub/data_loader.py"),
      "from pkg.sub.data import recursive_diff\n\ndef compare(x, y):\n    return recursive_diff(x, y)\n",
    );
    fs.writeFileSync(
      path.join(tmpPy, "test/pkg/data.py"),
      "from pkg.sub.data import recursive_diff\n\ndef check_diff():\n    return recursive_diff(1, 2)\n",
    );
    fs.writeFileSync(
      path.join(tmpPy, "pkg/sub/spiders.py"),
      "class BaseSpider:\n    pass\n",
    );

    // #2: non-scalar module exports (dict literal + object instance)
    fs.writeFileSync(
      path.join(tmpPy, "pkg/concurrent.py"),
      `${[
        "class DummyExecutor:",
        "    pass",
        "",
        "dummy_executor = DummyExecutor()",
        "LOCALE_NAMES = {'en': 'English', 'de': 'Deutsch'}",
      ].join("\n")}\n`,
    );
    fs.writeFileSync(
      path.join(tmpPy, "pkg/consumer.py"),
      "from pkg.concurrent import dummy_executor, LOCALE_NAMES\n\ndef get_loc(k: str) -> str:\n    return str(LOCALE_NAMES.get(k, dummy_executor))\n",
    );

    // #7 + #8: __init__ if/else field dedup + TypedDict / class fields searchable via area & flow
    fs.writeFileSync(
      path.join(tmpPy, "pkg/frame.py"),
      `${[
        "from typing import TypedDict",
        "",
        "class ConfigDict(TypedDict):",
        "    use_enum_values: bool",
        "",
        "class _Frame:",
        "    def __init__(self, flag, d, m):",
        "        if flag:",
        "            self.divisions = d",
        "            self.meta = m",
        "        else:",
        "            self.divisions = d",
        "            self.meta: dict[str, int] = m",
        "        self.tracked_vars = {}",
      ].join("\n")}\n`,
    );

    // #5 + #6: 18 files matching `shared_token` (compact area budget) + 35 untyped callers of `rechunk` (flow budget + no unknown spam)
    fs.writeFileSync(
      path.join(tmpPy, "pkg/fan/rechunk.py"),
      "def rechunk(a, b, c, d):\n    return (a, b, c, d)\n\ndef shared_token_core():\n    return 1\n",
    );
    for (let i = 0; i < 35; i++) {
      const id = String(i).padStart(2, "0");
      const extraImports = i < 18
        ? [
            "from pkg.fan.rechunk import rechunk, shared_token_core",
            "from pkg.concurrent import dummy_executor, LOCALE_NAMES",
            "from pkg.sub.data import recursive_diff",
            "from pkg.sub.spiders import BaseSpider",
            "from pkg.frame import ConfigDict",
          ].join("\n")
        : "from pkg.fan.rechunk import rechunk";
      const fnName = i < 18 ? `shared_token_worker_${id}` : `caller_${id}`;
      fs.writeFileSync(
        path.join(tmpPy, `pkg/fan/worker_${id}.py`),
        `${extraImports}\n\ndef ${fnName}(x, y, z, w):\n    return rechunk(x, y, z, w)\n`,
      );
    }

    const pyContract = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["pkg", "test"],
      scan_extensions: [".py"],
      test_roots: ["test"],
      layers: [
        { id: "L1_Tests", rank: 1, globs: ["test/**"], allow: ["L0_Src", "L1_Tests"] },
        { id: "L0_Src", rank: 0, globs: ["pkg/**"], allow: ["L0_Src"] },
      ],
    };
    const pyGraph = buildRepoGraph(tmpPy, pyContract, { useCache: false });

    // #1 + #3: `area data.py` ranks prod exact `pkg/sub/data.py` ahead of `data_loader.py` and singular `test/pkg/data.py`
    const dataArea = renderArea(pyGraph, "data.py");
    const idxProdData = dataArea.indexOf("## pkg/sub/data.py");
    const idxTestData = dataArea.indexOf("## test/pkg/data.py");
    assert.ok(idxProdData > 0 && idxTestData > idxProdData, `expected prod data.py before test/pkg/data.py:\n${dataArea}`);

    // #3: dotted module queries match `FileInfo.module`
    const modAreaFull = renderArea(pyGraph, "pkg.sub.spiders");
    const modAreaSuffix = renderArea(pyGraph, "sub.spiders");
    assert.ok(modAreaFull.includes("## pkg/sub/spiders.py"), modAreaFull);
    assert.ok(modAreaSuffix.includes("## pkg/sub/spiders.py"), modAreaSuffix);

    // #2: non-scalar module exports never produce `(0 file(s))` when Symbol Importers exist
    for (const sym of ["dummy_executor", "LOCALE_NAMES"]) {
      const symArea = renderArea(pyGraph, sym);
      assert.ok(!symArea.includes("(0 file(s))"), `expected non-zero files for ${sym}:\n${symArea}`);
      assert.ok(symArea.includes("## pkg/concurrent.py"), symArea);
      assert.ok(symArea.includes(`pkg/concurrent.py::${sym} <-`), symArea);
    }

    // #4: `file:symbol` single-colon syntax works in `flow`
    const colonFlow = renderFlow(pyGraph, "pkg/sub/data.py:recursive_diff");
    assert.ok(colonFlow.includes("## Incoming Callers (2)"), colonFlow);
    assert.ok(colonFlow.includes("pkg/sub/data_loader.py:4 compare -> pkg/sub/data.py:recursive_diff"), colonFlow);
    assert.ok(colonFlow.includes("test/pkg/data.py:4 check_diff -> pkg/sub/data.py:recursive_diff") && colonFlow.includes("[test]"), colonFlow);
    assert.ok(colonFlow.includes("## Definitions") && colonFlow.includes("pkg/sub/data.py:1 fn recursive_diff"), colonFlow);
    assert.ok(colonFlow.includes("## Symbol Importers") && colonFlow.includes("pkg/sub/data.py::recursive_diff <-"), colonFlow);

    // #5: compact `area` (>5 files) stays under 3800 chars and preserves Symbol Importers
    const broadArea = renderArea(pyGraph, "shared_token");
    assert.ok(broadArea.length < 3800, `expected compact area < 3800 chars, got ${broadArea.length}:\n${broadArea}`);
    assert.ok(broadArea.includes("(uses=") && broadArea.includes("used_by="), broadArea);
    assert.ok(broadArea.includes("## Symbol Importers") && broadArea.includes("pkg/fan/rechunk.py::shared_token_core <-"), broadArea);

    // #6: high-fan-in untyped `flow` stays under 3800 chars, preserves Definitions + Symbol Importers, and avoids `(unknown, ...)` bloat
    const bigFlow = renderFlow(pyGraph, "rechunk");
    assert.ok(bigFlow.length < 3800, `expected budgeted flow < 3800 chars, got ${bigFlow.length}:\n${bigFlow}`);
    assert.ok(bigFlow.includes("## Incoming Callers (35)") && bigFlow.includes("more incoming callers"), bigFlow);
    assert.ok(bigFlow.includes("(4 args)") && !bigFlow.includes("(unknown, unknown"), bigFlow);
    assert.ok(bigFlow.includes("## Definitions") && bigFlow.includes("pkg/fan/rechunk.py:1 fn rechunk"), bigFlow);
    assert.ok(bigFlow.includes("## Symbol Importers") && bigFlow.includes("pkg/fan/rechunk.py::rechunk <-"), bigFlow);

    // #7: `__init__` `self.<attr>` deduplicated across if/else branches, preserving annotated type
    const frameProps = (pyGraph.files["pkg/frame.py"]?.typeStoredProps ?? []).filter((p) => p.ownerType === "_Frame");
    assert.equal(frameProps.filter((p) => p.name === "divisions").length, 1, JSON.stringify(frameProps));
    const metaProps = frameProps.filter((p) => p.name === "meta");
    assert.equal(metaProps.length, 1, JSON.stringify(frameProps));
    assert.equal(metaProps[0]?.type, "dict[str, int]", JSON.stringify(metaProps));
    const frameArea = renderArea(pyGraph, "_Frame");
    assert.equal(frameArea.match(/\bdivisions\b/g)?.length ?? 0, 1, frameArea);
    assert.ok(!frameArea.includes("<inferred>"), frameArea);

    // #8 (Python): class & TypedDict fields searchable in `area` and `flow`
    const fieldArea = renderArea(pyGraph, "use_enum_values");
    assert.ok(fieldArea.includes("## pkg/frame.py") && fieldArea.includes("field ConfigDict.use_enum_values"), fieldArea);
    const fieldFlow = renderFlow(pyGraph, "tracked_vars");
    assert.ok(fieldFlow.includes("## Definitions") && fieldFlow.includes("pkg/frame.py:14 field _Frame.tracked_vars"), fieldFlow);

    // --- TypeScript fixture covering #1, #4, #8 ---
    fs.mkdirSync(path.join(tmpTs, "src"), { recursive: true });
    fs.mkdirSync(path.join(tmpTs, "test"), { recursive: true });
    fs.writeFileSync(path.join(tmpTs, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true } }));
    fs.writeFileSync(
      path.join(tmpTs, "src/config.ts"),
      "export interface AppConfig {\n  readonly enableTelemetry: boolean;\n}\nexport function loadConfig(): AppConfig {\n  return { enableTelemetry: true };\n}\n",
    );
    fs.writeFileSync(
      path.join(tmpTs, "test/config.ts"),
      "import { loadConfig } from '../src/config.ts';\nexport function runCheck(): boolean {\n  return loadConfig().enableTelemetry;\n}\n",
    );
    const tsContract = {
      schema_version: 2,
      languages: ["typescript"],
      scan_roots: ["src", "test"],
      scan_extensions: [".ts"],
      test_roots: ["test"],
      layers: [
        { id: "L1_Tests", rank: 1, globs: ["test/**"], allow: ["L0_Src", "L1_Tests"] },
        { id: "L0_Src", rank: 0, globs: ["src/**"], allow: ["L0_Src"] },
      ],
    };
    const tsGraph = buildRepoGraph(tmpTs, tsContract, { useCache: false });
    const tsFieldArea = renderArea(tsGraph, "enableTelemetry");
    assert.ok(tsFieldArea.includes("## src/config.ts") && tsFieldArea.includes("field AppConfig.enableTelemetry"), tsFieldArea);
    const tsFieldFlow = renderFlow(tsGraph, "enableTelemetry");
    assert.ok(tsFieldFlow.includes("## Definitions") && tsFieldFlow.includes("src/config.ts:2 field AppConfig.enableTelemetry"), tsFieldFlow);
    const tsColonFlow = renderFlow(tsGraph, "src/config.ts:loadConfig");
    assert.ok(tsColonFlow.includes("test/config.ts:3 runCheck -> src/config.ts:loadConfig") && tsColonFlow.includes("[test]"), tsColonFlow);
  } finally {
    fs.rmSync(tmpPy, { recursive: true, force: true });
    fs.rmSync(tmpTs, { recursive: true, force: true });
  }
});
