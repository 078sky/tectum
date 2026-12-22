import Ratchet

/-!
Anneal-style Axiom Audit:
Prints every axiom used by all 5 soundness theorems so automated tests can
verify ZERO `sorryAx`, ZERO `Lean.ofReduceBool`, ZERO `Lean.trustCompiler`,
and ZERO custom axioms.
-/

#print axioms TectumRatchet.ratchet_edge_sound
#print axioms TectumRatchet.ratchet_cycle_sound
#print axioms TectumRatchet.ratchet_loc_sound
#print axioms TectumRatchet.ratchet_typedup_sound
#print axioms TectumRatchet.ratchet_stamp_sound
