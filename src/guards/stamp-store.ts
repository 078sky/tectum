/** Atomic tree-SHA verification stamp storage, file locking, and validation for `git-guard`. */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isPlainObject, type HooksConfig } from "../core/contract.ts";
import { cmpStr } from "../core/graph.ts";
import type { JsonObject } from "../core/ir.ts";

const MAX_STAMP_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 60 * 1000;
const MAX_STORED_STAMPS = 50;
const LOCK_STALE_MS = 10 * 1000;
const LOCK_WAIT_MS = 2500;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** Resolve and validate the verification stamp file path inside the repository's common git directory. */
export function resolveStampPath(gitCommonDir: string, cfg: Pick<HooksConfig, "stampFilename">): string {
  const dir = gitCommonDir.trim();
  if (!dir || !path.isAbsolute(dir)) {
    throw new Error(`invalid gitCommonDir '${gitCommonDir}' (must be a non-empty absolute path)`);
  }
  const raw = String(cfg.stampFilename || "tectum_check_stamps.json").trim();
  if (!raw || raw.startsWith(".") || raw.includes("..") || raw.includes("/") || raw.includes("\\") || !/^[A-Za-z0-9._-]+\.json$/.test(raw) || path.isAbsolute(raw)) {
    throw new Error(`invalid stamp_filename '${raw}' (must be a safe basename ending in .json)`);
  }
  return path.join(dir, raw);
}

function readStamps(p: string): Record<string, JsonObject> {
  const out = Object.create(null) as Record<string, JsonObject>;
  if (!fs.existsSync(p)) return out;
  try {
    const data: unknown = JSON.parse(fs.readFileSync(p, "utf-8"));
    if (!isPlainObject(data)) return out;
    for (const [k, v] of Object.entries(data)) if (isPlainObject(v)) out[k] = v;
    return out;
  } catch {
    // allow-swallow corrupted stamp file treated as missing (fail-closed)
    return out;
  }
}

function makeEisdirError(lockPath: string): NodeJS.ErrnoException {
  const err = new Error(`EISDIR: lock path '${lockPath}' is a directory`) as NodeJS.ErrnoException;
  err.code = "EISDIR";
  return err;
}

function tryReclaimStaleLock(lockPath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  if (st.isDirectory()) throw makeEisdirError(lockPath);
  if (Date.now() - st.mtimeMs <= LOCK_STALE_MS) return;

  const reclaimPath = `${lockPath}.reclaim`;
  let rfd: number;
  try {
    rfd = fs.openSync(reclaimPath, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      try {
        const rst = fs.lstatSync(reclaimPath);
        if (Date.now() - rst.mtimeMs > LOCK_STALE_MS) fs.unlinkSync(reclaimPath);
      } catch {
        // allow-swallow concurrent reclaim cleanup ignored
      }
    }
    return;
  }
  try {
    try {
      fs.closeSync(rfd);
    } catch {
      // allow-swallow reclaim fd close best-effort
    }
    const st2 = fs.lstatSync(lockPath);
    if (st2.isDirectory()) throw makeEisdirError(lockPath);
    if (st2.ino === st.ino && st2.mtimeMs === st.mtimeMs && Date.now() - st2.mtimeMs > LOCK_STALE_MS) {
      fs.unlinkSync(lockPath);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EISDIR") throw err;
    // allow-swallow concurrent unlock or ENOENT during stale reclaim ignored safely
  } finally {
    try {
      fs.unlinkSync(reclaimPath);
    } catch {
      // allow-swallow reclaim lock cleanup best-effort
    }
  }
}

function releaseOwnedLock(lockPath: string, ownIno: number | null, token: string): void {
  try {
    const st = fs.lstatSync(lockPath);
    if (ownIno !== null && st.ino !== ownIno) return;
    if (fs.readFileSync(lockPath, "utf-8") !== token) return;
    fs.unlinkSync(lockPath);
  } catch {
    // allow-swallow lock already removed or replaced
  }
}

function withFileLock<T>(lockPath: string, fn: () => T): T {
  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(8).toString("hex")}\n`;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + LOCK_WAIT_MS;
  let delayMs = 15;
  let acquired = false;
  let ownIno: number | null = null;

  while (true) {
    let fd: number | null = null;
    try {
      fd = fs.openSync(lockPath, "wx");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      tryReclaimStaleLock(lockPath);
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      Atomics.wait(sleepBuf, 0, 0, Math.min(delayMs, remaining));
      delayMs = Math.min(50, Math.ceil(delayMs * 1.3));
      continue;
    }

    try {
      fs.writeSync(fd, token, undefined, "utf-8");
      fs.fsyncSync(fd);
      ownIno = fs.fstatSync(fd).ino;
    } catch (writeErr) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // allow-swallow failed lock creation cleanup best-effort
      }
      throw writeErr;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // allow-swallow fd close best-effort
      }
    }
    acquired = true;
    break;
  }

  if (!acquired) throw new Error(`could not acquire lock '${lockPath}'`);
  try {
    return fn();
  } finally {
    releaseOwnedLock(lockPath, ownIno, token);
  }
}

/** Validate a stored verification stamp for `treeSha` (timestamp, expiry, mode, and taint rules). */
export function checkStampRecord(
  stampPath: string,
  cfg: Pick<HooksConfig, "forbidTaintedStamps">,
  treeSha: string,
  opts: { readonly requiredMode?: string; readonly allowTainted?: boolean } = {},
): { readonly ok: boolean; readonly reason: string } {
  const stamps = readStamps(stampPath);
  const rec = Object.hasOwn(stamps, treeSha) ? stamps[treeSha] : undefined;
  if (!isPlainObject(rec) || typeof rec.timestamp_utc !== "string") return { ok: false, reason: "missing verified check stamp" };
  if (!ISO_UTC_RE.test(rec.timestamp_utc)) return { ok: false, reason: "malformed stamp timestamp" };
  const tsMs = Date.parse(rec.timestamp_utc);
  if (Number.isNaN(tsMs) || new Date(tsMs).toISOString().replace(/\.\d{3}Z$/, "Z") !== rec.timestamp_utc) {
    return { ok: false, reason: "malformed stamp timestamp" };
  }
  const now = Date.now();
  if (tsMs - now > MAX_FUTURE_SKEW_MS) return { ok: false, reason: "check stamp timestamp is in the future (fail-closed)" };
  if (now - tsMs > MAX_STAMP_AGE_MS) return { ok: false, reason: "check stamp expired (>30d)" };
  const reqMode = opts.requiredMode ?? "base";
  const mode = String(rec.mode ?? "");
  const modeOk = reqMode === "base" ? mode === "base" || mode === "full" : mode === reqMode;
  if (!modeOk) return { ok: false, reason: `stamp mode '${mode}' does not satisfy required mode '${reqMode}'` };
  const rawTaints = rec.taints ?? [];
  if (!Array.isArray(rawTaints) || rawTaints.some((t) => typeof t !== "string")) return { ok: false, reason: "malformed 'taints' field in stamp (fail-closed)" };
  const cleanTaints = [...new Set((rawTaints as string[]).map((t) => t.trim()).filter(Boolean))].sort(cmpStr);
  const forbidTainted = opts.allowTainted !== undefined ? !opts.allowTainted : cfg.forbidTaintedStamps;
  if (cleanTaints.length > 0 && forbidTainted) return { ok: false, reason: `stamp is tainted (taints=${JSON.stringify(cleanTaints)})` };
  return { ok: true, reason: "ok" };
}

/** Atomically write and prune a verification stamp record under an exclusive lock file. */
export function persistStampRecord(
  stampPath: string,
  treeSha: string,
  headSha: string,
  mode: string,
  cleanTaints: readonly string[],
): void {
  if (!stampPath.trim() || !path.isAbsolute(stampPath)) {
    throw new Error(`invalid stampPath '${stampPath}' (must be a non-empty absolute path)`);
  }
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  withFileLock(`${stampPath}.lock`, () => {
    const stamps = readStamps(stampPath);
    stamps[treeSha] = {
      mode, head: headSha, host_os: os.platform(), taints: cleanTaints,
      timestamp_utc: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    };
    const entries = Object.entries(stamps).sort((a, b) => {
      if (a[0] === treeSha) return -1;
      if (b[0] === treeSha) return 1;
      const ta = typeof a[1].timestamp_utc === "string" ? a[1].timestamp_utc : "";
      const tb = typeof b[1].timestamp_utc === "string" ? b[1].timestamp_utc : "";
      return cmpStr(tb, ta) || cmpStr(a[0], b[0]);
    });
    const pruned: Record<string, JsonObject> = Object.fromEntries(entries.slice(0, MAX_STORED_STAMPS));
    const tmpFile = path.join(path.dirname(stampPath), `.${path.basename(stampPath)}.${process.pid}.${Date.now()}.tmp`);
    try {
      const fd = fs.openSync(tmpFile, "w");
      try {
        fs.writeSync(fd, `${JSON.stringify(pruned, null, 2)}\n`, undefined, "utf-8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmpFile, stampPath);
    } catch (err) {
      try { fs.rmSync(tmpFile, { force: true }); } catch { /* allow-swallow cleanup best-effort */ }
      throw err;
    }
  });
}
