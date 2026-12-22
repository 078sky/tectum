/-!
# Formal Specification & Soundness Proofs for `tectum` Contract Ratchet (`L0_Core`)

This Lean 4 specification is the mathematical Single Source of Truth for contract
anti-weakening in `src/core/ratchet.ts`:
  1. It defines the admissibility semantics of a contract (`edgeAdmissible`,
     `cycleAdmissible`, `funcLocAdmissible`, `typeDupAdmissible`, `stampAdmissible`).
  2. It defines the executable decision function `ratchetOk`.
  3. It machine-proves that whenever `ratchetOk old new = true`, NO previously
     forbidden edge, cycle, function size, type duplicate, or tainted stamp can
     become admissible under `new` (even across valid layer partitions!).
-/

namespace TectumRatchet

structure Layer where
  id    : String
  allow : List String
  deriving Repr, BEq, DecidableEq

structure AllowedCycle where
  files   : List String
  isValue : Bool
  deriving Repr, BEq, DecidableEq

structure Contract where
  layers               : List Layer
  scanExcludes         : List String
  edgeExceptions       : List (String × String)
  allowedCycles        : List AllowedCycle
  frozen               : List String
  maxFunctionLoc       : Nat
  forbidTypeDuplicates : Bool
  minTypeSimilarityBp  : Nat
  forbidTaintedStamps  : Bool
  deriving Repr, BEq

/-- Flattened list of permitted cross-layer `(fromLayer, toLayer)` pairs. -/
def allowedLayerPairs (c : Contract) : List (String × String) :=
  c.layers.flatMap fun l => l.allow.map fun dst => (l.id, dst)

/-- Every `(fl, tl)` allowed under `new` maps through `parentOf` to same-layer or an allowed pair in `old`. -/
def layerAllowsRefined (old new : Contract) (parentOf : String → String) : Bool :=
  let oldPairs := allowedLayerPairs old
  (allowedLayerPairs new).all fun (fl, tl) =>
    (parentOf fl == parentOf tl) || oldPairs.contains (parentOf fl, parentOf tl)

/-- Executable anti-weakening ratchet (parameterized by optional layer partition mapping `parentOf`). -/
def ratchetOkWith (old new : Contract) (parentOf : String → String) : Bool :=
  layerAllowsRefined old new parentOf &&
  new.scanExcludes.all (fun x => old.scanExcludes.contains x) &&
  new.edgeExceptions.all (fun e => old.edgeExceptions.contains e) &&
  new.allowedCycles.all (fun nc =>
    old.allowedCycles.any fun oc => oc.files == nc.files && (!nc.isValue || oc.isValue)) &&
  old.frozen.all (fun f => new.frozen.contains f) &&
  decide (0 < new.maxFunctionLoc && new.maxFunctionLoc ≤ old.maxFunctionLoc) &&
  (!old.forbidTypeDuplicates || new.forbidTypeDuplicates) &&
  decide (new.minTypeSimilarityBp ≤ old.minTypeSimilarityBp) &&
  (!old.forbidTaintedStamps || new.forbidTaintedStamps)

/-- Default ratchet without layer partitioning (`parentOf = id`). -/
def ratchetOk (old new : Contract) : Bool :=
  ratchetOkWith old new id

/-! ## Mathematical Admissibility Semantics (Ground Truth) -/

def edgeAdmissible (c : Contract) (src dst fl tl : String) : Prop :=
  src ∈ c.scanExcludes ∨
  dst ∈ c.scanExcludes ∨
  fl = tl ∨
  (fl, tl) ∈ allowedLayerPairs c ∨
  (src, dst) ∈ c.edgeExceptions

def cycleAdmissible (c : Contract) (files : List String) (isValue : Bool) : Prop :=
  ∃ ac ∈ c.allowedCycles, ac.files = files ∧ (isValue = true → ac.isValue = true)

def funcLocAdmissible (c : Contract) (loc : Nat) : Prop :=
  loc ≤ c.maxFunctionLoc

def typeDupAdmissible (c : Contract) (simBp : Nat) : Prop :=
  c.forbidTypeDuplicates = false ∨ simBp < c.minTypeSimilarityBp

def stampAdmissible (c : Contract) (isTainted : Bool) : Prop :=
  isTainted = false ∨ c.forbidTaintedStamps = false

/-! ## Helper Lemmas -/

private theorem mem_of_all_contains {α : Type} [BEq α] [LawfulBEq α]
    {xs ys : List α} {a : α}
    (hAll : xs.all (fun x => ys.contains x) = true) (hMem : a ∈ xs) : a ∈ ys := by
  have h := List.all_eq_true.mp hAll a hMem
  simpa using h

/-! ## Machine-Checked Soundness Theorems (0 `sorry`) -/

/--
**Theorem 1 (Edge & Layer-Partition Soundness):**
If `ratchetOkWith old new parentOf = true`, then ANY cross-layer edge admissible under `new`
(whether via `scan_excludes`, `layers[].allow`, same-layer, or `exceptions.layer_edges`)
was ALREADY admissible under `old` (under `parentOf`).
-/
theorem ratchet_edge_sound
    (old new : Contract) (parentOf : String → String)
    (src dst fl tl : String)
    (hOk : ratchetOkWith old new parentOf = true)
    (hNew : edgeAdmissible new src dst fl tl) :
    edgeAdmissible old src dst (parentOf fl) (parentOf tl) := by
  unfold ratchetOkWith at hOk
  simp only [Bool.and_eq_true] at hOk
  rcases hOk with ⟨⟨⟨⟨⟨⟨⟨⟨hLay, hExcl⟩, hExc⟩, _⟩, _⟩, _⟩, _⟩, _⟩, _⟩
  rcases hNew with hSrc | hDst | hSame | hAllow | hEx
  · exact Or.inl (mem_of_all_contains hExcl hSrc)
  · exact Or.inr (Or.inl (mem_of_all_contains hExcl hDst))
  · exact Or.inr (Or.inr (Or.inl (congrArg parentOf hSame)))
  · unfold layerAllowsRefined at hLay
    have h := List.all_eq_true.mp hLay (fl, tl) hAllow
    simp only [Bool.or_eq_true, beq_iff_eq] at h
    rcases h with hEq | hIn
    · exact Or.inr (Or.inr (Or.inl hEq))
    · exact Or.inr (Or.inr (Or.inr (Or.inl (by simpa using hIn))))
  · exact Or.inr (Or.inr (Or.inr (Or.inr (mem_of_all_contains hExc hEx))))

/--
**Theorem 2 (Cycle Non-Escalation Soundness):**
If `ratchetOkWith old new parentOf = true`, no new cycle or `type -> value` escalation is admissible.
-/
theorem ratchet_cycle_sound
    (old new : Contract) (parentOf : String → String)
    (files : List String) (isValue : Bool)
    (hOk : ratchetOkWith old new parentOf = true)
    (hNew : cycleAdmissible new files isValue) :
    cycleAdmissible old files isValue := by
  unfold ratchetOkWith at hOk
  simp only [Bool.and_eq_true] at hOk
  rcases hOk with ⟨⟨⟨⟨⟨⟨⟨⟨_, _⟩, _⟩, hCyc⟩, _⟩, _⟩, _⟩, _⟩, _⟩
  rcases hNew with ⟨nc, hNcMem, hFiles, hVal⟩
  have hAny := List.all_eq_true.mp hCyc nc hNcMem
  rcases List.any_eq_true.mp hAny with ⟨oc, hOcMem, hMatch⟩
  simp only [Bool.and_eq_true, beq_iff_eq, Bool.or_eq_true, Bool.not_eq_true'] at hMatch
  refine ⟨oc, hOcMem, ?_, ?_⟩
  · exact hMatch.1.trans hFiles
  · intro hIsVal
    have hNcVal : nc.isValue = true := hVal hIsVal
    rcases hMatch.2 with hFalse | hOcTrue
    · rw [hNcVal] at hFalse; cases hFalse
    · exact hOcTrue

/--
**Theorem 3 (Function LOC Cap Soundness):**
If `ratchetOkWith old new parentOf = true`, `max_function_loc` can never grow.
-/
theorem ratchet_loc_sound
    (old new : Contract) (parentOf : String → String) (loc : Nat)
    (hOk : ratchetOkWith old new parentOf = true)
    (hNew : funcLocAdmissible new loc) :
    funcLocAdmissible old loc := by
  unfold ratchetOkWith at hOk
  simp only [Bool.and_eq_true, decide_eq_true_eq] at hOk
  rcases hOk with ⟨⟨⟨⟨⟨⟨⟨⟨_, _⟩, _⟩, _⟩, _⟩, ⟨_, hLe⟩⟩, _⟩, _⟩, _⟩
  exact Nat.le_trans hNew hLe

/--
**Theorem 4 (Structural Type-Duplicate Threshold Soundness):**
If `ratchetOkWith old new parentOf = true`, disabling `forbid_type_duplicates` or raising
`min_type_similarity` is impossible.
-/
theorem ratchet_typedup_sound
    (old new : Contract) (parentOf : String → String) (simBp : Nat)
    (hOk : ratchetOkWith old new parentOf = true)
    (hNew : typeDupAdmissible new simBp) :
    typeDupAdmissible old simBp := by
  unfold ratchetOkWith at hOk
  simp only [Bool.and_eq_true, Bool.or_eq_true, Bool.not_eq_true', decide_eq_true_eq] at hOk
  rcases hOk with ⟨⟨⟨⟨⟨⟨⟨⟨_, _⟩, _⟩, _⟩, _⟩, _⟩, hForb⟩, hSim⟩, _⟩
  rcases hNew with hNewOff | hLt
  · rcases hForb with hOldOff | hNewOn
    · exact Or.inl hOldOff
    · rw [hNewOff] at hNewOn; cases hNewOn
  · exact Or.inr (Nat.lt_of_lt_of_le hLt hSim)

/--
**Theorem 5 (Untainted Stamp Soundness):**
If `ratchetOkWith old new parentOf = true`, a tainted stamp can never become admissible.
-/
theorem ratchet_stamp_sound
    (old new : Contract) (parentOf : String → String) (isTainted : Bool)
    (hOk : ratchetOkWith old new parentOf = true)
    (hNew : stampAdmissible new isTainted) :
    stampAdmissible old isTainted := by
  unfold ratchetOkWith at hOk
  simp only [Bool.and_eq_true, Bool.or_eq_true, Bool.not_eq_true'] at hOk
  rcases hOk with ⟨_, hStamp⟩
  rcases hNew with hClean | hNewOff
  · exact Or.inl hClean
  · rcases hStamp with hOldOff | hNewOn
    · exact Or.inr hOldOff
    · rw [hNewOff] at hNewOn; cases hNewOn

end TectumRatchet
