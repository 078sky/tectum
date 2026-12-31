import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { JsonObject } from "../src/core/ir.ts";
import { buildBaselinePayload, checkContractRatchet, UNBASELINABLE_RULES } from "../src/core/ratchet.ts";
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

function basePyContract(extra: Partial<JsonObject> = {}): JsonObject {
  return {
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["pkg"],
    test_roots: ["tests"],
    scan_extensions: [".py"],
    layers: [
      { id: "L_Tests", rank: 4, globs: ["tests/**", "**/test_*.py"], allow: ["L0_Core", "L1_Services", "L2_App"] },
      { id: "L0_Core", rank: 0, globs: ["pkg/core/**", "pkg/net/**"], allow: [] },
      { id: "L1_Services", rank: 1, globs: ["pkg/services/**"], allow: ["L0_Core"] },
      { id: "L2_App", rank: 2, globs: ["pkg/**"], allow: ["L0_Core", "L1_Services"] },
    ],
    ...extra,
  };
}

function baseTsContract(extra: Partial<JsonObject> = {}): JsonObject {
  return {
    schema_version: 2,
    languages: ["typescript"],
    scan_roots: ["src"],
    test_roots: ["tests"],
    scan_extensions: [".ts"],
    layers: [
      { id: "L_Tests", rank: 4, globs: ["tests/**", "**/*.test.ts"], allow: ["L0_Core", "L1_Services", "L2_App"] },
      { id: "L0_Core", rank: 0, globs: ["src/core/**", "src/net/**"], allow: [] },
      { id: "L1_Services", rank: 1, globs: ["src/services/**"], allow: ["L0_Core"] },
      { id: "L2_App", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Services"] },
    ],
    ...extra,
  };
}

// ============================================================================
// 1. Top-level `gateways` (Single-Gateway / Approved-Owner Enforcement)
// ============================================================================

test("gateways Python: RED bypass (imports + stripped pattern + cache), GREEN owner/tests/comments, gateway_zero_owner unbaselinable, exceptions + stale", () => {
  const dir = makeTempDir("tectum-gw-py-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/net/__init__.py": "",
      "pkg/net/http_client.py": [
        "import requests",
        "def fetch(url: str) -> str:",
        "    return str(requests.get(url))",
        "",
      ].join("\n"),
      "pkg/services/__init__.py": "",
      "pkg/services/clean.py": [
        "from pkg.net.http_client import fetch",
        "# requests.get('ignored in comment')",
        "DOC = 'requests.post(ignored in string)'",
        "def run() -> str:",
        "    return fetch('https://example.com')",
        "",
      ].join("\n"),
      "pkg/services/test_http_extra.py": [
        "import requests",
        "def test_ok():",
        "    assert requests.get is not None",
        "",
      ].join("\n"),
      "tests/test_http.py": [
        "import requests",
        "def test_direct():",
        "    assert requests.post is not None",
        "",
      ].join("\n"),
    });

    const gwRule = {
      name: "safe-http-gateway",
      owners: ["pkg/net/http_client.py"],
      scopes: ["L0_Core", "L1_Services", "L2_App"],
      forbidden_imports: "^(?:requests|httpx|urllib\\.request)$",
      pattern: "\\brequests\\.(?:get|post)\\b",
    };

    // GREEN: owner, clean consumer with comment/string mentions, and tests all pass (also warm cache)
    const green = evaluateContract(dir, basePyContract({ gateways: [gwRule] }), { useCache: true });
    assert.equal(green.ok, true, JSON.stringify(green.violations));

    // RED 1: non-owner imports requests & calls requests.post
    writeFiles(dir, {
      "pkg/services/bypass.py": [
        "import requests",
        "import httpx",
        "def bad() -> str:",
        "    return str(requests.post('https://evil.example'))",
        "",
      ].join("\n"),
    });
    const red = evaluateContract(dir, basePyContract({ gateways: [gwRule] }), { useCache: true });
    assert.equal(red.ok, false);
    const bypassV = red.violations.find((v) => v.rule === "gateway_bypass" && v.detail.includes("pkg/services/bypass.py"));
    assert.ok(bypassV, JSON.stringify(red.violations));
    assert.ok(bypassV.detail.includes("safe-http-gateway"), bypassV.detail);
    assert.ok(bypassV.detail.includes("FIX: Route through approved gateway owner(s) [pkg/net/http_client.py]"), bypassV.detail);

    // RED 2: pattern-only bypass via cached graph (stripped text must be preserved for gateways[].scopes!)
    writeFiles(dir, {
      "pkg/services/pat_only.py": [
        "def sneaky(requests):",
        "    return requests.get('https://x')",
        "",
      ].join("\n"),
    });
    const patOnlyContract = basePyContract({
      gateways: [{ name: "pat-gw", owners: ["pkg/net/http_client.py"], scopes: ["L1_Services"], pattern: "\\brequests\\.get\\b" }],
    });
    const redPatFirst = evaluateContract(dir, patOnlyContract, { useCache: true });
    assert.ok(redPatFirst.violations.some((v) => v.rule === "gateway_bypass" && v.detail.includes("pkg/services/pat_only.py")), JSON.stringify(redPatFirst.violations));
    const redPatCached = evaluateContract(dir, patOnlyContract, { useCache: true });
    assert.ok(redPatCached.violations.some((v) => v.rule === "gateway_bypass" && v.detail.includes("pkg/services/pat_only.py")), JSON.stringify(redPatCached.violations));
    fs.rmSync(path.join(dir, "pkg/services/pat_only.py"));

    // Scoped exception suppresses listed imports/patterns, flags unexcepted import, and catches stale entry
    const scopedPartial = evaluateContract(
      dir,
      basePyContract({
        gateways: [gwRule],
        exceptions: {
          gateways: [
            { rule: "safe-http-gateway", file: "pkg/services/bypass.py", allowed_imports: ["requests"], allowed_patterns: ["requests.post"] },
          ],
        },
      }),
      { useCache: false },
    );
    assert.equal(scopedPartial.ok, false);
    assert.ok(
      scopedPartial.violations.some((v) => v.rule === "gateway_bypass" && v.detail.includes("unexcepted import 'httpx'")),
      JSON.stringify(scopedPartial.violations),
    );

    const scopedFull = evaluateContract(
      dir,
      basePyContract({
        gateways: [gwRule],
        exceptions: {
          gateways: [
            {
              rule: "safe-http-gateway",
              file: "pkg/services/bypass.py",
              allowed_imports: ["requests", "httpx"],
              allowed_patterns: ["requests.post"],
              reason: "legacy migration",
            },
          ],
        },
      }),
      { useCache: false },
    );
    assert.equal(scopedFull.ok, true, JSON.stringify(scopedFull.violations));
    assert.equal(scopedFull.debtCounts.gateways, 1);

    // Unused entry in allowed_imports -> stale_exception
    const staleScoped = evaluateContract(
      dir,
      basePyContract({
        gateways: [gwRule],
        exceptions: {
          gateways: [
            {
              rule: "safe-http-gateway",
              file: "pkg/services/bypass.py",
              allowed_imports: ["requests", "httpx", "urllib.request"],
              allowed_patterns: ["requests.post"],
            },
          ],
        },
      }),
      { useCache: false },
    );
    assert.ok(
      staleScoped.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("urllib.request")),
      JSON.stringify(staleScoped.violations),
    );

    // Remove bypass file -> whole exception becomes stale_exception
    fs.rmSync(path.join(dir, "pkg/services/bypass.py"));
    const staleWhole = evaluateContract(
      dir,
      basePyContract({
        gateways: [gwRule],
        exceptions: { gateways: [{ rule: "safe-http-gateway", file: "pkg/services/bypass.py" }] },
      }),
      { useCache: false },
    );
    assert.ok(
      staleWhole.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("exceptions.gateways[0]")),
      JSON.stringify(staleWhole.violations),
    );

    // gateway_zero_owner fails closed and is UNBASELINABLE
    const zeroOwner = evaluateContract(
      dir,
      basePyContract({
        gateways: [{ ...gwRule, owners: ["pkg/net/nonexistent.py"] }],
      }),
      { useCache: false },
    );
    assert.equal(zeroOwner.ok, false);
    assert.ok(
      zeroOwner.violations.some((v) => v.rule === "gateway_zero_owner" && v.detail.includes("pkg/net/nonexistent.py")),
      JSON.stringify(zeroOwner.violations),
    );
    assert.equal(UNBASELINABLE_RULES.has("gateway_zero_owner"), true);
    assert.deepEqual(buildBaselinePayload([{ rule: "gateway_zero_owner", detail: "gateways['x'] owner glob 'missing'" }]).violations, {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("gateways TypeScript: RED bypass (imports + stripped pattern), GREEN owner/tests/comments, exceptions + stale", () => {
  const dir = makeTempDir("tectum-gw-ts-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      "src/net/http.ts": [
        "import http from 'node:http';",
        "export function fetchUrl(u: string): unknown { return [http, fetch(u)]; }",
        "",
      ].join("\n"),
      "src/services/clean.ts": [
        "import { fetchUrl } from '../net/http';",
        "// fetch('ignored in comment')",
        "export const NOTE = 'fetch(ignored in string)';",
        "export function loadData(): unknown { return fetchUrl('https://example.com'); }",
        "",
      ].join("\n"),
      "src/services/clean.test.ts": [
        "import http from 'node:http';",
        "export const t = [http, () => fetch('https://test.local')];",
        "",
      ].join("\n"),
    });

    const gwRule = {
      name: "ts-http-gateway",
      owners: ["src/net/http.ts"],
      scopes: ["L0_Core", "L1_Services", "L2_App"],
      forbidden_imports: "^(?:node:http|http|undici)$",
      pattern: "\\bfetch\\s*\\(",
    };

    const green = evaluateContract(dir, baseTsContract({ gateways: [gwRule] }), { useCache: false });
    assert.equal(green.ok, true, JSON.stringify(green.violations));

    writeFiles(dir, {
      "src/services/rogue.ts": [
        "import http from 'node:http';",
        "export function rogue(u: string): unknown { return [http, fetch(u)]; }",
        "",
      ].join("\n"),
    });
    const red = evaluateContract(dir, baseTsContract({ gateways: [gwRule] }), { useCache: false });
    assert.equal(red.ok, false);
    assert.ok(
      red.violations.some((v) => v.rule === "gateway_bypass" && v.detail.includes("src/services/rogue.ts") && v.detail.includes("src/net/http.ts")),
      JSON.stringify(red.violations),
    );

    const excepted = evaluateContract(
      dir,
      baseTsContract({
        gateways: [gwRule],
        exceptions: {
          gateways: [{ rule: "ts-http-gateway", file: "src/services/rogue.ts", allowed_imports: ["node:http"], allowed_patterns: ["fetch("] }],
        },
      }),
      { useCache: false },
    );
    assert.equal(excepted.ok, true, JSON.stringify(excepted.violations));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. `data_boundaries.forbid_write_only_state`
// ============================================================================

test("write_only_state Python: RED write-only (incl. test-only reader), GREEN diverse read patterns (incl. cross-file .get/attr + nested fn), exceptions + stale", () => {
  const dir = makeTempDir("tectum-wos-py-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/core/__init__.py": "",
      "pkg/core/store.py": [
        "DEAD_AUDIT: list[str] = []",
        "READ_SUBSCRIPT: dict[str, int] = {}",
        "READ_GET: dict[str, int] = {}",
        "READ_ITER: list[str] = []",
        "READ_LEN: list[int] = []",
        "READ_IN: set[str] = set()",
        "READ_RETURN: dict[str, str] = {}",
        "READ_NESTED: list[int] = []",
        "",
        "def write_all() -> None:",
        "    DEAD_AUDIT.append('entry')",
        "    READ_SUBSCRIPT['a'] = 1",
        "    READ_GET['b'] = 2",
        "    READ_ITER.append('x')",
        "    READ_LEN.append(1)",
        "    READ_IN.add('k')",
        "    READ_RETURN['r'] = 'ok'",
        "    READ_NESTED.append(9)",
        "",
        "def read_local() -> tuple[int, int, bool, dict[str, str], int]:",
        "    val = READ_SUBSCRIPT['a']",
        "    items = [x for x in READ_ITER]",
        "    count = len(READ_LEN) + len(items)",
        "    present = 'k' in READ_IN",
        "    def inner() -> int:",
        "        return READ_NESTED[0]",
        "    return val, count, present, READ_RETURN, inner()",
        "",
      ].join("\n"),
      "pkg/services/__init__.py": "",
      "pkg/services/consumer.py": [
        "from pkg.core.store import READ_GET, write_all, read_local",
        "def run() -> int:",
        "    write_all()",
        "    read_local()",
        "    return READ_GET.get('b', 0)",
        "",
      ].join("\n"),
      "tests/test_store.py": [
        "from pkg.core.store import DEAD_AUDIT",
        "def test_only_reader():",
        "    assert len(DEAD_AUDIT) >= 0",
        "",
      ].join("\n"),
    });

    const contract = basePyContract({ data_boundaries: { forbid_write_only_state: true } });
    const red = evaluateContract(dir, contract, { useCache: false });
    assert.equal(red.ok, false);
    const wos = red.violations.filter((v) => v.rule === "write_only_state");
    assert.equal(wos.length, 1, `expected ONLY DEAD_AUDIT to fire, got: ${JSON.stringify(wos)}`);
    assert.ok(wos[0]!.detail.includes("DEAD_AUDIT") && wos[0]!.detail.includes("pkg/core/store.py") && wos[0]!.detail.includes("0 production readers"), wos[0]!.detail);

    // Exception with `"state"` alias suppresses it
    const excepted = evaluateContract(
      dir,
      basePyContract({
        data_boundaries: { forbid_write_only_state: true },
        exceptions: { write_only_state: [{ state: "DEAD_AUDIT", file: "pkg/core/store.py" }] },
      }),
      { useCache: false },
    );
    assert.equal(excepted.ok, true, JSON.stringify(excepted.violations));
    assert.equal(excepted.debtCounts.write_only_state, 1);

    // Wire a production reader -> exception becomes stale_exception
    writeFiles(dir, {
      "pkg/services/consumer.py": [
        "from pkg.core.store import DEAD_AUDIT, READ_GET, write_all, read_local",
        "def run() -> int:",
        "    write_all()",
        "    read_local()",
        "    return (READ_GET.get('b', 0) or 0) + len(DEAD_AUDIT)",
        "",
      ].join("\n"),
    });
    const stale = evaluateContract(
      dir,
      basePyContract({
        data_boundaries: { forbid_write_only_state: true },
        exceptions: { write_only_state: [{ name: "DEAD_AUDIT", file: "pkg/core/store.py" }] },
      }),
      { useCache: false },
    );
    assert.ok(
      stale.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("exceptions.write_only_state[0]")),
      JSON.stringify(stale.violations),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("write_only_state TypeScript: RED write-only (incl. export default + test-only reader), GREEN diverse reads, exceptions + stale", () => {
  const dir = makeTempDir("tectum-wos-ts-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      "src/core/store.ts": [
        "export const deadCache = new Map<string, number>();",
        "export const liveMap = new Map<string, number>();",
        "export const liveList: string[] = [];",
        "export const liveObj: Record<string, number> = {};",
        "export const defaultDead = new Set<string>();",
        "export function writeAll(): void {",
        "  deadCache.set('k', 1);",
        "  liveMap.set('k', 2);",
        "  liveList.push('a');",
        "  liveObj['x'] = 3;",
        "  defaultDead.add('z');",
        "}",
        "export function readLocal(): number {",
        "  let n = liveObj['x'] ?? 0;",
        "  for (const x of liveList) n += x.length;",
        "  return n;",
        "}",
        "export default defaultDead;",
        "",
      ].join("\n"),
      "src/services/reader.ts": [
        "import * as store from '../core/store';",
        "export function run(): number {",
        "  store.writeAll();",
        "  return (store.liveMap.get('k') ?? 0) + store.readLocal();",
        "}",
        "",
      ].join("\n"),
      "tests/store.test.ts": [
        "import { deadCache } from '../src/core/store';",
        "export const testRead = () => deadCache.get('k');",
        "",
      ].join("\n"),
    });

    const contract = baseTsContract({ data_boundaries: { forbid_write_only_state: true } });
    const red = evaluateContract(dir, contract, { useCache: false });
    assert.equal(red.ok, false);
    const wos = red.violations.filter((v) => v.rule === "write_only_state");
    assert.equal(wos.length, 2, `expected ONLY deadCache & defaultDead, got: ${JSON.stringify(wos)}`);
    assert.ok(wos.some((v) => v.detail.includes("deadCache")), JSON.stringify(wos));
    assert.ok(wos.some((v) => v.detail.includes("defaultDead")), JSON.stringify(wos));

    const excepted = evaluateContract(
      dir,
      baseTsContract({
        data_boundaries: { forbid_write_only_state: true },
        exceptions: {
          write_only_state: [
            { name: "deadCache", file: "src/core/store.ts" },
            { state: "defaultDead", file: "src/core/store.ts" },
          ],
        },
      }),
      { useCache: false },
    );
    assert.equal(excepted.ok, true, JSON.stringify(excepted.violations));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. `hygiene.forbid_unused_exports_layers`
// ============================================================================

test("unused_export Python: RED dead, barrel-only, test-only, __main__-only, self-rec, @lru_cache; GREEN direct, barrel-consumed, same-file/table/cb, custom dec, doors, entry_doors", () => {
  const dir = makeTempDir("tectum-ue-py-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/core/__init__.py": [
        "from .calc import barrel_only_fn, used_via_barrel",
        "",
      ].join("\n"),
      "pkg/core/calc.py": [
        "from functools import lru_cache",
        "",
        "def _private_unused() -> int:",
        "    return 0",
        "",
        "def dead_compute(x: int) -> int:",
        "    return x + 1",
        "",
        "def barrel_only_fn(x: int) -> int:",
        "    return x + 2",
        "",
        "def test_only_fn(x: int) -> int:",
        "    return x + 3",
        "",
        "def main_guard_only_fn(x: int) -> int:",
        "    return x + 4",
        "",
        "def self_rec_dead(n: int) -> int:",
        "    return 0 if n <= 0 else self_rec_dead(n - 1)",
        "",
        "@lru_cache(maxsize=16)",
        "def cached_dead(x: int) -> int:",
        "    return x * 2",
        "",
        "def used_direct(x: int) -> int:",
        "    return same_file_helper(x) + list(map(cb_fn, [x]))[0]",
        "",
        "def used_via_barrel(x: int) -> int:",
        "    return x + 5",
        "",
        "def same_file_helper(x: int) -> int:",
        "    return x + 6",
        "",
        "def cb_fn(x: int) -> int:",
        "    return x + 7",
        "",
        "def table_fn(x: int) -> int:",
        "    return x + 8",
        "",
        "def mod_attr_ref_fn(x: int) -> int:",
        "    return x + 9",
        "",
        "HANDLERS = {'t': table_fn}",
        "",
        "def main() -> int:",
        "    return 0",
        "",
        "if __name__ == '__main__':",
        "    main_guard_only_fn(1)",
        "",
      ].join("\n"),
      "pkg/core/routes.py": [
        "def register(fn):",
        "    return fn",
        "",
        "@register",
        "def custom_decorated_handler() -> str:",
        "    return 'ok'",
        "",
        "class App:",
        "    def get(self, p: str):",
        "        return lambda fn: fn",
        "app = App()",
        "",
        "@app.get('/health')",
        "def health_endpoint() -> str:",
        "    return 'healthy'",
        "",
      ].join("\n"),
      "pkg/core/entry_script.py": [
        "# @capability: core.entry",
        "def entry_public_fn() -> int:",
        "    return 1",
        "",
      ].join("\n"),
      "pkg/app.py": [
        "import pkg.core.calc as calc_mod",
        "from pkg.core import used_via_barrel",
        "from pkg.core.calc import used_direct",
        "REF = calc_mod.mod_attr_ref_fn",
        "def run() -> int:",
        "    return used_direct(1) + used_via_barrel(2)",
        "",
      ].join("\n"),
      "tests/test_calc.py": [
        "from pkg.core.calc import test_only_fn",
        "def test_it():",
        "    assert test_only_fn(1) == 4",
        "",
      ].join("\n"),
    });

    const contract = basePyContract({
      capabilities: { "core.entry": { owner_layer: "L0_Core", single_owner: true } },
      entry_doors: ["pkg/core/entry_script.py"],
      hygiene: { forbid_unused_exports_layers: ["L0_Core", "L1_Services"] },
    });

    const red = evaluateContract(dir, contract, { useCache: false });
    assert.equal(red.ok, false);
    const ue = red.violations.filter((v) => v.rule === "unused_export");
    const flaggedSymbols = ue.map((v) => /public function '([^']+)'/.exec(v.detail)?.[1]).sort();
    assert.deepEqual(
      flaggedSymbols,
      ["barrel_only_fn", "cached_dead", "dead_compute", "main_guard_only_fn", "self_rec_dead", "test_only_fn"],
      JSON.stringify(ue),
    );
    assert.ok(ue.find((v) => v.detail.includes("barrel_only_fn"))!.detail.includes("barrel"), JSON.stringify(ue));
    assert.ok(ue.find((v) => v.detail.includes("test_only_fn"))!.detail.includes("tests"), JSON.stringify(ue));

    // Exception suppresses + stale_exception fires when unused
    const withExc = evaluateContract(
      dir,
      basePyContract({
        capabilities: { "core.entry": { owner_layer: "L0_Core", single_owner: true } },
        entry_doors: ["pkg/core/entry_script.py"],
        hygiene: { forbid_unused_exports_layers: ["L0_Core"] },
        exceptions: {
          unused_exports: [
            { file: "pkg/core/calc.py", symbol: "dead_compute" },
            { file: "pkg/core/calc.py", symbol: "used_direct" }, // stale!
          ],
        },
      }),
      { useCache: false },
    );
    assert.ok(!withExc.violations.some((v) => v.rule === "unused_export" && v.detail.includes("dead_compute")));
    assert.ok(
      withExc.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("exceptions.unused_exports[1]")),
      JSON.stringify(withExc.violations),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("unused_export TypeScript: RED dead, barrel-only (named + star), test-only, self-rec; GREEN direct, barrel-consumed, ns ref, default export, same-file/table/cb", () => {
  const dir = makeTempDir("tectum-ue-ts-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      "src/core/math.ts": [
        "function internalUnused(): number { return 0; }",
        "export function deadHelper(x: number): number { return x + internalUnused(); }",
        "export function barrelOnlyNamed(x: number): number { return x + 1; }",
        "export function testOnlyFn(x: number): number { return x + 2; }",
        "export function selfRecDead(n: number): number { return n <= 0 ? 0 : selfRecDead(n - 1); }",
        "export function usedDirect(x: number): number { return sameFileHelper(x) + [x].map(cbFn)[0]!; }",
        "export function usedViaBarrel(x: number): number { return x + 3; }",
        "export function sameFileHelper(x: number): number { return x + 4; }",
        "export function cbFn(x: number): number { return x + 5; }",
        "export function tableFn(x: number): number { return x + 6; }",
        "export function nsRefFn(x: number): number { return x + 7; }",
        "export const TABLE = { t: tableFn };",
        "export function main(): number { return 0; }",
        "",
      ].join("\n"),
      "src/core/extra.ts": [
        "export function starBarrelDead(): number { return 1; }",
        "export function starBarrelLive(): number { return 2; }",
        "",
      ].join("\n"),
      "src/core/def.ts": [
        "export default function defaultExportedLive(): number { return 42; }",
        "",
      ].join("\n"),
      "src/core/index.ts": [
        "export { barrelOnlyNamed, usedViaBarrel } from './math';",
        "export * from './extra';",
        "",
      ].join("\n"),
      "src/app.ts": [
        "import * as mathMod from './core/math';",
        "import { usedDirect } from './core/math';",
        "import { usedViaBarrel, starBarrelLive } from './core';",
        "import defaultExportedLive from './core/def';",
        "export const REF = mathMod.nsRefFn;",
        "export function run(): number { return usedDirect(1) + usedViaBarrel(2) + starBarrelLive() + defaultExportedLive(); }",
        "",
      ].join("\n"),
      "tests/math.test.ts": [
        "import { testOnlyFn } from '../src/core/math';",
        "export const t = testOnlyFn(1);",
        "",
      ].join("\n"),
    });

    const contract = baseTsContract({
      hygiene: { forbid_unused_exports_layers: ["L0_Core", "L1_Services"] },
    });
    const red = evaluateContract(dir, contract, { useCache: false });
    assert.equal(red.ok, false);
    const ue = red.violations.filter((v) => v.rule === "unused_export");
    const flagged = ue.map((v) => /public function '([^']+)'/.exec(v.detail)?.[1]).sort();
    assert.deepEqual(
      flagged,
      ["barrelOnlyNamed", "deadHelper", "selfRecDead", "starBarrelDead", "testOnlyFn"],
      JSON.stringify(ue),
    );
    assert.ok(ue.find((v) => v.detail.includes("barrelOnlyNamed"))!.detail.includes("barrel"), JSON.stringify(ue));
    assert.ok(ue.find((v) => v.detail.includes("testOnlyFn"))!.detail.includes("tests"), JSON.stringify(ue));

    // Exception + stale_exception
    const excRes = evaluateContract(
      dir,
      baseTsContract({
        hygiene: { forbid_unused_exports_layers: ["L0_Core"] },
        exceptions: {
          unused_exports: [
            { file: "src/core/math.ts", symbol: "deadHelper" },
            { file: "src/core/math.ts", symbol: "usedDirect" },
          ],
        },
      }),
      { useCache: false },
    );
    assert.ok(!excRes.violations.some((v) => v.rule === "unused_export" && v.detail.includes("deadHelper")));
    assert.ok(excRes.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("usedDirect")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. `hygiene.forbid_dead_default_flags_layers`
// ============================================================================

test("dead_default_flag Python: RED omitted/literal-False/kw-only/barrel/positional-False; GREEN True/var/positional/**kwargs/*args/callback/uncalled/decorated/non-bool; exceptions + stale", () => {
  const dir = makeTempDir("tectum-ddf-py-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/core/__init__.py": [
        "from .flags import compute_kw_only",
        "",
      ].join("\n"),
      "pkg/core/flags.py": [
        "def process_dead(x: int, enable_v2: bool = False) -> int:",
        "    return x + (1 if enable_v2 else 0)",
        "",
        "def compute_kw_only(x: int, *, use_gpu: bool = False) -> int:",
        "    return x + (2 if use_gpu else 0)",
        "",
        "def pos_false_dead(x: int, strict: bool = False) -> int:",
        "    return x + (3 if strict else 0)",
        "",
        "def enabled_true(x: int, flag: bool = False) -> int:",
        "    return x + (1 if flag else 0)",
        "",
        "def enabled_dynamic(x: int, flag: bool = False) -> int:",
        "    return x + (1 if flag else 0)",
        "",
        "def enabled_pos(x: int, flag: bool = False) -> int:",
        "    return x + (1 if flag else 0)",
        "",
        "def enabled_kwargs(x: int, flag: bool = False) -> int:",
        "    return x + (1 if flag else 0)",
        "",
        "def enabled_varargs(x: int, flag: bool = False) -> int:",
        "    return x + (1 if flag else 0)",
        "",
        "def enabled_callback(x: int, flag: bool = False) -> int:",
        "    return x + (1 if flag else 0)",
        "",
        "def uncalled_fn(x: int, dead_uncalled: bool = False) -> int:",
        "    return x + (1 if dead_uncalled else 0)",
        "",
        "def non_false_defaults(x: int, a: bool = True, b: int = 0, c=None) -> int:",
        "    return x + int(a) + b + (0 if c is None else 1)",
        "",
        "def cli_cmd(fn):",
        "    return fn",
        "",
        "@cli_cmd",
        "def decorated_cmd(x: int, verbose: bool = False) -> int:",
        "    return x + (1 if verbose else 0)",
        "",
      ].join("\n"),
      "pkg/app.py": [
        "from pkg.core import compute_kw_only",
        "from pkg.core.flags import (",
        "    process_dead, pos_false_dead, enabled_true, enabled_dynamic,",
        "    enabled_pos, enabled_kwargs, enabled_varargs, enabled_callback,",
        "    non_false_defaults, decorated_cmd,",
        ")",
        "def submit(fn, arg):",
        "    return fn(arg)",
        "def run(cfg_flag: bool, opts: dict, args: list) -> int:",
        "    a = process_dead(1) + process_dead(2, enable_v2=False)",
        "    b = compute_kw_only(1)",
        "    c = pos_false_dead(1, False)",
        "    d = enabled_true(1, flag=True) + enabled_true(2)",
        "    e = enabled_dynamic(1, flag=cfg_flag)",
        "    f = enabled_pos(1, True)",
        "    g = enabled_kwargs(1, **opts)",
        "    h = enabled_varargs(*args)",
        "    i = submit(enabled_callback, 1) + enabled_callback(2)",
        "    j = non_false_defaults(1) + decorated_cmd(1)",
        "    return a + b + c + d + e + f + g + h + i + j",
        "",
      ].join("\n"),
      "tests/test_flags.py": [
        "from pkg.core.flags import process_dead",
        "def test_enables_in_test_only():",
        "    assert process_dead(1, enable_v2=True) == 2",
        "",
      ].join("\n"),
    });

    const contract = basePyContract({
      hygiene: { forbid_dead_default_flags_layers: ["L0_Core", "L1_Services"] },
    });
    const red = evaluateContract(dir, contract, { useCache: false });
    assert.equal(red.ok, false);
    const ddf = red.violations.filter((v) => v.rule === "dead_default_flag");
    const pairs = ddf.map((v) => {
      const m = /function '([^']+)' boolean flag '([^=]+)=False'/.exec(v.detail);
      return m ? `${m[1]}:${m[2]}` : v.detail;
    }).sort();
    assert.deepEqual(
      pairs,
      ["compute_kw_only:use_gpu", "pos_false_dead:strict", "process_dead:enable_v2"],
      JSON.stringify(ddf),
    );
    assert.ok(ddf.find((v) => v.detail.includes("process_dead"))!.detail.includes("across 2 production call site(s)"), JSON.stringify(ddf));

    // Exception suppresses + stale_exception fires when unused
    const excRes = evaluateContract(
      dir,
      basePyContract({
        hygiene: { forbid_dead_default_flags_layers: ["L0_Core"] },
        exceptions: {
          dead_default_flags: [
            { file: "pkg/core/flags.py", symbol: "process_dead", param: "enable_v2" },
            { file: "pkg/core/flags.py", symbol: "enabled_true", param: "flag" },
          ],
        },
      }),
      { useCache: false },
    );
    assert.ok(!excRes.violations.some((v) => v.rule === "dead_default_flag" && v.detail.includes("process_dead")));
    assert.ok(
      excRes.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("exceptions.dead_default_flags[1]")),
      JSON.stringify(excRes.violations),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("dead_default_flag TypeScript: RED positional/literal-false/options-object/barrel; GREEN true/var/spread/dynamic-opts/callback/uncalled; exceptions + stale", () => {
  const dir = makeTempDir("tectum-ddf-ts-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      "src/core/flags.ts": [
        "export interface QueryOpts { readonly retry?: boolean; readonly cache?: boolean; }",
        "export function formatDead(s: string, verbose = false): string { return verbose ? s.toUpperCase() : s; }",
        "export function queryOpts(id: string, { retry = false, cache = false }: QueryOpts = {}): string { return id + String(retry) + String(cache); }",
        "export function barrelFlagDead(x: number, fast = false): number { return fast ? x : x + 1; }",
        "export function enabledTrue(s: string, verbose = false): string { return verbose ? s : ''; }",
        "export function enabledVar(s: string, verbose = false): string { return verbose ? s : ''; }",
        "export function enabledSpread(s: string, verbose = false): string { return verbose ? s : ''; }",
        "export function enabledObjSpread(id: string, { retry = false }: QueryOpts = {}): string { return id + String(retry); }",
        "export function enabledDynObj(id: string, { retry = false }: QueryOpts = {}): string { return id + String(retry); }",
        "export function enabledCallback(s: string, verbose = false): string { return verbose ? s : ''; }",
        "export function uncalledDead(s: string, neverCalled = false): string { return neverCalled ? s : ''; }",
        "",
      ].join("\n"),
      "src/core/index.ts": [
        "export { barrelFlagDead } from './flags';",
        "",
      ].join("\n"),
      "src/app.ts": [
        "import { barrelFlagDead } from './core';",
        "import {",
        "  formatDead, queryOpts, enabledTrue, enabledVar, enabledSpread,",
        "  enabledObjSpread, enabledDynObj, enabledCallback, type QueryOpts,",
        "} from './core/flags';",
        "export function run(dynFlag: boolean, opts: QueryOpts, spreadArgs: [string, boolean]): string {",
        "  const a = formatDead('a') + formatDead('b', false);",
        "  const b = queryOpts('1') + queryOpts('2', { cache: true, retry: false });",
        "  const c = String(barrelFlagDead(1));",
        "  const d = enabledTrue('x', true) + enabledTrue('y');",
        "  const e = enabledVar('x', dynFlag);",
        "  const f = enabledSpread(...spreadArgs);",
        "  const g = enabledObjSpread('1', { ...opts });",
        "  const h = enabledDynObj('1', opts);",
        "  const i = ['a'].map((s) => enabledCallback(s)).join('') + ['b'].map(enabledCallback).join('');",
        "  return a + b + c + d + e + f + g + h + i;",
        "}",
        "",
      ].join("\n"),
      "tests/flags.test.ts": [
        "import { formatDead } from '../src/core/flags';",
        "export const t = formatDead('test', true);",
        "",
      ].join("\n"),
    });

    const contract = baseTsContract({
      hygiene: { forbid_dead_default_flags_layers: ["L0_Core", "L1_Services"] },
    });
    const red = evaluateContract(dir, contract, { useCache: false });
    assert.equal(red.ok, false);
    const ddf = red.violations.filter((v) => v.rule === "dead_default_flag");
    const pairs = ddf.map((v) => {
      const m = /function '([^']+)' boolean flag '([^=]+)=false'/.exec(v.detail);
      return m ? `${m[1]}:${m[2]}` : v.detail;
    }).sort();
    assert.deepEqual(
      pairs,
      ["barrelFlagDead:fast", "formatDead:verbose", "queryOpts:retry"],
      JSON.stringify(ddf),
    );
    assert.ok(ddf.find((v) => v.detail.includes("formatDead"))!.detail.includes("across 2 production call site(s)"), JSON.stringify(ddf));

    const excRes = evaluateContract(
      dir,
      baseTsContract({
        hygiene: { forbid_dead_default_flags_layers: ["L0_Core"] },
        exceptions: {
          dead_default_flags: [
            { file: "src/core/flags.ts", symbol: "formatDead", param: "verbose" },
            { file: "src/core/flags.ts", symbol: "queryOpts", param: "cache" }, // stale (cache IS enabled!)
          ],
        },
      }),
      { useCache: false },
    );
    assert.ok(!excRes.violations.some((v) => v.rule === "dead_default_flag" && v.detail.includes("formatDead")));
    assert.ok(
      excRes.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("exceptions.dead_default_flags[1]")),
      JSON.stringify(excRes.violations),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Fail-Closed Schema Validation & Anti-Weakening Ratchet for All 4 Gates
// ============================================================================

test("schema fail-closed validation rejects invalid gateways, forbid_write_only_state, forbid_unused_exports_layers, forbid_dead_default_flags_layers, and malformed exceptions", () => {
  const dir = makeTempDir("tectum-schema-wg-");
  try {
    writeFiles(dir, { "pkg/a.py": "def ok() -> int:\n    return 1\n" });

    const cases: readonly { readonly label: string; readonly contract: JsonObject; readonly rule: string }[] = [
      { label: "non-array gateways", contract: basePyContract({ gateways: {} }), rule: "contract_schema" },
      {
        label: "duplicate gateway name",
        contract: basePyContract({
          gateways: [
            { name: "g", owners: ["pkg/a.py"], scopes: ["L2_App"], forbidden_imports: "x" },
            { name: "g", owners: ["pkg/a.py"], scopes: ["L2_App"], forbidden_imports: "y" },
          ],
        }),
        rule: "contract_schema",
      },
      {
        label: "traversal in owners",
        contract: basePyContract({ gateways: [{ name: "g", owners: ["../a.py"], scopes: ["L2_App"], forbidden_imports: "x" }] }),
        rule: "contract_schema",
      },
      {
        label: "absolute path in owners",
        contract: basePyContract({ gateways: [{ name: "g", owners: ["/etc/passwd"], scopes: ["L2_App"], forbidden_imports: "x" }] }),
        rule: "contract_schema",
      },
      {
        label: "unknown layer in scopes",
        contract: basePyContract({ gateways: [{ name: "g", owners: ["pkg/a.py"], scopes: ["L_Unknown"], forbidden_imports: "x" }] }),
        rule: "contract_schema",
      },
      {
        label: "gateway missing both forbidden_imports and pattern",
        contract: basePyContract({ gateways: [{ name: "g", owners: ["pkg/a.py"], scopes: ["L2_App"] }] }),
        rule: "contract_schema",
      },
      {
        label: "invalid regex in gateway",
        contract: basePyContract({ gateways: [{ name: "g", owners: ["pkg/a.py"], scopes: ["L2_App"], pattern: "[unclosed" }] }),
        rule: "contract_schema",
      },
      {
        label: "non-bool forbid_write_only_state",
        contract: basePyContract({ data_boundaries: { forbid_write_only_state: "yes" } }),
        rule: "data_boundaries",
      },
      {
        label: "unknown layer in forbid_unused_exports_layers",
        contract: basePyContract({ hygiene: { forbid_unused_exports_layers: ["L_NoSuch"] } }),
        rule: "hygiene",
      },
      {
        label: "unknown layer in forbid_dead_default_flags_layers",
        contract: basePyContract({ hygiene: { forbid_dead_default_flags_layers: ["L_NoSuch"] } }),
        rule: "hygiene",
      },
      {
        label: "malformed exceptions.unused_exports",
        contract: basePyContract({ exceptions: { unused_exports: [{ file: "pkg/a.py" }] } }),
        rule: "contract_schema",
      },
      {
        label: "malformed exceptions.dead_default_flags",
        contract: basePyContract({ exceptions: { dead_default_flags: [{ file: "pkg/a.py", symbol: "ok" }] } }),
        rule: "contract_schema",
      },
    ];

    for (const c of cases) {
      const res = evaluateContract(dir, c.contract, { useCache: false });
      assert.equal(res.ok, false, `${c.label} must fail closed`);
      assert.ok(res.violations.some((v) => v.rule === c.rule), `${c.label}: expected ${c.rule}, got ${JSON.stringify(res.violations)}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("ratchet enforces monotonicity for gateways, forbid_write_only_state, forbid_unused_exports_layers, forbid_dead_default_flags_layers, partitions, and exceptions", () => {
  const base: JsonObject = {
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["pkg"],
    layers: [
      { id: "L0_Core", rank: 0, globs: ["pkg/core/**"], allow: [] },
      { id: "L1_Services", rank: 1, globs: ["pkg/services/**"], allow: ["L0_Core"] },
      { id: "L2_App", rank: 2, globs: ["pkg/**"], allow: ["L0_Core", "L1_Services"] },
    ],
    gateways: [
      {
        name: "http-gw",
        owners: ["pkg/core/http.py", "pkg/core/http_alt.py"],
        scopes: ["L0_Core", "L1_Services"],
        forbidden_imports: "^requests$",
        pattern: "\\brequests\\.get\\b",
      },
    ],
    data_boundaries: {
      forbid_write_only_state: true,
    },
    hygiene: {
      forbid_unused_exports_layers: ["L0_Core"],
      forbid_dead_default_flags_layers: ["L0_Core"],
    },
    exceptions: {
      gateways: [{ rule: "http-gw", file: "pkg/services/old.py", allowed_imports: ["requests"] }],
      write_only_state: [{ name: "OLD_BUF", file: "pkg/core/buf.py" }],
      unused_exports: [{ file: "pkg/core/old.py", symbol: "legacy" }],
      dead_default_flags: [{ file: "pkg/core/old.py", symbol: "run", param: "v2" }],
    },
  };
  const oldJson = JSON.stringify(base);
  const mutate = (fn: (c: JsonObject) => void): string[] => {
    const copy = JSON.parse(oldJson) as JsonObject;
    fn(copy);
    return checkContractRatchet(oldJson, JSON.stringify(copy));
  };

  // --- BLOCKED weakenings ---
  assert.ok(mutate((c) => { c.gateways = []; }).length > 0, "deleting gateway must be blocked");
  assert.ok(mutate((c) => { (c.gateways as JsonObject[])[0]!.forbidden_imports = "^httpx$"; }).length > 0, "mutating forbidden_imports must be blocked");
  assert.ok(mutate((c) => { (c.gateways as JsonObject[])[0]!.pattern = "\\bhttpx\\.get\\b"; }).length > 0, "mutating pattern must be blocked");
  assert.ok(mutate((c) => { ((c.gateways as JsonObject[])[0]!.owners as string[]).push("pkg/services/sneaky.py"); }).length > 0, "growing gateway owners must be blocked");
  assert.ok(mutate((c) => { (c.gateways as JsonObject[])[0]!.owners = []; }).length > 0, "emptying gateway owners must be blocked");
  assert.ok(mutate((c) => { (c.gateways as JsonObject[])[0]!.scopes = ["L0_Core"]; }).length > 0, "shrinking gateway scopes must be blocked");
  assert.ok(mutate((c) => { ((c.exceptions as JsonObject).gateways as JsonObject[]).push({ rule: "http-gw", file: "pkg/services/new.py" }); }).length > 0, "adding gateway exception must be blocked");
  assert.ok(mutate((c) => { (((c.exceptions as JsonObject).gateways as JsonObject[])[0]!.allowed_imports as string[]).push("httpx"); }).length > 0, "widening gateway exception allowed_imports must be blocked");
  assert.ok(mutate((c) => { delete ((c.exceptions as JsonObject).gateways as JsonObject[])[0]!.allowed_imports; }).length > 0, "removing gateway exception scoping must be blocked");

  assert.ok(mutate((c) => { (c.data_boundaries as JsonObject).forbid_write_only_state = false; }).length > 0, "disabling forbid_write_only_state must be blocked");
  assert.ok(mutate((c) => { ((c.exceptions as JsonObject).write_only_state as JsonObject[]).push({ name: "NEW", file: "pkg/core/x.py" }); }).length > 0, "adding write_only_state exception must be blocked");

  assert.ok(mutate((c) => { (c.hygiene as JsonObject).forbid_unused_exports_layers = []; }).length > 0, "shrinking forbid_unused_exports_layers must be blocked");
  assert.ok(mutate((c) => { ((c.exceptions as JsonObject).unused_exports as JsonObject[]).push({ file: "pkg/core/x.py", symbol: "fn" }); }).length > 0, "adding unused_exports exception must be blocked");

  assert.ok(mutate((c) => { (c.hygiene as JsonObject).forbid_dead_default_flags_layers = []; }).length > 0, "shrinking forbid_dead_default_flags_layers must be blocked");
  assert.ok(mutate((c) => { ((c.exceptions as JsonObject).dead_default_flags as JsonObject[]).push({ file: "pkg/core/x.py", symbol: "fn", param: "f" }); }).length > 0, "adding dead_default_flags exception must be blocked");

  // --- ALLOWED tightenings ---
  assert.deepEqual(
    mutate((c) => {
      // Shrink gateway owners, expand scopes, add new gateway, add layers to unused/dead-flag, delete exceptions
      (c.gateways as JsonObject[])[0]!.owners = ["pkg/core/http.py"];
      (c.gateways as JsonObject[])[0]!.scopes = ["L0_Core", "L1_Services", "L2_App"];
      (c.gateways as JsonObject[]).push({ name: "exec-gw", owners: ["pkg/core/exec.py"], scopes: ["L1_Services"], forbidden_imports: "^subprocess$" });
      (c.hygiene as JsonObject).forbid_unused_exports_layers = ["L0_Core", "L1_Services"];
      (c.hygiene as JsonObject).forbid_dead_default_flags_layers = ["L0_Core", "L1_Services"];
      (c.exceptions as JsonObject).gateways = [];
      (c.exceptions as JsonObject).write_only_state = [];
      (c.exceptions as JsonObject).unused_exports = [];
      (c.exceptions as JsonObject).dead_default_flags = [];
    }),
    [],
  );

  // --- Partition-aware expansion across gateways.scopes, forbid_unused_exports_layers, forbid_dead_default_flags_layers ---
  const partitionOk = mutate((c) => {
    c.layers = [
      { id: "L0_Core_A", rank: 0, globs: ["pkg/core/a/**"], allow: [] },
      { id: "L0_Core_B", rank: 0, globs: ["pkg/core/**"], allow: ["L0_Core_A"] },
      { id: "L1_Services", rank: 1, globs: ["pkg/services/**"], allow: ["L0_Core_A", "L0_Core_B"] },
      { id: "L2_App", rank: 2, globs: ["pkg/**"], allow: ["L0_Core_A", "L0_Core_B", "L1_Services"] },
    ];
    (c.gateways as JsonObject[])[0]!.scopes = ["L0_Core_A", "L0_Core_B", "L1_Services"];
    (c.hygiene as JsonObject).forbid_unused_exports_layers = ["L0_Core_A", "L0_Core_B"];
    (c.hygiene as JsonObject).forbid_dead_default_flags_layers = ["L0_Core_A", "L0_Core_B"];
  });
  assert.deepEqual(partitionOk, [], `valid partition must pass ratchet: ${JSON.stringify(partitionOk)}`);

  const partitionDropChild = mutate((c) => {
    c.layers = [
      { id: "L0_Core_A", rank: 0, globs: ["pkg/core/a/**"], allow: [] },
      { id: "L0_Core_B", rank: 0, globs: ["pkg/core/**"], allow: ["L0_Core_A"] },
      { id: "L1_Services", rank: 1, globs: ["pkg/services/**"], allow: ["L0_Core_A", "L0_Core_B"] },
      { id: "L2_App", rank: 2, globs: ["pkg/**"], allow: ["L0_Core_A", "L0_Core_B", "L1_Services"] },
    ];
    // Drop L0_Core_B from all 3 layer-scoped gates -> all 3 MUST be caught!
    (c.gateways as JsonObject[])[0]!.scopes = ["L0_Core_A", "L1_Services"];
    (c.hygiene as JsonObject).forbid_unused_exports_layers = ["L0_Core_A"];
    (c.hygiene as JsonObject).forbid_dead_default_flags_layers = ["L0_Core_A"];
  });
  assert.ok(partitionDropChild.some((e) => e.includes("scopes")), JSON.stringify(partitionDropChild));
  assert.ok(partitionDropChild.some((e) => e.includes("forbid_unused_exports_layers")), JSON.stringify(partitionDropChild));
  assert.ok(partitionDropChild.some((e) => e.includes("forbid_dead_default_flags_layers")), JSON.stringify(partitionDropChild));
});

// ============================================================================
// 6. Audit Remediation RED-Proof Regression Tests (Fixes #1 - #15)
// ============================================================================

test("audit fixes #1, #8, #14, #15: entry_doors ratchet lock, unconditional exceptions.gateways validation, test-only gateway_zero_owner, clean gateway FIX message", () => {
  // #1: entry_doors must be non-growing when forbid_unused_exports_layers or forbid_dead_default_flags_layers is active
  for (const key of ["forbid_unused_exports_layers", "forbid_dead_default_flags_layers"] as const) {
    const oldC = JSON.stringify(basePyContract({ entry_doors: ["pkg/app.py"], hygiene: { [key]: ["L0_Core"] } }));
    const newC = JSON.stringify(basePyContract({ entry_doors: ["pkg/app.py", "pkg/core/bypass.py"], hygiene: { [key]: ["L0_Core"] } }));
    const errs = checkContractRatchet(oldC, newC);
    assert.ok(errs.some((e) => e.includes("entry_doors")), `expected entry_doors growth blocked under ${key}, got: ${JSON.stringify(errs)}`);
  }

  const dir = makeTempDir("tectum-audit-gw-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/net/client.py": "import requests\ndef ok(): return requests.get('x')\n",
      "pkg/services/bad.py": "import requests\ndef bad(): return requests.get('x')\n",
      "tests/test_only_owner.py": "import requests\ndef test_ok(): assert requests\n",
    });

    // #8: malformed exceptions.gateways must fail closed even when contract.gateways is omitted
    const malExc = evaluateContract(
      dir,
      basePyContract({
        exceptions: { gateways: [{ rule: "missing-gw", file: "pkg/services/bad.py", bogus_key: 1 }] },
      }),
      { useCache: false },
    );
    assert.equal(malExc.ok, false);
    assert.ok(
      malExc.violations.some((v) => v.rule === "contract_schema" && v.detail.includes("exceptions.gateways[0]")),
      JSON.stringify(malExc.violations),
    );

    // #14: owner glob matching ONLY a test file must fail closed with gateway_zero_owner
    const testOnlyOwner = evaluateContract(
      dir,
      basePyContract({
        gateways: [{ name: "http-gw", owners: ["tests/test_only_owner.py"], scopes: ["L1_Services"], forbidden_imports: "^requests$" }],
      }),
      { useCache: false },
    );
    assert.ok(
      testOnlyOwner.violations.some((v) => v.rule === "gateway_zero_owner" && v.detail.includes("tests/test_only_owner.py")),
      JSON.stringify(testOnlyOwner.violations),
    );

    // #15: clean gateway_bypass FIX message has no nested quotes
    const bypass = evaluateContract(
      dir,
      basePyContract({
        gateways: [{ name: "http-gw", owners: ["pkg/net/client.py"], scopes: ["L1_Services"], forbidden_imports: "^requests$" }],
      }),
      { useCache: false },
    );
    const v = bypass.violations.find((x) => x.rule === "gateway_bypass");
    assert.ok(v, JSON.stringify(bypass.violations));
    assert.ok(v.detail.includes("instead of direct imports 'requests'."), v.detail);
    assert.ok(!v.detail.includes("'imports '"), `nested quotes must not appear: ${v.detail}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("audit fixes #2, #3, #4, #9, #12, #13 (TS): arg-index isolation, undefined args, recursive self-call, renamed local export, block-scoped const/let, HOF wrappers", () => {
  const dir = makeTempDir("tectum-audit-ts-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      "src/core/ops.ts": [
        "export interface User { readonly id: number; readonly name?: string; }",
        "export interface Opts { readonly retry?: boolean; readonly cache?: boolean; }",
        "const memo = <T extends (...args: never[]) => unknown>(fn: T): T => fn;",
        "export function saveUser(u: User, dryRun = false): number { return dryRun ? 0 : u.id; }",
        "export function dualOpts(a: Opts, { retry = false }: Opts = {}): boolean { return Boolean(a.retry) || retry; }",
        "export function posUndef(s: string, flag = false, n = 0): number { return flag ? 1 : s.length + n; }",
        "export function objUndef(id: string, { retry = false }: Opts = {}): string { return id + String(retry); }",
        "export function fetchRetry(url: string, isRetry = false): string { return isRetry ? url : fetchRetry(url, true); }",
        "function implAliased(x: number, fast = false): number { return fast ? x : x + 1; }",
        "function implAliasedEnabled(x: number, fast = false): number { return fast ? x : x + 1; }",
        "export { implAliased as publicDeadFlag, implAliasedEnabled as publicEnabledFlag };",
        "export function blockHelper(x: number, flag = false): number { return flag ? x * 2 : x; }",
        "export const wrappedFn = memo((x: string, debug = false): string => (debug ? x.toUpperCase() : x));",
        "export function typeOnlyDead(x: number): number { return x; }",
        "",
      ].join("\n"),
      "src/core/sdk.ts": [
        "export function publicSdkEntry(x: number): number { return x + 1; }",
        "",
      ].join("\n"),
      "src/app.ts": [
        "import type { typeOnlyDead } from './core/ops';",
        "import {",
        "  saveUser, dualOpts, posUndef, objUndef, fetchRetry,",
        "  publicDeadFlag, publicEnabledFlag, blockHelper, wrappedFn,",
        "} from './core/ops';",
        "export type DeadRef = typeof typeOnlyDead;",
        "export function run(cond: boolean): number {",
        "  const base = { name: 'a' };",
        "  const a = saveUser({ ...base, id: 1 });",
        "  const b = dualOpts({ retry: true }, { retry: false }) ? 1 : 0;",
        "  const c = posUndef('hi', undefined, 2);",
        "  const d = objUndef('1', { retry: undefined }).length;",
        "  const e = fetchRetry('https://x').length;",
        "  const f = publicDeadFlag(1) + publicEnabledFlag(1, true);",
        "  if (cond) { const blockHelper = 42; if (blockHelper > 0) return a; }",
        "  const g = blockHelper(1, true);",
        "  const h = wrappedFn('ok').length;",
        "  return a + b + c + d + e + f + g + h;",
        "}",
        "",
      ].join("\n"),
    });

    const res = evaluateContract(
      dir,
      baseTsContract({
        public_api_boundary: { module_root: "src/core", allowed_public_globs: ["src/core/sdk.ts"] },
        hygiene: {
          forbid_unused_exports_layers: ["L0_Core"],
          forbid_dead_default_flags_layers: ["L0_Core"],
        },
      }),
      { useCache: false },
    );

    // #7 & #9 & #11: typeOnlyDead MUST be flagged unused_export; publicSdkEntry & implAliased/implAliasedEnabled MUST NOT
    const ueNames = res.violations
      .filter((v) => v.rule === "unused_export")
      .map((v) => /public function '([^']+)'/.exec(v.detail)?.[1])
      .sort();
    assert.deepEqual(ueNames, ["typeOnlyDead"], JSON.stringify(res.violations));

    // #2, #3, #4, #9, #12, #13: exact dead_default_flag set
    const ddfPairs = res.violations
      .filter((v) => v.rule === "dead_default_flag")
      .map((v) => {
        const m = /function '([^']+)' boolean flag '([^=]+)=false'/.exec(v.detail);
        return m ? `${m[1]}:${m[2]}` : v.detail;
      })
      .sort();
    assert.deepEqual(
      ddfPairs,
      [
        "dualOpts:retry",
        "implAliased:fast",
        "objUndef:retry",
        "posUndef:flag",
        "saveUser:dryRun",
        "wrappedFn:debug",
      ],
      JSON.stringify(res.violations.filter((v) => v.rule === "dead_default_flag")),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("audit fixes #4, #5, #6, #7, #10, #11 (Python & TS): read-and-mutate state, top-level/default/decorator/nested-class reads, TYPE_CHECKING FN, recursive self-call, inline module import, public_api_boundary", () => {
  const dir = makeTempDir("tectum-audit-py-");
  try {
    writeFiles(dir, {
      "pkg/__init__.py": "",
      "pkg/core/__init__.py": "",
      "pkg/core/state_cases.py": [
        "from types import MappingProxyType",
        "CONTROLS: dict[str, dict[str, int]] = {}",
        "QUEUE: list[int] = []",
        "TOP_REG: dict[str, int] = {}",
        "PUBLIC_VIEW = MappingProxyType(TOP_REG)",
        "DEF_REG: list[int] = []",
        "DEC_REG: list[int] = []",
        "NESTED_REG: list[int] = []",
        "TRUE_DEAD: list[int] = []",
        "",
        "def _tag(ref):",
        "    return lambda fn: fn",
        "",
        "def mutate_all() -> int:",
        "    bucket = CONTROLS.setdefault('s', {})",
        "    QUEUE.append(1)",
        "    val = QUEUE.pop()",
        "    TOP_REG['a'] = 1",
        "    DEF_REG.append(1)",
        "    DEC_REG.append(1)",
        "    NESTED_REG.append(1)",
        "    TRUE_DEAD.append(1)",
        "    return len(bucket) + val",
        "",
        "def with_default(items=DEF_REG) -> int:",
        "    return len(items)",
        "",
        "@_tag(DEC_REG)",
        "def decorated_user() -> int:",
        "    return 1",
        "",
        "class Outer:",
        "    class Inner:",
        "        def read_nested(self) -> int:",
        "            return NESTED_REG[0]",
        "",
      ].join("\n"),
      "pkg/core/wiring_cases.py": [
        "def fetch_retry(url: str, retry: bool = False) -> str:",
        "    return url if retry else fetch_retry(url, retry=True)",
        "",
        "def inline_mod_fn(x: int, fast: bool = False) -> int:",
        "    return x if fast else x + 1",
        "",
        "def tc_only_dead(x: int) -> int:",
        "    return x",
        "",
      ].join("\n"),
      "pkg/core/sdk_api.py": [
        "def sdk_exported_fn(x: int) -> int:",
        "    return x + 1",
        "",
      ].join("\n"),
      "pkg/app.py": [
        "from typing import TYPE_CHECKING",
        "if TYPE_CHECKING:",
        "    from pkg.core.wiring_cases import tc_only_dead",
        "from pkg.core.state_cases import mutate_all, with_default, decorated_user, Outer",
        "from pkg.core.wiring_cases import fetch_retry, inline_mod_fn",
        "def run() -> int:",
        "    import pkg.core.wiring_cases as wm",
        "    return mutate_all() + with_default() + decorated_user() + Outer.Inner().read_nested() + len(fetch_retry('u')) + inline_mod_fn(1) + wm.inline_mod_fn(2, fast=True)",
        "",
      ].join("\n"),
    });

    const pyRes = evaluateContract(
      dir,
      basePyContract({
        public_api_boundary: { module_root: "pkg/core", allowed_public_globs: ["pkg/core/sdk_api.py"] },
        data_boundaries: { forbid_write_only_state: true },
        hygiene: {
          forbid_unused_exports_layers: ["L0_Core"],
          forbid_dead_default_flags_layers: ["L0_Core"],
        },
      }),
      { useCache: false },
    );

    // #5 & #6: ONLY TRUE_DEAD must fire write_only_state
    const wos = pyRes.violations.filter((v) => v.rule === "write_only_state");
    assert.equal(wos.length, 1, `expected ONLY TRUE_DEAD, got: ${JSON.stringify(wos)}`);
    assert.ok(wos[0]!.detail.includes("TRUE_DEAD"), wos[0]!.detail);

    // #7 & #11: tc_only_dead MUST fire unused_export; sdk_exported_fn MUST NOT
    const ueNames = pyRes.violations
      .filter((v) => v.rule === "unused_export")
      .map((v) => /public function '([^']+)'/.exec(v.detail)?.[1]);
    assert.deepEqual(ueNames, ["tc_only_dead"], JSON.stringify(pyRes.violations));

    // #4 & #10: neither fetch_retry (self-call enables retry=True) nor inline_mod_fn (inline module import) may FP
    const ddf = pyRes.violations.filter((v) => v.rule === "dead_default_flag");
    assert.deepEqual(ddf, [], JSON.stringify(ddf));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // #5 TS read-and-mutate (pop/shift/splice) must not FP as write_only_state
  const tsDir = makeTempDir("tectum-audit-ts-wos-");
  try {
    writeFiles(tsDir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      "src/core/queues.ts": [
        "export const popQ: number[] = [];",
        "export const shiftQ: number[] = [];",
        "export const spliceQ: number[] = [];",
        "export const deadQ: number[] = [];",
        "export function step(): number {",
        "  popQ.push(1); shiftQ.push(2); spliceQ.push(3); deadQ.push(4);",
        "  return (popQ.pop() ?? 0) + (shiftQ.shift() ?? 0) + (spliceQ.splice(0, 1)[0] ?? 0);",
        "}",
        "",
      ].join("\n"),
    });
    const tsRes = evaluateContract(tsDir, baseTsContract({ data_boundaries: { forbid_write_only_state: true } }), { useCache: false });
    const wos = tsRes.violations.filter((v) => v.rule === "write_only_state");
    assert.equal(wos.length, 1, `expected ONLY deadQ, got: ${JSON.stringify(wos)}`);
    assert.ok(wos[0]!.detail.includes("deadQ"), wos[0]!.detail);
  } finally {
    fs.rmSync(tsDir, { recursive: true, force: true });
  }
});

test("re-audit fixes #1-#4: public_api_boundary ratchet lock under forbid_unused_exports_layers, target-file import type isolation, TS explicit this param, param-default inFn & switch case scoping", () => {
  // #1: ratchet MUST block introducing public_api_boundary or extra_public_api_boundaries with allowed_public_globs when forbid_unused_exports_layers is active
  const baseWithUnused = baseTsContract({
    hygiene: { forbid_unused_exports_layers: ["L0_Core"] },
  });
  const oldJson = JSON.stringify(baseWithUnused);

  const bypassPub = checkContractRatchet(
    oldJson,
    JSON.stringify({
      ...baseWithUnused,
      public_api_boundary: { module_root: "src/core", allowed_public_globs: ["src/core/**"] },
    }),
  );
  assert.ok(bypassPub.some((e) => e.includes("public_api_boundary") && e.includes("allowed_public_globs")), JSON.stringify(bypassPub));

  const bypassExtra = checkContractRatchet(
    oldJson,
    JSON.stringify({
      ...baseWithUnused,
      extra_public_api_boundaries: [{ module_root: "src/core", allowed_public_globs: ["src/core/**"] }],
    }),
  );
  assert.ok(bypassExtra.some((e) => e.includes("extra_public_api_boundaries") && e.includes("allowed_public_globs")), JSON.stringify(bypassExtra));

  // Duplicate module_root between public_api_boundary and extra_public_api_boundaries MUST be blocked
  const dupRoot = checkContractRatchet(
    JSON.stringify(baseTsContract({ public_api_boundary: { module_root: "src/core", allowed_public_globs: [] } })),
    JSON.stringify(baseTsContract({
      public_api_boundary: { module_root: "src/core", allowed_public_globs: [] },
      extra_public_api_boundaries: [{ module_root: "src/core", allowed_public_globs: [] }],
    })),
  );
  assert.ok(dupRoot.some((e) => e.includes("duplicates public_api_boundary.module_root")), JSON.stringify(dupRoot));

  // Strictly tightening: adding public_api_boundary with empty allowed_public_globs: [] IS allowed
  const tightPub = checkContractRatchet(
    oldJson,
    JSON.stringify({
      ...baseWithUnused,
      public_api_boundary: { module_root: "src/core", allowed_public_globs: [] },
    }),
  );
  assert.deepEqual(tightPub, [], JSON.stringify(tightPub));

  // #2, #3, #4: TS target-file import-type isolation, explicit `this` param offset, param-default inFn calls, and switch case scoping
  const dir = makeTempDir("tectum-reaudit-ts-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      "src/core/a.ts": [
        "export function collidingName(): number { return 1; }",
        "export function thisPosEnabled(this: unknown, x: string, strict = false): number { return strict ? x.length : 0; }",
        "export function thisPosDead(this: unknown, x: string, strict = false): number { return strict ? x.length : 0; }",
        "export function thisOptsEnabled(this: unknown, { retry = false }: { readonly retry?: boolean } = {}): boolean { return retry; }",
        "export function thisOptsDead(this: unknown, { retry = false }: { readonly retry?: boolean } = {}): boolean { return retry; }",
        "export function usesParamDefault(n = defaultInitCallee(1, true)): number { return n; }",
        "export function defaultInitCallee(x: number, flag = false): number { return flag ? x : 0; }",
        "export function switchHelper(x: number, flag = false): number { return flag ? x : 0; }",
        "",
      ].join("\n"),
      "src/core/b.ts": [
        "export function collidingName(): number { return 2; }",
        "",
      ].join("\n"),
      "src/app.ts": [
        "import type { collidingName } from './core/a';",
        "import { collidingName as liveB } from './core/b';",
        "import { thisPosEnabled, thisPosDead, thisOptsEnabled, thisOptsDead, defaultInitCallee, switchHelper, usesParamDefault } from './core/a';",
        "export type TypeRefA = typeof collidingName;",
        "export function run(kind: number): number {",
        "  const a = liveB();",
        "  const c = thisPosEnabled('hi', true) + thisPosDead('hi');",
        "  const d = (thisOptsEnabled({ retry: true }) ? 1 : 0) + (thisOptsDead({}) ? 1 : 0);",
        "  const e = defaultInitCallee(2) + usesParamDefault();",
        "  let s = 0;",
        "  switch (kind) {",
        "    case 1:",
        "      const switchHelper = 10;",
        "      s = switchHelper;",
        "      break;",
        "    default:",
        "      s = switchHelper(5, true);",
        "      break;",
        "  }",
        "  return a + c + d + e + s;",
        "}",
        "",
      ].join("\n"),
    });

    const res = evaluateContract(
      dir,
      baseTsContract({
        hygiene: {
          forbid_unused_exports_layers: ["L0_Core"],
          forbid_dead_default_flags_layers: ["L0_Core"],
        },
      }),
      { useCache: false },
    );

    // #2: src/core/a.ts::collidingName MUST be flagged unused_export even though src/core/b.ts::collidingName is value-imported!
    const ue = res.violations.filter((v) => v.rule === "unused_export");
    assert.equal(ue.length, 1, JSON.stringify(ue));
    assert.ok(ue[0]!.detail.includes("src/core/a.ts") && ue[0]!.detail.includes("collidingName"), ue[0]!.detail);

    // #3 & #4: ONLY thisPosDead:strict and thisOptsDead:retry fire; thisPosEnabled, thisOptsEnabled, defaultInitCallee, switchHelper all pass!
    const ddfPairs = res.violations
      .filter((v) => v.rule === "dead_default_flag")
      .map((v) => {
        const m = /function '([^']+)' boolean flag '([^=]+)=false'/.exec(v.detail);
        return m ? `${m[1]}:${m[2]}` : v.detail;
      })
      .sort();
    assert.deepEqual(ddfPairs, ["thisOptsDead:retry", "thisPosDead:strict"], JSON.stringify(res.violations));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
