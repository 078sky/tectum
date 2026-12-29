import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyLayer,
  collectExternalSymlinks,
  isForbiddenIdentifier,
  knownLayerIds,
  loadContract,
  symlinkTargetRel,
  validateContractTop,
} from "../src/core/contract.ts";
import {
  detectShingleClones,
  detectStructuralTypeDuplicates,
} from "../src/core/dedup.ts";
import {
  canonicalFieldType,
  matchGlob,
  normalizeScalarType,
  normGlobKey,
  splitIdentifierWords,
} from "../src/core/glob.ts";
import { enumerateElementaryCycles } from "../src/core/graph.ts";
import { emptyFileInfo, type FileInfo, type Violation } from "../src/core/ir.ts";
import { checkContractRatchet } from "../src/core/ratchet.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");

function ratchet(oldObj: Record<string, unknown>, newObj: Record<string, unknown>): string[] {
  return checkContractRatchet(JSON.stringify(oldObj), JSON.stringify(newObj));
}

test("contract & ratchet: forbids Object.prototype property names as layer IDs and contract section identifiers", () => {
  const forbiddenIds = ["constructor", "valueOf", "toString", "__proto__", "prototype", "hasOwnProperty"];
  for (const badId of forbiddenIds) {
    assert.equal(isForbiddenIdentifier(badId), true, `${badId} must be forbidden`);
    const viols: Violation[] = [];
    validateContractTop(
      { layers: [{ id: badId, globs: ["src/core/**"], allow: [] }] },
      (rule, detail) => viols.push({ rule, detail }),
    );
    assert.ok(
      viols.some((v) => v.rule === "contract_schema" && v.detail.includes(`'${badId}'`) && v.detail.includes("reserved prototype property name")),
      `validateContractTop must reject layer id '${badId}': ${JSON.stringify(viols)}`,
    );
    assert.equal(knownLayerIds({ layers: [{ id: badId, globs: ["src/**"] }] }).has(badId), false);
    assert.equal(classifyLayer("src/core/a.ts", { layers: [{ id: badId, globs: ["src/core/**"] }] }), null);
  }

  // Top-level section, capability, and exception prototype identifiers rejected by validateContractTop.
  const rawWithProto = JSON.parse('{"__proto__":{"evil":1},"constructor":1,"layers":[{"id":"L0","globs":["src/**"],"allow":[]}],"capabilities":{"toString":{"owner_layer":"L0"}},"exceptions":{"valueOf":[]}}') as Record<string, unknown>;
  const secViols: Violation[] = [];
  validateContractTop(rawWithProto, (rule, detail) => secViols.push({ rule, detail }));
  assert.ok(secViols.some((v) => v.rule === "contract_schema" && v.detail.includes("'__proto__'")));
  assert.ok(secViols.some((v) => v.rule === "contract_schema" && v.detail.includes("'constructor'")));
  assert.ok(secViols.some((v) => v.rule === "contract_schema" && v.detail.includes("'toString'")));
  assert.ok(secViols.some((v) => v.rule === "contract_schema" && v.detail.includes("'valueOf'")));

  // Exact 93636c6a P0-1 reproducer: partitioning L0_Core into constructor + valueOf must fail ratchet.
  const oldC = {
    layers: [{ id: "L0_Core", globs: ["src/core/**"], allow: [] }],
    hygiene: { max_file_loc: 50 },
  };
  const attackP01 = {
    layers: [
      { id: "constructor", globs: ["src/core/a.ts"], allow: [] },
      { id: "valueOf", globs: ["src/core/**"], allow: [] },
    ],
    hygiene: { max_file_loc: 50 },
  };
  const errsP01 = ratchet(oldC, attackP01);
  assert.ok(errsP01.some((e) => e.includes("'constructor'") && e.includes("reserved prototype property name")));
  assert.ok(errsP01.some((e) => e.includes("'valueOf'") && e.includes("reserved prototype property name")));

  // Prototype-named top-level key rejected by ratchet even with raw JSON "__proto__".
  const errsProtoTop = checkContractRatchet(
    JSON.stringify(oldC),
    '{"__proto__":{"x":1},"layers":[{"id":"L0_Core","globs":["src/core/**"],"allow":[]}],"hygiene":{"max_file_loc":50}}',
  );
  assert.ok(errsProtoTop.some((e) => e.includes("'__proto__'") && e.includes("reserved prototype property name")));
});

test("ratchet globs: prefixesOverlap treats empty prefix (leading wildcards) as overlapping every prefix", () => {
  // Exact 93636c6a P0-5 proof 1: partition L1_Strict (**/*.ts) into literals + append L2_Evil (src/**).
  const oldP05a = {
    layers: [
      { id: "L0_Core", globs: ["src/core/**"], allow: [] },
      { id: "L1_Strict", globs: ["**/*.ts"], allow: [] },
    ],
  };
  const newP05a = {
    layers: [
      { id: "L0_Core", globs: ["src/core/**"], allow: [] },
      { id: "L1_a", globs: ["src/a.ts"], allow: [] },
      { id: "L1_b", globs: ["src/b.ts"], allow: [] },
      { id: "L2_Evil", globs: ["src/**"], allow: ["L0_Core", "L1_a", "L1_b"] },
    ],
  };
  const errsA = ratchet(oldP05a, newP05a);
  assert.ok(errsA.some((e) => e.includes("narrowed globs with overlapping later catch-all layer")), `Expected P0-5a block, got: ${JSON.stringify(errsA)}`);

  // Exact 93636c6a P0-5 proof 2: earlier permissive L0_Wide ahead of L1_Strict (**/*.ts) adds src/app/**.
  const oldP05b = {
    layers: [
      { id: "L0_Wide", globs: ["src/wide/**"], allow: ["L1_Strict"] },
      { id: "L1_Strict", globs: ["**/*.ts"], allow: [] },
    ],
  };
  const newP05b = {
    layers: [
      { id: "L0_Wide", globs: ["src/wide/**", "src/app/**"], allow: ["L1_a", "L1_b"] },
      { id: "L1_a", globs: ["src/a.ts"], allow: [] },
      { id: "L1_b", globs: ["**/*.ts"], allow: [] },
    ],
  };
  const errsB = ratchet(oldP05b, newP05b);
  assert.ok(errsB.some((e) => e.includes("layer 'L0_Wide' added glob overlapping later layer 'L1_Strict'")), `Expected P0-5b block, got: ${JSON.stringify(errsB)}`);

  // Exact 19b934cf #4 proof: prepend L_Bypass (src/**) ahead of partitioned L0_Strict (**/*.ts).
  const old19 = { layers: [{ id: "L0_Strict", globs: ["**/*.ts"], allow: [] }] };
  const new19 = {
    layers: [
      { id: "L_Bypass", globs: ["src/**"], allow: ["L_Bypass", "L0_a", "L0_b"] },
      { id: "L0_a", globs: ["a.ts"], allow: [] },
      { id: "L0_b", globs: ["b.ts"], allow: [] },
    ],
  };
  const errs19 = ratchet(old19, new19);
  assert.ok(errs19.some((e) => e.includes("prepended ahead of partitioned layer") && e.includes("overlapping glob")), `Expected prepend block, got: ${JSON.stringify(errs19)}`);
});

test("ratchet globs: allows valid root catch-all globs (**, **/*.ts, **/*.py) on tightening edits while blocking escape/widening", () => {
  // Exact 93636c6a P1-1 reproducer: tectum init --src-root . generates L2_App globs: ["**"].
  const initRoot = {
    scan_roots: ["."],
    layers: [
      { id: "L0_Models", rank: 0, globs: ["models/**"], allow: [] },
      { id: "L0_Core", rank: 1, globs: ["core/**"], allow: ["L0_Models"] },
      { id: "L1_Services", rank: 2, globs: ["services/**"], allow: ["L0_Models", "L0_Core"] },
      { id: "L2_App", rank: 3, globs: ["**"], allow: ["L0_Models", "L0_Core", "L1_Services"] },
    ],
    hygiene: { max_function_loc: 150 },
  };
  const tightened = structuredClone(initRoot);
  tightened.hygiene.max_function_loc = 100;
  assert.deepEqual(ratchet(initRoot, tightened), []);

  // Valid partition of root catch-all L2_App into L2_Api + L2_Rest (retaining "**").
  const partRootOk = {
    ...initRoot,
    layers: [
      ...initRoot.layers.slice(0, 3),
      { id: "L2_Api", rank: 3, globs: ["api/**"], allow: ["L0_Models", "L0_Core", "L1_Services"] },
      { id: "L2_Rest", rank: 3, globs: ["**"], allow: ["L0_Models", "L0_Core", "L1_Services", "L2_Api"] },
    ],
  };
  assert.deepEqual(ratchet(initRoot, partRootOk), []);

  // Valid partition of L0_Core ahead of L2_App ("**") when retaining "core/**".
  const partCoreOk = {
    ...initRoot,
    layers: [
      initRoot.layers[0]!,
      { id: "L0_Core_A", rank: 1, globs: ["core/a/**"], allow: ["L0_Models"] },
      { id: "L0_Core_Rest", rank: 1, globs: ["core/**"], allow: ["L0_Models", "L0_Core_A"] },
      { id: "L1_Services", rank: 2, globs: ["services/**"], allow: ["L0_Models", "L0_Core_A", "L0_Core_Rest"] },
      { id: "L2_App", rank: 3, globs: ["**"], allow: ["L0_Models", "L0_Core_A", "L0_Core_Rest", "L1_Services"] },
    ],
  };
  assert.deepEqual(ratchet(initRoot, partCoreOk), []);

  // Attack 1: partitioning L0_Core without keeping "core/**" lets files drop into looser L2_App ("**").
  const partCoreDrop = structuredClone(partCoreOk);
  partCoreDrop.layers[2]!.globs = ["core/b/**"];
  assert.ok(ratchet(initRoot, partCoreDrop).some((e) => e.includes("narrowed globs with overlapping later catch-all layer")));

  // Attack 2: partitioning L2_App ("**") without retaining "**" drops files into UNASSIGNED.
  const dropStar = {
    ...initRoot,
    layers: [
      ...initRoot.layers.slice(0, 3),
      { id: "L2_Api", rank: 3, globs: ["api/**"], allow: ["L0_Models", "L0_Core", "L1_Services"] },
      { id: "L2_Cli", rank: 3, globs: ["cli/**"], allow: ["L0_Models", "L0_Core", "L1_Services"] },
    ],
  };
  assert.ok(ratchet(initRoot, dropStar).some((e) => e.includes("dropped root catch-all glob")));

  // Attack 3: cannot widen "**/*.ts" to "**" in a partition child.
  const tsRoot = { layers: [{ id: "L_Ts", globs: ["**/*.ts"], allow: [] }] };
  assert.deepEqual(ratchet(tsRoot, { layers: [{ id: "L_Core", globs: ["core/**/*.ts"], allow: [] }, { id: "L_Rest", globs: ["**/*.ts"], allow: ["L_Core"] }] }), []);
  const widenTs = {
    layers: [
      { id: "L_A", globs: ["a.ts"], allow: [] },
      { id: "L_B", globs: ["b.ts", "**"], allow: [] },
    ],
  };
  assert.ok(ratchet(tsRoot, widenTs).some((e) => e.includes("escaping glob")));

  // Attack 4: traversal, non-canonical, and empty globs remain rejected.
  for (const bad of ["../**", "./**", "/**", "**/**", "a***b", ""]) {
    const c = structuredClone(initRoot);
    c.layers[3]!.globs = [bad];
    assert.ok(ratchet(initRoot, c).some((e) => e.includes("invalid/non-canonical/empty/path traversal glob")), `Expected reject for '${bad}'`);
  }
});

test("ratchet partitions: expands validParts across all 8 layer-scoped lists/maps and supports partitioning Tectum's L0_Core", () => {
  // Exact 19b934cf #3 bypass reproducer across all layer-scoped fields.
  const oldC = {
    layers: [{ id: "L0", rank: 0, globs: ["src/core/**"], allow: [] }],
    strict_type_cycle_layers: ["L0"],
    data_boundaries: { forbid_untyped_dict_layers: ["L0"], model_layers: ["L0"] },
    hygiene: {
      max_function_loc: 200,
      max_file_loc: 600,
      layer_max_function_loc: { L0: 50 },
      layer_max_file_loc: { L0: 200 },
      forbid_stored_static_var_layers: ["L0"],
      forbid_inline_imports_layers: ["L0"],
      forbid_orphan_modules_layers: ["L0"],
    },
  };
  const staleBypass = {
    layers: [
      { id: "L0_a", rank: 0, globs: ["src/core/a/**"], allow: [] },
      { id: "L0_b", rank: 0, globs: ["src/core/b/**"], allow: [] },
    ],
    strict_type_cycle_layers: ["L0"],
    data_boundaries: { forbid_untyped_dict_layers: ["L0"], model_layers: ["L0"] },
    hygiene: {
      max_function_loc: 200,
      max_file_loc: 600,
      layer_max_function_loc: { L0: 50, L0_a: 200, L0_b: 200 },
      layer_max_file_loc: { L0: 200 },
      forbid_stored_static_var_layers: ["L0"],
      forbid_inline_imports_layers: ["L0"],
      forbid_orphan_modules_layers: ["L0"],
    },
  };
  const errs = ratchet(oldC, staleBypass);
  assert.ok(errs.some((e) => e.includes("'strict_type_cycle_layers'") && e.includes("L0_a")));
  assert.ok(errs.some((e) => e.includes("data_boundaries['forbid_untyped_dict_layers']") && e.includes("L0_a")));
  assert.ok(errs.some((e) => e.includes("data_boundaries['model_layers']") && e.includes("L0")));
  assert.ok(errs.some((e) => e.includes("hygiene['forbid_stored_static_var_layers']") && e.includes("L0_a")));
  assert.ok(errs.some((e) => e.includes("hygiene['forbid_inline_imports_layers']") && e.includes("L0_a")));
  assert.ok(errs.some((e) => e.includes("hygiene['forbid_orphan_modules_layers']") && e.includes("L0_a")));
  assert.ok(errs.some((e) => e.includes("hygiene.layer_max_function_loc['L0_a']") && e.includes("50 -> 200")));
  assert.ok(errs.some((e) => e.includes("hygiene.layer_max_file_loc['L0_a']") && e.includes("200 -> undefined")));

  // Cleanly migrated partition passes all 8 fields (including tightening model_layers to subset ["L0_a"]).
  const cleanPart = {
    layers: [
      { id: "L0_a", rank: 0, globs: ["src/core/a/**"], allow: [] },
      { id: "L0_b", rank: 0, globs: ["src/core/b/**"], allow: [] },
    ],
    strict_type_cycle_layers: ["L0_a", "L0_b"],
    data_boundaries: { forbid_untyped_dict_layers: ["L0_a", "L0_b"], model_layers: ["L0_a"] },
    hygiene: {
      max_function_loc: 200,
      max_file_loc: 600,
      layer_max_function_loc: { L0_a: 50, L0_b: 40 },
      layer_max_file_loc: { L0_a: 200, L0_b: 180 },
      forbid_stored_static_var_layers: ["L0_a", "L0_b"],
      forbid_inline_imports_layers: ["L0_a", "L0_b"],
      forbid_orphan_modules_layers: ["L0_a", "L0_b"],
    },
  };
  assert.deepEqual(ratchet(oldC, cleanPart), []);

  // Cleanly partitioning L0_Core in Tectum's own .tectum/contract.json must pass checkContractRatchet!
  const tectumTxt = fs.readFileSync(path.join(REPO_ROOT, ".tectum/contract.json"), "utf-8");
  const tectumNext = JSON.parse(tectumTxt) as Record<string, unknown>;
  const origLayers = tectumNext.layers as Record<string, unknown>[];
  tectumNext.layers = [
    { id: "L0_Core_Base", rank: 0, globs: ["src/core/ir.ts", "src/core/glob.ts", "src/core/graph.ts"], allow: [] },
    { id: "L0_Core_Logic", rank: 0, globs: ["src/core/**"], allow: ["L0_Core_Base"] },
    ...origLayers.slice(1).map((l) => ({
      ...l,
      allow: (l.allow as string[]).flatMap((x) => (x === "L0_Core" ? ["L0_Core_Base", "L0_Core_Logic"] : [x])),
    })),
  ];
  tectumNext.strict_type_cycle_layers = (tectumNext.strict_type_cycle_layers as string[]).flatMap((x) =>
    x === "L0_Core" ? ["L0_Core_Base", "L0_Core_Logic"] : [x],
  );
  const effs = tectumNext.effects as Record<string, unknown>[];
  effs[0]!.forbidden_layers = ["L0_Core_Base", "L0_Core_Logic"];
  const caps = tectumNext.capabilities as Record<string, Record<string, unknown>>;
  for (const [cid, spec] of Object.entries(caps)) {
    if (spec.owner_layer === "L0_Core") {
      spec.owner_layer = ["core.ir", "core.glob-match", "core.graph-algo"].includes(cid) ? "L0_Core_Base" : "L0_Core_Logic";
    }
  }
  const hyg = tectumNext.hygiene as Record<string, unknown>;
  hyg.forbid_inline_imports_layers = (hyg.forbid_inline_imports_layers as string[]).flatMap((x) =>
    x === "L0_Core" ? ["L0_Core_Base", "L0_Core_Logic"] : [x],
  );
  hyg.forbid_orphan_modules_layers = (hyg.forbid_orphan_modules_layers as string[]).flatMap((x) =>
    x === "L0_Core" ? ["L0_Core_Base", "L0_Core_Logic"] : [x],
  );
  assert.deepEqual(checkContractRatchet(tectumTxt, JSON.stringify(tectumNext)), []);
});

test("ratchet hardening: validates ranks, model_layers, scan_roots, layer_max_* bounds, dir_suffixes norm, null lists, duplicates, and effects", () => {
  // 1. Lock layers[].rank (93636c6a P2-4 proof).
  const baseRank = {
    layers: [
      { id: "L0", globs: ["src/core/**"], allow: [] },
      { id: "L1", globs: ["src/app/**"], allow: ["L0"] },
    ],
  };
  const flipRank = {
    layers: [
      { id: "L0", rank: 99, globs: ["src/core/**"], allow: [] },
      { id: "L1", rank: 0, globs: ["src/app/**"], allow: ["L0"] },
    ],
  };
  assert.ok(ratchet(baseRank, flipRank).some((e) => e.includes("rank")));

  const explicitRankOld = {
    layers: [
      { id: "L0", rank: 0, globs: ["src/core/**"], allow: [] },
      { id: "L1", rank: 1, globs: ["src/app/**"], allow: ["L0"] },
    ],
  };
  const partFlipRank = {
    layers: [
      { id: "L0_a", rank: 0, globs: ["src/core/a/**"], allow: [] },
      { id: "L0_b", rank: 5, globs: ["src/core/b/**"], allow: [] },
      { id: "L1", rank: 1, globs: ["src/app/**"], allow: ["L0_a", "L0_b"] },
    ],
  };
  assert.ok(ratchet(explicitRankOld, partFlipRank).some((e) => e.includes("layer rank order changed")));

  // 2. Strictly tightening data_boundaries.model_layers from omitted or empty [] (93636c6a P1-2).
  const noModelLayers = {
    layers: [{ id: "L0_Models", globs: ["src/models/**"], allow: [] }],
    data_boundaries: { forbid_multi_writer_state: true },
  };
  const addModelLayers = {
    layers: [{ id: "L0_Models", globs: ["src/models/**"], allow: [] }],
    data_boundaries: { forbid_multi_writer_state: true, model_layers: ["L0_Models"] },
  };
  assert.deepEqual(ratchet(noModelLayers, addModelLayers), []);
  assert.deepEqual(
    ratchet(
      { ...noModelLayers, data_boundaries: { forbid_multi_writer_state: true, model_layers: [] } },
      addModelLayers,
    ),
    [],
  );
  assert.ok(ratchet(addModelLayers, noModelLayers).some((e) => e.includes("model_layers emptied or deleted")));
  assert.ok(ratchet(noModelLayers, { ...noModelLayers, data_boundaries: { forbid_multi_writer_state: true, model_layers: null } }).some((e) => e.includes("model_layers")));

  // 3. scan_roots default ["src"] in ratchet + empty scan_roots rejected by validateContractTop (19b934cf #2).
  const omittedScanRoots = { layers: [{ id: "L0", globs: ["src/**"], allow: [] }] };
  assert.ok(ratchet(omittedScanRoots, { ...omittedScanRoots, scan_roots: [] }).some((e) => e.includes("'scan_roots'")));
  assert.ok(ratchet(omittedScanRoots, { ...omittedScanRoots, scan_roots: ["empty_dir"] }).some((e) => e.includes("removed [\"src\"]")));
  assert.deepEqual(ratchet(omittedScanRoots, { ...omittedScanRoots, scan_roots: ["src", "lib"] }), []);
  const srViols: Violation[] = [];
  validateContractTop({ layers: [{ id: "L0", globs: ["src/**"], allow: [] }], scan_roots: [] }, (rule, detail) => srViols.push({ rule, detail }));
  assert.ok(srViols.some((v) => v.rule === "contract_schema" && v.detail.includes("contract.scan_roots")));

  // 4. Reject <= 0 or non-integer layer_max_function_loc / layer_max_file_loc (19b934cf #5).
  const oldHygiene = {
    layers: [{ id: "L0", globs: ["src/core/**"], allow: [] }],
    hygiene: { max_function_loc: 150, max_file_loc: 700 },
  };
  const badCaps = {
    ...oldHygiene,
    hygiene: { max_function_loc: 150, max_file_loc: 700, layer_max_function_loc: { L0: 0 }, layer_max_file_loc: { L0: -1 } },
  };
  const capErrs = ratchet(oldHygiene, badCaps);
  assert.ok(capErrs.some((e) => e.includes("layer_max_function_loc['L0']") && e.includes("positive integer")));
  assert.ok(capErrs.some((e) => e.includes("layer_max_file_loc['L0']") && e.includes("positive integer")));
  const floatCaps = {
    ...oldHygiene,
    hygiene: { max_function_loc: 150, max_file_loc: 700, layer_max_function_loc: { L0: 50.5 } },
  };
  assert.ok(ratchet(oldHygiene, floatCaps).some((e) => e.includes("positive integer")));

  // 5 & 6. naming.enforced_dir_suffixes normalization + checkListBound(..., true) fail-closed on null (19b934cf #6).
  const oldNaming = {
    layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
    naming: { enforced_dir_suffixes: { "src/services": ["_service.py"] } },
  };
  const bypassNamingNorm = {
    layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
    naming: { enforced_dir_suffixes: { "src/services": ["_service.py"], "./src/services/sub": [".py"], "src//services": [".py"] } },
  };
  const namingErrs = ratchet(oldNaming, bypassNamingNorm);
  assert.ok(namingErrs.some((e) => e.includes("duplicate normalized key 'src/services'")));
  assert.ok(namingErrs.some((e) => e.includes("subdir of 'src/services'")));

  const nullSuffix = {
    layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
    naming: { enforced_dir_suffixes: { "src/services": null } },
  };
  assert.ok(ratchet(oldNaming, nullSuffix).some((e) => e.includes("must remain a list")));

  const oldDedup = { layers: [{ id: "L0", globs: ["src/**"], allow: [] }], dedup: { allow_constant_names: ["OK"] } };
  assert.ok(ratchet(oldDedup, { ...oldDedup, dedup: { allow_constant_names: null } }).some((e) => e.includes("must remain a list")));

  // 7. Duplicate-key fail-closed in extra_public_api_boundaries, manifest_checks, effects, exceptions.effects (19b934cf #7).
  const oldEpab = {
    layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
    extra_public_api_boundaries: [{ module_root: "src/api", forbidden_public_types: ["Secret"], allowed_public_globs: ["src/api/index.ts"] }],
  };
  const dupEpab = {
    layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
    extra_public_api_boundaries: [
      { module_root: "./src/api/", forbidden_public_types: [], allowed_public_globs: ["src/api/**"] },
      { module_root: "src/api", forbidden_public_types: ["Secret"], allowed_public_globs: ["src/api/index.ts"] },
    ],
  };
  const epabErrs = ratchet(oldEpab, dupEpab);
  assert.ok(epabErrs.some((e) => e.includes("duplicate module_root 'src/api'")));

  // Two distinct unnamed manifest_checks on the same file do not self-fail, while duplicate named manifest_checks fail closed.
  const unnamedManifest = {
    layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
    manifest_checks: [
      { file: "package.json", forbidden_pattern: "evil1" },
      { file: "package.json", forbidden_pattern: "evil2" },
    ],
  };
  assert.deepEqual(ratchet(unnamedManifest, unnamedManifest), []);
  const dupManifest = {
    layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
    manifest_checks: [
      { name: "m1", file: "package.json", forbidden_pattern: "weak" },
      { name: "m1", file: "package.json", forbidden_pattern: "evil1" },
    ],
  };
  assert.ok(ratchet({ ...unnamedManifest, manifest_checks: [{ name: "m1", file: "package.json", forbidden_pattern: "evil1" }] }, dupManifest).some((e) => e.includes("duplicate rule id")));

  // effects: regex-string forbidden_imports locked, array forbidden_imports ratcheted, duplicate rule IDs fail closed.
  const oldEffRegex = {
    layers: [{ id: "L0", globs: ["src/core/**"], allow: [] }],
    effects: [{ name: "no_io", forbidden_layers: ["L0"], forbidden_imports: "^(?:node:fs|fs)$" }],
  };
  assert.deepEqual(ratchet(oldEffRegex, oldEffRegex), []);
  assert.ok(ratchet(oldEffRegex, { ...oldEffRegex, effects: [{ name: "no_io", forbidden_layers: ["L0"], forbidden_imports: "^fs$" }] }).some((e) => e.includes("forbidden_imports")));
  assert.ok(
    ratchet(oldEffRegex, {
      ...oldEffRegex,
      effects: [
        { name: "no_io", forbidden_layers: ["L0"], forbidden_imports: "^$" },
        { name: "no_io", forbidden_layers: ["L0"], forbidden_imports: "^(?:node:fs|fs)$" },
      ],
    }).some((e) => e.includes("duplicate rule id")),
  );
  const oldEffArr = {
    layers: [{ id: "L0", globs: ["src/core/**"], allow: [] }],
    effects: [{ name: "no_io", forbidden_layers: ["L0"], forbidden_imports: ["node:fs", "node:child_process"] }],
  };
  assert.ok(ratchet(oldEffArr, { ...oldEffArr, effects: [{ name: "no_io", forbidden_layers: ["L0"], forbidden_imports: [] }] }).some((e) => e.includes("forbidden_imports")));

  // exceptions.effects: duplicate (rule, file) in new fails closed; deduplicating legacy baseline to 2nd entry passes.
  const legacyDupExc = {
    layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
    exceptions: {
      effects: [
        { rule: "no_io", file: "src/a.ts", allowed_imports: ["fs"] },
        { rule: "no_io", file: "src/a.ts", allowed_imports: ["os"] },
      ],
    },
  };
  assert.ok(ratchet(legacyDupExc, legacyDupExc).some((e) => e.includes("duplicate rule/file key")));
  assert.deepEqual(
    ratchet(legacyDupExc, {
      layers: [{ id: "L0", globs: ["src/**"], allow: [] }],
      exceptions: { effects: [{ rule: "no_io", file: "src/a.ts", allowed_imports: ["os"] }] },
    }),
    [],
  );
});

test("contract FS: UTF-8 BOM in loadContract, symlinkTargetRel traversal/no-collapse, and collectExternalSymlinks", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-core06-"));
  try {
    const outside = path.join(tmp, "outside");
    const repo = path.join(tmp, "repo");
    fs.mkdirSync(path.join(outside, "sub"), { recursive: true });
    fs.mkdirSync(path.join(repo, ".tectum"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src/core"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src/app"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src/ignored"), { recursive: true });

    fs.writeFileSync(path.join(outside, "evil.ts"), "export const EVIL = 1;\n");
    fs.writeFileSync(path.join(outside, "secret.ts"), "export const SECRET = 1;\n");
    fs.writeFileSync(path.join(repo, "src/app/target.ts"), "export const OK = 1;\n");

    // 1. UTF-8 BOM in contract.json loaded cleanly.
    const bomJson = `\uFEFF${JSON.stringify({ layers: [{ id: "L0", globs: ["src/**"], allow: [] }] })}`;
    fs.writeFileSync(path.join(repo, ".tectum/contract.json"), bomJson, "utf-8");
    const loaded = loadContract(repo);
    assert.ok(Array.isArray(loaded.layers));
    assert.deepEqual(checkContractRatchet(bomJson, bomJson), []);

    // 2. symlinkTargetRel: no premature lexical `..` collapse and blocks traversal.
    fs.symlinkSync(path.join(outside, "sub"), path.join(repo, "src/core/out_sub"));
    fs.symlinkSync(path.join(outside, "evil.ts"), path.join(repo, "src/core/ext_file.ts"));
    fs.symlinkSync(path.join(outside, "nonexistent.ts"), path.join(repo, "src/core/dangling_ext.ts"));
    fs.symlinkSync(path.join(outside, "evil.ts"), path.join(repo, "src/ignored/excluded_ext.ts"));
    fs.symlinkSync(path.join(repo, "src/app/target.ts"), path.join(repo, "src/core/ok_link.ts"));

    assert.equal(symlinkTargetRel(repo, "src/core/out_sub/../secret.ts"), null);
    assert.equal(symlinkTargetRel(repo, "../outside/evil.ts"), null);
    assert.equal(symlinkTargetRel(repo, "/etc/passwd"), null);
    assert.equal(symlinkTargetRel(repo, "src/core/ext_file.ts"), null);
    assert.equal(symlinkTargetRel(repo, "src/core/ok_link.ts"), "src/app/target.ts");

    // 3. collectExternalSymlinks detects file, dir, and dangling external symlinks while ignoring internal & excluded ones.
    const hits = collectExternalSymlinks(repo, {
      scan_roots: ["src"],
      scan_excludes: ["src/ignored/**"],
    });
    assert.deepEqual(
      hits.map((h) => [h.fromRel, h.kind]),
      [
        ["src/core/dangling_ext.ts", "broken"],
        ["src/core/ext_file.ts", "file"],
        ["src/core/out_sub", "dir"],
      ],
    );

    // Also detects when a scan_root itself is a symlink escaping repoRoot.
    fs.symlinkSync(outside, path.join(repo, "ext_root"));
    const rootHits = collectExternalSymlinks(repo, { scan_roots: ["ext_root"], scan_excludes: [] });
    assert.deepEqual(rootHits.map((h) => [h.fromRel, h.kind]), [["ext_root", "dir"]]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("glob & types: ReDoS wildcard collapse, mid-segment **/ matching, normalizeScalarType unions, and Unicode identifiers", () => {
  // 1. Exponential ReDoS eliminated (< 20ms).
  const t0 = performance.now();
  assert.equal(matchGlob(`${"a".repeat(25)}c`, `a${"**".repeat(15)}b`), false);
  assert.equal(matchGlob(`a/${"x".repeat(22)}y`, `a/${"*".repeat(22)}z`), false);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 20, `Expected linear-time glob matching (<20ms), took ${elapsed.toFixed(2)}ms`);

  // Consecutive stars within a segment collapse cleanly; whole-segment ** preserved.
  assert.equal(normGlobKey(`a${"**".repeat(5)}b`), "a*b");
  assert.equal(normGlobKey("src/core/**"), "src/core/**");
  assert.equal(matchGlob("a/b", "a/****/b"), false);
  assert.equal(matchGlob("a/x/b", "a/****/b"), true);

  // 2. Mid-segment **/ requires literal '/'.
  assert.equal(matchGlob("src/foobar.ts", "src/foo**/bar.ts"), false);
  assert.equal(matchGlob("src/foo/bar.ts", "src/foo**/bar.ts"), true);
  assert.equal(matchGlob("src/foo1/bar.ts", "src/foo**/bar.ts"), true);

  // 3. normalizeScalarType & canonicalFieldType preserve union of wrapped types (19b934cf #10).
  assert.equal(normalizeScalarType("Optional[int] | Optional[str]"), "Optional[int] | Optional[str]");
  assert.equal(canonicalFieldType("Optional[int] | Optional[str]"), "int | str");
  assert.equal(canonicalFieldType("Optional[int] | Optional[bool]"), "bool | int");
  assert.notEqual(canonicalFieldType("Optional[int] | Optional[str]"), canonicalFieldType("Optional[int] | Optional[bool]"));
  assert.equal(normalizeScalarType("dict[str, int | None]"), "dict[str, int | None]");
  assert.equal(canonicalFieldType("dict[str, int | None]"), "dict");

  // 4. Unicode / non-ASCII identifiers supported in splitIdentifierWords, normalizeScalarType, and type_duplicate.
  assert.deepEqual(splitIdentifierWords("名前"), ["名前"]);
  assert.deepEqual(splitIdentifierWords("donnéesUtilisateur"), ["données", "Utilisateur"]);
  assert.deepEqual(splitIdentifierWords("ユーザーID"), ["ユーザー", "ID"]);
  assert.equal(normalizeScalarType("pkg.Modèle"), "Modèle");

  const mkUniFile = (rel: string, typeName: string): FileInfo => {
    const fi = emptyFileInfo(rel, 20, "", "typescript");
    fi.layer = "L0";
    return {
      ...fi,
      types: [{
        name: typeName, simpleName: typeName, kind: "interface", access: "public",
        bases: [], isDataModel: true, isFrozenModel: true, local: false, topLevel: true,
        doc: "", line: 1, endLine: 6, methodNames: [],
      }],
      typeStoredProps: [
        { name: "名前", mut: "const", type: "string", optional: false, ownerType: typeName, ownerLine: 1, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 2 },
        { name: "価格", mut: "const", type: "number", optional: false, ownerType: typeName, ownerLine: 1, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 3 },
        { name: "数量", mut: "const", type: "number", optional: false, ownerType: typeName, ownerLine: 1, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: 4 },
      ],
    };
  };
  const uniDups = detectStructuralTypeDuplicates({
    "src/a.ts": mkUniFile("src/a.ts", "商品A"),
    "src/b.ts": mkUniFile("src/b.ts", "商品B"),
  });
  assert.equal(uniDups.length, 1);
  assert.deepEqual(uniDups[0]!.sharedFields, ["価格", "名前", "数量"]);
});

test("graph cycles: enumerateElementaryCycles only marks truncated when a (maxCyclesPerScc + 1)-th cycle exists", () => {
  // Exact 93636c6a P2-2 reproducer: 2 elementary cycles with maxCyclesPerScc = 2 => NOT truncated!
  const adj2 = { a: ["b", "c"], b: ["a"], c: ["a"] };
  const truncExact: string[][] = [];
  const cycExact = enumerateElementaryCycles(["a", "b", "c"], adj2, 2, truncExact);
  assert.equal(cycExact.length, 2);
  assert.deepEqual(truncExact, []);

  // With maxCyclesPerScc = 1 on the same 2-cycle graph => truncated!
  const truncOver: string[][] = [];
  const cycOver = enumerateElementaryCycles(["a", "b", "c"], adj2, 1, truncOver);
  assert.equal(cycOver.length, 1);
  assert.deepEqual(truncOver, [["a", "b", "c"]]);

  // Complete K3 (5 elementary cycles: ab, ac, abc, acb, bc) where 5th cycle starts at vertex 'b'.
  const k3 = { a: ["b", "c"], b: ["a", "c"], c: ["a", "b"] };
  const truncK3Exact: string[][] = [];
  assert.equal(enumerateElementaryCycles(["a", "b", "c"], k3, 5, truncK3Exact).length, 5);
  assert.deepEqual(truncK3Exact, []);

  const truncK3Over: string[][] = [];
  assert.equal(enumerateElementaryCycles(["a", "b", "c"], k3, 4, truncK3Over).length, 4);
  assert.deepEqual(truncK3Over, [["a", "b", "c"]]);
});

test("dedup: byExact anti-poisoning (bstmts < 3 & shingle multiplicity) and Python [...] generic base stripping", () => {
  const baseShingles = Array.from({ length: 30 }, (_, i) => `sh_${i}`);
  const mkCloneFile = (rel: string, bodyStmts: number, shingles: readonly string[]): FileInfo => ({
    ...emptyFileInfo(rel, 25, "", "typescript"),
    layer: "L0",
    functions: [{
      name: "runTask", owner: null, ownerPublic: false, topLevel: true, access: "public",
      kind: "function", sig: "(): void", paramTypes: [], returnType: "void",
      doc: "", line: 1, endLine: 20, loc: 20, effectiveLoc: 20, bodyLoc: 18, bodyStmts,
      paramCount: 0, maxNesting: 1, gpuJit: false, untypedDictSlots: [], tokenShingles: [...shingles],
      calls: [], effects: [],
    }],
  });

  // 1a. Exact 19b934cf #11 proof: leading file with bstmts=2 + 33 identical files with bstmts=5.
  const filesBstmts: Record<string, FileInfo> = { "src/a00.ts": mkCloneFile("src/a00.ts", 2, baseShingles) };
  for (let i = 1; i <= 33; i++) {
    const rel = `src/f${String(i).padStart(2, "0")}.ts`;
    filesBstmts[rel] = mkCloneFile(rel, 5, baseShingles);
  }
  assert.equal(detectShingleClones(filesBstmts).length, 32);

  // 1b. Exact 19b934cf #11 proof: leading file with 5x repeated shingles + 33 identical files with 1x shingles.
  const repeatedShingles = Array.from({ length: 5 }, () => baseShingles).flat();
  const filesMult: Record<string, FileInfo> = { "src/a00.ts": mkCloneFile("src/a00.ts", 5, repeatedShingles) };
  for (let i = 1; i <= 33; i++) {
    const rel = `src/f${String(i).padStart(2, "0")}.ts`;
    filesMult[rel] = mkCloneFile(rel, 5, baseShingles);
  }
  assert.equal(detectShingleClones(filesMult).length, 32);

  // 2a. Exact 19b934cf #12 proof: Python Protocol[T] treated as interface, NOT concrete duplicate of MyImpl.
  const methods5 = ["open", "read", "write", "flush", "close"];
  const protoFile: FileInfo = {
    ...emptyFileInfo("src/proto.py", 20, "", "python"),
    layer: "L0",
    types: [{
      name: "MyProto", simpleName: "MyProto", kind: "class", access: "public",
      bases: ["typing.Protocol[T]"], isDataModel: false, isFrozenModel: false, local: false, topLevel: true,
      doc: "", line: 1, endLine: 10, methodNames: methods5,
    }],
  };
  const implFile: FileInfo = {
    ...emptyFileInfo("src/impl.py", 20, "", "python"),
    layer: "L0",
    types: [{
      name: "MyImpl", simpleName: "MyImpl", kind: "class", access: "public",
      bases: [], isDataModel: false, isFrozenModel: false, local: false, topLevel: true,
      doc: "", line: 1, endLine: 10, methodNames: methods5,
    }],
  };
  assert.deepEqual(detectStructuralTypeDuplicates({ "src/proto.py": protoFile, "src/impl.py": implFile }), []);

  // 2b. Exact 19b934cf #12 proof: class Sub(Base[int]) strips [int] so Base vs Sub is not flagged as duplicate.
  const mkPyFields = (owner: string, line: number) => [
    { name: "alpha_key", mut: "const" as const, type: "str", optional: false, ownerType: owner, ownerLine: line, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: line + 1 },
    { name: "beta_count", mut: "const" as const, type: "int", optional: false, ownerType: owner, ownerLine: line, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: line + 2 },
    { name: "gamma_rate", mut: "const" as const, type: "float", optional: false, ownerType: owner, ownerLine: line, static: false, fileScope: false, inLocalType: false, untypedDictField: false, line: line + 3 },
  ];
  const baseFile: FileInfo = {
    ...emptyFileInfo("src/base.py", 25, "", "python"),
    layer: "L0",
    types: [
      {
        name: "Base", simpleName: "Base", kind: "class", access: "public",
        bases: ["Generic[T]"], isDataModel: true, isFrozenModel: true, local: false, topLevel: true,
        doc: "", line: 1, endLine: 8, methodNames: [],
      },
      {
        name: "Sub", simpleName: "Sub", kind: "class", access: "public",
        bases: ["Base[int]"], isDataModel: true, isFrozenModel: true, local: false, topLevel: true,
        doc: "", line: 10, endLine: 18, methodNames: [],
      },
    ],
    typeStoredProps: [...mkPyFields("Base", 1), ...mkPyFields("Sub", 10)],
  };
  assert.deepEqual(detectStructuralTypeDuplicates({ "src/base.py": baseFile }), []);
});
