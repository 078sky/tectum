import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  classifyLayer,
  collectSourceFiles,
  getHooksConfig,
  scanExtraCoupledFiles,
  validateContractTop,
} from "../src/core/contract.ts";
import {
  canonicalFieldType,
  formatSignatureCompact,
  isTestFilePath,
  matchGlob,
  normalizeBoundaryRoot,
  normGlobKey,
} from "../src/core/glob.ts";
import {
  detectDuplicateConstants,
  detectShingleClones,
  detectStructuralTypeDuplicates,
} from "../src/core/dedup.ts";
import {
  enumerateElementaryCycles,
  minRotation,
  tarjanSccs,
} from "../src/core/graph.ts";
import { emptyFileInfo, type FileInfo, type Violation } from "../src/core/ir.ts";
import {
  checkAppendOnlyLedger,
  checkContractRatchet,
  checkIsolatedFileCommit,
  checkMergeLedgerPreservation,
} from "../src/core/ratchet.ts";

test("glob matching, normalization, canonical types, and compact signatures", () => {
  assert.equal(matchGlob("src/core/a.ts", "src/core/**"), true);
  assert.equal(matchGlob("src/core/sub/a.ts", "./src//core/**"), true);
  assert.equal(matchGlob("src/core/sub/a.ts", "src/core/*.ts"), false);
  assert.equal(matchGlob("src/a/b/c.ts", "src/**/c.ts"), true);
  assert.equal(matchGlob("src/c.ts", "src/**/c.ts"), true);
  assert.equal(normGlobKey(" ./src//core/** "), "src/core/**");

  assert.equal(normalizeBoundaryRoot("src/pkg/"), "src/pkg");
  assert.equal(normalizeBoundaryRoot("../etc"), "");
  assert.equal(normalizeBoundaryRoot("."), "");

  assert.equal(canonicalFieldType("Readonly<string | null>"), "str");
  assert.equal(canonicalFieldType("'draft' | 'sent'"), "str");
  assert.equal(canonicalFieldType("Optional[int]"), "int");
  assert.equal(canonicalFieldType("number[]"), "list");
  assert.equal(canonicalFieldType("unknown"), "");

  assert.equal(isTestFilePath("src/__tests__/foo.ts"), true);
  assert.equal(isTestFilePath("src/foo.test.tsx"), true);
  assert.equal(isTestFilePath("tests/test_core.py"), true);
  assert.equal(isTestFilePath("test/lib/ansible_test/_internal/data.py"), true);
  assert.equal(isTestFilePath("conans/test/utils/tools.py"), true);
  assert.equal(isTestFilePath("modin/pandas/test/utils.py"), true);
  assert.equal(isTestFilePath("src/foo.ts"), false);
  assert.equal(isTestFilePath("lib/ansible/inventory/data.py"), false);

  const compact = formatSignatureCompact(
    "alpha: VeryLongFirstTypeName, beta: VeryLongSecondTypeName, gamma: VeryLongThirdTypeName, delta: VeryLongFourthTypeName",
    ": Promise<Result>",
    { maxLen: 80 },
  );
  assert.ok(compact.length <= 80 && compact.includes("alpha") && compact.includes("delta"));
});

test("iterative tarjanSccs is stack-safe on 2000-node chain and enumerateElementaryCycles finds canonical cycles", () => {
  const nodes: string[] = [];
  const adj: Record<string, string[]> = {};
  for (let i = 0; i < 2000; i++) {
    const id = `n${String(i).padStart(4, "0")}`;
    nodes.push(id);
    adj[id] = i < 1999 ? [`n${String(i + 1).padStart(4, "0")}`] : ["n0000"];
  }
  const sccs = tarjanSccs(nodes, adj);
  assert.equal(sccs.length, 1);
  assert.equal(sccs[0]!.length, 2000);

  const trunc: string[][] = [];
  const cyc = enumerateElementaryCycles(["a", "b", "c"], { a: ["b"], b: ["c"], c: ["a", "b"] }, 10, trunc);
  assert.equal(trunc.length, 0);
  const rots = cyc.map((c) => minRotation(c).join("->")).sort();
  assert.deepEqual(rots, ["a->b->c", "b->c"]);
});

test("dedup algorithms: shingle clones, structural types (0-field interface non-suppression), and duplicate constants", () => {
  const mkFile = (rel: string, layer: string): FileInfo => {
    const fi = emptyFileInfo(rel, 50, "", "typescript");
    fi.layer = layer;
    return fi;
  };
  const fA = mkFile("src/core/models.ts", "L0_Core");
  const fB = mkFile("src/app/dup.ts", "L2_App");

  const sharedShingles = Array.from({ length: 30 }, (_, i) => `sh_${i}`);
  const fAMut = {
    ...fA,
    types: [
      {
        name: "Disposable", simpleName: "Disposable", kind: "interface", access: "public" as const,
        bases: [], isDataModel: false, isFrozenModel: false, local: false, topLevel: true,
        doc: "", line: 1, endLine: 3, methodNames: ["dispose"],
      },
      {
        name: "CanonOrder", simpleName: "CanonOrder", kind: "class", access: "public" as const,
        bases: ["Disposable"], isDataModel: true, isFrozenModel: true, local: false, topLevel: true,
        doc: "", line: 5, endLine: 15, methodNames: ["dispose"],
      },
    ],
    typeStoredProps: [
      { name: "orderId", mut: "const" as const, type: "string", optional: false, ownerType: "CanonOrder", ownerLine: 5, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 6 },
      { name: "customerId", mut: "const" as const, type: "string", optional: false, ownerType: "CanonOrder", ownerLine: 5, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 7 },
      { name: "totalCents", mut: "const" as const, type: "number", optional: false, ownerType: "CanonOrder", ownerLine: 5, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 8 },
      { name: "currencyCode", mut: "const" as const, type: "string", optional: false, ownerType: "CanonOrder", ownerLine: 5, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 9 },
    ],
    functions: [
      {
        name: "calcTax", owner: null, ownerPublic: false, topLevel: true, access: "public" as const,
        kind: "function", sig: "(x: number): number", paramTypes: ["number"], returnType: "number",
        doc: "", line: 20, endLine: 40, loc: 21, effectiveLoc: 21, bodyLoc: 20, bodyStmts: 6,
        paramCount: 1, maxNesting: 1, gpuJit: false, untypedDictSlots: [], tokenShingles: sharedShingles,
        calls: [], effects: [],
      },
    ],
    publicConstants: [{ name: "MAX_RETRIES", value: "3", valueHash: "3", line: 45 }],
    highEntropyConstants: [{ name: "API_SCHEMA_TOKEN", value: "v2_billing_invoice_schema_991", valueKey: "str:v2_billing_invoice_schema_991", line: 46 }],
  };
  const fBMut = {
    ...fB,
    types: [
      {
        name: "ParallelOrder", simpleName: "ParallelOrder", kind: "class", access: "public" as const,
        bases: ["Disposable"], isDataModel: true, isFrozenModel: true, local: false, topLevel: true,
        doc: "", line: 2, endLine: 12, methodNames: ["dispose"],
      },
    ],
    typeStoredProps: [
      { name: "order_id", mut: "const" as const, type: "str", optional: false, ownerType: "ParallelOrder", ownerLine: 2, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 3 },
      { name: "customer_id", mut: "const" as const, type: "str", optional: false, ownerType: "ParallelOrder", ownerLine: 2, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 4 },
      { name: "total_cents", mut: "const" as const, type: "float", optional: false, ownerType: "ParallelOrder", ownerLine: 2, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 5 },
      { name: "currency_code", mut: "const" as const, type: "str", optional: false, ownerType: "ParallelOrder", ownerLine: 2, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 6 },
    ],
    functions: [
      {
        name: "computeTaxDup", owner: null, ownerPublic: false, topLevel: true, access: "public" as const,
        kind: "function", sig: "(y: number): number", paramTypes: ["number"], returnType: "number",
        doc: "", line: 20, endLine: 40, loc: 21, effectiveLoc: 21, bodyLoc: 20, bodyStmts: 6,
        paramCount: 1, maxNesting: 1, gpuJit: false, untypedDictSlots: [], tokenShingles: sharedShingles,
        calls: [], effects: [],
      },
    ],
    publicConstants: [{ name: "MAX_RETRIES", value: "5", valueHash: "5", line: 45 }],
    highEntropyConstants: [{ name: "DUP_SCHEMA_TOKEN", value: "v2_billing_invoice_schema_991", valueKey: "str:v2_billing_invoice_schema_991", line: 46 }],
  };

  const files = { [fAMut.path]: fAMut, [fBMut.path]: fBMut };
  const tdups = detectStructuralTypeDuplicates(files, { layerRank: { L0_Core: 0, L2_App: 2 } });
  assert.equal(tdups.length, 1);
  assert.equal(tdups[0]!.typeA, "CanonOrder");
  assert.equal(tdups[0]!.typeB, "ParallelOrder");

  const clones = detectShingleClones(files);
  assert.equal(clones.length, 1);
  assert.equal(clones[0]!.jaccard, 1);

  const cdups = detectDuplicateConstants(files, { layerRank: { L0_Core: 0, L2_App: 2 } });
  assert.equal(cdups.length, 2);
  assert.ok(cdups.some((d) => d.name === "MAX_RETRIES" && d.valueDrift));
  assert.ok(cdups.some((d) => d.name === "DUP_SCHEMA_TOKEN" && d.renamedValueDup));
});

test("contract file collection blocks absolute paths, traversal, and escaping symlinks; schema fails closed", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-ts-core-"));
  try {
    const ext = path.join(tmp, "outside");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(ext, { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(ext, "secret.ts"), "// COUPLED: x\nexport const S = 1;\n");
    fs.writeFileSync(path.join(repo, "src/ok.ts"), "export const X = 1;\n");
    fs.symlinkSync(ext, path.join(repo, "src/escape_link"));

    const collected = collectSourceFiles(repo, {
      scan_roots: ["src", "/etc", "../outside", path.join(ext, "secret.ts")],
      scan_extensions: [".ts"],
      scan_excludes: [],
    });
    assert.deepEqual(collected, ["src/ok.ts"]);
    assert.equal(classifyLayer("src/ok.ts", { layers: [{ id: "L0", globs: ["src/**"] }] }), "L0");

    const coupled = scanExtraCoupledFiles(repo, { coupled_extra_globs: ["/etc/hosts", "../outside/*.ts"] });
    assert.deepEqual(coupled, []);

    assert.throws(() => getHooksConfig({ hooks: "bad" }), /JSON object/);
    assert.throws(() => getHooksConfig({ hooks: { protected_branches: "main" } }), /list of strings/);

    const viols: Violation[] = [];
    validateContractTop(
      {
        layers: [],
        languages: [123],
        scan_roots: ["/etc", "../outside"],
        coupled_extra_globs: ["/etc/hosts"],
        isolated_siblings: ["src/bad"],
        exceptions: { unknown_kind: [{ x: 1 }] },
      },
      (rule, detail) => viols.push({ rule, detail }),
    );
    assert.ok(viols.some((v) => v.detail.includes("contract.layers")));
    assert.ok(viols.some((v) => v.detail.includes("contract.languages")));
    assert.ok(viols.some((v) => v.detail.includes("contract.scan_roots")));
    assert.ok(viols.some((v) => v.detail.includes("contract.coupled_extra_globs")));
    assert.ok(viols.some((v) => v.detail.includes("isolated_siblings")));
    assert.ok(viols.some((v) => v.detail.includes("unknown category")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ratchet blocks contract-weakening attacks while allowing valid catch-all partitions", () => {
  const base = {
    layers: [
      { id: "L0_Strict", globs: ["src/core/strict/**"], allow: [] },
      { id: "L1_Broad", globs: ["src/core/**"], allow: ["L0_Strict", "L2_App"] },
      { id: "L2_App", globs: ["src/app/**"], allow: ["L0_Strict", "L1_Broad"] },
    ],
    naming: { enforced_dir_suffixes: { "src/app": ["_view"], "src/app/controllers": ["_controller"] } },
    data_boundaries: { forbid_multi_writer_state: true, model_layers: ["L0_Strict"] },
    hygiene: { max_function_loc: 100 },
  };
  const baseTxt = JSON.stringify(base);
  // Identical unmodified contract with subdir override passes
  assert.deepEqual(checkContractRatchet(baseTxt, baseTxt), []);

  // C1: non-canonical globs rejected
  for (const badGlob of ["./src/core/strict/**", "src//core/strict/**", "/src/core/strict/**", "src/core/strict/** "]) {
    const c1 = JSON.parse(baseTxt);
    c1.layers[0].globs = [badGlob];
    assert.ok(checkContractRatchet(baseTxt, JSON.stringify(c1)).some((e) => e.includes("non-canonical")));
  }

  // C2: dual-partition interleaving rejected
  const c2 = JSON.parse(baseTxt);
  c2.layers = [
    { id: "L1_Steal", globs: ["src/core/*/*evil*"], allow: ["L0_A", "L0_B", "L2_App"] },
    { id: "L0_A", globs: ["src/core/strict/a/**"], allow: [] },
    { id: "L0_B", globs: ["src/core/strict/**"], allow: [] },
    { id: "L1_Rest", globs: ["src/core/**"], allow: ["L0_A", "L0_B", "L2_App"] },
    { id: "L2_App", globs: ["src/app/**"], allow: ["L0_A", "L0_B", "L1_Steal", "L1_Rest"] },
  ];
  assert.ok(checkContractRatchet(baseTxt, JSON.stringify(c2)).some((e) => e.includes("moved behind later layer")));

  // RATCHET-1: wildcard partition child stealing later layer rejected (both single-level and recursive)
  const baseWc = {
    layers: [
      { id: "L_top", globs: ["src/app/*.ts"], allow: ["L_core"] },
      { id: "L_core", globs: ["src/app/core/**"], allow: [] },
    ],
  };
  const cR1 = {
    layers: [
      { id: "L_top_a", globs: ["src/app/*.ts"], allow: ["L_core"] },
      { id: "L_top_b", globs: ["src/app/core/**"], allow: ["L_core"] },
      { id: "L_core", globs: ["src/app/core/**"], allow: [] },
    ],
  };
  assert.ok(checkContractRatchet(JSON.stringify(baseWc), JSON.stringify(cR1)).length > 0);
  const baseRecWc = {
    layers: [
      { id: "L_top", globs: ["src/app/**/*.ts"], allow: ["L_core"] },
      { id: "L_core", globs: ["src/app/core/**"], allow: [] },
    ],
  };
  const cR1Rec = {
    layers: [
      { id: "L_top_a", globs: ["src/app/*.ts"], allow: ["L_core"] },
      { id: "L_top_b", globs: ["src/app/core/**/*.ts"], allow: ["L_core"] },
      { id: "L_core", globs: ["src/app/core/**"], allow: [] },
    ],
  };
  assert.ok(checkContractRatchet(JSON.stringify(baseRecWc), JSON.stringify(cR1Rec)).some((e) => e.includes("overlapping later layer 'L_core'")));

  // R5-H1: valid partition of recursive layer before catch-all layer ALLOWED
  const baseCatchall = {
    layers: [
      { id: "L0_Models", globs: ["src/pkg/models/**"], allow: [] },
      { id: "L0_Core", globs: ["src/pkg/core/**"], allow: ["L0_Models"] },
      { id: "L1_Services", globs: ["src/pkg/services/**"], allow: ["L0_Models", "L0_Core"] },
      { id: "L2_App", globs: ["src/pkg/**"], allow: ["L0_Models", "L0_Core", "L1_Services"] },
    ],
  };
  const partOk = {
    layers: [
      { id: "L0_Models", globs: ["src/pkg/models/**"], allow: [] },
      { id: "L0_Core_Math", globs: ["src/pkg/core/math/**"], allow: ["L0_Models"] },
      { id: "L0_Core_Rest", globs: ["src/pkg/core/**"], allow: ["L0_Models", "L0_Core_Math"] },
      { id: "L1_Services", globs: ["src/pkg/services/**"], allow: ["L0_Models", "L0_Core_Math", "L0_Core_Rest"] },
      { id: "L2_App", globs: ["src/pkg/**"], allow: ["L0_Models", "L0_Core_Math", "L0_Core_Rest", "L1_Services"] },
    ],
  };
  assert.deepEqual(checkContractRatchet(JSON.stringify(baseCatchall), JSON.stringify(partOk)), []);

  // Disabling forbid_multi_writer_state rejected
  const cMw = JSON.parse(baseTxt);
  cMw.data_boundaries.forbid_multi_writer_state = false;
  assert.ok(checkContractRatchet(baseTxt, JSON.stringify(cMw)).some((e) => e.includes("forbid_multi_writer_state")));

  // Append-only ledger & merge preservation & isolated-file check
  const oldLog = '{"id": 1}\n{"id": 2}\n';
  assert.deepEqual(checkAppendOnlyLedger(oldLog, `${oldLog}{"id": 3}\n`, "log.jsonl"), []);
  assert.ok(checkAppendOnlyLedger(oldLog, '{"id": 1}\n', "log.jsonl").some((e) => e.includes("deleted")));
  assert.deepEqual(checkMergeLedgerPreservation([["p1", '{"id": 1}\n'], ["p2", '{"id": 2}\n']], '{"id": 1}\n{"id": 2}\n', "log.jsonl"), []);
  assert.ok(checkMergeLedgerPreservation([["p1", '{"id": 1}\n'], ["p2", '{"id": 2}\n']], '{"id": 1}\n', "log.jsonl").some((e) => e.includes("dropped")));
  assert.ok(checkIsolatedFileCommit(["golden.json", "src/a.ts"], ["golden.json"], ["src/**"]).some((e) => e.includes("separately")));
});
