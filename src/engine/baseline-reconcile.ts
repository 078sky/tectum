/** Baseline reconciliation across `git mv` / extension renames and truncated SCCs (`#107`). */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { CheckAdvisory, GraphIR, TruncatedScc, Violation } from "../core/ir.ts";
import {
  advisoryFingerprint,
  DEFAULT_BASELINE_REL,
  parseBaselineJson,
  remapViolationDetailPaths,
  UNBASELINABLE_RULES,
  violationFingerprint,
} from "../core/ratchet.ts";
import { reconcileTruncatedSccs } from "./gate-checks.ts";

const EXT_SWAP_PAIRS: Readonly<Record<string, readonly string[]>> = {
  ".tsx": [".ts"], ".ts": [".tsx"], ".jsx": [".js"], ".js": [".jsx"],
  ".mts": [".cts", ".ts"], ".mjs": [".cjs", ".js"],
};

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function collectBaselineRenames(repoRoot: string, graphFiles: Readonly<Record<string, unknown>>): Map<string, string> {
  const renames = new Map<string, string>();
  const norm = (p: string): string => p.replaceAll("\\", "/").replace(/^\.\//, "");
  const tryGit = (args: readonly string[]): string | null => {
    try {
      return execFileSync("git", args, { cwd: repoRoot, encoding: "utf-8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      // allow-swallow non-git dir or missing HEAD returns no git renames
      return null;
    }
  };
  const diffOut = tryGit(["diff", "-M", "--name-status", "-z", "HEAD"]);
  if (diffOut) {
    const parts = diffOut.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const code = parts[i] ?? "";
      if (code.startsWith("R") && i + 2 < parts.length) {
        const oldP = norm(parts[i + 1]!), newP = norm(parts[i + 2]!);
        if (oldP && newP && !Object.hasOwn(graphFiles, oldP)) renames.set(newP, oldP);
        i += 2;
      } else if (code.startsWith("C") && i + 2 < parts.length) {
        i += 2;
      } else if (code) {
        i += 1;
      }
    }
  }
  const statusOut = tryGit(["status", "--porcelain", "-z", "-uall"]);
  if (statusOut) {
    const deleted: string[] = [];
    const untracked: string[] = [];
    const parts = statusOut.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const rec = parts[i] ?? "";
      if (rec.length < 4) continue;
      const xy = rec.slice(0, 2);
      const p1 = norm(rec.slice(3));
      if (xy.includes("R") && i + 1 < parts.length) {
        const oldP = norm(parts[++i]!);
        if (oldP && p1 && !Object.hasOwn(graphFiles, oldP) && !renames.has(p1)) renames.set(p1, oldP);
      } else if (xy === "??") {
        untracked.push(p1);
      } else if (xy.includes("D")) {
        deleted.push(p1);
      }
    }
    const delByStem = new Map<string, string[]>();
    for (const d of deleted) {
      const st = path.posix.basename(d, path.posix.extname(d));
      (delByStem.get(st) ?? delByStem.set(st, []).get(st)!).push(d);
    }
    const untByStem = new Map<string, string[]>();
    for (const u of untracked) {
      const st = path.posix.basename(u, path.posix.extname(u));
      (untByStem.get(st) ?? untByStem.set(st, []).get(st)!).push(u);
    }
    for (const [st, dels] of delByStem) {
      const unts = untByStem.get(st);
      if (dels.length === 1 && unts?.length === 1 && !renames.has(unts[0]!) && !Object.hasOwn(graphFiles, dels[0]!)) {
        renames.set(unts[0]!, dels[0]!);
      }
    }
  }
  for (const newP of Object.keys(graphFiles)) {
    if (renames.has(newP)) continue;
    const ext = path.posix.extname(newP);
    const alts = ownGet(EXT_SWAP_PAIRS, ext);
    if (!alts) continue;
    const stem = newP.slice(0, -ext.length);
    for (const altExt of alts) {
      const cand = `${stem}${altExt}`;
      if (!Object.hasOwn(graphFiles, cand) && !fs.existsSync(path.join(repoRoot, cand))) {
        renames.set(newP, cand);
        break;
      }
    }
  }
  return renames;
}

export function applyBaselineReconciliation(
  repoRoot: string,
  graph: GraphIR,
  violations: Violation[],
  truncatedSccs: readonly TruncatedScc[],
  addV: (rule: string, detail: string) => void,
  advisories: readonly CheckAdvisory[] = [],
): {
  readonly finalViolations: Violation[];
  readonly finalAdvisories: CheckAdvisory[];
  readonly baselinedCount: number;
  readonly applied: boolean;
} {
  const baselinePath = path.join(path.resolve(repoRoot), DEFAULT_BASELINE_REL);
  if (!fs.existsSync(baselinePath)) {
    return { finalViolations: violations, finalAdvisories: [...advisories], baselinedCount: 0, applied: false };
  }
  let rawBaseline = "";
  try {
    rawBaseline = fs.readFileSync(baselinePath, "utf-8");
  } catch (exc) {
    addV("baseline_schema", `${DEFAULT_BASELINE_REL}: failed to read (fail-closed): ${exc instanceof Error ? exc.message : String(exc)}`);
    return { finalViolations: violations, finalAdvisories: [...advisories], baselinedCount: 0, applied: false };
  }
  const parsed = parseBaselineJson(rawBaseline, DEFAULT_BASELINE_REL);
  if (parsed.error || !parsed.counts) {
    addV("baseline_schema", parsed.error ?? `${DEFAULT_BASELINE_REL}: invalid baseline (fail-closed)`);
    return { finalViolations: violations, finalAdvisories: [...advisories], baselinedCount: 0, applied: false };
  }
  const renameNewToOld = collectBaselineRenames(repoRoot, graph.files);
  const remaining: Record<string, number> = Object.assign(Object.create(null), parsed.counts);
  const consumeBaseline = (rule: string, detail: string): boolean => {
    const fp = violationFingerprint(rule, detail);
    if (Object.hasOwn(remaining, fp) && remaining[fp]! > 0) {
      remaining[fp] = remaining[fp]! - 1;
      return true;
    }
    if (renameNewToOld.size > 0) {
      const remapped = remapViolationDetailPaths(detail, renameNewToOld);
      if (remapped !== detail) {
        const oldFp = violationFingerprint(rule, remapped);
        if (Object.hasOwn(remaining, oldFp) && remaining[oldFp]! > 0) {
          remaining[oldFp] = remaining[oldFp]! - 1;
          return true;
        }
      }
    }
    return false;
  };
  let baselinedCount = 0;
  const active: Violation[] = [];
  for (const v of violations) {
    if (!UNBASELINABLE_RULES.has(v.rule) && consumeBaseline(v.rule, v.detail)) baselinedCount += 1;
    else active.push(v);
  }
  baselinedCount += reconcileTruncatedSccs(
    graph,
    truncatedSccs,
    parsed.sccs,
    (rule, detail) => {
      if (consumeBaseline(rule, detail)) baselinedCount += 1;
      else active.push({ rule, detail });
    },
    renameNewToOld,
  );
  const baselinedAdvs = new Set(parsed.advisories ?? []);
  const finalAdvisories = baselinedAdvs.size === 0
    ? [...advisories]
    : advisories.filter((a) => {
        if (baselinedAdvs.has(advisoryFingerprint(a.kind, a.detail))) return false;
        if (renameNewToOld.size > 0) {
          const remapped = remapViolationDetailPaths(a.detail, renameNewToOld);
          if (remapped !== a.detail && baselinedAdvs.has(advisoryFingerprint(a.kind, remapped))) return false;
        }
        return true;
      });
  return { finalViolations: active, finalAdvisories, baselinedCount, applied: true };
}
