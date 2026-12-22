import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadContract } from "../src/core/contract.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { renderCatalogSummary, renderFlow } from "../src/engine/views.ts";
import { createTypeScriptExtractor } from "../src/extractors/languages/typescript/index.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");

function baseContract(scanRoots: readonly string[] = ["src"]) {
  return {
    schema_version: 2,
    languages: ["typescript"],
    scan_roots: [...scanRoots],
    scan_extensions: [".ts", ".tsx"],
    layers: [{ id: "L0", rank: 0, globs: scanRoots.map((r) => `${r}/**`), allow: [] }],
  };
}

test("TS extractor effects: tagging precision (non-DB delete 0-FP, ratchet-layers checkLayers, axios.isAxiosError, globalThis/window.fetch)", () => {
  const ex = createTypeScriptExtractor();

  // 1) Verify on Tectum's OWN src/core/ratchet-layers.ts::checkLayers (childPool.delete MUST NOT be db_write)
  const selfContract = loadContract(REPO_ROOT);
  const selfBatch = ex.extractBatch(
    REPO_ROOT,
    ["src/core/contract.ts", "src/core/glob.ts", "src/core/graph.ts", "src/core/ir.ts", "src/core/ratchet-layers.ts"],
    selfContract,
  );
  const checkLayers = selfBatch.files["src/core/ratchet-layers.ts"]?.functions.find((f) => f.name === "checkLayers");
  assert.ok(checkLayers, "expected checkLayers function in src/core/ratchet-layers.ts");
  assert.ok(!checkLayers.effects.includes("db_write"), `checkLayers falsely tagged db_write: ${JSON.stringify(checkLayers.effects)}`);

  // 2) Synthetic precision/recall checks across non-DB deletes, real DB writes, axios predicates, and global fetch
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-ts01-"));
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src/effects.ts"),
      [
        "declare class Headers { delete(k: string): void; }",
        "declare class URLSearchParams { delete(k: string): void; }",
        "declare const axios: { isAxiosError: (e: unknown) => boolean; isCancel: (e: unknown) => boolean; get: (u: string) => Promise<void> };",
        "declare const httpClient: { delete: (u: string) => Promise<void> };",
        "declare const genericBag: { delete: (k: string) => void };",
        "declare const sessionStore: Map<string, string>;",
        "declare const reduxStore: { select: (s: string) => unknown };",
        "declare const prisma: { user: { delete: (q: unknown) => Promise<void>; upsert: (q: unknown) => Promise<void> } };",
        "declare const userRepo: { save: (u: unknown) => Promise<void> };",
        "declare const usersCollection: { insertOne: (u: unknown) => Promise<void>; deleteMany: (q: unknown) => Promise<void> };",
        "declare const conn: { execute: (sql: string) => Promise<void> };",
        "declare const window: { fetch: (u: string) => Promise<unknown> };",
        "export function nonDbDeletes(h: Headers, q: URLSearchParams) {",
        "  const setPool = new Set<string>(['a']);",
        "  setPool.delete('a');",
        "  const m = new Map<string, number>();",
        "  m.delete('k');",
        "  sessionStore.delete('k');",
        "  h.delete('x-token');",
        "  q.delete('page');",
        "  genericBag.delete('item');",
        "  return reduxStore.select('user');",
        "}",
        "export function httpDeleteOnly() {",
        "  return httpClient.delete('/items/1');",
        "}",
        "export function axiosPredicatesOnly(err: unknown) {",
        "  return axios.isAxiosError(err) || axios.isCancel(err);",
        "}",
        "export function axiosRealCall() {",
        "  return axios.get('https://example.com');",
        "}",
        "export function globalFetchCall() {",
        "  return globalThis.fetch('https://example.com');",
        "}",
        "export function windowFetchCall() {",
        "  return window.fetch('https://example.com');",
        "}",
        "export function realDbWrites() {",
        "  void prisma.user.delete({ where: { id: 1 } });",
        "  void userRepo.save({ id: 1 });",
        "  void usersCollection.insertOne({ id: 2 });",
        "  void usersCollection.deleteMany({});",
        "  return conn.execute('DELETE FROM users WHERE id = 1');",
        "}",
      ].join("\n"),
    );

    const batch = ex.extractBatch(tmp, ["src/effects.ts"], baseContract());
    const effsOf = (name: string) => batch.files["src/effects.ts"]!.functions.find((f) => f.name === name)?.effects ?? [];

    assert.deepEqual(effsOf("nonDbDeletes"), [], `unexpected effects on nonDbDeletes: ${JSON.stringify(effsOf("nonDbDeletes"))}`);
    assert.deepEqual(effsOf("httpDeleteOnly"), ["http"], `expected only [http] on httpClient.delete: ${JSON.stringify(effsOf("httpDeleteOnly"))}`);
    assert.deepEqual(effsOf("axiosPredicatesOnly"), [], `axios.isAxiosError/isCancel must not tag http: ${JSON.stringify(effsOf("axiosPredicatesOnly"))}`);
    assert.deepEqual(effsOf("axiosRealCall"), ["http"]);
    assert.deepEqual(effsOf("globalFetchCall"), ["http"]);
    assert.deepEqual(effsOf("windowFetchCall"), ["http"]);
    assert.ok(effsOf("realDbWrites").includes("db_write"), `expected db_write on realDbWrites: ${JSON.stringify(effsOf("realDbWrites"))}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TS extractor state: top-level array .map(...) is never classified as mutable global store while real stores/Maps/Sets are tracked", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-ts02-"));
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src/arrays.ts"),
      [
        'import { map } from "nanostores";',
        "declare function createStore<T>(init: T): T;",
        "declare function atom<T>(init: T): T;",
        "declare function signal<T>(init: T): T;",
        "declare function writable<T>(init: T): T;",
        'const RAW = ["a", "b"];',
        "export const MAPPED = RAW.map((x) => x.toUpperCase());",
        "export const mappedLower = RAW.map((x) => x.toLowerCase());",
        "export const realMap = new Map<string, number>();",
        "export const realSet = new Set<string>();",
        "export const appStore = createStore({ count: 0 });",
        "export const userAtom = atom('anon');",
        "export const countSignal = signal(0);",
        "export const themeWritable = writable('light');",
        "export const nanoMap = map({ ready: false });",
        "export let counter = 0;",
        "export function readShorthand() { return { realMap, counter }; }",
        "export function writeDestructured() { ({ counter } = { counter: 5 }); [counter] = [6]; }",
      ].join("\n"),
    );

    const ex = createTypeScriptExtractor();
    const batch = ex.extractBatch(tmp, ["src/arrays.ts"], baseContract());
    const stateNames = new Set(batch.states.map((s) => s.name));
    assert.ok(!stateNames.has("MAPPED"), `RAW.map must NOT become a state: ${JSON.stringify(batch.states)}`);
    assert.ok(!stateNames.has("mappedLower"), `RAW.map must NOT become a state: ${JSON.stringify(batch.states)}`);
    for (const expected of ["realMap", "realSet", "appStore", "userAtom", "countSignal", "themeWritable", "nanoMap", "counter"]) {
      assert.ok(stateNames.has(expected), `expected '${expected}' in states: ${JSON.stringify([...stateNames])}`);
    }
    const realMapSt = batch.states.find((s) => s.name === "realMap")!;
    assert.ok(realMapSt.readers.some((r) => r.fn === "readShorthand"), JSON.stringify(realMapSt));
    const counterSt = batch.states.find((s) => s.name === "counter")!;
    assert.ok(counterSt.readers.some((r) => r.fn === "readShorthand"), JSON.stringify(counterSt));
    assert.ok(counterSt.writers.some((w) => w.fn === "writeDestructured"), JSON.stringify(counterSt));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TS extractor doors: route precision (Next.js monorepo app/ path, non-router page.ts 0-FP, 1-arg Express app.get('env') 0-FP, chained routes)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-ts03-"));
  try {
    fs.mkdirSync(path.join(tmp, "apps/web/app/users"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "apps/web/app/api/orders"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "app"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/models"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src/server"), { recursive: true });

    fs.writeFileSync(path.join(tmp, "apps/web/app/users/page.tsx"), "export default function UsersPage() { return null; }\n");
    fs.writeFileSync(path.join(tmp, "apps/web/app/api/orders/route.ts"), "export async function GET() { return { ok: true }; }\n");
    fs.writeFileSync(path.join(tmp, "app/page.tsx"), "export default function RootHome() { return null; }\n");
    fs.writeFileSync(path.join(tmp, "src/models/page.ts"), "export interface PageModel { readonly id: string; }\n");
    fs.writeFileSync(
      path.join(tmp, "src/server/express.ts"),
      [
        "declare const app: { get: (k: string, h?: () => unknown) => typeof app; post: (k: string, h: () => unknown) => typeof app };",
        "declare const api: { get: (u: string, opts?: { headers: Record<string, string> }) => Promise<unknown> };",
        "export function setup() {",
        "  const env = app.get('env');",
        "  const port = app.get('port');",
        "  void api.get('/remote-only');",
        "  void api.get('/remote-opts', { headers: { accept: 'application/json' } });",
        "  app.get('/health', () => ({ ok: true })).post('/items', () => ({ created: true }));",
        "  return { env, port };",
        "}",
      ].join("\n"),
    );

    const ex = createTypeScriptExtractor();
    const rels = [
      "apps/web/app/users/page.tsx",
      "apps/web/app/api/orders/route.ts",
      "app/page.tsx",
      "src/models/page.ts",
      "src/server/express.ts",
    ];
    const batch = ex.extractBatch(tmp, rels, baseContract(["apps", "app", "src"]));

    // 1) Monorepo Next.js App Router path maps cleanly to "/users", root app/page.tsx -> "/", api route -> "GET /api/orders"
    const usersPage = batch.doors.find((d) => d.file === "apps/web/app/users/page.tsx");
    assert.ok(usersPage?.kind === "page" && usersPage.routeOrCommand === "/users", JSON.stringify(batch.doors));
    const rootPage = batch.doors.find((d) => d.file === "app/page.tsx");
    assert.ok(rootPage?.kind === "page" && rootPage.routeOrCommand === "/", JSON.stringify(batch.doors));
    const ordersRoute = batch.doors.find((d) => d.file === "apps/web/app/api/orders/route.ts");
    assert.ok(ordersRoute?.routeOrCommand === "GET /api/orders", JSON.stringify(batch.doors));

    // 2) src/models/page.ts outside app/ MUST NOT become a door
    assert.ok(!batch.doors.some((d) => d.file === "src/models/page.ts"), JSON.stringify(batch.doors));

    // 3) 1-arg Express app.get('env') / app.get('port') and HTTP client calls MUST NOT become doors, while chained routes DO
    const expressDoors = batch.doors.filter((d) => d.file === "src/server/express.ts");
    const routes = expressDoors.map((d) => d.routeOrCommand).sort();
    assert.deepEqual(routes, ["GET /health", "POST /items"], JSON.stringify(expressDoors));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TS extractor comments: collectTsCommentRanges preserves all comments when a JSDoc comment precedes EOF", () => {
  const ex = createTypeScriptExtractor();

  // 1) @ts-ignore + trailing JSDoc before EOF: @ts-ignore detected AND both comments masked in stripped
  const withTrailingJsdoc = "export const x = 1;\n// @ts-ignore\n/** trailing jsdoc */";
  const info1 = ex.parseSource(withTrailingJsdoc, "trailing.ts");
  assert.ok(info1.untypedAnyUsages.some((u) => u.kind === "@ts-ignore"), JSON.stringify(info1.untypedAnyUsages));
  const stripped1 = ex.stripCommentsAndStrings(withTrailingJsdoc, "trailing.ts");
  assert.ok(!stripped1.includes("@ts-ignore") && !stripped1.includes("trailing jsdoc"), stripped1);

  // 2) JSDoc-only file with @capability
  const soloJsdoc = "/** @capability: solo.owner */";
  const info2 = ex.parseSource(soloJsdoc, "solo.ts");
  assert.ok(info2.capabilities.some((c) => c.id === "solo.owner"), JSON.stringify(info2.capabilities));
  assert.ok(!ex.stripCommentsAndStrings(soloJsdoc, "solo.ts").includes("solo.owner"));

  // 3) allow-swallow inside catch + trailing JSDoc at EOF
  const swallowWithEofJsdoc = [
    "// @capability: top.cap",
    "export function safe(fn: () => void) {",
    "  try { fn(); } catch {",
    "    // allow-swallow: expected fallback",
    "  }",
    "}",
    "/** Trailing JSDoc right before EOF */",
  ].join("\n");
  const info3 = ex.parseSource(swallowWithEofJsdoc, "swallow_eof.ts");
  assert.ok(info3.capabilities.some((c) => c.id === "top.cap"), JSON.stringify(info3.capabilities));
  assert.equal(info3.silentExcepts.length, 0, JSON.stringify(info3.silentExcepts));
  const stripped3 = ex.stripCommentsAndStrings(swallowWithEofJsdoc, "swallow_eof.ts");
  assert.ok(!stripped3.includes("Trailing JSDoc") && !stripped3.includes("top.cap"), stripped3);
});

test("TS extractor symbols: inline type-only re-exports, export * as ns, export default Ident, namespaces, jsdocSummary, and localShadows", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-ts05-"));
  try {
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "src/types.ts"), "export interface Foo { readonly id: string; }\nexport interface Bar { readonly n: number; }\n");
    fs.writeFileSync(path.join(tmp, "src/mod.ts"), "export function util() { return 1; }\n");
    fs.writeFileSync(
      path.join(tmp, "src/reexports.ts"),
      [
        'export { type Foo } from "./types";',
        'export * as ns from "./mod";',
        'export type * from "./types";',
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/def_ident.ts"),
      [
        "function Dashboard() { return 42; }",
        "export default Dashboard;",
      ].join("\n"),
    );
    const bigBody = Array.from({ length: 24 }, (_, i) => `    const v${i} = ${i};`).join("\n");
    fs.writeFileSync(
      path.join(tmp, "src/ns_decl.ts"),
      [
        "export namespace Analytics {",
        "  export interface EventRow { id: string; count: number; }",
        "  export const MAX_BATCH = 100;",
        "  export function trackBig(payload: any): number {",
        bigBody,
        "    return payload ? v0 : v1;",
        "  }",
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/jsdoc_and_shadows.ts"),
      [
        "/** File header banner that must not be stolen. */",
        "",
        "/** Real documentation for firstFn. */",
        "export function firstFn() { return 1; }",
        "",
        "const config = { a: 1 };",
        "const item = { b: 2 };",
        "const idx = { c: 3 };",
        "export function runShadows({ config }: { config: { a: number } }, list: { b: number }[], rec: Record<string, { c: number }>) {",
        "  config.a = 99;",
        "  for (const item of list) { item.b = 99; }",
        "  for (const idx in rec) { void idx; }",
        "  for (let idx = 0; idx < 1; idx++) { void idx; }",
        "}",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/header_only_jsdoc.ts"),
      [
        "/** Standalone file header separated by a blank line. */",
        "",
        "export function undocumentedFn() { return 2; }",
      ].join("\n"),
    );

    const contract = {
      ...baseContract(),
      data_boundaries: { forbid_untyped_dict_layers: ["L0"] },
      hygiene: { max_function_loc: 20 },
    };
    const graph = buildRepoGraph(tmp, contract, { useCache: false });
    const res = evaluateContract(tmp, contract, { useCache: false });

    // 1) `export { type Foo } from "./types"` MUST emit value: false (type-only edge)
    const typeEdge = graph.edges.find((e) => e.from === "src/reexports.ts" && e.to === "src/types.ts");
    assert.ok(typeEdge, JSON.stringify(graph.edges));
    assert.equal(typeEdge.value, false, `expected type-only edge value=false: ${JSON.stringify(typeEdge)}`);

    // 2) `export * as ns from "./mod"` emits publicDecl name "ns" (not "*") & `export default Dashboard` promotes Dashboard + emits "default"
    const rePubs = graph.files["src/reexports.ts"]!.publicDecls;
    assert.ok(rePubs.some((d) => d.name === "ns" && d.kind === "reexport"), JSON.stringify(rePubs));
    assert.ok(!rePubs.some((d) => d.name === "*"), `export type * / export * as ns must not emit '*': ${JSON.stringify(rePubs)}`);

    const defInfo = graph.files["src/def_ident.ts"]!;
    const dashFn = defInfo.functions.find((f) => f.name === "Dashboard");
    assert.equal(dashFn?.access, "public", JSON.stringify(dashFn));
    assert.ok(defInfo.publicDecls.some((d) => d.name === "default" && d.sig.includes("Dashboard")), JSON.stringify(defInfo.publicDecls));

    // 3) Namespace declarations visible to gate AND catalog
    const nsInfo = graph.files["src/ns_decl.ts"]!;
    assert.ok(nsInfo.types.some((t) => t.name === "Analytics" && t.kind === "namespace"), JSON.stringify(nsInfo.types));
    assert.ok(nsInfo.types.some((t) => t.name === "Analytics.EventRow" && t.kind === "interface"), JSON.stringify(nsInfo.types));
    assert.ok(nsInfo.functions.some((f) => f.owner === "Analytics" && f.name === "trackBig"), JSON.stringify(nsInfo.functions));
    assert.ok(res.violations.some((v) => v.rule === "hygiene" && v.detail.includes("Analytics.trackBig")), JSON.stringify(res.violations));
    assert.ok(res.violations.some((v) => v.rule === "untyped_dict" && v.detail.includes("Analytics.trackBig")), JSON.stringify(res.violations));
    const cat = renderCatalogSummary(graph);
    assert.ok(cat.includes("namespace Analytics") && cat.includes("interface Analytics.EventRow") && cat.includes("fn trackBig"), cat);

    // 4) jsdocSummary picks declaration JSDoc and ignores detached file-header JSDoc
    const firstFn = graph.files["src/jsdoc_and_shadows.ts"]!.functions.find((f) => f.name === "firstFn");
    assert.equal(firstFn?.doc, "Real documentation for firstFn.");
    const undocFn = graph.files["src/header_only_jsdoc.ts"]!.functions.find((f) => f.name === "undocumentedFn");
    assert.equal(undocFn?.doc, "");

    // 5) localShadows covers destructured parameters and for/for..of/for..in loop variables
    const mutFileScope = graph.files["src/jsdoc_and_shadows.ts"]!.typeStoredProps.filter((p) => p.fileScope);
    assert.deepEqual(mutFileScope, [], `shadowed params/loop vars falsely marked file-scope mutable: ${JSON.stringify(mutFileScope)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("TS extractor hygiene: Zod refs 0-FP, using/returned/signal resource 0-FP, AST missingCtxManagers, allow-swallow non-merging, and silentExprLabel", () => {
  const ex = createTypeScriptExtractor();

  // 1) Zod schema references must NOT be flagged as untypedDictField, while explicit z.any()/z.unknown() MUST be flagged
  const zodInfo = ex.parseSource(
    [
      "declare const z: any;",
      "declare const AddrSchema: any;",
      "export const UserSchema = z.object({",
      "  addr: AddrSchema,",
      "  optAddr: AddrSchema.optional(),",
      "  kind: z.union([z.string(), z.number()]),",
      "  rawAny: z.any(),",
      "  rawUnknown: z.unknown().optional(),",
      "});",
    ].join("\n"),
    "src/zod.ts",
  );
  const byField = new Map(zodInfo.typeStoredProps.map((p) => [p.name, p]));
  assert.equal(byField.get("addr")?.untypedDictField, false);
  assert.equal(byField.get("optAddr")?.untypedDictField, false);
  assert.equal(byField.get("kind")?.untypedDictField, false);
  assert.equal(byField.get("rawAny")?.untypedDictField, true);
  assert.equal(byField.get("rawUnknown")?.untypedDictField, true);

  // 2) TS 5.2+ `using` / `await using`, returned stream/resource variables, and addEventListener(..., { signal }) -> 0-FP
  const resInfo = ex.parseSource(
    [
      "declare const fs: { createReadStream: (p: string) => any; createWriteStream: (p: string) => any };",
      "declare const db: { $connect: () => Promise<any> };",
      "export async function safeResources(el: any, signal: any, ctrl: any) {",
      "  using r = fs.createReadStream('a.txt');",
      "  await using conn = await db.$connect();",
      "  el.addEventListener('click', () => console.log(r, conn), { signal });",
      "  el.addEventListener('resize', () => console.log('r'), { signal: ctrl.signal });",
      "}",
      "export function factoryStream(p: string) {",
      "  const s = fs.createReadStream(p);",
      "  s.on('error', console.error);",
      "  return s;",
      "}",
      "export function factoryWriteStream(p: string) {",
      "  const w = fs.createWriteStream(p);",
      "  return w;",
      "}",
      "export class Poller {",
      "  private t: unknown;",
      "  start = () => { this.t = setInterval(() => {}, 1000); };",
      "  stop = () => { clearInterval(this.t as number); };",
      "}",
      "export function realLeak(el: any) {",
      "  el.addEventListener('click', () => {}, { passive: true });",
      "}",
    ].join("\n"),
    "src/resources.ts",
  );
  assert.equal(resInfo.unclosedResources.length, 1, JSON.stringify(resInfo.unclosedResources));
  assert.equal(resInfo.unclosedResources[0]!.function, "realLeak");
  assert.equal(resInfo.unclosedResources[0]!.resource, "addEventListener");
  const pollerType = resInfo.types.find((t) => t.name === "Poller");
  assert.ok(pollerType && !pollerType.isDataModel && pollerType.methodNames.includes("start"), JSON.stringify(pollerType));

  // 3) missingCtxManagers uses AST CallExpression inspection (comments, strings, resetInterval, { once: true }, { signal } ignored; real $connect<void>() caught)
  const ctxInfo = ex.parseSource(
    [
      "export class SafeClass {",
      "  constructor(el: any, signal: any) {",
      "    // NOTE: do not call setInterval() here",
      "    const msg = 'call $connect() before use';",
      "    void msg;",
      "    this.resetInterval();",
      "    el.addEventListener('load', () => {}, { once: true });",
      "    el.addEventListener('click', () => {}, { signal });",
      "  }",
      "  resetInterval() {}",
      "}",
      "export class LeakyClass {",
      "  constructor(client: any) {",
      "    client.$connect<void>();",
      "  }",
      "}",
    ].join("\n"),
    "src/ctx.ts",
  );
  assert.equal(ctxInfo.missingCtxManagers.length, 1, JSON.stringify(ctxInfo.missingCtxManagers));
  assert.equal(ctxInfo.missingCtxManagers[0]!.className, "LeakyClass");
  assert.deepEqual(ctxInfo.missingCtxManagers[0]!.resources, ["$connect"]);

  // 4) allow-swallow must NOT retroactively absorb unrelated adjacent commented lines OR bleed forward from inline comments
  const swallowInfo = ex.parseSource(
    [
      "export function f(a: () => void, b: () => void) {",
      "  try { a(); } catch {} // unrelated comment on line 2",
      "  // allow-swallow intentional on line 3",
      "  try { b(); } catch {}",
      "  try { a(); } catch {} // allow-swallow inline only on line 5",
      "  try { b(); } catch {}",
      "}",
    ].join("\n"),
    "src/swallow.ts",
  );
  const flaggedLines = swallowInfo.silentExcepts.map((s) => s.line).sort((a, b) => a - b);
  assert.deepEqual(flaggedLines, [2, 6], JSON.stringify(swallowInfo.silentExcepts));

  // 5) silentExprLabel unwraps `as`, `satisfies`, and `!`
  const unwrapInfo = ex.parseSource(
    [
      "export function sneaky(p: Promise<unknown>) {",
      "  try { return JSON.parse('x'); } catch { return {} as Record<string, string>; }",
      "  try { return JSON.parse('y'); } catch { return null!; }",
      "  try { return JSON.parse('z'); } catch { return {} satisfies Record<string, never>; }",
      "  return p.catch(() => [] as number[]);",
      "}",
    ].join("\n"),
    "src/unwrap.ts",
  );
  assert.equal(unwrapInfo.silentExcepts.length, 4, JSON.stringify(unwrapInfo.silentExcepts));
});

test("TS extractor resilience: deep nesting fail-closed, skip dataflow on parseError, anonymous default fn dataflow, and tsconfig configDir/multi-wildcard", () => {
  const ex = createTypeScriptExtractor();

  // 1) Deeply nested 3,000-level inputs NEVER crash parseSource, stripCommentsAndStrings, or extractBatch
  const deepIf = `export function f(x: number) { ${"if(x){".repeat(3000)}return 1;${"}".repeat(3000)} }`;
  const deepParen = `export const x = ${"(".repeat(3000)}1${")".repeat(3000)};`;
  const deepChain = `export const y = a${".b".repeat(3000)};`;
  for (const [label, src] of [["deepIf", deepIf], ["deepParen", deepParen], ["deepChain", deepChain]] as const) {
    const parsed = ex.parseSource(src, `src/${label}.ts`);
    assert.ok(parsed.parseError !== null, `${label} must emit fail-closed parseError`);
    assert.equal(typeof ex.stripCommentsAndStrings(src, `src/${label}.ts`), "string");
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-ts07-"));
  try {
    fs.mkdirSync(path.join(tmp, "apps/web/src"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "packages/ui/src/button"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "src"), { recursive: true });

    // Deep nesting file + broken syntax file + healthy sibling file + anonymous export default function with fs_read in loop
    fs.writeFileSync(path.join(tmp, "src/deep.ts"), deepIf);
    fs.writeFileSync(path.join(tmp, "src/broken.ts"), "export const x = app.get('/phantom', (\n");
    fs.writeFileSync(
      path.join(tmp, "src/anon_eff.ts"),
      [
        "declare const fs: { readFileSync: (p: string, enc: string) => string };",
        "export default function() { return fs.readFileSync('data.txt', 'utf-8'); }",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(tmp, "src/anon_arrow.ts"),
      "export default () => fetch('https://example.com');\n",
    );
    fs.writeFileSync(
      path.join(tmp, "src/caller_anon.ts"),
      [
        'import readIt from "./anon_eff";',
        'import fetchIt from "./anon_arrow";',
        "declare const app: { get: (p: string, h: () => unknown) => void };",
        "export function runAll(n: number) {",
        "  let out = '';",
        "  for (let i = 0; i < n; i++) {",
        "    out += readIt();",
        "    void fetchIt();",
        "  }",
        "  return out;",
        "}",
        "app.get('/run', () => runAll(3));",
      ].join("\n"),
    );

    // tsconfig ${configDir} + multi-wildcard paths + multi-wildcard package exports
    const cfgDirToken = ["$", "{configDir}"].join("");
    fs.writeFileSync(
      path.join(tmp, "tsconfig.base.json"),
      JSON.stringify({
        compilerOptions: {
          paths: {
            "@/*": [`${cfgDirToken}/src/*`],
            "@*/*": ["packages/*/src/*"],
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(tmp, "apps/web/tsconfig.json"),
      JSON.stringify({ extends: "../../tsconfig.base.json" }),
    );
    fs.writeFileSync(
      path.join(tmp, "packages/ui/package.json"),
      JSON.stringify({
        name: "@acme/ui",
        exports: {
          "./*": "./src/*/*.ts",
        },
      }),
    );
    fs.writeFileSync(path.join(tmp, "apps/web/src/helper.ts"), "export const HELP = 1;\n");
    fs.writeFileSync(path.join(tmp, "packages/ui/src/button.ts"), "export const BTN_DIRECT = 1;\n");
    fs.writeFileSync(path.join(tmp, "packages/ui/src/button/button.ts"), "export const BTN_EXPORT = 2;\n");
    fs.writeFileSync(
      path.join(tmp, "apps/web/src/main.ts"),
      [
        'import { HELP } from "@/helper";',
        'import { BTN_DIRECT } from "@ui/button";',
        'import { BTN_EXPORT } from "@acme/ui/button";',
        "export const sum = HELP + BTN_DIRECT + BTN_EXPORT;",
      ].join("\n"),
    );

    const contract = baseContract(["src", "apps", "packages"]);
    const graph = buildRepoGraph(tmp, contract, { useCache: false });

    // 1) Deep nesting emits fail-closed parseError without crashing healthy siblings
    assert.ok(graph.files["src/deep.ts"]?.parseError !== null, JSON.stringify(graph.files["src/deep.ts"]));
    assert.equal(graph.files["src/caller_anon.ts"]?.parseError, null);

    // 2) parseError file skipped by dataflow -> zero phantom doors or callEdges
    assert.ok(graph.files["src/broken.ts"]?.parseError !== null);
    assert.ok(!graph.doors.some((d) => d.file === "src/broken.ts"), JSON.stringify(graph.doors));
    assert.ok(!graph.callEdges.some((c) => c.fromFile === "src/broken.ts" || c.toFile === "src/broken.ts"), JSON.stringify(graph.callEdges));

    // 3) Anonymous `export default function()` & `export default () => ...` have effects + incoming callEdge + LOOP-IO!
    const anonDefaultFn = graph.files["src/anon_eff.ts"]!.functions.find((f) => f.name === "default");
    assert.ok(anonDefaultFn?.effects.includes("fs_read"), JSON.stringify(anonDefaultFn));
    const anonEdge = graph.callEdges.find((c) => c.fromFile === "src/caller_anon.ts" && c.toFile === "src/anon_eff.ts" && c.toFn === "default");
    assert.ok(anonEdge, JSON.stringify(graph.callEdges));
    assert.equal(anonEdge.inLoop, true);
    assert.ok(anonEdge.effects.includes("fs_read"), JSON.stringify(anonEdge.effects));
    const arrowDefaultFn = graph.files["src/anon_arrow.ts"]!.functions.find((f) => f.name === "default");
    assert.ok(arrowDefaultFn?.effects.includes("http"), JSON.stringify(arrowDefaultFn));
    const arrowEdge = graph.callEdges.find((c) => c.fromFile === "src/caller_anon.ts" && c.toFile === "src/anon_arrow.ts" && c.toFn === "default");
    assert.ok(arrowEdge?.inLoop && arrowEdge.effects.includes("http"), JSON.stringify(arrowEdge));
    const flowAnon = renderFlow(graph, "anon_eff");
    assert.ok(flowAnon.includes("## Loop-I/O Hot-Spots") && flowAnon.includes("src/anon_eff.ts:default [fs_read]"), flowAnon);
    const flowAll = renderFlow(graph);
    assert.ok(flowAll.includes("LOOP-IO!") && flowAll.includes("src/anon_eff.ts:default"), flowAll);

    // 4) configDir, multi-wildcard tsconfig paths (`@*/*`), and multi-wildcard package exports (`./src/*/*.ts`) ALL resolve!
    const mainUses = new Set(graph.uses["apps/web/src/main.ts"] ?? []);
    assert.ok(mainUses.has("apps/web/src/helper.ts"), `expected configDir resolution: ${JSON.stringify([...mainUses])}`);
    assert.ok(mainUses.has("packages/ui/src/button.ts"), `expected multi-wildcard paths resolution: ${JSON.stringify([...mainUses])}`);
    assert.ok(mainUses.has("packages/ui/src/button/button.ts"), `expected multi-wildcard exports resolution: ${JSON.stringify([...mainUses])}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
