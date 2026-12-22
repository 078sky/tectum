# Experimental Lean 4 Ratchet Pilot (`L0_Core`)

Isolated formal-verification pilot proving soundness of the anti-weakening contract ratchet (`src/core/ratchet.ts`).

## Contents
- `Ratchet.lean` — formal contract admissibility semantics + 5 machine-checked soundness theorems (0 `sorry`).
- `Audit.lean` — `#print axioms` audit (verifies only standard Lean kernel axioms).
- `Main.lean` — native CLI oracle compiled via `lake build`.

## Running 1,000-Diff DRT Against TypeScript
```bash
# 1. Build the Lean 4 oracle (requires Lean 4 / lake installed)
cd experiments/lean4-ratchet && lake build

# 2. Run the 1,000-case Differential Randomized Test against src/core/ratchet.ts
cd ../.. && npm test
```
(`tests/ratchet-drt.test.ts` automatically runs all 1,000 randomized contract diffs when `.lake/build/bin/ratchet_oracle` is built, and skips cleanly otherwise.)
