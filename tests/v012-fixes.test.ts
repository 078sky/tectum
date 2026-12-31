import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { collectSourceFiles, loadContract } from "../src/core/contract.ts";
import type { JsonObject } from "../src/core/ir.ts";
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

function gitRun(cwd: string, args: readonly string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
}

test("v0.1.2 P1 (#102, #107, #108): AGENTS.md no solo Turn-1 wait, git mv baseline reconciliation, and .gitignore filtering with RED proofs", () => {
  const dir107 = makeTempDir("tectum-v012-107-");
  const dir108 = makeTempDir("tectum-v012-108-");
  try {
    // --- #102 + #107: AGENTS.md Rule 1 + baseline reconciliation across .ts -> .tsx and directory git mv ---
    writeFiles(dir107, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", jsx: "preserve" } }),
      "src/ui/Toast.ts": "export function renderToast(x: string): string {\n  try { return x.trim(); } catch {}\n  return '';\n}\n",
      "src/calendar/integration/recurrence.ts": "export function calcRecurrence(n: number): number {\n  try { return n + 1; } catch {}\n  return 0;\n}\n",
    });
    gitRun(dir107, ["init"]);
    gitRun(dir107, ["add", "."]);
    gitRun(dir107, ["commit", "-m", "initial"]);

    const initCp = spawnSync(process.execPath, [CLI_DIST, "init", "--root", dir107, "--strict"], { encoding: "utf-8" });
    assert.equal(initCp.status, 0, `tectum init failed: ${initCp.stderr}\n${initCp.stdout}`);

    // #102 check: AGENTS.md must instruct opening prompt-named files directly on Turn 1 (no forced solo wait)
    const agentsMd = fs.readFileSync(path.join(dir107, "AGENTS.md"), "utf-8");
    assert.ok(!agentsMd.includes("first and wait for its ranked file list"), `stale solo-wait phrasing in AGENTS.md:\n${agentsMd}`);
    assert.ok(agentsMd.includes("open them directly on Turn 1"), `expected direct Turn-1 guidance in AGENTS.md:\n${agentsMd}`);

    gitRun(dir107, ["add", ".tectum", "AGENTS.md", ".githooks", ".agents"]);
    gitRun(dir107, ["commit", "-m", "add tectum baseline"]);

    // Baseline check passes cleanly before renames (2 silent_except + 3 empty strict starter layers)
    const preCheck = evaluateContract(dir107, loadContract(dir107), { useCache: false });
    assert.equal(preCheck.ok, true, JSON.stringify(preCheck.violations));
    assert.equal(preCheck.baselinedViolations, 5);

    // Rename extension (.ts -> .tsx, T101) AND move directory (integration -> recurrence, T134)
    gitRun(dir107, ["mv", "src/ui/Toast.ts", "src/ui/Toast.tsx"]);
    fs.mkdirSync(path.join(dir107, "src/calendar/recurrence"), { recursive: true });
    gitRun(dir107, ["mv", "src/calendar/integration/recurrence.ts", "src/calendar/recurrence/recurrence.ts"]);

    const afterRename = evaluateContract(dir107, loadContract(dir107), { useCache: false });
    assert.equal(afterRename.ok, true, `renamed legacy files must match baseline without editing baseline.json:\n${JSON.stringify(afterRename.violations)}`);
    assert.equal(afterRename.baselinedViolations, 5);

    // RED proof for #107: adding a SECOND (new) silent_except inside the renamed file MUST fail closed!
    fs.appendFileSync(path.join(dir107, "src/ui/Toast.tsx"), "\nexport function secondBad(v: string): void { try { JSON.parse(v); } catch {} }\n");
    const redRename = evaluateContract(dir107, loadContract(dir107), { useCache: false });
    assert.equal(redRename.ok, false, "new violation in renamed file must fail closed");
    const redVio = redRename.violations.find((v) => v.rule === "silent_except");
    assert.ok(redVio?.detail.includes("src/ui/Toast.tsx"), JSON.stringify(redRename.violations));

    // --- #108: .gitignore respected by collectSourceFiles (prevents generated barrel cycle false positives) ---
    writeFiles(dir108, {
      ".gitignore": "src/component-index.js\ngenerated/\n!src/keep.ts\n",
      "src/a.ts": "export function alpha(): number { return 1; }\n",
      "src/b.ts": "import { alpha } from './a';\nexport function beta(): number { return alpha() + 1; }\n",
      "src/component-index.js": "const a = require('./a'); const b = require('./b'); module.exports = { a, b };\n",
      "src/generated/autogen.ts": "export function gen(): void { try { throw new Error('x'); } catch {} }\n",
      "src/keep.ts": "export const KEEP = 1;\n",
    });
    initProject(dir108, { strict: true });
    const raw108 = loadContract(dir108);
    const c108: JsonObject = { ...raw108, hygiene: { ...(raw108.hygiene as JsonObject), forbid_empty_layers: false } };
    const files108 = collectSourceFiles(dir108, c108);
    assert.ok(!files108.includes("src/component-index.js"), `gitignored barrel must be excluded: ${JSON.stringify(files108)}`);
    assert.ok(!files108.includes("src/generated/autogen.ts"), `gitignored dir must be excluded: ${JSON.stringify(files108)}`);
    assert.ok(files108.includes("src/keep.ts"), `negated .gitignore entry must remain included: ${JSON.stringify(files108)}`);
    const pass108 = evaluateContract(dir108, c108, { useCache: false });
    assert.equal(pass108.ok, true, JSON.stringify(pass108.violations));

    // RED proof for #108: once `generated/` is removed from `.gitignore`, the silent_except in autogen.ts MUST be caught!
    fs.writeFileSync(path.join(dir108, ".gitignore"), "src/component-index.js\n", "utf-8");
    const red108 = evaluateContract(dir108, c108, { useCache: false });
    assert.equal(red108.ok, false, "un-ignored file with silent_except must fail closed");
    const v108 = red108.violations.find((v) => v.rule === "silent_except");
    assert.ok(v108?.detail.includes("src/generated/autogen.ts"), JSON.stringify(red108.violations));
  } finally {
    fs.rmSync(dir107, { recursive: true, force: true });
    fs.rmSync(dir108, { recursive: true, force: true });
  }
});

test("v0.1.2 area precision (#91, #92, #95/#105, #96, #97, #99, #101): condensed retry, stopwords, word boundaries, dedup methods, clean decl prefix", () => {
  const dir = makeTempDir("tectum-v012-area-");
  try {
    const manyMethods = Array.from({ length: 14 }, (_, i) => `  public method${i}(arg: string): string { return arg + '${i}'; }`).join("\n");
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler" } }),
      // #91: 1 prod file (>950 chars full card) + 1 test file -> must retry condensed=true instead of compact stub
      "src/MemberAvatar.tsx": `export interface MemberAvatarProps { readonly userId: string; readonly size: number; readonly title: string; }\nexport class MemberAvatar {\n${manyMethods}\n}\n`,
      "src/MemberAvatar.test.tsx": "import { MemberAvatar } from './MemberAvatar';\nexport function testAvatar() { return new MemberAvatar(); }\n",
      // #92: stopword "from" must NOT produce bogus bigram "frompost" matching createTopicFromPosts
      "src/topics.ts": "export function createTopicFromPosts(ids: string[]): number { return ids.length; }\n",
      "src/queue.ts": "export function checkPostQueueGroups(groups: string[]): boolean { return groups.length > 0; }\n",
      // #97: "local" must NOT match "locales", and same-symbol replaceUrl must beat split-symbol favicon.config
      "src/favicon.config.ts": "export const locales = ['en', 'fr'];\nexport const url = 'https://example.test';\n",
      "src/urlHelper.ts": "export function replaceUrl(input: string, localBase: string): string { return input + localBase; }\n",
      // #99: 2-token unindexed query `hideEmail` must NOT promote 1-token `email.ts` to #1 FULL CARD
      "src/email.ts": "export function sendValidationEmail(addr: string): string { return addr; }\n",
      // #95/#105 + #96: compact card method dedup + full card no `const const` / `var let`
      "src/SDKContext.ts": "export const MAIL_BLOB_REF = { id: 1 };\nexport let activeCounter = 0;\nexport class SDKContext {\n  public resolveSessionKey(id: string): string { return id; }\n  public resolveSessionKeyForInstance(id: string): string { return id; }\n}\n",
      // #101: fuzzy multi-token with <=5 matches and no exact prod hit must still compact rank>=2
      "src/sepA.ts": "export function splitSeparator(s: string): string[] { return s.split(','); }\n",
      "src/sepB.ts": "export interface BlockNote { readonly splitTag: string; readonly separatorChar: string; }\n",
    });
    initProject(dir);
    const graph = buildRepoGraph(dir, loadContract(dir), { useCache: false });

    // #91
    const area91 = renderArea(graph, "MemberAvatar");
    assert.ok(area91.includes("## src/MemberAvatar.tsx") && area91.includes("uses:") && area91.includes("MemberAvatarProps"), `expected condensed FULL card for #1 MemberAvatar, got:\n${area91}`);

    // #92
    const hits92 = matchAreaFiles(graph, "groupsExemptFromPostQueue").map((f) => f.path);
    assert.equal(hits92[0], "src/queue.ts", `bogus 'frompost' bigram beat queue.ts: ${JSON.stringify(hits92)}`);
    assert.ok(!hits92.includes("src/topics.ts"), `20%-coverage stopword file must be excluded: ${JSON.stringify(hits92)}`);

    // #97
    const hits97 = matchAreaFiles(graph, "replaceLocalURL").map((f) => f.path);
    assert.equal(hits97[0], "src/urlHelper.ts", `expected replaceUrl first, got ${JSON.stringify(hits97)}`);
    assert.ok(!hits97.includes("src/favicon.config.ts"), `'local' must not match 'locales': ${JSON.stringify(hits97)}`);

    // #99
    const hits99 = matchAreaFiles(graph, "hideEmail").map((f) => f.path);
    assert.equal(hits99.length, 0, `1-of-2 token unindexed query must not flood unrelated email.ts: ${JSON.stringify(hits99)}`);

    // #95/#105: force compact card via seenFullFiles or multi-match
    const area95 = renderArea(graph, "resolveSessionKey", { seenFullFiles: new Set(["src/SDKContext.ts"]) });
    const methodLines = area95.split("\n").filter((l) => l.includes("SDKContext.resolveSessionKey") && !l.includes("ForInstance"));
    assert.equal(methodLines.length, 1, `public class method duplicated in compact card:\n${area95}`);

    // #96: no `const const` or `var let` in full card
    const area96a = renderArea(graph, "MAIL_BLOB_REF");
    assert.ok(!area96a.includes("const const"), `double const prefix:\n${area96a}`);
    const area96b = renderArea(graph, "activeCounter");
    assert.ok(!area96b.includes("var let"), `double var let prefix:\n${area96b}`);

    // #101: rank>=2 second hit in multi-token query must be compacted
    const area101 = renderArea(graph, "splitBySeparator");
    assert.ok(area101.includes("## src/sepB.ts [") && area101.includes("(uses="), `expected rank>=2 sepB.ts to be compact:\n${area101}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v0.1.2 importers, flow, AST fallback & AMD/UMD (#93, #94, #98, #100, #103, #104, #106)", () => {
  const dir = makeTempDir("tectum-v012-flow-");
  try {
    writeFiles(dir, {
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", allowJs: true } }),
      // #93: plain .js -> .js must NOT emit Boundary Type Holes, while .ts -> .ts with `any` MUST emit!
      "src/plainA.js": "const b = require('./plainB');\nfunction runPlain(x) { return b.helper(x); }\nmodule.exports = { runPlain };\n",
      "src/plainB.js": "function helper(y) { return y; }\nmodule.exports = { helper };\n",
      "src/typedA.ts": "import { acceptAny } from './typedB';\nexport function passAny(v: any): any { return acceptAny(v); }\n",
      "src/typedB.ts": "export function acceptAny(v: any): any { return v; }\n",
      // #94 + #104: scoped & aggregated field-owner fallback (`Props` must NOT leak unrelated `Input::Props`)
      "src/Input.tsx": "export interface Props { readonly label: string; }\nexport function Input(p: Props) { return p.label; }\n",
      "src/UseInput.tsx": "import type { Props } from './Input';\nexport const p1: Props = { label: 'a' };\n",
      "src/ItemColumnLayout.tsx": "export interface Props { readonly displayRecipients: boolean; }\nexport function ItemColumnLayout(p: Props) { return p.displayRecipients; }\n",
      "src/UseColumn.tsx": "import type { Props } from './ItemColumnLayout';\nexport const p2: Props = { displayRecipients: true };\n",
      "src/DriveModel.ts": "export interface ThumbnailURLInfo { readonly blockToken: string; }\nexport interface DriveFileBlock { readonly blockToken: string; }\n",
      "src/DriveConsumer1.ts": "import type { DriveFileBlock } from './DriveModel';\nexport const d1: DriveFileBlock = { blockToken: '1' };\n",
      "src/DriveConsumer2.ts": "import type { DriveFileBlock } from './DriveModel';\nexport const d2: DriveFileBlock = { blockToken: '2' };\n",
      // #100 + #94: `## Callers` exact method priority + `:line`
      "src/KeySvc.ts": "export class KeySvc {\n  public resolveKey(id: string): string { return id; }\n  public resolveKeyForInstance(id: string): string { return id; }\n}\n",
      "src/KeyCaller.ts": "import { KeySvc } from './KeySvc';\nexport function loadKey(s: KeySvc): string {\n  return s.resolveKey('x') + s.resolveKeyForInstance('y');\n}\n",
      // #98: external `node_modules` types (`Room`, `MatrixEvent`) fall back to explicit AST annotations instead of `<unresolved>`
      "src/unread.ts": "import type { Room, MatrixEvent } from 'fake-matrix-sdk';\nexport function checkUnread(room: Room, ev: MatrixEvent): MatrixEvent { return ev; }\n",
      "src/unreadCaller.ts": "import type { Room, MatrixEvent } from 'fake-matrix-sdk';\nimport { checkUnread } from './unread';\nexport function runCheck(room: Room, ev: MatrixEvent): MatrixEvent { return checkUnread(room, ev); }\n",
      // #103: AMD `define([...], fn)` deps + UMD IIFE `return { ... }` exports
      "public/src/admin/modules/search.js": "define('admin/modules/search', [], function () { return { initSearch: function () {} }; });\n",
      "public/src/admin/manage/privileges.js": "define('admin/manage/privileges', ['admin/modules/search'], function (search) { return { setupPrivs: function () { return search; } }; });\n",
      "public/src/modules/helpers.common.js": "(function (factory) { if (typeof module === 'object') { module.exports = factory(); } })(function () { function spawnPrivilegeStates(a) { return a; } return { spawnPrivilegeStates }; });\n",
      // #106: CJS facade caller gets exact `:line`
      "src/privileges/index.js": "const privileges = module.exports;\nprivileges.global = require('./global');\n",
      "src/privileges/global.js": "const g = module.exports;\ng.can = function (priv) { return Boolean(priv); };\n",
      "src/api/chats.js": "const privileges = require('../privileges');\nfunction checkChat() {\n  return privileges.global.can('chat');\n}\nmodule.exports = { checkChat };\n",
    });
    initProject(dir);
    const graph = buildRepoGraph(dir, loadContract(dir), { useCache: false });

    // #93: plain .js has 0 type-hole calls; typed .ts HAS type-hole call (RED proof)
    const flowJs = renderFlow(graph, "plainA");
    assert.ok(flowJs.includes("0 type-hole call(s)") && !flowJs.includes("## Boundary Type Holes"), `plain .js should not emit type holes:\n${flowJs}`);
    const flowTs = renderFlow(graph, "typedA");
    assert.ok(flowTs.includes("1 type-hole call(s)") && flowTs.includes("## Boundary Type Holes"), `TS cross-file any must emit type hole:\n${flowTs}`);

    // #104: Props.displayRecipients must ONLY include ItemColumnLayout.tsx::Props, NOT Input.tsx::Props
    const area104 = renderArea(graph, "displayRecipients");
    assert.ok(area104.includes("src/ItemColumnLayout.tsx::Props <- src/UseColumn.tsx:1"), `expected scoped Props importer:\n${area104}`);
    assert.ok(!area104.includes("src/Input.tsx::Props"), `must not leak unrelated Input::Props:\n${area104}`);

    // #94: field-owner fallback must aggregate all owners and rank DriveFileBlock (2 importers) above ThumbnailURLInfo (0)
    const area94 = renderArea(graph, "blockToken");
    assert.ok(area94.includes("src/DriveModel.ts::DriveFileBlock <- src/DriveConsumer1.ts:1, src/DriveConsumer2.ts:1"), `expected aggregated DriveFileBlock importers:\n${area94}`);

    // #100 + #94: `## Callers` emits `file:line` and ranks exact `resolveKey` first
    const area100 = renderArea(graph, "resolveKey");
    assert.ok(area100.includes("src/KeySvc.ts::KeySvc.resolveKey <- src/KeyCaller.ts:3"), `expected caller with :line:\n${area100}`);
    assert.ok(area100.indexOf("KeySvc.resolveKey <-") < area100.indexOf("KeySvc.resolveKeyForInstance <-"), `exact method should rank first:\n${area100}`);

    // #98: external types resolved via explicit AST fallback
    const flow98 = renderFlow(graph, "checkUnread");
    assert.ok(flow98.includes("Room") && flow98.includes("MatrixEvent"), `expected Room/MatrixEvent AST fallback:\n${flow98}`);
    assert.ok(!flow98.includes("<unresolved>"), `unexpected <unresolved> in flow:\n${flow98}`);

    // #103: AMD deps + UMD IIFE exports
    const privFile = graph.files["public/src/admin/manage/privileges.js"];
    assert.ok(privFile && (graph.uses["public/src/admin/manage/privileges.js"] ?? []).includes("public/src/admin/modules/search.js"), `expected AMD dependency edge, uses=${JSON.stringify(graph.uses["public/src/admin/manage/privileges.js"])}`);
    assert.ok(privFile.functions.some((f) => f.name === "setupPrivs"), "expected AMD return export setupPrivs");
    const umdArea = renderArea(graph, "spawnPrivilegeStates");
    assert.ok(umdArea.includes("public/src/modules/helpers.common.js") && umdArea.includes("spawnPrivilegeStates"), `expected UMD IIFE export:\n${umdArea}`);

    // #106: CJS facade caller emits `:3`
    const area106 = renderArea(graph, "src/privileges/global.js::can");
    assert.ok(area106.includes("src/api/chats.js:3"), `expected CJS facade call-site :line in Symbol Importers:\n${area106}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
