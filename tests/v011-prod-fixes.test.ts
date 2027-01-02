import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadContract } from "../src/core/contract.ts";
import { isTestFilePath } from "../src/core/glob.ts";
import { buildBaselinePayload, checkBaselineRatchet } from "../src/core/ratchet.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { matchAreaFiles, renderArea } from "../src/engine/views-area.ts";
import { renderFlow } from "../src/engine/views.ts";
import { initProject } from "../src/templates/scaffold.ts";

const CLI_DIST = path.resolve("dist/src/cli.js");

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

test("v0.1.1 P0 (#89, #90, #76, #67): semantic type-only cycles, truncated-SCC Baseline Hydra immunity, SCC witness, and clean TS sigs", () => {
  const dir = makeTempDir("tectum-v011-p0-");
  const cliqueDir = makeTempDir("tectum-v011-scc-");
  try {
    // --- #89: Semantic type-only TS imports (pure interface + type-position-only enum) vs real runtime cycle ---
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true } }),
      "src/a.ts": [
        "import { EncryptedLink, BroadcastState } from './b';",
        "export function makeLink(): EncryptedLink { return { id: '1' }; }",
        "export function getState(s: BroadcastState | null): string { return s ? String(s) : ''; }",
        "export function valueHelper(): number { return 42; }",
      ].join("\n"),
      "src/b.ts": [
        "import { valueHelper } from './a';",
        "export interface EncryptedLink { readonly id: string; }",
        "export enum BroadcastState { Live = 'live', Stopped = 'stopped' }",
        "export function compute(): number { return valueHelper() + 1; }",
      ].join("\n"),
      // #67: Inferred return type from another module must NOT leak `import("/abs/path/...").`
      "src/peer.ts": "export interface PeerToken { readonly token: string; }\nexport function createPeer(): PeerToken { return { token: 'ok' }; }\n",
      "src/caller.ts": "import { createPeer } from './peer';\nexport function makePeer() { return createPeer(); }\n",
    });
    initProject(dir);
    const gateClean = evaluateContract(dir, loadContract(dir), { useCache: false });
    assert.equal(gateClean.ok, true, `semantic type-only imports must not trigger runtime cycle:\n${JSON.stringify(gateClean.violations)}`);

    // #67 assertion: no `import("` qualifier in extracted function sig
    const g67 = buildRepoGraph(dir, loadContract(dir), { useCache: false });
    const makePeerFn = g67.files["src/caller.ts"]?.functions.find((f) => f.name === "makePeer");
    assert.ok(makePeerFn && !makePeerFn.sig.includes('import("'), `unexpected import() qualifier in sig: ${makePeerFn?.sig}`);

    // RED proof for #89: when `a.ts` actually uses `BroadcastState.Live` at runtime, cycle MUST fail closed!
    writeFiles(dir, {
      "src/a.ts": [
        "import { EncryptedLink, BroadcastState } from './b';",
        "export function makeLink(): EncryptedLink { return { id: BroadcastState.Live }; }",
        "export function valueHelper(): number { return 42; }",
      ].join("\n"),
    });
    const gateRuntime = evaluateContract(dir, loadContract(dir), { useCache: false });
    assert.equal(gateRuntime.ok, false, "real runtime enum value cycle must fail closed");
    const cycVio = gateRuntime.violations.find((v) => v.rule === "cycle");
    assert.ok(cycVio?.detail.includes("src/a.ts") && cycVio.detail.includes("src/b.ts"), JSON.stringify(gateRuntime.violations));

    // --- #90 + #76: Truncated-SCC Baseline Hydra immunity, shrinkage PASS, expansion FAIL with +N files + BFS witness ---
    const cliqueFiles: Record<string, string> = {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
    };
    const N = 7; // K7 has > 256 elementary cycles -> triggers truncated SCC
    for (let i = 0; i < N; i++) {
      const imps: string[] = [];
      const calls: string[] = [];
      for (let j = 0; j < N; j++) {
        if (i === j) continue;
        imps.push(`import { fn${j} } from './c${j}';`);
        calls.push(`fn${j}()`);
      }
      cliqueFiles[`src/c${i}.ts`] = `${imps.join("\n")}\nexport function fn${i}(): number { return ${i} + (${calls.length ? `0 && (${calls.join(" + ")})` : "0"}); }\n`;
    }
    writeFiles(cliqueDir, cliqueFiles);
    const initCp = spawnSync(process.execPath, [CLI_DIST, "init", "--root", cliqueDir], { encoding: "utf-8" });
    assert.equal(initCp.status, 0, `tectum init failed: ${initCp.stderr}\n${initCp.stdout}`);
    const baseline = JSON.parse(fs.readFileSync(path.join(cliqueDir, ".tectum/baseline.json"), "utf-8")) as {
      violations: Record<string, number>;
      sccs?: Record<string, string[]>;
    };
    assert.ok(baseline.sccs && Object.keys(baseline.sccs).length === 1, `expected 1 baselined SCC, got ${JSON.stringify(baseline)}`);
    // #90: MUST NOT baseline 256 partial DFS cycles from the truncated SCC!
    const cycleKeys = Object.keys(baseline.violations).filter((k) => k.startsWith("cycle::"));
    assert.equal(cycleKeys.length, 0, `truncated SCC must not dump partial cycles into baseline.violations: ${JSON.stringify(cycleKeys.slice(0, 5))}`);

    const contract = loadContract(cliqueDir);
    const baseGate = evaluateContract(cliqueDir, contract, { useCache: false, useBaseline: true });
    assert.equal(baseGate.ok, true, `freshly baselined truncated SCC must pass: ${JSON.stringify(baseGate.violations)}`);

    // #90 RED proof (Baseline Hydra): removing 1 edge inside K7 shifts DFS cycle enumeration but MUST STILL PASS with 0 new violations!
    const c0Edited = fs.readFileSync(path.join(cliqueDir, "src/c0.ts"), "utf-8")
      .replace("import { fn1 } from './c1';\n", "")
      .replace("fn1() + ", "");
    fs.writeFileSync(path.join(cliqueDir, "src/c0.ts"), c0Edited, "utf-8");
    const hydraGate = evaluateContract(cliqueDir, contract, { useCache: false, useBaseline: true });
    assert.equal(hydraGate.ok, true, `edge removal inside truncated SCC must NOT erupt into bogus new cycles: ${JSON.stringify(hydraGate.violations.slice(0, 5))}`);

    // #76 shrinkage proof: decoupling c6 out of the clique (7 -> 6 files) MUST PASS!
    for (let i = 0; i < N - 1; i++) {
      const p = path.join(cliqueDir, `src/c${i}.ts`);
      fs.writeFileSync(p, fs.readFileSync(p, "utf-8").replace("import { fn6 } from './c6';\n", "").replace(" + fn6()", ""), "utf-8");
    }
    fs.writeFileSync(path.join(cliqueDir, "src/c6.ts"), "export function fn6(): number { return 6; }\n", "utf-8");
    const shrinkGate = evaluateContract(cliqueDir, contract, { useCache: false, useBaseline: true });
    assert.equal(shrinkGate.ok, true, `shrinking baselined SCC (7->6) must PASS: ${JSON.stringify(shrinkGate.violations)}`);

    // #76 expansion RED proof: adding a brand-new file c7 into the SCC MUST FAIL CLOSED with +1 file(s) & Shortest cycle witness!
    fs.writeFileSync(path.join(cliqueDir, "src/c7.ts"), "import { fn0 } from './c0';\nexport function fn7(): number { return fn0() + 7; }\n", "utf-8");
    fs.writeFileSync(
      path.join(cliqueDir, "src/c0.ts"),
      `import { fn7 } from './c7';\n${fs.readFileSync(path.join(cliqueDir, "src/c0.ts"), "utf-8").replace("return 0 +", "return fn7() +")}`,
      "utf-8",
    );
    const expandGate = evaluateContract(cliqueDir, contract, { useCache: false, useBaseline: true });
    assert.equal(expandGate.ok, false, "expanding baselined SCC with c7.ts must fail closed");
    const expVio = expandGate.violations.find((v) => v.rule === "cycle");
    assert.ok(
      expVio?.detail.includes("+1 file(s): src/c7.ts") && expVio.detail.includes("Shortest cycle:") && expVio.detail.includes("src/c7.ts"),
      `expected exact added-file + BFS witness diagnostic, got: ${JSON.stringify(expandGate.violations)}`,
    );

    // #76 ratchet proof: checkBaselineRatchet allows SCC shrinkage and blocks SCC expansion!
    const oldPayload = JSON.stringify(buildBaselinePayload([], [{ kind: "value", members: ["src/a.ts", "src/b.ts", "src/c.ts"], maxCycles: 256 }]));
    const shrunkPayload = JSON.stringify(buildBaselinePayload([], [{ kind: "value", members: ["src/a.ts", "src/b.ts"], maxCycles: 256 }]));
    const expandedPayload = JSON.stringify(buildBaselinePayload([], [{ kind: "value", members: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"], maxCycles: 256 }]));
    assert.equal(checkBaselineRatchet(oldPayload, shrunkPayload, true).length, 0, "ratchet must allow SCC shrinkage");
    const ratExp = checkBaselineRatchet(oldPayload, expandedPayload, true);
    assert.ok(ratExp.length > 0 && ratExp.some((v) => v.includes("sccs[") && v.includes("ratchet-only")), JSON.stringify(ratExp));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cliqueDir, { recursive: true, force: true });
  }
});

test("v0.1.1 P0 (#72, #81): incremental 16-shard TS cache consistency/invalidation and lightweight test-file extraction", () => {
  const dir = makeTempDir("tectum-v011-tscache-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      "src/store.ts": "export const appCache = new Map<string, number>();\nexport function seedCache(): void { appCache.set('a', 1); }\n",
      "src/core.ts": "export function doubleVal(x: number): number { return x * 2; }\n",
      "src/index.ts": "export { doubleVal } from './core';\n",
      "src/worker.ts": "import { doubleVal } from './index';\nexport function runWork(n: number): number { return doubleVal(n); }\n",
      "src/worker.test.ts": "import { runWork } from './worker';\nexport function testRun(): number { return runWork(5); }\n",
      "src/extra-test.ts": "import { doubleVal } from './index';\nexport const res = doubleVal(3);\n",
    });
    initProject(dir);
    const contract = loadContract(dir);

    // 1. Cold build populates .tectum/.cache/ts_ast_v1 shards AND lightweight test parser captures [test] callEdges (#81)
    const gCold = buildRepoGraph(dir, contract, { useCache: true });
    const shardDir = path.join(dir, ".tectum/.cache/ts_ast_v1");
    assert.ok(fs.existsSync(shardDir) && fs.readdirSync(shardDir).some((f) => /^s\d+\.json\.gz$/.test(f)), "expected ts_ast_v1 shard files");
    assert.ok(
      gCold.callEdges.some((e) => e.fromFile === "src/worker.test.ts" && e.toFile === "src/worker.ts" && e.toFn === "runWork"),
      `lightweight test parser must extract [test] callEdge: ${JSON.stringify(gCold.callEdges)}`,
    );
    assert.ok(
      gCold.callEdges.some((e) => e.fromFile === "src/extra-test.ts" && e.toFile === "src/core.ts" && e.toFn === "doubleVal"),
      `lightweight test parser must resolve barrel re-export callEdge: ${JSON.stringify(gCold.callEdges)}`,
    );

    // 2. Edit 1 prod file (`worker.ts`) to also mutate `appCache` in unchanged `store.ts` -> incremental cache MUST detect multi-writer state!
    writeFiles(dir, {
      "src/worker.ts": [
        "import { doubleVal } from './index';",
        "import { appCache } from './store';",
        "export function runWork(n: number): number { appCache.set('w', n); return doubleVal(n); }",
      ].join("\n"),
    });
    const gInc = buildRepoGraph(dir, contract, { useCache: true });
    const gFresh = buildRepoGraph(dir, contract, { useCache: false });
    const stInc = gInc.states.find((s) => s.name === "appCache");
    const stFresh = gFresh.states.find((s) => s.name === "appCache");
    assert.ok(stInc && stInc.writers.length === 2, `incremental TS cache must track write to unchanged store.ts: ${JSON.stringify(stInc)}`);
    assert.deepEqual(stInc.writers.map((w) => w.file).sort(), stFresh?.writers.map((w) => w.file).sort());
    assert.deepEqual(gInc.edges, gFresh.edges);

    // 3. Edit `core.ts` behind barrel `index.ts` -> barrel propagation invalidates `worker.ts` cleanly
    writeFiles(dir, { "src/core.ts": "export function tripleVal(x: number): number { return x * 3; }\n" });
    writeFiles(dir, { "src/index.ts": "export { tripleVal as doubleVal } from './core';\n" });
    const gInc2 = buildRepoGraph(dir, contract, { useCache: true });
    const gFresh2 = buildRepoGraph(dir, contract, { useCache: false });
    assert.deepEqual(gInc2.symbolUsedBy, gFresh2.symbolUsedBy);
    assert.ok(
      gInc2.callEdges.some((e) => e.fromFile === "src/worker.ts" && e.toFile === "src/core.ts" && e.toFn === "tripleVal"),
      `barrel change must update callEdges: ${JSON.stringify(gInc2.callEdges)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.1.1 P1 (#68, #78, #79, #82, #85): monorepo L_Tests, namespace/reexport importers, and CJS HOF dataflow", () => {
  const monoDir = makeTempDir("tectum-v011-mono-");
  const cjsDir = makeTempDir("tectum-v011-cjs-");
  try {
    // --- #68: Monorepo with ZERO top-level test/ dir still emits L_Tests + `-test.ts` ---
    writeFiles(monoDir, {
      "package.json": JSON.stringify({ name: "mono", workspaces: ["packages/*"] }),
      "packages/drive/src/Unread.ts": "export function doesRoomHaveUnreadMessages(roomId: string): boolean { return roomId.length > 0; }\n",
      "packages/drive/src/BroadcastState.ts": "export default class BroadcastState { readonly active = true; }\n",
      "packages/drive/src/index.ts": "export { default as BroadcastState } from './BroadcastState';\n",
      "packages/drive/src/consumer.ts": [
        "import * as Unread from './Unread';",
        "import { BroadcastState } from './index';",
        "export function checkRoom(id: string): [boolean, BroadcastState] { return [Unread.doesRoomHaveUnreadMessages(id), new BroadcastState()]; }",
      ].join("\n"),
      "packages/drive/src/consumer.test.ts": "import { checkRoom } from './consumer';\nexport const ok = checkRoom('r1');\n",
      "packages/drive/src/legacy-test.ts": "import { checkRoom } from './consumer';\nexport const ok2 = checkRoom('r2');\n",
      "packages/drive/test/helper.ts": "export const TEST_HELPER = 1;\n",
    });
    assert.equal(isTestFilePath("packages/drive/src/legacy-test.ts"), true);
    initProject(monoDir);
    const monoGraph = buildRepoGraph(monoDir, loadContract(monoDir), { useCache: false });
    assert.equal(monoGraph.files["packages/drive/src/consumer.test.ts"]?.layer, "L_Tests");
    assert.equal(monoGraph.files["packages/drive/src/legacy-test.ts"]?.layer, "L_Tests");
    assert.equal(monoGraph.files["packages/drive/test/helper.ts"]?.layer, "L_Tests");
    assert.notEqual(monoGraph.files["packages/drive/src/consumer.ts"]?.layer, "L_Tests");

    // --- #78: `import * as Unread` backfills `symbolUsedBy` + exact `:line` in `renderArea` ---
    const unreadImps = monoGraph.symbolUsedBy["packages/drive/src/Unread.ts::doesRoomHaveUnreadMessages"] ?? [];
    assert.ok(unreadImps.includes("packages/drive/src/consumer.ts"), JSON.stringify(monoGraph.symbolUsedBy));
    const areaUnread = renderArea(monoGraph, "doesRoomHaveUnreadMessages");
    assert.ok(areaUnread.includes("packages/drive/src/consumer.ts:1"), `expected exact namespace import line:\n${areaUnread}`);

    // --- #79: `export { default as BroadcastState }` maps to `::BroadcastState` (NOT `::default`) AND deduplicates barrel line ---
    assert.ok(
      (monoGraph.symbolUsedBy["packages/drive/src/BroadcastState.ts::BroadcastState"] ?? []).includes("packages/drive/src/consumer.ts"),
      `expected ::BroadcastState origin: ${JSON.stringify(monoGraph.symbolUsedBy)}`,
    );
    assert.ok(
      !(monoGraph.symbolUsedBy["packages/drive/src/BroadcastState.ts::default"] ?? []).includes("packages/drive/src/consumer.ts"),
      `consumer must not be indexed under ::default: ${JSON.stringify(monoGraph.symbolUsedBy)}`,
    );
    const areaBs = renderArea(monoGraph, "BroadcastState");
    const impSec = areaBs.split("## Symbol Importers")[1] ?? "";
    assert.ok(
      impSec.includes("packages/drive/src/BroadcastState.ts::BroadcastState") && !impSec.includes("packages/drive/src/index.ts::BroadcastState"),
      `barrel duplicate should be deduplicated when defining file covers all importers:\n${areaBs}`,
    );

    // --- #82 + #85: Pure CJS `prop: require(...)`, target-matched `:line`, HOF augmentation & `Target.sub = require('./sub')` ---
    writeFiles(cjsDir, {
      "package.json": JSON.stringify({ name: "cjs-app" }),
      "src/other.js": "module.exports = { ping() { return 1; } };\n",
      "src/topics/events.js": "exports.log = async function (tid) { return tid; };\n",
      "src/topics/data.js": [
        "module.exports = function (Topics) {",
        "  Topics.getTopicFields = async function (tid) {",
        "    return Topics.events.log(tid);",
        "  };",
        "};",
      ].join("\n"),
      "src/topics/index.js": [
        "const Topics = module.exports;",
        "require('./data')(Topics);",
        "Topics.events = require('./events');",
      ].join("\n"),
      "src/registry.js": [
        "const other = require('./other');",
        "const modules = {",
        "  topics: require('./topics'),",
        "};",
        "exports.run = async function (tid) { other.ping(); return modules.topics.getTopicFields(tid); };",
      ].join("\n"),
    });
    initProject(cjsDir);
    const cjsGraph = buildRepoGraph(cjsDir, loadContract(cjsDir), { useCache: false });
    // #82: `prop: require('./topics')` captured in symbolUsedBy AND formatted with `:3` (NOT `:1` from unrelated `other`!)
    const topicImps = cjsGraph.symbolUsedBy["src/topics/index.js::default"] ?? [];
    assert.ok(topicImps.includes("src/registry.js"), `prop: require() missing from symbolUsedBy: ${JSON.stringify(cjsGraph.symbolUsedBy)}`);
    const areaTopics = renderArea(cjsGraph, "src/topics/index.js::default");
    assert.ok(areaTopics.includes("src/registry.js:3") && !areaTopics.includes("src/registry.js:1"), `formatImporterWithLine must match targetFile line 3:\n${areaTopics}`);
    // #85: HOF `Topics.events.log` inside `data.js` AND `require('./data')(Topics)` in `index.js` tracked in callEdges!
    assert.ok(
      cjsGraph.callEdges.some((e) => e.fromFile === "src/topics/data.js" && e.toFile === "src/topics/events.js" && e.toFn === "log"),
      `CJS HOF facade call Topics.events.log missing: ${JSON.stringify(cjsGraph.callEdges)}`,
    );
    assert.ok(
      cjsGraph.callEdges.some((e) => e.fromFile === "src/topics/index.js" && e.toFile === "src/topics/data.js" && e.toFn === "default"),
      `CJS require('./data')(Topics) call missing: ${JSON.stringify(cjsGraph.callEdges)}`,
    );
  } finally {
    fs.rmSync(monoDir, { recursive: true, force: true });
    fs.rmSync(cjsDir, { recursive: true, force: true });
  }
});

test("v0.1.1 views & CLI precision (#65, #66, #69, #70, #71, #73, #74, #75, #77, #80, #83, #84, #86, #87, #88)", () => {
  const dir = makeTempDir("tectum-v011-views-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      // #65, #66, #70: creditService has `*Health` stem-matching fn + real sibling exports
      "src/services/creditService.ts": [
        "export function creditServiceHealth(): boolean { return true; }",
        "export function chargeCredit(id: string, amount: number): number { return amount + id.length; }",
        "export function refundCredit(id: string): boolean { return Boolean(id); }",
      ].join("\n"),
      // #77 widened: single-file stem-substring (`compliance`) keeps all sibling exports + no duplicate standalone field lines
      "src/services/complianceLedger.ts": [
        "export interface ComplianceRecord { readonly auditCode: string; readonly complianceFlag: boolean; }",
        "export function auditCompliance(r: ComplianceRecord): boolean { return r.complianceFlag; }",
        "export function exportLedger(r: ComplianceRecord): string { return r.auditCode; }",
      ].join("\n"),
      // #69: private method match in compact card
      "src/calc/pricing.ts": [
        "export interface UnrelatedTypeA { readonly a: number; }",
        "export class PricingEngine { private _secretCalc(n: number): number { return n * 2; } public run(): number { return this._secretCalc(1); } }",
      ].join("\n"),
      // #71: TS interface MethodSignature
      "src/api/mailApi.ts": "export interface MailApi { sendDraftMessage(id: string): Promise<void>; }\n",
      // #73: dotted `<module>.<fn>` & `<Type>.<field>`
      "src/users.ts": "export function get(uid: string): string { return uid; }\nexport function remove(uid: string): boolean { return Boolean(uid); }\n",
      // #74, #75, #83, #87: Invoice type with fields + methods + line numbers spanning <10 and >=100
      "src/models/billing.ts": [
        "export interface BillingInvoice {",
        "  readonly invoiceId: string;",
        "  readonly uniqueLedgerCode: string;",
        "  readonly totalCents: number;",
        "}",
        "export class InvoiceProcessor {",
        "  uniqueProcessMethod(inv: BillingInvoice): number { return inv.totalCents; }",
        "}",
        ...Array.from({ length: 95 }, () => "// spacer"),
        "export function formatBillingInvoice(inv: BillingInvoice): string { return inv.invoiceId; }",
      ].join("\n"),
      // #80: companion billingService (`rank=1`) alongside `models/billing.ts` (`rank=0`)
      "src/services/billingService.ts": [
        "import { BillingInvoice, InvoiceProcessor } from '../models/billing';",
        "export function processBilling(inv: BillingInvoice): number {",
        "  const p = new InvoiceProcessor();",
        "  return p.uniqueProcessMethod(inv);",
        "}",
        "export function secondaryCall(inv: BillingInvoice): number {",
        "  const p = new InvoiceProcessor();",
        "  return p.uniqueProcessMethod(inv);",
        "}",
      ].join("\n"),
      "src/services/billing.test.ts": [
        "import { BillingInvoice, InvoiceProcessor } from '../models/billing';",
        "export function t1(inv: BillingInvoice): number { return new InvoiceProcessor().uniqueProcessMethod(inv); }",
        "export function t2(inv: BillingInvoice): number { return new InvoiceProcessor().uniqueProcessMethod(inv); }",
        "export function t3(inv: BillingInvoice): number { return new InvoiceProcessor().uniqueProcessMethod(inv); }",
      ].join("\n"),
      // #86: constant/decl match suppresses unrelated enums & renders `d.sig`
      "src/constants.ts": [
        "export enum UnrelatedEnumA { One = 1 }",
        "export enum UnrelatedEnumB { Two = 2 }",
        "export const MAX_LENGTHS_API = { title: 255, body: 4096 } as const;",
      ].join("\n"),
      // #88: camelCase `topicEvents` where only test file has exact helper `topicEvents`, while prod is `src/topics/events.ts`
      "src/topics/events.ts": "export function logEvent(tid: number): number { return tid; }\n",
      "test/topicEvents.test.ts": "import { logEvent } from '../src/topics/events';\nexport function topicEvents(): number { return logEvent(1); }\n",
    });
    initProject(dir);
    const graph = buildRepoGraph(dir, loadContract(dir), { useCache: false });

    // #65: 4 empty topics alongside 1 matching topic MUST NOT clip `creditService` budget in CLI `tectum area`
    const cli65 = spawnSync(
      process.execPath,
      [CLI_DIST, "area", "creditService", "nopeOne", "nopeTwo", "nopeThree", "nopeFour", "--root", dir],
      { encoding: "utf-8" },
    );
    assert.equal(cli65.status, 0, cli65.stderr);
    assert.ok(cli65.stdout.includes("chargeCredit") && cli65.stdout.includes("refundCredit"), `#65 clipped creditService:\n${cli65.stdout}`);

    // #66: exact file-stem `creditService` shows sibling exports alongside `creditServiceHealth`
    const areaCredit = renderArea(graph, "creditService");
    assert.ok(areaCredit.includes("creditServiceHealth") && areaCredit.includes("chargeCredit") && areaCredit.includes("refundCredit"), areaCredit);

    // #70: symbol-filtered Topic 1 (`chargeCredit`) does NOT block Topic 2 (`creditService`) from rendering FULL siblings
    const seen = new Set<string>();
    const t1 = renderArea(graph, "chargeCredit", { seenFullFiles: seen });
    const t2 = renderArea(graph, "creditService", { seenFullFiles: seen });
    assert.ok(t1.includes("chargeCredit") && !t1.includes("refundCredit"), `t1 should be symbol-filtered:\n${t1}`);
    assert.ok(t2.includes("refundCredit") && t2.includes("  uses: "), `t2 exact file-stem must render FULL:\n${t2}`);

    // #77: single-file stem-substring `compliance` keeps sibling `exportLedger`, AND does NOT emit duplicate standalone `field ComplianceRecord.complianceFlag`
    const areaComp = renderArea(graph, "compliance");
    assert.ok(areaComp.includes("auditCompliance") && areaComp.includes("exportLedger"), areaComp);
    assert.ok(!areaComp.includes("field ComplianceRecord.complianceFlag"), `duplicate standalone field must be suppressed:\n${areaComp}`);

    // #69: private method match in compact card shows `_secretCalc` (not unrelated `UnrelatedTypeA`)
    const areaPriv = renderArea(graph, "_secretCalc", { cardsBudget: 120 });
    assert.ok(areaPriv.includes("_secretCalc"), areaPriv);

    // #71: interface MethodSignature `sendDraftMessage` matched & rendered in `area`
    const areaMail = renderArea(graph, "sendDraftMessage");
    assert.ok(areaMail.includes("src/api/mailApi.ts") && areaMail.includes("sendDraftMessage"), areaMail);

    // #73: dotted `users.get` matches `src/users.ts` at rank 0
    const usersMatched = matchAreaFiles(graph, "users.get");
    assert.equal(usersMatched[0]?.path, "src/users.ts", JSON.stringify(usersMatched.map((f) => f.path)));

    // #74: field query `uniqueLedgerCode` falls back to enclosing `BillingInvoice` Symbol Importers
    const areaField = renderArea(graph, "uniqueLedgerCode");
    assert.ok(areaField.includes("## Symbol Importers") && areaField.includes("BillingInvoice") && areaField.includes("billingService.ts"), areaField);

    // #83: method query `uniqueProcessMethod` falls back to `## Callers` from `callEdges`
    const areaMethod = renderArea(graph, "uniqueProcessMethod");
    assert.ok(areaMethod.includes("## Callers") && areaMethod.includes("billingService.ts"), areaMethod);

    // #80: 3-file domain query `billing` keeps BOTH `models/billing.ts` (rank 0) AND `services/billingService.ts` (rank 1) FULL!
    const areaBilling = renderArea(graph, "billing");
    assert.ok(areaBilling.includes("processBilling(inv: BillingInvoice)"), `rank=1 companion service must render FULL:\n${areaBilling}`);

    // #75 + #87: `flow BillingInvoice` does NOT dump `BillingInvoice.*` fields into `## Definitions` AND sorts line 1 before line 104!
    const flowInv = renderFlow(graph, "BillingInvoice");
    const defsSec = flowInv.split("## Definitions")[1]?.split("## ")[0] ?? "";
    assert.ok(!defsSec.includes("field BillingInvoice."), `non-dotted flow must not flood Definitions with Owner.prop fields:\n${flowInv}`);
    const idx1 = defsSec.indexOf("src/models/billing.ts:1 ");
    const idxLate = defsSec.indexOf("src/models/billing.ts:104 ");
    assert.ok(idx1 >= 0 && idxLate > idx1, `Definitions must sort numerically (:1 before :104):\n${defsSec}`);

    // #84: `flow uniqueProcessMethod` keeps BOTH prod calls in `billingService.ts` strictly ahead of `[test]` calls in `billing.test.ts`!
    const flowMeth = renderFlow(graph, "uniqueProcessMethod");
    const incSec = flowMeth.split("## Incoming Callers")[1]?.split("## ")[0] ?? "";
    const prod2 = incSec.indexOf("secondaryCall");
    const test1 = incSec.indexOf("[test]");
    assert.ok(prod2 >= 0 && test1 > prod2, `all prod callers must precede [test] callers:\n${incSec}`);

    // #86: `area MAX_LENGTHS_API` suppresses unrelated enums AND renders `d.sig`
    const areaConst = renderArea(graph, "MAX_LENGTHS_API");
    assert.ok(areaConst.includes("MAX_LENGTHS_API") && !areaConst.includes("UnrelatedEnumA") && !areaConst.includes("UnrelatedEnumB"), areaConst);

    // #88: `area topicEvents` tokenizes camelCase AND does NOT short-circuit on test-only hit -> surfaces `src/topics/events.ts` FIRST!
    const topicMatched = matchAreaFiles(graph, "topicEvents");
    assert.equal(topicMatched[0]?.path, "src/topics/events.ts", `expected prod src/topics/events.ts first: ${JSON.stringify(topicMatched.map((f) => f.path))}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
