/** Side-effect tagging for C++20, Objective-C++, and POSIX I/O call expressions. */

import type { EffectTag } from "../../../core/ir.ts";
import { type CppToken, decodeCppStringLiteral } from "./lexer.ts";

const FS_READ_FUNCS = new Set([
  "ifstream", "fread", "pread", "preadv", "directory_iterator", "recursive_directory_iterator",
  "dataWithContentsOfFile", "stringWithContentsOfFile", "contentsAtPath",
]);
const FS_QUAL_READ_FUNCS = new Set(["read", "readv"]);
const FS_WRITE_FUNCS = new Set([
  "ofstream", "fwrite", "pwrite", "pwritev", "fsync", "fdatasync", "unlink",
  "create_directory", "create_directories", "remove_all", "copy_file", "writeToFile", "createFileAtPath",
]);
const FS_QUAL_WRITE_FUNCS = new Set(["remove", "rename", "resize_file", "write", "writev"]);
const POSIX_OPEN_WRITE_FLAGS = new Set(["O_WRONLY", "O_RDWR", "O_CREAT", "O_TRUNC", "O_APPEND"]);
const POSIX_OPEN_READ_FLAGS = new Set(["O_RDONLY"]);
const EXEC_FUNCS = new Set(["system", "popen", "execv", "execve", "execvp", "execl", "execlp", "posix_spawn", "fork"]);
const HTTP_FUNCS = new Set(["curl_easy_perform", "curl_multi_perform", "dataTaskWithURL", "dataTaskWithRequest", "downloadTaskWithURL"]);
const ENV_FUNCS = new Set(["getenv", "setenv", "unsetenv", "putenv"]);
const TIMER_FUNCS = new Set(["sleep_for", "sleep_until", "usleep", "nanosleep", "dispatch_after", "scheduledTimerWithTimeInterval"]);
const SQL_FUNCS = new Set(["sqlite3_exec", "sqlite3_prepare_v2", "sqlite3_prepare_v3"]);

function detectMmapEffect(argStart: number, argEnd: number, tokens: readonly CppToken[]): EffectTag | null {
  let hasShared = false;
  let hasWrite = false;
  let commaCount = 0;
  let pD = 0;
  const fdToks: string[] = [];
  for (let i = argStart; i <= argEnd; i++) {
    const tx = tokens[i]!.text;
    if (tx === "MAP_ANON" || tx === "MAP_ANONYMOUS") return null;
    if (tx === "MAP_SHARED") hasShared = true;
    else if (tx === "PROT_WRITE") hasWrite = true;
    if (tx === "(") pD += 1;
    else if (tx === ")") pD = Math.max(0, pD - 1);
    else if (tx === "," && pD === 0) { commaCount += 1; continue; }
    if (commaCount === 4) fdToks.push(tx);
  }
  if (fdToks.join("") === "-1") return null;
  return hasShared && hasWrite ? "fs_write" : "fs_read";
}

export function detectCppCallEffect(
  leaf: string,
  callee: string,
  argStart: number,
  argEnd: number,
  tokens: readonly CppToken[],
  isGlobalScope = false,
): EffectTag | null {
  if (leaf === "fopen") {
    for (let i = argStart; i <= argEnd; i++) {
      if (tokens[i]!.kind === "string") {
        const mode = decodeCppStringLiteral(tokens[i]!.text);
        if (/[wa+]/.test(mode)) return "fs_write";
        if (mode.includes("r")) return "fs_read";
      }
    }
    return "fs_read";
  }
  if (leaf === "open") {
    let sawRead = false;
    let topCommas = 0;
    let pD = 0;
    for (let i = argStart; i <= argEnd; i++) {
      const tx = tokens[i]!.text;
      if (POSIX_OPEN_WRITE_FLAGS.has(tx)) return "fs_write";
      if (POSIX_OPEN_READ_FLAGS.has(tx)) sawRead = true;
      if (tx === "(") pD += 1;
      else if (tx === ")") pD = Math.max(0, pD - 1);
      else if (tx === "," && pD === 0) topCommas += 1;
    }
    if (sawRead) return "fs_read";
    if (isGlobalScope) return topCommas >= 2 ? "fs_write" : "fs_read";
  }
  if (leaf === "mmap") return detectMmapEffect(argStart, argEnd, tokens);
  if (SQL_FUNCS.has(leaf)) {
    for (let i = argStart; i <= argEnd; i++) {
      if (tokens[i]!.kind === "string") {
        const sql = decodeCppStringLiteral(tokens[i]!.text);
        if (/^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(sql)) return "db_write";
        if (/^\s*(?:SELECT|WITH|EXPLAIN|PRAGMA)\b/i.test(sql)) return "db_read";
      }
    }
    return "db_read";
  }
  if (FS_WRITE_FUNCS.has(leaf)) return "fs_write";
  if (FS_QUAL_WRITE_FUNCS.has(leaf) && (isGlobalScope || callee.startsWith("filesystem::") || callee.startsWith("std::filesystem::") || callee.startsWith("fs::"))) return "fs_write";
  if (FS_READ_FUNCS.has(leaf)) return "fs_read";
  if (FS_QUAL_READ_FUNCS.has(leaf) && isGlobalScope) return "fs_read";
  if (EXEC_FUNCS.has(leaf)) return "exec";
  if (HTTP_FUNCS.has(leaf)) return "http";
  if (ENV_FUNCS.has(leaf)) return "env";
  if (TIMER_FUNCS.has(leaf)) return "timer";
  if (callee.includes("NSURLSession") || callee.includes("httplib::")) return "http";
  if (callee.includes("NSFileManager")) return /create|remove|write|move|copy/i.test(leaf) ? "fs_write" : "fs_read";
  return null;
}
