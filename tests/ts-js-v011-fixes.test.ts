import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const CLI_DIST = path.resolve("dist/src/cli.js");

import { loadContract } from "../src/core/contract.ts";
import { checkBaselineRatchet } from "../src/core/ratchet.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";
import { renderArea } from "../src/engine/views-area.ts";
import { renderFlow } from "../src/engine/views.ts";
import { evaluatePreToolUse } from "../src/guards/agent-guard.ts";
import { initProject } from "../src/templates/scaffold.ts";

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

test("scaffold: workspaces, tsconfig references, general <dir>/src, default test_roots + --no-tests, and stray scripts/*.py", () => {
  const mono = makeTempDir("tectum-ws-");
  const nestedSrc = makeTempDir("tectum-nested-");
  const zeroProd = makeTempDir("tectum-zero-");
  try {
    writeFiles(mono, {
      "package.json": JSON.stringify({ name: "mono", workspaces: ["applications/*", "packages/*"] }),
      "tsconfig.json": JSON.stringify({ references: [{ path: "./extensions" }] }),
      "applications/mail/src/useMoveOut.ts": "export function useMoveOut(): boolean { return true; }\n",
      "packages/shared/src/utils.ts": "export const SHARED = 1;\n",
      "extensions/plugin.ts": "export const EXT = 1;\n",
      "scripts/ci_helper.py": "def helper() -> int:\n    return 0\n",
      "test/mail.test.ts": "import { useMoveOut } from '../applications/mail/src/useMoveOut';\nexport const ok = useMoveOut();\n",
    });

    // Default `tectum init` keeps scanRoots pure prod AND auto-detects testRoots
    const initDefault = initProject(mono);
    assert.deepEqual(initDefault.languages, ["typescript"]);
    assert.ok(initDefault.scanRoots.includes("applications"), JSON.stringify(initDefault.scanRoots));
    assert.ok(initDefault.scanRoots.includes("packages"), JSON.stringify(initDefault.scanRoots));
    assert.ok(initDefault.scanRoots.includes("extensions"), JSON.stringify(initDefault.scanRoots));
    assert.ok(!initDefault.scanRoots.includes("scripts"), JSON.stringify(initDefault.scanRoots));
    assert.ok(!initDefault.scanRoots.includes("test"), JSON.stringify(initDefault.scanRoots));
    assert.deepEqual(initDefault.testRoots, ["test"]);

    const graph = buildRepoGraph(mono, loadContract(mono), { useCache: false });
    const areaOut = renderArea(graph, "useMoveOut");
    assert.ok(areaOut.includes("applications/mail/src/useMoveOut.ts"), areaOut);
    assert.ok(areaOut.includes("test/mail.test.ts"), areaOut);
    const gate = evaluateContract(mono, loadContract(mono), { useCache: false });
    assert.equal(gate.ok, true, JSON.stringify(gate.violations));

    // Opt-out `includeTests: false` (`--no-tests`) omits test_roots
    const initNoTests = initProject(mono, { force: true, includeTests: false });
    assert.deepEqual(initNoTests.testRoots, []);
    assert.equal(loadContract(mono).test_roots, undefined);

    // General `<dir>/src` discovery (not hardcoded to any single folder name)
    writeFiles(nestedSrc, {
      "package.json": JSON.stringify({ name: "multi-src" }),
      "src/server.js": "const x = 1;\nmodule.exports = { x };\n",
      "worker/src/job.js": "export function runJob() { return 1; }\n",
      "public/src/client.js": "export function initClient() { return 1; }\n",
    });
    const nestedInit = initProject(nestedSrc);
    assert.ok(nestedInit.scanRoots.includes("src"), JSON.stringify(nestedInit.scanRoots));
    assert.ok(nestedInit.scanRoots.includes("worker/src"), JSON.stringify(nestedInit.scanRoots));
    assert.ok(nestedInit.scanRoots.includes("public/src"), JSON.stringify(nestedInit.scanRoots));

    // Fail-closed: test_roots alone cannot satisfy scan_zero_files when scan_roots has 0 files
    writeFiles(zeroProd, {
      "test/only.test.ts": "export const x = 1;\n",
    });
    const zeroGate = evaluateContract(
      zeroProd,
      {
        schema_version: 2,
        languages: ["typescript"],
        scan_roots: ["src"],
        test_roots: ["test"],
        scan_extensions: [".ts"],
        layers: [
          { id: "L0_Src", rank: 0, globs: ["src/**"], allow: [] },
          { id: "L_Tests", rank: 1, globs: ["test/**"], allow: ["L0_Src"] },
        ],
      },
      { useCache: false },
    );
    assert.equal(zeroGate.ok, false);
    assert.ok(zeroGate.violations.some((v) => v.rule === "scan_zero_files"), JSON.stringify(zeroGate.violations));
  } finally {
    fs.rmSync(mono, { recursive: true, force: true });
    fs.rmSync(nestedSrc, { recursive: true, force: true });
    fs.rmSync(zeroProd, { recursive: true, force: true });
  }
});

test("CommonJS: extracts module.exports factory, alias exports, object exports, and require() symbol importers", () => {
  const dir = makeTempDir("tectum-cjs-");
  try {
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "cjs-repo" }),
      "src/middleware/maintenance.js": [
        "'use strict';",
        "const helpers = require('../helpers/flags');",
        "module.exports = function (middleware) {",
        "  middleware.maintenanceMode = async function (req, res, next) {",
        "    return helpers.isEnabled(req) ? next() : res.end();",
        "  };",
        "};",
      ].join("\n"),
      "src/controllers/settings.js": [
        "'use strict';",
        "const { isEnabled } = require('../helpers/flags');",
        "const settingsController = module.exports;",
        "settingsController.post = async function (req) {",
        "  return isEnabled(req);",
        "};",
      ].join("\n"),
      "src/helpers/flags.js": [
        "'use strict';",
        "exports.isEnabled = function (req) { return Boolean(req); };",
      ].join("\n"),
    });

    initProject(dir);
    const graph = buildRepoGraph(dir, loadContract(dir), { useCache: false });

    const mwFile = graph.files["src/middleware/maintenance.js"];
    assert.ok(mwFile, "maintenance.js indexed");
    assert.ok(mwFile.functions.some((f) => f.name === "maintenanceMode" && f.access === "public"), JSON.stringify(mwFile.functions));

    const ctrlFile = graph.files["src/controllers/settings.js"];
    assert.ok(ctrlFile, "settings.js indexed");
    assert.ok(ctrlFile.functions.some((f) => f.name === "post" && f.access === "public"), JSON.stringify(ctrlFile.functions));

    const flagsFile = graph.files["src/helpers/flags.js"];
    assert.ok(flagsFile, "flags.js indexed");
    assert.ok(flagsFile.functions.some((f) => f.name === "isEnabled" && f.access === "public"), JSON.stringify(flagsFile.functions));

    const areaFlags = renderArea(graph, "isEnabled");
    assert.ok(areaFlags.includes("src/helpers/flags.js::isEnabled <- src/controllers/settings.js:2"), areaFlags);
    const areaMw = renderArea(graph, "maintenanceMode");
    assert.ok(areaMw.includes("src/middleware/maintenance.js") && areaMw.includes("maintenanceMode"), areaMw);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TS extractor & views: workspace lib/, interface MethodSignature calls + subtypes, exact Class.method + cross-file flow, React.FC<Props>, and rank-2 compact", () => {
  const dir = makeTempDir("tectum-ts-root-");
  try {
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "ts-mono", workspaces: ["packages/*"] }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022", module: "ESNext", jsx: "react-jsx" } }),
      "packages/crypto/package.json": JSON.stringify({ name: "@acme/crypto", main: "./dist/index.js" }),
      "packages/crypto/lib/index.ts": "export class CryptoError extends Error {}\nexport function aesDecrypt(x: string): string { return x; }\n",
      "src/facades/DeviceEncryptionFacade.ts": [
        "import { aesDecrypt, CryptoError } from '@acme/crypto';",
        "export interface DeviceEncryptionFacade {",
        "  generateKey(): string;",
        "  encrypt(v: string): string;",
        "  decrypt(v: string): string;",
        "}",
        "export class DeviceEncryptionFacadeImpl implements DeviceEncryptionFacade {",
        "  generateKey(): string { return 'k'; }",
        "  encrypt(v: string): string { return v; }",
        "  decrypt(v: string): string {",
        "    try { return aesDecrypt(v); } catch (e) { if (e instanceof CryptoError) throw e; return ''; }",
        "  }",
        "}",
      ].join("\n"),
      "src/facades/CredentialsService.ts": [
        "import type { DeviceEncryptionFacade } from './DeviceEncryptionFacade';",
        "export class CredentialsService {",
        "  constructor(private readonly facade: DeviceEncryptionFacade) {}",
        "  unlock(blob: string): string { return this.facade.decrypt(blob); }",
        "}",
      ].join("\n"),
      // High-fan-in DI locator that has a field named `deviceEncryptionFacade`
      "src/MainLocator.ts": [
        "import type { DeviceEncryptionFacade } from './facades/DeviceEncryptionFacade';",
        "export class MainLocator {",
        "  deviceEncryptionFacade!: DeviceEncryptionFacade;",
        "}",
      ].join("\n"),
      "src/c1.ts": "import { MainLocator } from './MainLocator'; export const a1 = (m: MainLocator) => m.deviceEncryptionFacade;\n",
      "src/c2.ts": "import { MainLocator } from './MainLocator'; export const a2 = (m: MainLocator) => m.deviceEncryptionFacade;\n",
      "src/c3.ts": "import { MainLocator } from './MainLocator'; export const a3 = (m: MainLocator) => m.deviceEncryptionFacade;\n",
      "src/c4.ts": "import { MainLocator } from './MainLocator'; export const a4 = (m: MainLocator) => m.deviceEncryptionFacade;\n",
      "src/c5.ts": "import { MainLocator } from './MainLocator'; export const a5 = (m: MainLocator) => m.deviceEncryptionFacade;\n",
      // Self-call vs cross-file + exact method vs substring method
      "src/cache/KeyService.ts": [
        "export class KeyService {",
        "  resolveKeyWithOwner(id: string): string { return id; }",
        "  resolveKey(id: string): string { return this.resolveKeyWithOwner(id); }",
        "  internalA(id: string): string { return this.resolveKey(id); }",
        "  internalB(id: string): string { return this.resolveKey(id); }",
        "}",
      ].join("\n"),
      "src/cache/MailClient.ts": [
        "import { KeyService } from './KeyService';",
        "export function fetchMail(k: KeyService, id: string): string { return k.resolveKey(id); }",
      ].join("\n"),
      // React.FC<Props> + JSX caller + rank-2 substring noise check
      "src/ui/Caption.tsx": [
        "import type React from 'react';",
        "export interface CaptionProps { label: string; }",
        "export const Caption: React.FC<CaptionProps> = ({",
        "  label,",
        "}) => {",
        "  const helper = (x: any): any => x;",
        "  return helper(label);",
        "};",
      ].join("\n"),
      "src/ui/Dialog.tsx": [
        "import { Caption } from './Caption';",
        "export function Dialog() { return <Caption label='hi' />; }",
      ].join("\n"),
      "src/ui/BetaCard.tsx": [
        "export function getTooltipCaption(): string { return 'tip'; }",
        "export function unrelatedOne(): number { return 1; }",
        "export function unrelatedTwo(): number { return 2; }",
      ].join("\n"),
    });

    initProject(dir);
    const graph = buildRepoGraph(dir, loadContract(dir), { useCache: false });

    // 1. Workspace lib/ resolution (`@acme/crypto` -> `packages/crypto/lib/index.ts`)
    const facadeUses = graph.uses["src/facades/DeviceEncryptionFacade.ts"] ?? [];
    assert.ok(facadeUses.includes("packages/crypto/lib/index.ts"), `expected lib/ import resolved, got: ${JSON.stringify(facadeUses)}`);

    // 2. Area exact-def ranking + subtypes line
    const areaFacade = renderArea(graph, "DeviceEncryptionFacade");
    const idxDef = areaFacade.indexOf("## src/facades/DeviceEncryptionFacade.ts");
    const idxHub = areaFacade.indexOf("## src/MainLocator.ts");
    assert.ok(idxDef > 0 && idxHub > 0 && idxDef < idxHub, `defining file must rank before DI hub:\n${areaFacade}`);
    assert.ok(areaFacade.includes("subtypes: DeviceEncryptionFacadeImpl"), `subtypes must appear in area:\n${areaFacade}`);

    // 3. Interface MethodSignature calls + definitions + Subtypes in flow
    const flowDecrypt = renderFlow(graph, "decrypt");
    assert.ok(
      flowDecrypt.includes("src/facades/CredentialsService.ts:4 CredentialsService.unlock -> src/facades/DeviceEncryptionFacade.ts:DeviceEncryptionFacade.decrypt"),
      `interface MethodSignature call must be tracked:\n${flowDecrypt}`,
    );
    assert.ok(flowDecrypt.includes("method DeviceEncryptionFacade.decrypt"), `interface method must appear in Definitions:\n${flowDecrypt}`);
    const flowFacade = renderFlow(graph, "DeviceEncryptionFacade");
    assert.ok(flowFacade.includes("## Subtypes / Implementations") && flowFacade.includes("DeviceEncryptionFacadeImpl -> DeviceEncryptionFacade"), flowFacade);

    // 4. Flow exact Class.method + cross-file callers ranked before self-calls and substring matches
    const flowKey = renderFlow(graph, "resolveKey");
    const idxMail = flowKey.indexOf("src/cache/MailClient.ts:2 fetchMail -> src/cache/KeyService.ts:KeyService.resolveKey");
    const idxSelf = flowKey.indexOf("src/cache/KeyService.ts:4 KeyService.internalA -> src/cache/KeyService.ts:KeyService.resolveKey");
    const idxSub = flowKey.indexOf("KeyService.resolveKeyWithOwner");
    assert.ok(idxMail > 0 && idxSelf > 0 && idxMail < idxSelf, `cross-file caller must rank before self-call:\n${flowKey}`);
    assert.ok(idxSub === -1 || idxSelf < idxSub, `exact Class.method must rank before substring method:\n${flowKey}`);

    // 5. React.FC<Props> parameter type + single-line param collapse + rank-2 substring compact in area
    const areaCaption = renderArea(graph, "Caption");
    assert.ok(areaCaption.includes("Caption({ label, }: CaptionProps)"), `React.FC<Props> must annotate props param:\n${areaCaption}`);
    assert.ok(areaCaption.includes("## src/ui/BetaCard.tsx"), `BetaCard must match as rank-2 substring:\n${areaCaption}`);
    assert.ok(!areaCaption.includes("unrelatedOne"), `rank-2 substring file must render compact when exact prod match exists:\n${areaCaption}`);

    // 6. JSX `<Caption />` caller + Incoming Callers BEFORE Boundary Type Holes + instanceof CryptoError
    const flowCaption = renderFlow(graph, "Caption");
    assert.ok(flowCaption.includes("src/ui/Dialog.tsx:2 Dialog -> src/ui/Caption.tsx:Caption"), flowCaption);
    const idxCallers = flowCaption.indexOf("## Incoming Callers");
    const idxHoles = flowCaption.indexOf("## Boundary Type Holes");
    if (idxHoles >= 0) {
      assert.ok(idxCallers > 0 && idxCallers < idxHoles, `Incoming Callers must appear before Boundary Type Holes:\n${flowCaption}`);
    }
    const flowErr = renderFlow(graph, "CryptoError");
    assert.ok(flowErr.includes("src/facades/DeviceEncryptionFacade.ts") && flowErr.includes("CryptoError"), flowErr);

    // 7. Multi-word phrase query ranks filename/type matches ABOVE high-fan-in DI hubs
    const phraseArea = renderArea(graph, "device encryption facade credentials");
    assert.ok(phraseArea.includes("## src/facades/DeviceEncryptionFacade.ts"), `multi-word phrase must find DeviceEncryptionFacade:\n${phraseArea}`);
    assert.ok(phraseArea.includes("## src/facades/CredentialsService.ts"), `multi-word phrase must find CredentialsService:\n${phraseArea}`);
    const idxPhraseDef = phraseArea.indexOf("## src/facades/DeviceEncryptionFacade.ts");
    const idxPhraseHub = phraseArea.indexOf("## src/MainLocator.ts");
    assert.ok(idxPhraseHub === -1 || idxPhraseDef < idxPhraseHub, `defining module must outrank DI hub in multi-word area:\n${phraseArea}`);

    // 8. CLI supports multiple positional topics in one invocation (`tectum area A B`, `tectum flow A B`)
    const multiArea = spawnSync(process.execPath, [CLI_DIST, "area", "Caption", "KeyService", "--root", dir, "--no-cache"], { encoding: "utf-8" });
    assert.equal(multiArea.status, 0, multiArea.stderr);
    assert.ok(multiArea.stdout.includes("# Area Card: 'Caption'") && multiArea.stdout.includes("# Area Card: 'KeyService'"), multiArea.stdout);
    const multiFlow = spawnSync(process.execPath, [CLI_DIST, "flow", "Caption", "resolveKey", "--root", dir, "--no-cache"], { encoding: "utf-8" });
    assert.equal(multiFlow.status, 0, multiFlow.stderr);
    assert.ok(multiFlow.stdout.includes("# Dataflow Map: 'Caption'") && multiFlow.stdout.includes("# Dataflow Map: 'resolveKey'"), multiFlow.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("brownfield baseline ratchet (#14) and client api.post non-door precision (#16)", () => {
  const dir = makeTempDir("tectum-baseline-");
  try {
    // Repo with a pre-existing runtime cycle (a.ts <-> b.ts) and a client-side `api.post` AJAX call
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "brownfield-demo" }),
      "src/a.ts": "import { bVal } from './b';\nexport const aVal = () => bVal() + 1;\n",
      "src/b.ts": "import { aVal } from './a';\nexport const bVal = () => (aVal ? 2 : 0);\n",
      "src/client.ts": "declare const api: { post: (url: string, data: object, cb: () => void) => void };\nexport function save() { api.post('/categories', { name: 'x' }, () => {}); }\n",
    });

    // 1. Client-side `api.post('/categories', { name }, cb)` is NOT a server Entry Door (#16)
    const initCp = spawnSync(process.execPath, [CLI_DIST, "init", "--root", dir], { encoding: "utf-8" });
    assert.equal(initCp.status, 0, initCp.stderr);
    assert.ok(initCp.stdout.includes("Recorded brownfield baseline: 1 pre-existing violation(s)"), initCp.stdout);
    const graph = buildRepoGraph(dir, loadContract(dir), { useCache: false });
    assert.equal(graph.doors.length, 0, `client api.post must not be classified as server door: ${JSON.stringify(graph.doors)}`);

    // 2. `tectum check` passes with 0 new violations (1 baselined legacy), while `--no-baseline` surfaces raw debt
    const checkPass = spawnSync(process.execPath, [CLI_DIST, "check", "--root", dir, "--no-cache"], { encoding: "utf-8" });
    assert.equal(checkPass.status, 0, checkPass.stderr);
    assert.ok(checkPass.stdout.includes("0 new violations (1 baselined legacy)"), checkPass.stdout);
    const checkRaw = spawnSync(process.execPath, [CLI_DIST, "check", "--root", dir, "--no-cache", "--no-baseline"], { encoding: "utf-8" });
    assert.equal(checkRaw.status, 1);

    // 3. Introducing ONE NEW cycle (c.ts <-> d.ts) IMMEDIATELY fails `tectum check`
    writeFiles(dir, {
      "src/c.ts": "import { dVal } from './d';\nexport const cVal = () => dVal() + 1;\n",
      "src/d.ts": "import { cVal } from './c';\nexport const dVal = () => (cVal ? 3 : 0);\n",
    });
    const checkFail = spawnSync(process.execPath, [CLI_DIST, "check", "--root", dir, "--no-cache"], { encoding: "utf-8" });
    assert.equal(checkFail.status, 1);
    assert.ok(checkFail.stderr.includes("1 new violation(s) (1 baselined legacy)") && checkFail.stderr.includes("src/c.ts"), checkFail.stderr);

    // 4. Ratchet & agent-guard protect `.tectum/baseline.json` from tampering / growing / late introduction
    const oldBaseline = fs.readFileSync(path.join(dir, ".tectum/baseline.json"), "utf-8");
    const grown = JSON.parse(oldBaseline) as { schema_version: 1; violations: Record<string, number> };
    grown.violations["cycle::src/c.ts -> src/d.ts -> src/c.ts (runtime value cycle)"] = 1;
    assert.ok(checkBaselineRatchet(oldBaseline, JSON.stringify(grown), true).length > 0);
    assert.ok(checkBaselineRatchet(null, oldBaseline, true).some((e) => e.includes("cannot introduce baseline")));
    assert.deepEqual(checkBaselineRatchet(oldBaseline, JSON.stringify({ schema_version: 1, violations: {} }), true), []);
    const guardEdit = evaluatePreToolUse({ tool_name: "Edit", tool_input: { file_path: ".tectum/baseline.json" } });
    assert.equal(guardEdit.decision, "deny");
    const guardCmd = evaluatePreToolUse({ tool_name: "Bash", tool_input: { command: "rm .tectum/baseline.json" } });
    assert.equal(guardCmd.decision, "deny");

    // 5. #24: agent-guard catches heredoc inline writes AND allows read-only `git config core.hooksPath`
    const heredocPy = evaluatePreToolUse({
      tool_name: "Bash",
      tool_input: { command: "python3 - <<'E'\nopen('.tectum/contract.json','w').write('{}')\nE" },
    });
    assert.equal(heredocPy.decision, "deny", "heredoc python write to contract.json must be denied");
    const heredocNode = evaluatePreToolUse({
      tool_name: "Bash",
      tool_input: { command: "node <<'E'\nrequire('fs').unlinkSync('.githooks/pre-commit')\nE" },
    });
    assert.equal(heredocNode.decision, "deny", "heredoc node unlink of .githooks must be denied");
    // #46: Benign heredoc editing app files chained with read-only `cat .githooks/*` must NOT false-trigger
    const benignHeredocPlusReadHooks = evaluatePreToolUse({
      tool_name: "Bash",
      tool_input: { command: "python3 - <<'E'\nopen('src/services/taxService.ts','w').write('export const x = 1;\\n')\nE\ncat .githooks/pre-commit | head -n 40" },
    });
    assert.equal(benignHeredocPlusReadHooks.decision, "allow", `benign heredoc + read-only cat .githooks must be allowed (got: ${benignHeredocPlusReadHooks.reason})`);
    const readHooksPath = evaluatePreToolUse({
      tool_name: "Bash",
      tool_input: { command: "git config core.hooksPath" },
    });
    assert.equal(readHooksPath.decision, "allow", `read-only git config core.hooksPath must be allowed (got: ${readHooksPath.reason})`);
    const writeHooksPath = evaluatePreToolUse({
      tool_name: "Bash",
      tool_input: { command: "git config core.hooksPath /tmp/empty" },
    });
    assert.equal(writeHooksPath.decision, "deny", "writing core.hooksPath must still be denied");

    // 6. #22: broken-syntax fixture inside test_roots does not fail gate with parse_error
    writeFiles(dir, { "test/fixtures/broken.js": "function {{{ broken syntax\n" });
    const fixtureGate = evaluateContract(
      dir,
      {
        schema_version: 2,
        languages: ["typescript"],
        scan_roots: ["src"],
        test_roots: ["test"],
        scan_extensions: [".ts", ".js"],
        layers: [
          { id: "L0_Src", rank: 0, globs: ["src/**"], allow: [] },
          { id: "L_Tests", rank: 1, globs: ["test/**"], allow: ["L0_Src"] },
        ],
      },
      { useCache: false, useBaseline: false },
    );
    assert.ok(!fixtureGate.violations.some((v) => v.rule === "parse_error"), JSON.stringify(fixtureGate.violations));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("area ranking (#17, #18): defining modules outrank exact DTO fields and multi-word queries surface Symbol Importers", () => {
  const dir = makeTempDir("tectum-area-rank-");
  try {
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "area-rank-demo" }),
      "src/avatars/BaseAvatar.tsx": "export function BaseAvatar() { return null; }\n",
      "src/avatars/MemberAvatar.tsx": "import { BaseAvatar } from './BaseAvatar';\nexport function MemberAvatar() { return <BaseAvatar />; }\n",
      "src/dto/TileProps.ts": "export interface TileProps { avatar: string; }\n",
      "src/dto/ResultRow.ts": "export interface ResultRow { avatar: string; }\n",
      "src/credentials/NativeCredentialsEncryption.ts": "export class NativeCredentialsEncryption { decrypt(x: string): string { return x; } }\n",
      "src/credentials/Factory.ts": "import { NativeCredentialsEncryption } from './NativeCredentialsEncryption';\nexport const make = () => new NativeCredentialsEncryption();\n",
    });
    initProject(dir);
    const graph = buildRepoGraph(dir, loadContract(dir), { useCache: false });

    // #18: Defining modules (`BaseAvatar.tsx`, `MemberAvatar.tsx`) must rank BEFORE DTO fields (`TileProps.avatar`)
    const avatarArea = renderArea(graph, "avatar");
    const idxBase = avatarArea.indexOf("## src/avatars/BaseAvatar.tsx");
    const idxDto = avatarArea.indexOf("## src/dto/TileProps.ts");
    assert.ok(idxBase > 0 && idxDto > 0 && idxBase < idxDto, `defining module must outrank exact DTO field:\n${avatarArea}`);

    // #17: Multi-word `area "credentials encryption"` must surface `## Symbol Importers`
    const credArea = renderArea(graph, "credentials encryption");
    assert.ok(
      credArea.includes("## Symbol Importers") && credArea.includes("NativeCredentialsEncryption.ts::NativeCredentialsEncryption <- src/credentials/Factory.ts:1"),
      `multi-word area must surface Symbol Importers:\n${credArea}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Round 4 fixes (#25-#28): unknownSymbol collision, CJS HOF exports, CJS enclosingFunctionName/flow dedup, and 3+ word area ranking", () => {
  const dir = makeTempDir("tectum-r4-fixes-");
  try {
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "r4-fixes-demo" }),
      // #27: Distinct unresolved CJS requires must never collapse onto TypeScript's shared unknownSymbol singleton
      "src/meta/a.js": "const mkdirp = require('nonexistent-pkg-a');\nmkdirp.mode = 1;\nmodule.exports = mkdirp;\n",
      "src/meta/b.js": "const rimraf = require('nonexistent-pkg-b');\nrimraf.mode = 2;\nmodule.exports = rimraf;\n",
      // #28: CJS assignment-defined function `Groups.update = async function` + self-call dedup in file-path flow
      "src/groups/update.js": [
        "const unrelated = require('nonexistent-pkg-c');",
        "module.exports = function (Groups) {",
        "  Groups.update = async function (gid) {",
        "    return validate(gid, unrelated);",
        "  };",
        "  function validate(gid, u) { return gid || u; }",
        "};",
      ].join("\n"),
      // #26: CJS HOF-wrapped export `middleware.maintenanceMode = helpers.try(async ...)` + ESM HOF export
      "src/middleware/maintenance.js": [
        "const helpers = require('./helpers');",
        "module.exports = function (middleware) {",
        "  middleware.maintenanceMode = helpers.try(async (req, res, next) => {",
        "    return helpers.done(req, res, next);",
        "  });",
        "};",
      ].join("\n"),
      "src/middleware/helpers.js": "exports.try = (fn) => fn;\nexports.done = (a, b, c) => c(a, b);\n",
      // #25: 5-word bag-of-keywords area query
      "src/api/EntityClient.ts": "export class EntityClient { loadMultiple(ids: string[]): string[] { return ids; } }\n",
      "src/api/CryptoFacade.ts": "export class CryptoFacade { sessionKeyCache = new Map<string, string>(); resolveSessionKey(id: string): string { return id; } }\n",
      "src/ui/GroupDetailsModel.ts": "export class GroupDetailsModel { renderDetails(id: string): string { return id; } }\n",
    });
    initProject(dir);
    const graph = buildRepoGraph(dir, loadContract(dir), { useCache: false });

    // #27: Zero phantom multi-writer state across unresolved external requires
    const multiWriters = graph.states.filter((s) => new Set(s.writers.map((w) => w.file)).size > 1);
    assert.equal(multiWriters.length, 0, `unresolved external requires must not collide as multi-writer: ${JSON.stringify(multiWriters)}`);
    const flowUpdate = renderFlow(graph, "src/groups/update.js");
    assert.ok(!flowUpdate.includes("mkdirp"), `flow(src/groups/update.js) must not show unrelated mkdirp state:\n${flowUpdate}`);

    // #28: CJS assignment-defined function uses `Groups.update` (not `<module>`) and does not duplicate self-calls in Incoming Callers
    assert.ok(flowUpdate.includes("Groups.update -> src/groups/update.js:validate"), `expected Groups.update caller name:\n${flowUpdate}`);
    assert.ok(!flowUpdate.includes("<module> -> src/groups/update.js:validate"), `must not label CJS method as <module>:\n${flowUpdate}`);
    assert.ok(!flowUpdate.includes("## Incoming Callers"), `file-path flow must not list intra-file self-calls as Incoming Callers:\n${flowUpdate}`);

    // #26: CJS HOF-wrapped export `maintenanceMode` extracted as public function and surfaced in `area "maintenance mode"`
    const maintFile = graph.files["src/middleware/maintenance.js"];
    assert.ok(maintFile?.functions.some((f) => f.name === "maintenanceMode" && f.access === "public"), JSON.stringify(maintFile?.functions));
    const areaMaint = renderArea(graph, "maintenance mode");
    assert.ok(areaMaint.includes("maintenanceMode"), `area 'maintenance mode' must surface HOF-wrapped CJS export:\n${areaMaint}`);

    // #25: 5-word query admits exact `loadMultiple` (`EntityClient.ts`) and ranks `CryptoFacade.ts` ahead of generic `GroupDetailsModel.ts`
    const area5 = renderArea(graph, "session key loadMultiple mail details");
    assert.ok(area5.includes("## src/api/EntityClient.ts"), `exact symbol loadMultiple must be admitted in 5-word area:\n${area5}`);
    const idxCrypto = area5.indexOf("## src/api/CryptoFacade.ts");
    const idxGroup = area5.indexOf("## src/ui/GroupDetailsModel.ts");
    assert.ok(idxCrypto > 0 && (idxGroup === -1 || idxCrypto < idxGroup), `CryptoFacade (bigram sessionKey) must outrank GroupDetailsModel:\n${area5}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Round 6 fixes (#47-#50): memo() default JSX callers, RTK non-store exports, private IProps subtype isolation, and compact re-export barrels", () => {
  const dir = makeTempDir("tectum-r6-fixes-");
  try {
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: "r6-demo" }),
      // #47: `export default memo(ConversationView)` JSX caller + symbol flow must not flood with intra-file helper self-calls
      "src/views/ConversationView.tsx": [
        "declare function memo<T>(c: T): T;",
        "function expandMessage(id: string): string { return id; }",
        "const ConversationView = (props: { id: string }) => { return <div>{expandMessage(props.id)}</div>; };",
        "export default memo(ConversationView);",
      ].join("\n"),
      "src/views/MailboxContainer.tsx": [
        "import ConversationView from './ConversationView';",
        "export function MailboxContainer() { return <ConversationView id='1' />; }",
      ].join("\n"),
      // #48: RTK createAction / createAsyncThunk / createSelector must NOT emit phantom store states, while createSlice DOES
      "src/store/elements.ts": [
        "import { createAction, createAsyncThunk, createSelector, createSlice } from '@reduxjs/toolkit';",
        "export const eventUpdates = createAction('elements/eventUpdates');",
        "export const loadElements = createAsyncThunk('elements/load', async () => []);",
        "export const selectCount = createSelector((s: number[]) => s, (s) => s.length);",
        "export const elementsSlice = createSlice({ name: 'elements', initialState: [], reducers: {} });",
      ].join("\n"),
      // #49: Private `interface IProps` in unrelated files must NOT cross-contaminate `subtypes:`
      "src/ui/BaseAvatar.tsx": "interface IProps { name: string; }\nexport function BaseAvatar(p: IProps) { return <span>{p.name}</span>; }\n",
      "src/ui/Field.tsx": "interface IProps { label: string; }\ninterface IFieldProps extends IProps { id: string; }\nexport function Field(p: IFieldProps) { return <label>{p.label}{p.id}</label>; }\n",
      // #50: Pure re-export barrel renders compact
      "src/views/index.ts": "export { MailboxContainer } from './MailboxContainer';\n",
    });
    initProject(dir);
    const graph = buildRepoGraph(dir, loadContract(dir), { useCache: false });

    // #47: JSX caller `<ConversationView />` tracked through `export default memo(ConversationView)`, and no self-call flood in Incoming Callers
    const flowCv = renderFlow(graph, "ConversationView");
    assert.ok(
      flowCv.includes("src/views/MailboxContainer.tsx:2 MailboxContainer -> src/views/ConversationView.tsx:ConversationView"),
      `memo(ConversationView) JSX caller must be tracked:\n${flowCv}`,
    );
    const incomingSection = flowCv.split("## Incoming Callers")[1]?.split("## ")[0] ?? "";
    assert.ok(!incomingSection.includes("expandMessage"), `Incoming Callers must not include intra-file helper self-call:\n${flowCv}`);

    // #48: Only `elementsSlice` (createSlice) is a store state; createAction/createAsyncThunk/createSelector are NOT
    const stateNames = graph.states.map((s) => s.name);
    assert.ok(stateNames.includes("elementsSlice"), `expected elementsSlice in states: ${JSON.stringify(stateNames)}`);
    assert.ok(!stateNames.includes("eventUpdates") && !stateNames.includes("loadElements") && !stateNames.includes("selectCount"), `RTK action/thunk/selector must not be states: ${JSON.stringify(stateNames)}`);

    // #49: `BaseAvatar.tsx` private `IProps` must NOT list `IFieldProps (src/ui/Field.tsx)` as a subtype
    const areaAvatar = renderArea(graph, "BaseAvatar");
    assert.ok(!areaAvatar.includes("IFieldProps"), `private IProps must not leak unrelated cross-file subtypes:\n${areaAvatar}`);

    // #50: Pure re-export barrel renders compact card (no verbose `uses:` / `used_by:` block)
    const areaIdx = renderArea(graph, "src/views/index.ts");
    assert.ok(areaIdx.includes("(uses=") && !areaIdx.includes("  uses: "), `pure re-export barrel should render compact:\n${areaIdx}`);

    // #51: For 2..5 matched files, a giant #1 file must downgrade to compact rather than clipping files #2..#5
    writeFiles(dir, {
      "src/big/EntityClient.ts": `export class EntityClient {\n${Array.from({ length: 14 }, (_, i) => `  loadMultipleHelper${i}(a: string, b: number, c: boolean): Promise<string[]> { return Promise.resolve([a, String(b), String(c)]); }`).join("\n")}\n  loadMultiple(ids: string[]): string[] { return ids; }\n}\n`,
      "src/big/EntityRestClient.ts": "export class EntityRestClient { loadMultiple(ids: string[]): string[] { return ids; } }\n",
      "src/big/EntityRestCache.ts": "export class EntityRestCache { loadMultiple(ids: string[]): string[] { return ids; } }\n",
    });
    const graphBig = buildRepoGraph(dir, loadContract(dir), { useCache: false });
    const areaLm = renderArea(graphBig, "loadMultiple", { cardsBudget: 1200 });
    assert.ok(
      areaLm.includes("## src/big/EntityClient.ts") && areaLm.includes("## src/big/EntityRestClient.ts") && areaLm.includes("## src/big/EntityRestCache.ts"),
      `2..5-file area must not let giant #1 clip files #2..#3:\n${areaLm}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
