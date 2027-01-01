import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { JsonObject } from "../src/core/ir.ts";
import { checkContractRatchet } from "../src/core/ratchet.ts";
import { cmdPreCommit, cmdPrePush, runGit, verifyCommitRange } from "../src/guards/git-guard.ts";

const ZERO_SHA = "0".repeat(40);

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

function initGitRepo(dir: string, branch = "main"): void {
  runGit(dir, ["init", "-b", branch], true);
  runGit(dir, ["config", "user.name", "Test"], true);
  runGit(dir, ["config", "user.email", "test@local"], true);
}

function makeRichBaselineContract(overrides: JsonObject = {}): JsonObject {
  return {
    schema_version: 2,
    languages: ["python", "typescript"],
    scan_roots: ["src"],
    scan_extensions: [".py", ".ts"],
    layers: [
      { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
      { id: "L1_Legacy", rank: 1, globs: ["src/legacy/**"], allow: ["L0_Core"] },
      { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Core", "L1_Legacy"] },
    ],
    strict_type_cycle_layers: ["L0_Core", "L1_Legacy", "L2_App"],
    data_boundaries: {
      model_layers: ["L0_Core", "L1_Legacy"],
      forbid_untyped_dict_layers: ["L0_Core", "L1_Legacy", "L2_App"],
      forbid_write_only_fields_layers: ["L0_Core", "L1_Legacy"],
    },
    hygiene: {
      forbid_empty_layers: true,
      forbid_stored_static_var_layers: ["L0_Core", "L1_Legacy"],
      forbid_inline_imports_layers: ["L0_Core", "L1_Legacy"],
      forbid_orphan_modules_layers: ["L0_Core", "L1_Legacy"],
      forbid_unused_exports_layers: ["L0_Core", "L1_Legacy"],
      forbid_unused_methods_layers: ["L0_Core", "L1_Legacy"],
      forbid_dead_default_flags_layers: ["L0_Core", "L1_Legacy"],
      layer_max_function_loc: { L0_Core: 80, L1_Legacy: 60 },
      layer_max_file_loc: { L0_Core: 400, L1_Legacy: 300 },
    },
    effects: [
      { name: "no-subproc-shared", forbidden_imports: "^subprocess$", forbidden_layers: ["L0_Core", "L1_Legacy"] },
      { name: "no-pickle-legacy-only", forbidden_imports: "^pickle$", forbidden_layers: ["L1_Legacy"] },
    ],
    gateways: [
      { name: "http-shared", owners: ["src/core/**"], scopes: ["L1_Legacy", "L2_App"], forbidden_imports: "^httpx$" },
      { name: "redis-legacy-only", owners: ["src/core/**"], scopes: ["L1_Legacy"], forbidden_imports: "^redis$" },
    ],
    ...overrides,
  };
}

function makeRichRetiredContract(overrides: JsonObject = {}): JsonObject {
  return {
    schema_version: 2,
    languages: ["python", "typescript"],
    scan_roots: ["src"],
    scan_extensions: [".py", ".ts"],
    layers: [
      { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
      { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Core"] },
    ],
    strict_type_cycle_layers: ["L0_Core", "L2_App"],
    data_boundaries: {
      model_layers: ["L0_Core"],
      forbid_untyped_dict_layers: ["L0_Core", "L2_App"],
      forbid_write_only_fields_layers: ["L0_Core"],
    },
    hygiene: {
      forbid_empty_layers: true,
      forbid_stored_static_var_layers: ["L0_Core"],
      forbid_inline_imports_layers: ["L0_Core"],
      forbid_orphan_modules_layers: ["L0_Core"],
      forbid_unused_exports_layers: ["L0_Core"],
      forbid_unused_methods_layers: ["L0_Core"],
      forbid_dead_default_flags_layers: ["L0_Core"],
      layer_max_function_loc: { L0_Core: 80 },
      layer_max_file_loc: { L0_Core: 400 },
    },
    effects: [
      { name: "no-subproc-shared", forbidden_imports: "^subprocess$", forbidden_layers: ["L0_Core"] },
    ],
    gateways: [
      { name: "http-shared", owners: ["src/core/**"], scopes: ["L2_App"], forbidden_imports: "^httpx$" },
    ],
    ...overrides,
  };
}

test("REM-048 positive: retiring 0-file layer across all contract sections, baseline vs newly-enabled forbid_empty_layers, non-source/excluded files, unranked layers, and baseline precedence", () => {
  const emptyLegacyFiles = ["src/core/a.py", "src/app/b.ts"];
  const oldBase = makeRichBaselineContract();
  const newRetired = makeRichRetiredContract();

  // 1. forbid_empty_layers: true already in baseline -> full retirement across all fields passes
  assert.deepEqual(
    checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(newRetired), ".tectum/contract.json", {
      currentFiles: emptyLegacyFiles,
    }),
    [],
  );

  // 2. forbid_empty_layers newly enabled in new contract (omitted in baseline) -> passes
  const oldOmitted = makeRichBaselineContract();
  delete (oldOmitted.hygiene as JsonObject).forbid_empty_layers;
  assert.deepEqual(
    checkContractRatchet(JSON.stringify(oldOmitted), JSON.stringify(newRetired), ".tectum/contract.json", {
      currentFiles: emptyLegacyFiles,
    }),
    [],
  );

  // 3. forbid_empty_layers newly enabled in new contract (false in baseline) -> passes
  const oldFalse = makeRichBaselineContract();
  (oldFalse.hygiene as JsonObject).forbid_empty_layers = false;
  assert.deepEqual(
    checkContractRatchet(JSON.stringify(oldFalse), JSON.stringify(newRetired), ".tectum/contract.json", {
      currentFiles: emptyLegacyFiles,
    }),
    [],
  );

  // 4. Sole layer_max_function_loc / layer_max_file_loc entry was the retired layer -> removing whole map passes
  const oldSoleCaps = makeRichBaselineContract();
  (oldSoleCaps.hygiene as JsonObject).layer_max_function_loc = { L1_Legacy: 60 };
  (oldSoleCaps.hygiene as JsonObject).layer_max_file_loc = { L1_Legacy: 300 };
  const newNoCaps = makeRichRetiredContract();
  delete (newNoCaps.hygiene as JsonObject).layer_max_function_loc;
  delete (newNoCaps.hygiene as JsonObject).layer_max_file_loc;
  assert.deepEqual(
    checkContractRatchet(JSON.stringify(oldSoleCaps), JSON.stringify(newNoCaps), ".tectum/contract.json", {
      currentFiles: emptyLegacyFiles,
    }),
    [],
  );

  // 5. Non-source files (README.md) and excluded files (__pycache__/x.py, node_modules/y.ts) do NOT block retirement
  const withNonSourceAndExcluded = [
    ...emptyLegacyFiles,
    "src/legacy/README.md",
    "src/legacy/notes.txt",
    "src/legacy/__pycache__/x.py",
    "src/legacy/node_modules/y.ts",
  ];
  assert.deepEqual(
    checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(newRetired), ".tectum/contract.json", {
      currentFiles: withNonSourceAndExcluded,
    }),
    [],
  );

  // 6. Unranked middle layer retirement preserves relative rank order of surviving layers
  const oldUnranked: JsonObject = {
    schema_version: 2,
    languages: ["python", "typescript"],
    scan_roots: ["src"],
    scan_extensions: [".py", ".ts"],
    layers: [
      { id: "L0_Core", globs: ["src/core/**"], allow: [] },
      { id: "L1_Legacy", globs: ["src/legacy/**"], allow: ["L0_Core"] },
      { id: "L2_App", globs: ["src/app/**"], allow: ["L0_Core", "L1_Legacy"] },
    ],
    hygiene: { forbid_empty_layers: true },
  };
  const newUnranked: JsonObject = {
    ...oldUnranked,
    layers: [
      { id: "L0_Core", globs: ["src/core/**"], allow: [] },
      { id: "L2_App", globs: ["src/app/**"], allow: ["L0_Core"] },
    ],
  };
  assert.deepEqual(
    checkContractRatchet(JSON.stringify(oldUnranked), JSON.stringify(newUnranked), ".tectum/contract.json", {
      currentFiles: emptyLegacyFiles,
    }),
    [],
  );

  // 7. Baseline precedence: earlier L0_Special claims src/legacy/special.py, leaving L1_Legacy with 0 matches
  const oldPrec: JsonObject = {
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["src"],
    scan_extensions: [".py"],
    layers: [
      { id: "L0_Special", rank: 0, globs: ["src/legacy/special.py"], allow: [] },
      { id: "L1_Legacy", rank: 1, globs: ["src/legacy/**"], allow: ["L0_Special"] },
      { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Special", "L1_Legacy"] },
    ],
    hygiene: { forbid_empty_layers: true },
  };
  const newPrec: JsonObject = {
    schema_version: 2,
    languages: ["python"],
    scan_roots: ["src"],
    scan_extensions: [".py"],
    layers: [
      { id: "L0_Special", rank: 0, globs: ["src/legacy/special.py"], allow: [] },
      { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Special"] },
    ],
    hygiene: { forbid_empty_layers: true },
  };
  assert.deepEqual(
    checkContractRatchet(JSON.stringify(oldPrec), JSON.stringify(newPrec), ".tectum/contract.json", {
      currentFiles: ["src/legacy/special.py", "src/app/main.py"],
    }),
    [],
  );
  // Adding a second file matching L1_Legacy under baseline precedence blocks retirement
  const precBlocked = checkContractRatchet(JSON.stringify(oldPrec), JSON.stringify(newPrec), ".tectum/contract.json", {
    currentFiles: ["src/legacy/special.py", "src/legacy/other.py", "src/app/main.py"],
  });
  assert.ok(precBlocked.some((e) => e.includes("L1_Legacy") && e.includes("removed")), JSON.stringify(precBlocked));
});

test("REM-048 bug repro (src/core/ratchet-layers.ts:294): non-source README.md MUST NOT block empty-layer retirement when contract omits explicit scan_extensions (relying on DEFAULT_SCAN_EXTENSIONS)", () => {
  const oldDefaultExts = makeRichBaselineContract();
  delete oldDefaultExts.scan_extensions;
  const newDefaultExts = makeRichRetiredContract();
  delete newDefaultExts.scan_extensions;
  assert.deepEqual(
    checkContractRatchet(JSON.stringify(oldDefaultExts), JSON.stringify(newDefaultExts), ".tectum/contract.json", {
      currentFiles: ["src/core/a.py", "src/app/b.ts", "src/legacy/README.md", "src/legacy/__pycache__/x.py"],
    }),
    [],
  );
});

test("REM-048 adversarial anti-cheat: fail-closed when missing currentFiles, flag off, non-empty, glob-steal, shadow layer, dangling refs, empty model_layers, scan_excludes cheat, or simultaneous weakening", () => {
  const emptyFiles = ["src/core/a.py", "src/app/b.ts"];
  const nonEmptyFiles = ["src/core/a.py", "src/legacy/alive.py", "src/app/b.ts"];
  const oldBase = makeRichBaselineContract();
  const newRetired = makeRichRetiredContract();

  // 1. Omitting currentFiles -> STILL blocks layer removal
  const noOpts = checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(newRetired));
  assert.ok(noOpts.some((e) => e.includes("L1_Legacy") && e.includes("removed")), JSON.stringify(noOpts));
  const emptyOpts = checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(newRetired), ".tectum/contract.json", {});
  assert.ok(emptyOpts.some((e) => e.includes("L1_Legacy") && e.includes("removed")), JSON.stringify(emptyOpts));

  // 2. forbid_empty_layers omitted or false in BOTH old & new -> STILL blocks layer removal
  for (const flagVal of [undefined, false] as const) {
    const oldFlagOff = makeRichBaselineContract();
    const newFlagOff = makeRichRetiredContract();
    if (flagVal === undefined) {
      delete (oldFlagOff.hygiene as JsonObject).forbid_empty_layers;
      delete (newFlagOff.hygiene as JsonObject).forbid_empty_layers;
    } else {
      (oldFlagOff.hygiene as JsonObject).forbid_empty_layers = false;
      (newFlagOff.hygiene as JsonObject).forbid_empty_layers = false;
    }
    const errs = checkContractRatchet(JSON.stringify(oldFlagOff), JSON.stringify(newFlagOff), ".tectum/contract.json", {
      currentFiles: emptyFiles,
    });
    assert.ok(errs.some((e) => e.includes("L1_Legacy") && e.includes("removed")), JSON.stringify(errs));
  }

  // 3. >= 1 source file still matching L1_Legacy under baseline precedence -> BLOCKED (both Python and TypeScript)
  for (const liveFile of ["src/legacy/alive.py", "src/legacy/alive.ts"]) {
    const errs = checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(newRetired), ".tectum/contract.json", {
      currentFiles: [...emptyFiles, liveFile],
    });
    assert.ok(errs.some((e) => e.includes("L1_Legacy") && e.includes("removed")), JSON.stringify(errs));
  }

  // 3b. scan_excludes widening cheat to hide live files in L1_Legacy -> BLOCKED
  const exclCheat = makeRichRetiredContract({
    scan_excludes: ["**/node_modules/**", "**/__pycache__/**", "src/legacy/**"],
  });
  const exclErrs = checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(exclCheat), ".tectum/contract.json", {
    currentFiles: nonEmptyFiles,
  });
  assert.ok(exclErrs.some((e) => e.includes("L1_Legacy") && e.includes("removed")), JSON.stringify(exclErrs));
  assert.ok(exclErrs.some((e) => e.includes("scan_excludes")), JSON.stringify(exclErrs));

  // 4. Glob-steal cheats (BOTH when 1 file exists AND when 0 files exist!)
  for (const files of [nonEmptyFiles, emptyFiles]) {
    // 4a. Widening earlier existing layer L0_Core with src/legacy/**
    const stealEarlier = makeRichRetiredContract({
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**", "src/legacy/**"], allow: [] },
        { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Core"] },
      ],
    });
    const errEarlier = checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(stealEarlier), ".tectum/contract.json", {
      currentFiles: files,
    });
    assert.ok(errEarlier.length > 0, `expected earlier glob-steal to fail for files=${JSON.stringify(files)}`);

    // 4b. Widening later existing layer L2_App with src/legacy/**
    const stealLater = makeRichRetiredContract({
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L2_App", rank: 2, globs: ["src/app/**", "src/legacy/**"], allow: ["L0_Core"] },
      ],
    });
    const errLater = checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(stealLater), ".tectum/contract.json", {
      currentFiles: files,
    });
    assert.ok(errLater.length > 0, `expected later glob-steal to fail for files=${JSON.stringify(files)}`);

    // 4c. Prepending a brand-new earlier layer with src/legacy/** to steal files
    const stealNewEarlier = makeRichRetiredContract({
      layers: [
        { id: "L0_Steal", rank: 0, globs: ["src/legacy/**"], allow: [] },
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Core"] },
      ],
    });
    const errNewEarlier = checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(stealNewEarlier), ".tectum/contract.json", {
      currentFiles: files,
    });
    assert.ok(errNewEarlier.length > 0, `expected new earlier glob-steal to fail for files=${JSON.stringify(files)}`);
  }

  // 5. Adding a new shadow layer with overlapping prefix to retired L1_Legacy -> BLOCKED
  for (const shadowGlobs of [["src/legacy/**"], ["src/legacy/sub/**"], ["src/**"], ["src/legacy/**", "src/other/**"]]) {
    const withShadow = makeRichRetiredContract({
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Core"] },
        { id: "L3_Shadow", rank: 3, globs: shadowGlobs, allow: ["L0_Core"] },
      ],
    });
    const errs = checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(withShadow), ".tectum/contract.json", {
      currentFiles: emptyFiles,
    });
    assert.ok(
      errs.some((e) => e.includes("L1_Legacy") && (e.includes("L3_Shadow") || e.includes("removed") || e.includes("escaping"))),
      `expected shadow layer ${JSON.stringify(shadowGlobs)} to be blocked: ${JSON.stringify(errs)}`,
    );
  }

  // 6. Dangling references to retired L1_Legacy -> BLOCKED
  const danglingAllow = makeRichRetiredContract({
    layers: [
      { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
      { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Core", "L1_Legacy"] },
    ],
  });
  assert.ok(
    checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(danglingAllow), ".tectum/contract.json", { currentFiles: emptyFiles })
      .some((e) => e.includes("L1_Legacy") && e.includes("allow")),
  );

  const danglingFnLoc = makeRichRetiredContract();
  (danglingFnLoc.hygiene as JsonObject).layer_max_function_loc = { L0_Core: 80, L1_Legacy: 60 };
  assert.ok(
    checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(danglingFnLoc), ".tectum/contract.json", { currentFiles: emptyFiles })
      .some((e) => e.includes("layer_max_function_loc") && e.includes("L1_Legacy")),
  );

  const danglingFileLoc = makeRichRetiredContract();
  (danglingFileLoc.hygiene as JsonObject).layer_max_file_loc = { L0_Core: 400, L1_Legacy: 300 };
  assert.ok(
    checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(danglingFileLoc), ".tectum/contract.json", { currentFiles: emptyFiles })
      .some((e) => e.includes("layer_max_file_loc") && e.includes("L1_Legacy")),
  );

  const danglingModelLayer = makeRichRetiredContract();
  (danglingModelLayer.data_boundaries as JsonObject).model_layers = ["L0_Core", "L1_Legacy"];
  assert.ok(
    checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(danglingModelLayer), ".tectum/contract.json", { currentFiles: emptyFiles })
      .some((e) => e.includes("model_layers") && e.includes("L1_Legacy")),
  );

  // Keeping retired-only effects/gateways rule with empty forbidden_layers/scopes -> BLOCKED
  const emptyEffectsTarget = makeRichRetiredContract({
    effects: [
      { name: "no-subproc-shared", forbidden_imports: "^subprocess$", forbidden_layers: ["L0_Core"] },
      { name: "no-pickle-legacy-only", forbidden_imports: "^pickle$", forbidden_layers: [] },
    ],
  });
  assert.ok(
    checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(emptyEffectsTarget), ".tectum/contract.json", { currentFiles: emptyFiles })
      .some((e) => e.includes("forbidden_layers")),
  );

  const emptyGatewayScope = makeRichRetiredContract({
    gateways: [
      { name: "http-shared", owners: ["src/core/**"], scopes: ["L2_App"], forbidden_imports: "^httpx$" },
      { name: "redis-legacy-only", owners: ["src/core/**"], scopes: [], forbidden_imports: "^redis$" },
    ],
  });
  assert.ok(
    checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(emptyGatewayScope), ".tectum/contract.json", { currentFiles: emptyFiles })
      .some((e) => e.includes("scopes")),
  );

  // 7. Emptying model_layers completely OR deleting/mutating capability owner_layer -> BLOCKED
  const oldOnlyLegacyModel = makeRichBaselineContract();
  (oldOnlyLegacyModel.data_boundaries as JsonObject).model_layers = ["L1_Legacy"];
  const newEmptyModel = makeRichRetiredContract();
  (newEmptyModel.data_boundaries as JsonObject).model_layers = [];
  assert.ok(
    checkContractRatchet(JSON.stringify(oldOnlyLegacyModel), JSON.stringify(newEmptyModel), ".tectum/contract.json", { currentFiles: emptyFiles })
      .some((e) => e.includes("model_layers")),
  );
  const newDeletedModel = makeRichRetiredContract();
  delete (newDeletedModel.data_boundaries as JsonObject).model_layers;
  assert.ok(
    checkContractRatchet(JSON.stringify(oldOnlyLegacyModel), JSON.stringify(newDeletedModel), ".tectum/contract.json", { currentFiles: emptyFiles })
      .some((e) => e.includes("model_layers")),
  );

  const oldWithCap = makeRichBaselineContract({
    capabilities: { "legacy.cap": { owner_layer: "L1_Legacy", single_owner: true } },
  });
  assert.ok(
    checkContractRatchet(JSON.stringify(oldWithCap), JSON.stringify(newRetired), ".tectum/contract.json", { currentFiles: emptyFiles })
      .some((e) => e.includes("capabilities") || e.includes("legacy.cap")),
  );
  const capReassigned = makeRichRetiredContract({
    capabilities: { "legacy.cap": { owner_layer: "L0_Core", single_owner: true } },
  });
  assert.ok(
    checkContractRatchet(JSON.stringify(oldWithCap), JSON.stringify(capReassigned), ".tectum/contract.json", { currentFiles: emptyFiles })
      .some((e) => e.includes("owner_layer")),
  );

  // 8. Simultaneous weakening of surviving layers' rules during valid retirement -> BLOCKED
  const mutateRetired = (fn: (c: JsonObject) => void): string[] => {
    const next = structuredClone(newRetired);
    fn(next);
    return checkContractRatchet(JSON.stringify(oldBase), JSON.stringify(next), ".tectum/contract.json", {
      currentFiles: emptyFiles,
    });
  };
  assert.ok(mutateRetired((c) => { ((c.layers as JsonObject[])[0] as JsonObject).allow = ["L2_App"]; }).some((e) => e.includes("widened 'allow'")));
  assert.ok(mutateRetired((c) => { c.strict_type_cycle_layers = ["L2_App"]; }).some((e) => e.includes("strict_type_cycle_layers")));
  assert.ok(mutateRetired((c) => { (c.hygiene as JsonObject).forbid_orphan_modules_layers = []; }).some((e) => e.includes("forbid_orphan_modules_layers")));
  assert.ok(mutateRetired((c) => { (c.data_boundaries as JsonObject).forbid_write_only_fields_layers = []; }).some((e) => e.includes("forbid_write_only_fields_layers")));
  assert.ok(mutateRetired((c) => { ((c.hygiene as JsonObject).layer_max_function_loc as JsonObject).L0_Core = 120; }).some((e) => e.includes("layer_max_function_loc")));
  assert.ok(mutateRetired((c) => { (c.hygiene as JsonObject).forbid_empty_layers = false; }).some((e) => e.includes("forbid_empty_layers")));
  assert.ok(mutateRetired((c) => { c.effects = []; }).some((e) => e.includes("no-subproc-shared")));
  assert.ok(mutateRetired((c) => { c.gateways = []; }).some((e) => e.includes("http-shared")));
  assert.ok(mutateRetired((c) => { ((c.layers as JsonObject[])[1] as JsonObject).rank = 3; }).some((e) => e.includes("rank")));
});

test("REM-048 bug repro (src/core/ratchet.ts:238-244): retiring empty layer referenced by capabilities[cid].owner_layer MUST fail closed even if owner_layer is left unchanged", () => {
  const emptyFiles = ["src/core/a.py", "src/app/b.ts"];
  const oldWithCap = makeRichBaselineContract({
    capabilities: { "legacy.cap": { owner_layer: "L1_Legacy", single_owner: true } },
  });
  const capDangling = makeRichRetiredContract({
    capabilities: { "legacy.cap": { owner_layer: "L1_Legacy", single_owner: true } },
  });
  const errs = checkContractRatchet(JSON.stringify(oldWithCap), JSON.stringify(capDangling), ".tectum/contract.json", {
    currentFiles: emptyFiles,
  });
  assert.ok(
    errs.some((e) => e.includes("legacy.cap") || e.includes("owner_layer") || e.includes("L1_Legacy")),
    `expected retiring layer owned by capability 'legacy.cap' to fail closed, got: ${JSON.stringify(errs)}`,
  );
});

test("REM-048 git-guard integration: single-commit deletion + retirement passes cmdPreCommit/verifyCommitRange/cmdPrePush (Python + TS); non-empty fails; 2-commit catch-all attack blocked", () => {
  const tmp = makeTempDir("tectum-w5-git-retire-");
  try {
    initGitRepo(tmp);
    const baseContract: JsonObject = {
      schema_version: 2,
      languages: ["python", "typescript"],
      scan_roots: ["src"],
      scan_extensions: [".py", ".ts"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Legacy", rank: 1, globs: ["src/legacy/**"], allow: ["L0_Core"] },
        { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Core", "L1_Legacy"] },
      ],
      hygiene: { forbid_empty_layers: true },
      hooks: { protected_branches: ["main", "master"], append_only_files: [], isolated_files: [] },
    };
    const retiredContract: JsonObject = {
      ...baseContract,
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L2_App", rank: 2, globs: ["src/app/**"], allow: ["L0_Core"] },
      ],
    };
    writeFiles(tmp, {
      ".tectum/contract.json": `${JSON.stringify(baseContract, null, 2)}\n`,
      "src/core/__init__.py": "",
      "src/core/a.py": "def helper() -> int:\n    return 1\n",
      "src/core/c.ts": "export function coreVal(): number { return 1; }\n",
      "src/legacy/__init__.py": "",
      "src/legacy/old.py": "def legacy_fn() -> int:\n    return 2\n",
      "src/legacy/old.ts": "export function legacyTs(): number { return 2; }\n",
      "src/legacy/README.md": "# Legacy notes\n",
      "src/app/__init__.py": "",
      "src/app/app.py": "from core.a import helper\ndef run() -> int:\n    return helper()\n",
      "src/app/app.ts": "import { coreVal } from '../core/c.ts';\nexport function runTs(): number { return coreVal(); }\n",
    });
    runGit(tmp, ["add", "-A"], true);
    runGit(tmp, ["commit", "-m", "init"], true);
    const baseSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();

    // 1. Positive: deleting all source files (.py & .ts) in L1_Legacy + removing L1_Legacy in one commit (leaving README.md) PASSES
    runGit(tmp, ["checkout", "-b", "feat/retire-ok", baseSha], true);
    runGit(tmp, ["rm", "src/legacy/__init__.py", "src/legacy/old.py", "src/legacy/old.ts"], true);
    writeFiles(tmp, { ".tectum/contract.json": `${JSON.stringify(retiredContract, null, 2)}\n` });
    runGit(tmp, ["add", ".tectum/contract.json"], true);
    const preOk = cmdPreCommit(tmp, true);
    assert.deepEqual(preOk, [], `expected single-commit empty-layer retirement to pass cmdPreCommit: ${JSON.stringify(preOk)}`);
    runGit(tmp, ["commit", "--no-verify", "-m", "retire empty L1_Legacy"], true);
    const okSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();
    assert.deepEqual(verifyCommitRange(tmp, baseSha, okSha), []);
    assert.deepEqual(
      cmdPrePush(tmp, [`refs/heads/feat/retire-ok ${okSha} refs/heads/feat/retire-ok ${ZERO_SHA}`], true),
      [],
    );

    // 2. Negative: keeping 1 source file (old.ts) in L1_Legacy while removing L1_Legacy is BLOCKED in pre-commit & verifyCommitRange
    runGit(tmp, ["checkout", "-b", "feat/retire-nonempty", baseSha], true);
    runGit(tmp, ["rm", "src/legacy/__init__.py", "src/legacy/old.py"], true);
    writeFiles(tmp, { ".tectum/contract.json": `${JSON.stringify(retiredContract, null, 2)}\n` });
    runGit(tmp, ["add", ".tectum/contract.json"], true);
    const preFail = cmdPreCommit(tmp, false);
    assert.ok(preFail.some((e) => e.includes("L1_Legacy") && e.includes("removed")), JSON.stringify(preFail));
    runGit(tmp, ["commit", "--no-verify", "-m", "cheat remove non-empty layer"], true);
    const badSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();
    const rangeFail = verifyCommitRange(tmp, baseSha, badSha);
    assert.ok(rangeFail.some((e) => e.includes("L1_Legacy") && e.includes("removed")), JSON.stringify(rangeFail));

    // 3. Negative: deleting all source files in L1_Legacy WITHOUT retiring L1_Legacy fails arch gate (layer_zero_match)
    runGit(tmp, ["checkout", "-b", "feat/left-empty", baseSha], true);
    runGit(tmp, ["rm", "src/legacy/__init__.py", "src/legacy/old.py", "src/legacy/old.ts"], true);
    const emptyGateErrs = cmdPreCommit(tmp, true);
    assert.ok(emptyGateErrs.some((e) => e.includes("layer_zero_match") && e.includes("L1_Legacy")), JSON.stringify(emptyGateErrs));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 4. 2-commit catch-all attack: delete files & retire L1_Legacy in commit 1, then re-add files into catch-all L2_CatchAll (src/**) in commit 2
  const tmp2 = makeTempDir("tectum-w5-two-commit-");
  try {
    initGitRepo(tmp2);
    const catchAllBase: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Legacy", rank: 1, globs: ["src/legacy/**"], allow: [] },
        { id: "L2_CatchAll", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Legacy"] },
      ],
      hygiene: { forbid_empty_layers: true },
      hooks: { protected_branches: ["main", "master"], append_only_files: [], isolated_files: [] },
    };
    const catchAllRetired: JsonObject = {
      ...catchAllBase,
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L2_CatchAll", rank: 2, globs: ["src/**"], allow: ["L0_Core"] },
      ],
    };
    writeFiles(tmp2, {
      ".tectum/contract.json": `${JSON.stringify(catchAllBase, null, 2)}\n`,
      "src/core/__init__.py": "",
      "src/core/a.py": "def secret() -> int:\n    return 7\n",
      "src/legacy/__init__.py": "",
      "src/legacy/old.py": "def old_fn() -> int:\n    return 1\n",
      "src/app.py": "from core.a import secret\ndef main() -> int:\n    return secret()\n",
    });
    runGit(tmp2, ["add", "-A"], true);
    runGit(tmp2, ["commit", "-m", "init"], true);
    const baseSha = runGit(tmp2, ["rev-parse", "HEAD"], true).stdout.trim();

    runGit(tmp2, ["checkout", "-b", "feat/two-commit-attack", baseSha], true);
    // Commit 1: delete src/legacy/*.py and retire L1_Legacy
    runGit(tmp2, ["rm", "src/legacy/__init__.py", "src/legacy/old.py"], true);
    writeFiles(tmp2, { ".tectum/contract.json": `${JSON.stringify(catchAllRetired, null, 2)}\n` });
    runGit(tmp2, ["add", ".tectum/contract.json"], true);
    const c1Pre = cmdPreCommit(tmp2, true);
    assert.deepEqual(c1Pre, [], `commit 1 empty retirement should pass: ${JSON.stringify(c1Pre)}`);
    runGit(tmp2, ["commit", "--no-verify", "-m", "commit 1: delete legacy and retire layer"], true);
    const c1Sha = runGit(tmp2, ["rev-parse", "HEAD"], true).stdout.trim();
    assert.deepEqual(verifyCommitRange(tmp2, baseSha, c1Sha), []);

    // Commit 2: re-add src/legacy/old.py (now matching L2_CatchAll `src/**`, gaining allow: ["L0_Core"]!)
    writeFiles(tmp2, {
      "src/legacy/__init__.py": "",
      "src/legacy/old.py": "from core.a import secret\ndef old_fn() -> int:\n    return secret()\n",
    });
    runGit(tmp2, ["add", "src/legacy/__init__.py", "src/legacy/old.py"], true);
    runGit(tmp2, ["commit", "--no-verify", "-m", "commit 2: re-add legacy file into catch-all"], true);
    const c2Sha = runGit(tmp2, ["rev-parse", "HEAD"], true).stdout.trim();

    // Net range verification (pre-push / CI) MUST block the 2-commit attack against baseSha!
    const rangeErrs = verifyCommitRange(tmp2, baseSha, c2Sha);
    assert.ok(
      rangeErrs.some((e) => e.includes("L1_Legacy") && e.includes("removed")),
      `expected verifyCommitRange to block 2-commit catch-all attack: ${JSON.stringify(rangeErrs)}`,
    );
    const pushErrs = cmdPrePush(tmp2, [`refs/heads/feat/two-commit-attack ${c2Sha} refs/heads/feat/two-commit-attack ${ZERO_SHA}`], false);
    assert.ok(
      pushErrs.some((e) => e.includes("L1_Legacy") && e.includes("removed")),
      `expected cmdPrePush to block 2-commit catch-all attack: ${JSON.stringify(pushErrs)}`,
    );
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test("REM-048 CRITICAL-1 (monorepo subPrefix): subpackage packages/app blocks non-empty layer retirement and allows genuinely empty retirement across pre-commit, verifyCommitRange, and pre-push", () => {
  const tmp = makeTempDir("tectum-w5-monorepo-");
  try {
    initGitRepo(tmp);
    const sub = path.join(tmp, "packages/app");
    const baseContract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L1_Legacy", rank: 1, globs: ["src/legacy/**"], allow: [] },
        { id: "L2_CatchAll", rank: 2, globs: ["src/**"], allow: ["L0_Core", "L1_Legacy"] },
      ],
      hygiene: { forbid_empty_layers: true },
      hooks: { protected_branches: ["main", "master"], append_only_files: [], isolated_files: [] },
    };
    const retiredContract: JsonObject = {
      ...baseContract,
      layers: [
        { id: "L0_Core", rank: 0, globs: ["src/core/**"], allow: [] },
        { id: "L2_CatchAll", rank: 2, globs: ["src/**"], allow: ["L0_Core"] },
      ],
    };

    writeFiles(tmp, {
      "packages/other/README.md": "# Other workspace package\n",
      "packages/app/.tectum/contract.json": `${JSON.stringify(baseContract, null, 2)}\n`,
      "packages/app/src/core/__init__.py": "",
      "packages/app/src/core/a.py": "def helper() -> int:\n    return 1\n",
      "packages/app/src/legacy/__init__.py": "",
      "packages/app/src/legacy/alive.py": "def legacy_fn() -> int:\n    return 2\n",
      "packages/app/src/app.py": "from core.a import helper\ndef main() -> int:\n    return helper()\n",
    });
    runGit(tmp, ["add", "-A"], true);
    runGit(tmp, ["commit", "-m", "init monorepo"], true);
    const baseSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();

    // 1. Negative: retiring non-empty L1_Legacy while packages/app/src/legacy/alive.py exists MUST BE BLOCKED
    runGit(tmp, ["checkout", "-b", "feat/sub-retire-nonempty", baseSha], true);
    writeFiles(tmp, { "packages/app/.tectum/contract.json": `${JSON.stringify(retiredContract, null, 2)}\n` });
    runGit(tmp, ["add", "packages/app/.tectum/contract.json"], true);

    const preBlocked = cmdPreCommit(sub, true);
    assert.ok(
      preBlocked.some((e) => e.includes("L1_Legacy") && e.includes("removed")),
      `expected monorepo cmdPreCommit to block non-empty layer retirement: ${JSON.stringify(preBlocked)}`,
    );

    runGit(tmp, ["commit", "--no-verify", "-m", "cheat remove non-empty layer in subpackage"], true);
    const badSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();
    const rangeBlocked = verifyCommitRange(sub, baseSha, badSha);
    assert.ok(
      rangeBlocked.some((e) => e.includes("L1_Legacy") && e.includes("removed")),
      `expected monorepo verifyCommitRange to block non-empty layer retirement: ${JSON.stringify(rangeBlocked)}`,
    );
    const pushBlocked = cmdPrePush(sub, [`refs/heads/feat/sub-retire-nonempty ${badSha} refs/heads/feat/sub-retire-nonempty ${ZERO_SHA}`], false);
    assert.ok(
      pushBlocked.some((e) => e.includes("L1_Legacy") && e.includes("removed")),
      `expected monorepo cmdPrePush to block non-empty layer retirement: ${JSON.stringify(pushBlocked)}`,
    );

    // 2. Positive: deleting all files in packages/app/src/legacy/ AND retiring L1_Legacy in the same commit MUST PASS
    runGit(tmp, ["checkout", "-b", "feat/sub-retire-ok", baseSha], true);
    runGit(tmp, ["rm", "packages/app/src/legacy/__init__.py", "packages/app/src/legacy/alive.py"], true);
    writeFiles(tmp, { "packages/app/.tectum/contract.json": `${JSON.stringify(retiredContract, null, 2)}\n` });
    runGit(tmp, ["add", "packages/app/.tectum/contract.json"], true);

    const preOk = cmdPreCommit(sub, true);
    assert.deepEqual(preOk, [], `expected monorepo empty-layer retirement to pass cmdPreCommit: ${JSON.stringify(preOk)}`);
    runGit(tmp, ["commit", "--no-verify", "-m", "retire empty L1_Legacy in subpackage"], true);
    const okSha = runGit(tmp, ["rev-parse", "HEAD"], true).stdout.trim();
    assert.deepEqual(verifyCommitRange(sub, baseSha, okSha), []);
    assert.deepEqual(
      cmdPrePush(sub, [`refs/heads/feat/sub-retire-ok ${okSha} refs/heads/feat/sub-retire-ok ${ZERO_SHA}`], true),
      [],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("REM-048 MEDIUM-1: checkContractRatchet rejects dangling retired layer ID across all 12 contract fields", () => {
  const emptyFiles = ["src/core/a.py", "src/app/b.ts"];
  const oldBase = makeRichBaselineContract();
  const newRetired = makeRichRetiredContract();

  const checkDangling = (
    label: string,
    mutateNew: (c: JsonObject) => void,
    expectedSubstr: string,
    oldOverride?: (c: JsonObject) => void,
  ): void => {
    const oldC = structuredClone(oldBase);
    if (oldOverride) oldOverride(oldC);
    const nextC = structuredClone(newRetired);
    mutateNew(nextC);
    const errs = checkContractRatchet(JSON.stringify(oldC), JSON.stringify(nextC), ".tectum/contract.json", {
      currentFiles: emptyFiles,
    });
    assert.ok(
      errs.some((e) => e.includes("L1_Legacy") && e.includes(expectedSubstr)),
      `${label}: expected dangling 'L1_Legacy' error mentioning '${expectedSubstr}', got: ${JSON.stringify(errs)}`,
    );
  };

  // 1. strict_type_cycle_layers
  checkDangling(
    "strict_type_cycle_layers",
    (c) => { c.strict_type_cycle_layers = ["L0_Core", "L1_Legacy", "L2_App"]; },
    "strict_type_cycle_layers",
  );

  // 2a. capabilities[existing].owner_layer when previously omitted in baseline
  checkDangling(
    "capabilities[existing].owner_layer (previously omitted)",
    (c) => { c.capabilities = { "existing.cap": { single_owner: true, owner_layer: "L1_Legacy" } }; },
    "owner_layer",
    (o) => { o.capabilities = { "existing.cap": { single_owner: true } }; },
  );

  // 2b. newly added capability with owner_layer pointing to retired layer
  checkDangling(
    "capabilities[new].owner_layer",
    (c) => { c.capabilities = { "new.cap": { single_owner: true, owner_layer: "L1_Legacy" } }; },
    "owner_layer",
  );

  // 3-4. data_boundaries layerNonShrink keys (2 keys)
  for (const key of ["forbid_untyped_dict_layers", "forbid_write_only_fields_layers"] as const) {
    checkDangling(
      `data_boundaries.${key}`,
      (c) => { (c.data_boundaries as JsonObject)[key] = ["L0_Core", "L1_Legacy"]; },
      key,
    );
  }
  // Also when data_boundaries was absent in baseline and newly added with retired layer ID
  checkDangling(
    "new data_boundaries.forbid_write_only_fields_layers",
    (c) => { c.data_boundaries = { forbid_write_only_fields_layers: ["L1_Legacy"] }; },
    "forbid_write_only_fields_layers",
    (o) => { delete o.data_boundaries; },
  );

  // 5-10. hygiene layerNonShrink keys (6 keys)
  for (const key of [
    "forbid_stored_static_var_layers",
    "forbid_inline_imports_layers",
    "forbid_orphan_modules_layers",
    "forbid_unused_exports_layers",
    "forbid_unused_methods_layers",
    "forbid_dead_default_flags_layers",
  ] as const) {
    checkDangling(
      `hygiene.${key}`,
      (c) => { (c.hygiene as JsonObject)[key] = ["L0_Core", "L1_Legacy"]; },
      key,
    );
  }

  // 11. effects[].forbidden_layers (surviving rule & newly added rule)
  checkDangling(
    "effects[].forbidden_layers (surviving)",
    (c) => {
      c.effects = [
        { name: "no-subproc-shared", forbidden_imports: "^subprocess$", forbidden_layers: ["L0_Core", "L1_Legacy"] },
      ];
    },
    "forbidden_layers",
  );
  checkDangling(
    "effects[].forbidden_layers (newly added)",
    (c) => {
      c.effects = [
        { name: "no-subproc-shared", forbidden_imports: "^subprocess$", forbidden_layers: ["L0_Core"] },
        { name: "new-fx", forbidden_imports: "^os$", forbidden_layers: ["L1_Legacy"] },
      ];
    },
    "forbidden_layers",
  );

  // 12. gateways[].scopes (surviving rule & newly added rule)
  checkDangling(
    "gateways[].scopes (surviving)",
    (c) => {
      c.gateways = [
        { name: "http-shared", owners: ["src/core/**"], scopes: ["L1_Legacy", "L2_App"], forbidden_imports: "^httpx$" },
      ];
    },
    "scopes",
  );
  checkDangling(
    "gateways[].scopes (newly added)",
    (c) => {
      c.gateways = [
        { name: "http-shared", owners: ["src/core/**"], scopes: ["L2_App"], forbidden_imports: "^httpx$" },
        { name: "new-gw", owners: ["src/core/**"], scopes: ["L1_Legacy"], forbidden_imports: "^aiohttp$" },
      ];
    },
    "scopes",
  );
});
