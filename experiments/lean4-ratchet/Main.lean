import Lean.Data.Json
import Ratchet

open Lean
open TectumRatchet

private def defaultScanExcludes : List String :=
  [ "**/.build/**", "**/DerivedData/**", "**/.venv/**", "**/__pycache__/**"
  , "**/node_modules/**", "**/dist/**", "**/.claude/**" ]

private def unboundedLoc : Nat := 1000000000

private def getStrList (j : Json) (k : String) : List String :=
  match j.getObjVal? k with
  | .ok (.arr xs) => xs.toList.filterMap fun x => x.getStr?.toOption
  | _ => []

private def parseScanExcludes (j : Json) : List String :=
  match j.getObjVal? "scan_excludes" with
  | .ok (.arr xs) => xs.toList.filterMap fun x => x.getStr?.toOption
  | .error _ => defaultScanExcludes
  | _ => []

private def parseLayers (j : Json) : List Layer :=
  match j.getObjVal? "layers" with
  | .ok (.arr xs) =>
    xs.toList.filterMap fun item =>
      match item.getObjValAs? String "id" with
      | .ok lid => some { id := lid, allow := getStrList item "allow" }
      | .error _ => none
  | _ => []

private def parseEdgeExceptions (j : Json) : List (String × String) :=
  match j.getObjVal? "exceptions" with
  | .ok exc =>
    match exc.getObjVal? "layer_edges" with
    | .ok (.arr xs) =>
      xs.toList.filterMap fun item =>
        match item.getObjValAs? String "from", item.getObjValAs? String "to" with
        | .ok f, .ok t => some (f, t)
        | _, _ => none
    | _ => []
  | _ => []

private def parseAllowedCycles (j : Json) : List AllowedCycle :=
  match j.getObjVal? "allowed_cycles" with
  | .ok (.arr xs) =>
    xs.toList.filterMap fun item =>
      let fs := (getStrList item "files").mergeSort (· ≤ ·)
      if fs.length < 2 then none
      else
        let isVal := match item.getObjValAs? String "kind" with
          | .ok "type" => false
          | _ => true
        some { files := fs, isValue := isVal }
  | _ => []

private def jsonNumToBp (n : JsonNumber) : Nat :=
  if n.mantissa < 0 then 0
  else
    let m : Nat := n.mantissa.toNat
    if n.exponent ≤ 4 then
      m * (10 ^ (4 - n.exponent))
    else
      let denom := 10 ^ (n.exponent - 4)
      (m + denom / 2) / denom

private def parseSimilarityBp (dd : Json) : Nat :=
  match dd.getObjValAs? Nat "min_type_similarity_bp" with
  | .ok bp => bp
  | .error _ =>
    match dd.getObjVal? "min_type_similarity" with
    | .ok (.num n) => jsonNumToBp n
    | _ => 7000

private def parseContract (j : Json) : Contract :=
  let maxLoc := match j.getObjVal? "hygiene" with
    | .ok hh =>
      match hh.getObjVal? "max_function_loc" with
      | .ok (.num n) => if n.mantissa > 0 && n.exponent == 0 then n.mantissa.toNat else 0
      | .error _ => unboundedLoc
      | _ => 0
    | _ => unboundedLoc
  let (forbDup, simBp) := match j.getObjVal? "dedup" with
    | .ok dd =>
      let f := (dd.getObjValAs? Bool "forbid_type_duplicates").toOption.getD false
      (f, parseSimilarityBp dd)
    | _ => (false, 7000)
  let forbTaint := match j.getObjVal? "hooks" with
    | .ok (.obj _) =>
      match j.getObjVal? "hooks" >>= (·.getObjVal? "forbid_tainted_stamps") with
      | .ok (.bool b) => b
      | .error _ => true
      | _ => false
    | .error _ => true
    | .ok _ => false
  {
    layers := parseLayers j
    scanExcludes := parseScanExcludes j
    edgeExceptions := parseEdgeExceptions j
    allowedCycles := parseAllowedCycles j
    frozen := getStrList j "frozen"
    maxFunctionLoc := maxLoc
    forbidTypeDuplicates := forbDup
    minTypeSimilarityBp := simBp
    forbidTaintedStamps := forbTaint
  }

private def parseParentMap (j : Json) : String → String :=
  match j.getObjVal? "parent_map" with
  | .ok (.obj kvs) =>
    let pairs : List (String × String) :=
      kvs.toList.filterMap fun (k, v) => v.getStr?.toOption.map fun s => (k, s)
    fun lid => match pairs.find? (fun p => p.1 == lid) with
      | some (_, p) => p
      | none => lid
  | _ => id

def main : IO Unit := do
  let stdin ← IO.getStdin
  let raw ← stdin.readToEnd
  for line in raw.splitOn "\n" do
    let s := line.replace "\r" ""
    if s.isEmpty then continue
    match Json.parse s with
    | .error err => IO.println s!"error: {err}"
    | .ok obj =>
      match obj.getObjVal? "old", obj.getObjVal? "new" with
      | .ok oldJ, .ok newJ =>
        let ok := ratchetOkWith (parseContract oldJ) (parseContract newJ) (parseParentMap obj)
        IO.println (if ok then "true" else "false")
      | _, _ => IO.println "error: missing old/new"
