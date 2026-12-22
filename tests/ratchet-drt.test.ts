import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { checkContractRatchet } from "../src/core/ratchet.ts";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");
const ORACLE_BIN = path.join(REPO_ROOT, "experiments/lean4-ratchet/.lake/build/bin/ratchet_oracle");

/** Deterministic PRNG (Mulberry32) for reproducible 1,000-case differential testing. */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function sample<T>(rng: () => number, items: readonly T[], k: number): T[] {
  const pool = [...items];
  const out: T[] = [];
  for (let i = 0; i < k && pool.length > 0; i++) {
    const idx = Math.floor(rng() * pool.length);
    out.push(pool.splice(idx, 1)[0]!);
  }
  return out;
}

interface DrtContract extends Record<string, unknown> {
  layers: { id: string; globs: string[]; allow: string[] }[];
  scan_excludes: string[];
  frozen: string[];
  allowed_cycles: { files: string[]; kind: string }[];
  hygiene: { max_function_loc: number };
  dedup: {
    forbid_type_duplicates: boolean;
    min_type_similarity: number;
    min_type_similarity_bp?: number;
  };
  hooks: {
    protected_branches: string[];
    forbid_tainted_stamps: boolean;
  };
  exceptions: {
    layer_edges: { from: string; to: string }[];
    cycles: unknown[];
    effects: unknown[];
    naming: unknown[];
    type_duplicates: unknown[];
    function_clones: unknown[];
  };
}

function baseContract(rng: () => number): DrtContract {
  return {
    layers: [
      { id: "L0", globs: ["src/core/**"], allow: [] },
      { id: "L1", globs: ["src/svc/**"], allow: ["L0"] },
      { id: "L2", globs: ["src/app/**"], allow: ["L0", "L1"] },
    ],
    scan_excludes: sample(rng, ["**/__pycache__/**", "**/.venv/**", "**/tmp/**"], rng() < 0.5 ? 1 : 2),
    frozen: sample(rng, ["src/core/**", "src/svc/**"], rng() < 0.5 ? 1 : 2),
    allowed_cycles: [{ files: ["src/app/a.py", "src/app/b.py"], kind: pick(rng, ["type", "value"]) }],
    hygiene: { max_function_loc: pick(rng, [80, 100, 120, 150]) },
    dedup: {
      forbid_type_duplicates: rng() < 0.5,
      min_type_similarity: pick(rng, [0.6, 0.7, 0.8]),
    },
    hooks: {
      protected_branches: ["main"],
      forbid_tainted_stamps: rng() < 0.5,
    },
    exceptions: {
      layer_edges: sample(
        rng,
        [
          { from: "src/core/x.py", to: "src/svc/y.py" },
          { from: "src/svc/a.py", to: "src/app/b.py" },
        ],
        Math.floor(rng() * 3),
      ),
      cycles: [],
      effects: [],
      naming: [],
      type_duplicates: [],
      function_clones: [],
    },
  };
}

const ACTIONS = [
  "noop", "tighten_drop_exc", "tighten_lower_loc", "tighten_lower_sim", "tighten_partition",
  "weaken_widen_allow", "weaken_add_exclude", "weaken_add_exc", "weaken_cycle_escalate",
  "weaken_drop_frozen", "weaken_raise_loc", "weaken_disable_dedup", "weaken_raise_sim",
  "weaken_disable_taint",
] as const;

function mutateContract(
  oldC: DrtContract,
  rng: () => number,
): { readonly newC: DrtContract; readonly parentMap: Record<string, string>; readonly action: string } {
  const newC = structuredClone(oldC);
  let parentMap: Record<string, string> = {};
  const action = pick(rng, ACTIONS);
  if (action === "tighten_drop_exc" && newC.exceptions.layer_edges.length > 0) {
    newC.exceptions.layer_edges.pop();
  } else if (action === "tighten_lower_loc") {
    newC.hygiene.max_function_loc = Math.max(20, newC.hygiene.max_function_loc - 10);
  } else if (action === "tighten_lower_sim") {
    newC.dedup.min_type_similarity = Math.round(Math.max(0.5, newC.dedup.min_type_similarity - 0.1) * 100) / 100;
  } else if (action === "tighten_partition") {
    newC.layers = [
      { id: "L0", globs: ["src/core/**"], allow: [] },
      { id: "L1a", globs: ["src/svc/a/**"], allow: ["L0"] },
      { id: "L1b", globs: ["src/svc/b/**"], allow: ["L0", "L1a"] },
      { id: "L2", globs: ["src/app/**"], allow: ["L0", "L1a", "L1b"] },
    ];
    parentMap = { L1a: "L1", L1b: "L1" };
  } else if (action === "weaken_widen_allow") {
    newC.layers[0]!.allow.push("L2");
  } else if (action === "weaken_add_exclude") {
    newC.scan_excludes.push("src/core/hidden.py");
  } else if (action === "weaken_add_exc") {
    newC.exceptions.layer_edges.push({ from: "src/core/new.py", to: "src/app/leak.py" });
  } else if (action === "weaken_cycle_escalate") {
    newC.allowed_cycles[0]!.kind = "value";
  } else if (action === "weaken_drop_frozen") {
    newC.frozen = [];
  } else if (action === "weaken_raise_loc") {
    newC.hygiene.max_function_loc += 20;
  } else if (action === "weaken_disable_dedup") {
    newC.dedup.forbid_type_duplicates = false;
  } else if (action === "weaken_raise_sim") {
    newC.dedup.min_type_similarity = Math.round((newC.dedup.min_type_similarity + 0.1) * 100) / 100;
  } else if (action === "weaken_disable_taint") {
    newC.hooks.forbid_tainted_stamps = false;
  }
  return { newC, parentMap, action };
}

function toLeanPayload(c: DrtContract): DrtContract {
  const out = structuredClone(c);
  out.dedup.min_type_similarity_bp = Math.round(out.dedup.min_type_similarity * 10000);
  return out;
}

test("2-way DRT (1,000 randomized contract diffs): TypeScript === Lean 4 verified oracle", (t) => {
  if (!fs.existsSync(ORACLE_BIN)) {
    t.skip(`Lean 4 oracle binary not built at ${ORACLE_BIN}`);
    return;
  }
  const rng = makeRng(20261212);
  const cases: { oldC: Record<string, unknown>; newC: Record<string, unknown>; action: string }[] = [];
  const leanLines: string[] = [];

  for (let i = 0; i < 1000; i++) {
    const oldC = baseContract(rng);
    const { newC, parentMap, action } = mutateContract(oldC, rng);
    cases.push({ oldC, newC, action });
    leanLines.push(JSON.stringify({ old: toLeanPayload(oldC), new: toLeanPayload(newC), parent_map: parentMap }));
  }

  const leanCp = spawnSync(ORACLE_BIN, [], { input: `${leanLines.join("\n")}\n`, encoding: "utf-8", maxBuffer: 16 * 1024 * 1024 });
  assert.equal(leanCp.status, 0, `Lean oracle failed: ${leanCp.stderr}`);
  const leanResults = leanCp.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  assert.equal(leanResults.length, 1000);

  for (let i = 0; i < cases.length; i++) {
    const { oldC, newC, action } = cases[i]!;
    const leanRaw = leanResults[i]!;
    assert.ok(leanRaw === "true" || leanRaw === "false", `case ${i} Lean error: ${leanRaw}`);
    const leanOk = leanRaw === "true";
    const tsErrs = checkContractRatchet(JSON.stringify(oldC), JSON.stringify(newC));
    const tsOk = tsErrs.length === 0;
    assert.equal(tsOk, leanOk, `TS vs Lean mismatch on case #${i} (${action}): TS=${tsOk} Lean=${leanOk} errs=${JSON.stringify(tsErrs)}`);
  }

  // Explicit default-parity regression checks (omitted fields & real float min_type_similarity)
  const parityCases: { name: string; oldC: Record<string, unknown>; newC: Record<string, unknown>; expected: boolean }[] = [
    {
      name: "omitted forbid_tainted_stamps defaults to true",
      oldC: { layers: [{ id: "L0", globs: ["src/**"], allow: [] }] },
      newC: { layers: [{ id: "L0", globs: ["src/**"], allow: [] }], hooks: { forbid_tainted_stamps: false } },
      expected: false,
    },
    {
      name: "removing hygiene.max_function_loc is forbidden",
      oldC: { layers: [{ id: "L0", globs: ["src/**"], allow: [] }], hygiene: { max_function_loc: 200 } },
      newC: { layers: [{ id: "L0", globs: ["src/**"], allow: [] }], hygiene: {} },
      expected: false,
    },
    {
      name: "omitting scan_excludes expands to defaults and is forbidden",
      oldC: { layers: [{ id: "L0", globs: ["src/**"], allow: [] }], scan_excludes: ["**/node_modules/**"] },
      newC: { layers: [{ id: "L0", globs: ["src/**"], allow: [] }] },
      expected: false,
    },
    {
      name: "raising real float min_type_similarity is forbidden",
      oldC: { layers: [{ id: "L0", globs: ["src/**"], allow: [] }], dedup: { forbid_type_duplicates: true, min_type_similarity: 0.7 } },
      newC: { layers: [{ id: "L0", globs: ["src/**"], allow: [] }], dedup: { forbid_type_duplicates: true, min_type_similarity: 0.99 } },
      expected: false,
    },
    {
      name: "non-bool null forbid_tainted_stamps fails closed",
      oldC: { layers: [{ id: "L0", globs: ["src/**"], allow: [] }] },
      newC: { layers: [{ id: "L0", globs: ["src/**"], allow: [] }], hooks: { forbid_tainted_stamps: null } },
      expected: false,
    },
  ];
  const pInput = `${parityCases.map((c) => JSON.stringify({ old: c.oldC, new: c.newC })).join("\n")}\n`;
  const pCp = spawnSync(ORACLE_BIN, [], { input: pInput, encoding: "utf-8" });
  assert.equal(pCp.status, 0, `Lean parity oracle failed: ${pCp.stderr}`);
  const pRes = pCp.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  assert.equal(pRes.length, parityCases.length);
  parityCases.forEach((c, i) => {
    const leanOk = pRes[i] === "true";
    const tsOk = checkContractRatchet(JSON.stringify(c.oldC), JSON.stringify(c.newC)).length === 0;
    assert.equal(tsOk, c.expected, `TS wrong on ${c.name}`);
    assert.equal(leanOk, c.expected, `Lean wrong on ${c.name}`);
  });
});
