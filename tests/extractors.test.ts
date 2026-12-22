import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createPythonExtractor } from "../src/extractors/languages/python/index.ts";
import { createTypeScriptExtractor } from "../src/extractors/languages/typescript/index.ts";
import { extractorsForContract } from "../src/extractors/registry.ts";

test("TypeScriptExtractor parses tricky TS 5.x/JSX/JS cleanly with zero hacks and flags real syntax errors", () => {
  const ex = createTypeScriptExtractor();

  // Official TS compiler handles all former tree-sitter quirks natively!
  for (const [code, fname] of [
    ['export interface Sub extends import("../secret").Base { extra: number; }\n', "a.ts"],
    ['export interface Sub2 extends import("./b1").A, import("./b2").B { x: number; }\n', "a.ts"],
    ['export const V = () => <div><span>A & B</span><span>C & D</span><span>E & F</span><span>G & H</span><span>I & J</span></div>;\n', "a.tsx"],
    ['export type * as NS from "./a";\n', "a.ts"],
    ['interface Box<in out T> { f(x: T): T; }\n', "a.ts"],
    ['export function add(a, b) { return a + b; }\n', "legacy.js"],
  ] as const) {
    const info = ex.parseSource(code, fname);
    assert.equal(info.parseError, null, `${fname}: ${info.parseError}`);
  }

  // `export interface Sub extends import("../secret").Base` preserves BOTH Sub AND ../secret import!
  const extInfo = ex.parseSource('export interface Sub extends import("../secret").Base { extra: number; }\n', "sub.ts");
  assert.ok(extInfo.imports.some((i) => i.module === "../secret" && i.typeOnly));
  assert.ok(extInfo.types.some((t) => t.name === "Sub" && t.access === "public"));

  // Real syntax error fails closed
  const bad = ex.parseSource("export function broken( { return 1;\n", "bad.ts");
  assert.ok(bad.parseError?.includes("SyntaxError"));

  // TS parity checks: silent catch, @ts-ignore without reason, private `_` import, unclosed setInterval, Object.prototype calls (`toString`)
  const hyg = ex.parseSource(
    [
      'import { _secret } from "./internal";',
      "// @ts-ignore",
      "export function leaky(x: number) {",
      "  const s = x.toString();",
      "  setInterval(() => { console.log(s); }, 1000);",
      "  try { return _secret(); } catch (e) { void 0; }",
      "}",
    ].join("\n"),
    "hyg.ts",
  );
  assert.equal(hyg.privateImports.length, 1);
  assert.equal(hyg.privateImports[0]!.name, "_secret");
  assert.equal(hyg.unclosedResources.length, 1);
  assert.equal(hyg.unclosedResources[0]!.resource, "setInterval");
  assert.equal(hyg.silentExcepts.length, 1);
  assert.ok(hyg.untypedAnyUsages.some((u) => u.kind === "@ts-ignore"));

  // Empty catch blocks with `allow-swallow` comments MUST be recognized (and trailing comments before `}`)
  const allowedSwallow = ex.parseSource(
    [
      "export function okSwallow(fn: () => void) {",
      "  try { fn(); } catch {",
      "    // allow-swallow: intentional empty block",
      "  }",
      "  try { fn(); } catch { /* allow-swallow: inline */ }",
      "  try { fn(); } catch {",
      "    void 0;",
      "    // allow-swallow: after last stmt before close brace",
      "  }",
      "}",
    ].join("\n"),
    "swallow.ts",
  );
  assert.equal(allowedSwallow.silentExcepts.length, 0, JSON.stringify(allowedSwallow.silentExcepts));

  // stripCommentsAndStrings masks mid-expression, empty-block, and JSX comments while preserving code across regex/templates/JSX
  const stripped = ex.stripCommentsAndStrings(
    [
      "export const a = 1 /* fetch('evil') */ + 2;",
      "export const re = /foo\\/\\/bar/g;",
      `export const tpl = \`hello \${a /* secret */} // inside-template\`;`,
      "export const V = () => <div>{/* hidden-jsx-comment */}<span>// literal-jsx</span></div>;",
    ].join("\n"),
    "demo.tsx",
  );
  assert.ok(!stripped.includes("evil"), stripped);
  assert.ok(!stripped.includes("secret"), stripped);
  assert.ok(!stripped.includes("hidden-jsx-comment"), stripped);
  assert.ok(!stripped.includes("literal-jsx"), stripped); // JsxText itself is masked by stripTsCommentsAndStrings
  assert.ok(stripped.includes("export const a = 1") && stripped.includes("+ 2;"), stripped);
  assert.ok(stripped.includes("export const V = () => <div>{"), stripped);

  // JSX text containing `// @ts-ignore` must NEVER be misclassified as a real JS comment
  const jsxTextInfo = ex.parseSource("export const Doc = () => <div>// @ts-ignore</div>;\n", "doc.tsx");
  assert.equal(jsxTextInfo.untypedAnyUsages.length, 0, JSON.stringify(jsxTextInfo.untypedAnyUsages));
});

test("TypeScriptExtractor extracts typed Dataflow: doors, cross-file calls, loop-I/O, and State readers/writers", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-ts-df-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/state"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/services"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/routes"), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, "src/state/session.ts"),
      [
        "export interface UserSession { readonly userId: string; readonly role: string; }",
        "export const sessionStore = new Map<string, UserSession>();",
        'export const ALLOWED_ROLES = new Set(["admin", "user"]);',
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/services/auth.ts"),
      [
        'import { ALLOWED_ROLES, sessionStore, type UserSession } from "../state/session";',
        "const ID_RE = /^[a-z0-9]+$/;",
        "export async function fetchProfile(userId: string): Promise<UserSession> {",
        '  const res = await fetch("https://example.com/" + userId);',
        "  const data = (await res.json()) as UserSession;",
        "  sessionStore.set(userId, data);",
        "  return data;",
        "}",
        "export function getCachedSession(userId: string): UserSession | undefined {",
        "  if (!ID_RE.exec(userId)) return undefined;",
        "  const hit = sessionStore.get(userId);",
        "  return hit && ALLOWED_ROLES.has(hit.role) ? hit : undefined;",
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/routes/users.ts"),
      [
        "#!/usr/bin/env node",
        'import { fetchProfile, getCachedSession } from "../services/auth";',
        'import { sessionStore } from "../state/session";',
        "declare const app: { get: (p: string, h: (ids: string[]) => Promise<unknown>) => void };",
        'app.get("/users", async (ids: string[]) => {',
        "  const out = [];",
        "  for (const id of ids) {",
        "    out.push(await fetchProfile(id));",
        "  }",
        "  sessionStore.clear();",
        "  return getCachedSession(ids[0] ?? '');",
        "});",
      ].join("\n"),
    );

    const ex = createTypeScriptExtractor();
    const contract = {
      languages: ["typescript"],
      scan_roots: ["src"],
      scan_extensions: [".ts"],
      layers: [
        { id: "L0_State", globs: ["src/state/**"], allow: [] },
        { id: "L1_Svc", globs: ["src/services/**"], allow: ["L0_State"] },
        { id: "L2_Routes", globs: ["src/routes/**"], allow: ["L0_State", "L1_Svc"] },
      ],
    };
    const batch = ex.extractBatch(tmp, ["src/state/session.ts", "src/services/auth.ts", "src/routes/users.ts"], contract);

    // 1) Doors detected (HTTP route + shebang CLI entrypoint)
    assert.ok(batch.doors.some((d) => d.kind === "api" && d.routeOrCommand === "GET /users"), JSON.stringify(batch.doors));
    assert.ok(batch.doors.some((d) => d.kind === "cli" && d.file === "src/routes/users.ts"), JSON.stringify(batch.doors));

    // 2) Cross-file typed CallEdge detected WITH inLoop=true, real Promise<UserSession> type (not `{}`), and http effect!
    const loopCall = batch.callEdges.find((c) => c.fromFile === "src/routes/users.ts" && c.toFile === "src/services/auth.ts" && c.toFn === "fetchProfile");
    assert.ok(loopCall, JSON.stringify(batch.callEdges));
    assert.equal(loopCall.inLoop, true);
    assert.equal(loopCall.isAsync, true);
    assert.equal(loopCall.returnType, "Promise<UserSession>");
    assert.ok(loopCall.effects.includes("http"), JSON.stringify(loopCall.effects));

    // 2b) RegExp.exec() inside getCachedSession MUST NOT be misclassified as subprocess `exec`!
    const cachedCall = batch.callEdges.find((c) => c.toFn === "getCachedSession");
    assert.ok(cachedCall && !cachedCall.effects.includes("exec"), JSON.stringify(cachedCall));

    // 3) StateNode tracks BOTH writers (auth.ts AND users.ts -> multi-writer!) and reader (auth.ts), while skipping read-only ALLOWED_ROLES!
    const st = batch.states.find((s) => s.name === "sessionStore");
    assert.ok(st, JSON.stringify(batch.states));
    assert.ok(!batch.states.some((s) => s.name === "ALLOWED_ROLES"), JSON.stringify(batch.states));
    const writerFiles = new Set(st.writers.map((w) => w.file));
    assert.deepEqual([...writerFiles].sort(), ["src/routes/users.ts", "src/services/auth.ts"]);
    assert.ok(st.readers.some((r) => r.file === "src/services/auth.ts" && r.fn === "getCachedSession"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("PythonExtractor batch-parses modules, resolves edges, hygiene, and doors in one spawn", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-py-ex-"));
  try {
    fs.mkdirSync(path.join(tmp, "src/pkg"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src/pkg/models.py"),
      [
        "from dataclasses import dataclass",
        "@dataclass(frozen=True)",
        "class Order:",
        "    order_id: str",
        "    total: float",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/pkg/app.py"),
      [
        "import sys",
        "from src.pkg.models import Order",
        "sys.path.insert(0, '/tmp')",
        "def run() -> Order:",
        "    try:",
        "        return Order('1', 2.0)",
        "    except Exception:",
        "        pass",
        'if __name__ == "__main__":',
        "    run()",
      ].join("\n"),
    );

    const ex = createPythonExtractor();
    const contract = {
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
    };
    const batch = ex.extractBatch(tmp, ["src/pkg/app.py", "src/pkg/models.py"], contract);
    assert.equal(batch.files["src/pkg/models.py"]!.parseError, null);
    assert.equal(batch.files["src/pkg/models.py"]!.types[0]!.isFrozenModel, true);
    assert.equal(batch.edges.length, 1);
    assert.equal(batch.edges[0]!.from, "src/pkg/app.py");
    assert.equal(batch.edges[0]!.to, "src/pkg/models.py");
    assert.equal(batch.files["src/pkg/app.py"]!.sysPathMutations.length, 1);
    assert.equal(batch.files["src/pkg/app.py"]!.silentExcepts.length, 1);
    assert.ok(batch.doors.some((d) => d.kind === "entrypoint"));
    assert.equal(extractorsForContract({ languages: ["typescript", "python"] }).length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
