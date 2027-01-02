/** Non-blocking architectural advisories: competing entrypoints, scattered external imports, diverging regex constants, and untestable layers. */

import { DEFAULT_SCAN_ROOTS, isPlainObject } from "../../core/contract.ts";
import { isTestFilePath, matchGlob } from "../../core/glob.ts";
import { cmpStr } from "../../core/graph.ts";
import type { CheckAdvisory, GraphIR, JsonObject } from "../../core/ir.ts";
import { matchImportTargetFiles } from "../broken-calls.ts";
import { getEntryDoorGlobs, isBarrelFile } from "../gateway-checks.ts";

const PY_STDLIB_IGNORE = new Set([
  "__future__", "abc", "annotationlib", "antigravity", "argparse", "array", "ast", "asyncio",
  "atexit", "base64", "bdb", "binascii", "bisect", "builtins", "bz2", "cProfile", "calendar",
  "cmath", "cmd", "code", "codecs", "codeop", "collections", "colorsys", "compileall",
  "compression", "concurrent", "configparser", "contextlib", "contextvars", "copy", "copyreg",
  "csv", "ctypes", "curses", "dataclasses", "datetime", "dbm", "decimal", "difflib", "dis",
  "doctest", "email", "encodings", "ensurepip", "enum", "errno", "faulthandler", "fcntl",
  "filecmp", "fileinput", "fnmatch", "fractions", "ftplib", "functools", "gc", "genericpath",
  "getopt", "getpass", "gettext", "glob", "graphlib", "grp", "gzip", "hashlib", "heapq", "hmac",
  "html", "http", "idlelib", "imaplib", "importlib", "inspect", "io", "ipaddress", "itertools",
  "json", "keyword", "linecache", "locale", "logging", "lzma", "mailbox", "marshal", "math",
  "mimetypes", "mmap", "modulefinder", "msvcrt", "multiprocessing", "netrc", "nt", "ntpath",
  "nturl2path", "numbers", "opcode", "operator", "optparse", "os", "pathlib", "pdb", "pickle",
  "pickletools", "pkgutil", "platform", "plistlib", "poplib", "posix", "posixpath", "pprint",
  "profile", "profiling", "pstats", "pty", "pwd", "py_compile", "pyclbr", "pydoc", "pydoc_data",
  "pyexpat", "queue", "quopri", "random", "re", "readline", "reprlib", "resource", "rlcompleter",
  "runpy", "sched", "secrets", "select", "selectors", "shelve", "shlex", "shutil", "signal",
  "site", "smtplib", "socket", "socketserver", "sqlite3", "ssl", "stat", "statistics", "string",
  "stringprep", "struct", "subprocess", "symtable", "sys", "sysconfig", "syslog", "tabnanny",
  "tarfile", "tempfile", "termios", "textwrap", "this", "threading", "time", "timeit", "tkinter",
  "token", "tokenize", "tomllib", "trace", "traceback", "tracemalloc", "tty", "turtle",
  "turtledemo", "types", "typing", "typing_extensions", "unicodedata", "unittest", "urllib",
  "uuid", "venv", "warnings", "wave", "weakref", "webbrowser", "winreg", "winsound", "wsgiref",
  "xml", "xmlrpc", "zipapp", "zipfile", "zipimport", "zlib", "zoneinfo",
]);

const NODE_TS_STDLIB_IGNORE = new Set([
  "assert", "async_hooks", "buffer", "child_process", "cluster", "console", "constants", "crypto",
  "dgram", "diagnostics_channel", "dns", "domain", "events", "fs", "http", "http2", "https",
  "inspector", "module", "net", "os", "path", "perf_hooks", "process", "punycode", "querystring",
  "readline", "repl", "stream", "string_decoder", "sys", "timers", "tls", "trace_events", "tty",
  "url", "util", "v8", "vm", "wasi", "worker_threads", "zlib",
  "react", "zod",
]);

const NON_PROD_SCRIPT_PATH_RE = /(?:^|\/)(?:benchmarks?|examples?|demos?|samples?|docs?|fixtures?|__fixtures__|__mocks__)\//i;
const BENCH_FILE_RE = /(?:^|\/)(?:bench_[^/]+|[^/]+_bench\.[^/.]+)$/i;

const CPP_STDLIB_IGNORE = new Set([
  // ISO C / C++20 Standard Library
  "algorithm", "any", "array", "atomic", "barrier", "bit", "bitset", "cassert", "cctype", "cerrno",
  "cfenv", "cfloat", "charconv", "chrono", "cinttypes", "climits", "clocale", "cmath", "codecvt",
  "compare", "complex", "concepts", "condition_variable", "coroutine", "csetjmp", "csignal",
  "cstdarg", "cstddef", "cstdint", "cstdio", "cstdlib", "cstring", "ctime", "cuchar", "cwchar",
  "cwctype", "deque", "exception", "execution", "expected", "filesystem", "format", "forward_list",
  "fstream", "functional", "future", "initializer_list", "iomanip", "ios", "iosfwd", "iostream",
  "istream", "iterator", "latch", "limits", "list", "locale", "map", "mdspan", "memory",
  "memory_resource", "mutex", "new", "numbers", "numeric", "optional", "ostream", "print", "queue",
  "random", "ranges", "ratio", "regex", "scoped_allocator", "semaphore", "set", "shared_mutex",
  "source_location", "span", "spanstream", "sstream", "stack", "stacktrace", "stdexcept",
  "stdfloat", "stop_token", "streambuf", "string", "string_view", "strstream", "syncstream",
  "system_error", "thread", "tuple", "type_traits", "typeindex", "typeinfo", "unordered_map",
  "unordered_set", "utility", "valarray", "variant", "vector", "version",
  // C / POSIX / Metal stdlib
  "assert.h", "ctype.h", "dirent.h", "dlfcn.h", "errno.h", "fcntl.h", "fenv.h", "float.h",
  "inttypes.h", "limits.h", "locale.h", "math.h", "pthread", "pthread.h", "sched.h", "semaphore.h", "setjmp.h",
  "signal.h", "stdarg.h", "stdbool.h", "stddef.h", "stdint.h", "stdio.h", "stdlib.h", "string.h",
  "strings.h", "sys", "time.h", "unistd.h", "wchar.h", "wctype.h",
  "arm_neon.h", "arm_sme.h", "immintrin.h", "x86intrin.h", "mach", "mach-o", "simd", "metal_stdlib",
]);

function ownGet<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

function getScanRoots(contract: JsonObject): string[] {
  return Array.isArray(contract.scan_roots)
    ? contract.scan_roots.filter((r): r is string => typeof r === "string" && r.trim().length > 0)
    : [...DEFAULT_SCAN_ROOTS];
}

function collectCoveredImportRegexes(contract: JsonObject): RegExp[] {
  const out: RegExp[] = [];
  for (const key of ["gateways", "effects"] as const) {
    const raw = contract[key];
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (!isPlainObject(item) || typeof item.forbidden_imports !== "string" || !item.forbidden_imports) continue;
      try {
        out.push(new RegExp(item.forbidden_imports));
      } catch {
        // allow-swallow invalid regex already reported by schema validation
      }
    }
  }
  return out;
}

function detectCompetingEntrypoints(
  graph: GraphIR,
  contract: JsonObject,
  isTestOnly: (rel: string) => boolean,
): CheckAdvisory[] {
  const prodFiles = Object.keys(graph.files).filter((f) => !isTestOnly(f)).sort(cmpStr);
  const prodAdj = new Map<string, string[]>();
  const prodImporters = new Map<string, Set<string>>();

  for (const e of graph.edges) {
    if (e.from === e.to || !Object.hasOwn(graph.files, e.from) || !Object.hasOwn(graph.files, e.to)) continue;
    if (isTestOnly(e.from) || isTestOnly(e.to)) continue;
    let nxt = prodAdj.get(e.from);
    if (!nxt) { nxt = []; prodAdj.set(e.from, nxt); }
    nxt.push(e.to);
    let imps = prodImporters.get(e.to);
    if (!imps) { imps = new Set(); prodImporters.set(e.to, imps); }
    imps.add(e.from);
  }

  const entryDoors = getEntryDoorGlobs(contract);
  const isExplicitDoor = (rel: string): boolean => entryDoors.some((g) => matchGlob(rel, g));
  const doorFiles = new Set<string>(graph.doors.map((d) => d.file));

  const candidates: string[] = [];
  for (const rel of prodFiles) {
    if (isBarrelFile(rel) || rel.endsWith(".d.ts")) continue;
    if (!isExplicitDoor(rel) && (NON_PROD_SCRIPT_PATH_RE.test(rel) || BENCH_FILE_RE.test(rel))) continue;
    if ((prodImporters.get(rel)?.size ?? 0) > 0) continue;
    const info = ownGet(graph.files, rel)!;
    const hasTopMain = info.functions.some((f) => f.topLevel && f.owner === null && f.name === "main");
    if (doorFiles.has(rel) || info.doors.length > 0 || hasTopMain || isExplicitDoor(rel)) {
      candidates.push(rel);
    }
  }
  if (candidates.length < 2) return [];

  const cones = new Map<string, Set<string>>();
  for (const c of candidates) {
    const visited = new Set<string>([c]);
    const queue: string[] = [c];
    for (let head = 0; head < queue.length; head += 1) {
      for (const nxt of prodAdj.get(queue[head]!) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    visited.delete(c);
    cones.set(c, visited);
  }

  const pairs: { readonly a: string; readonly b: string; readonly shared: number }[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const a = candidates[i]!;
    const coneA = cones.get(a)!;
    if (coneA.size < 2) continue;
    for (let j = i + 1; j < candidates.length; j += 1) {
      const b = candidates[j]!;
      if (isExplicitDoor(a) && isExplicitDoor(b)) continue;
      const coneB = cones.get(b)!;
      if (coneB.size < 2) continue;
      let shared = 0;
      for (const m of coneA) if (coneB.has(m)) shared += 1;
      if (shared >= 2) pairs.push({ a, b, shared });
    }
  }

  pairs.sort((x, y) => y.shared - x.shared || cmpStr(x.a, y.a) || cmpStr(x.b, y.b));
  return pairs.slice(0, 5).map(({ a, b, shared }) => ({
    kind: "competing_entrypoints",
    detail: `Competing entrypoints: '${a}' and '${b}' share ${shared} downstream module(s) | ACTION: Inspect both with 'tectum flow ${a} ${b}'; if both are intentional, list both in .tectum/contract.json 'entry_doors' (and enable 'hygiene.strict_entry_doors: true'); if one is superseded, merge needed logic and archive/delete the legacy script.`,
  }));
}

function detectScatteredExternalImports(
  graph: GraphIR,
  contract: JsonObject,
  isTestOnly: (rel: string) => boolean,
): CheckAdvisory[] {
  const scanRoots = getScanRoots(contract);
  const coveredRes = collectCoveredImportRegexes(contract);
  const prodFiles = Object.keys(graph.files).filter((f) => !isTestOnly(f)).sort(cmpStr);

  const repoPyTops = new Set<string>();
  const repoPkgNames = new Set<string>();
  for (const rel of Object.keys(graph.files)) {
    const info = ownGet(graph.files, rel)!;
    if (info.packageName) repoPkgNames.add(info.packageName);
    if (info.language === "python") {
      if (info.module) repoPyTops.add(info.module.split(".")[0]!);
      const seg0 = rel.split("/")[0] ?? "";
      if (seg0 && !seg0.endsWith(".py")) repoPyTops.add(seg0);
    }
  }
  for (const sr of scanRoots) {
    const seg0 = sr.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "").split("/")[0] ?? "";
    if (seg0 && seg0 !== ".") repoPyTops.add(seg0);
  }

  const byMod = new Map<string, { readonly files: Set<string>; readonly layers: Set<string> }>();
  for (const rel of prodFiles) {
    const info = ownGet(graph.files, rel)!;
    if (!info.layer) continue;
    const depFiles = ownGet(graph.uses, rel) ?? [];
    for (const imp of info.imports) {
      if (imp.typeOnly || imp.level > 0) continue;
      const spec = imp.module.trim();
      if (!spec || spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("@/") || spec.startsWith("~/") || spec.startsWith("#")) {
        continue;
      }
      if (info.internalImportSpecs?.includes(spec)) continue;
      const modKey = info.language === "python"
        ? (imp.topModule || spec.split(".")[0] || "")
        : (spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : (imp.topModule || spec.split("/")[0] || ""));
      if (!modKey) continue;
      if (info.language === "python" && (PY_STDLIB_IGNORE.has(modKey) || PY_STDLIB_IGNORE.has(spec))) continue;
      if (
        info.language === "typescript" &&
        (spec.startsWith("node:") || NODE_TS_STDLIB_IGNORE.has(modKey) || NODE_TS_STDLIB_IGNORE.has(spec))
      ) continue;
      if ((info.language === "cpp" || info.language === "objcpp" || info.language === "metal") && (CPP_STDLIB_IGNORE.has(modKey) || CPP_STDLIB_IGNORE.has(spec))) continue;
      if (info.language === "python" && repoPyTops.has(modKey)) continue;
      if (repoPkgNames.has(modKey)) continue;
      if (matchImportTargetFiles(rel, spec, depFiles, graph.files, scanRoots).length > 0) continue;
      if (coveredRes.some((re) => re.test(modKey) || re.test(spec))) continue;

      let bucket = byMod.get(modKey);
      if (!bucket) { bucket = { files: new Set(), layers: new Set() }; byMod.set(modKey, bucket); }
      bucket.files.add(rel);
      bucket.layers.add(info.layer);
    }
  }

  const hits = [...byMod.entries()]
    .filter(([, b]) => b.files.size >= 4 && b.layers.size >= 2)
    .map(([mod, b]) => ({ mod, fileCount: b.files.size, layers: [...b.layers].sort(cmpStr) }))
    .sort((a, b) => b.fileCount - a.fileCount || cmpStr(a.mod, b.mod));

  return hits.slice(0, 5).map(({ mod, fileCount, layers }) => ({
    kind: "scattered_external_import",
    detail: `Scattered external import '${mod}' used directly in ${fileCount} files across ${layers.length} layers (${layers.join(", ")}) | ACTION: Consolidate '${mod}' behind one adapter module and add a '.tectum/contract.json' 'gateways' rule with 'owners' pointing to it.`,
  }));
}

const REGEX_CONST_SUFFIX_RE = /(?:^|_)([A-Z0-9]+)_(?:RE|REGEX|PATTERN)$/;
const GENERIC_REGEX_STEMS = new Set([
  "RAW", "LINE", "TEXT", "WORD", "NUM", "WS", "DEFAULT", "BASE", "TEST", "VALID", "BAD",
  "STR", "NAME", "KEY", "VAL", "VALUE", "ITEM", "CHAR", "SPACE", "EMPTY", "MATCH", "SPLIT",
  "ID", "LABEL", "ANCHOR", "URL", "PATH", "CODE", "TAG", "HEADER", "DATE", "TITLE", "SECTION", "PATTERN",
]);

function detectDivergingRegexConstants(
  graph: GraphIR,
  isTestOnly: (rel: string) => boolean,
): CheckAdvisory[] {
  interface RegexEntry {
    readonly file: string;
    readonly line: number;
    readonly name: string;
    readonly valueHash: string;
  }
  const bySuffix = new Map<string, RegexEntry[]>();
  for (const rel of Object.keys(graph.files).sort(cmpStr)) {
    if (isTestOnly(rel)) continue;
    const info = ownGet(graph.files, rel)!;
    const consts = info.regexConstants ?? info.publicConstants;
    for (const c of consts) {
      const cleaned = c.name.replace(/^_+/, "");
      const m = REGEX_CONST_SUFFIX_RE.exec(cleaned);
      if (!m) continue;
      const stem = m[1]!;
      if (stem.length < 2 || /^\d+$/.test(stem) || GENERIC_REGEX_STEMS.has(stem)) continue;
      const suffix = `${stem}_RE`;
      const langKey = `${info.language}\0${suffix}`;
      const bucket = bySuffix.get(langKey) ?? [];
      bucket.push({ file: rel, line: c.line, name: c.name, valueHash: c.valueHash });
      bySuffix.set(langKey, bucket);
    }
  }
  const diverging: { readonly suffix: string; readonly fileCount: number; readonly entries: RegexEntry[] }[] = [];
  for (const [langKey, entries] of bySuffix) {
    const suffix = langKey.slice(langKey.indexOf("\0") + 1);
    const files = new Set(entries.map((e) => e.file));
    const hashes = new Set(entries.map((e) => e.valueHash));
    if (files.size >= 2 && hashes.size >= 2) {
      diverging.push({ suffix, fileCount: files.size, entries });
    }
  }
  diverging.sort((a, b) => b.fileCount - a.fileCount || cmpStr(a.suffix, b.suffix));
  return diverging.slice(0, 5).map(({ suffix, entries }) => {
    const preview =
      entries.slice(0, 4).map((e) => `${e.file}:${e.line} '${e.name}'`).join(", ") +
      (entries.length > 4 ? `, ... (+${entries.length - 4})` : "");
    return {
      kind: "diverging_regex_constant",
      detail: `Diverging regex constants for '*_${suffix}': ${preview} have different patterns | ACTION: Consolidate onto one canonical regex constant or verify the divergence is intentional.`,
    };
  });
}

function isTestLayerGlob(raw: string): boolean {
  const g = raw.trim().replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!g) return false;
  if (/^(?:tests?|__tests__|t)(?:\/|$)|^test_/i.test(g)) return true;
  if (/(?:^|\/)(?:tests?|__tests__)\//i.test(g)) return true;
  const sample = g.replace(/\.\*$/, ".ts").replaceAll("**", "pkg").replaceAll("*", "sample");
  return isTestFilePath(sample) || isTestFilePath(`${sample}.ts`) || isTestFilePath(`${sample}.py`);
}

function detectUntestableLayers(contract: JsonObject): CheckAdvisory[] {
  if (!Array.isArray(contract.layers)) return [];
  const testLayers: { readonly id: string; readonly allow: ReadonlySet<string> }[] = [];
  const prodLayerIds: string[] = [];
  for (const layer of contract.layers) {
    if (!isPlainObject(layer) || typeof layer.id !== "string" || !layer.id.trim() || !Array.isArray(layer.globs)) continue;
    const globs = layer.globs.filter((g): g is string => typeof g === "string" && g.trim().length > 0);
    if (globs.length === 0) continue;
    const allow = new Set(Array.isArray(layer.allow) ? layer.allow.filter((a): a is string => typeof a === "string") : []);
    if (globs.every(isTestLayerGlob)) {
      testLayers.push({ id: layer.id, allow });
    } else {
      prodLayerIds.push(layer.id);
    }
  }
  if (testLayers.length === 0 || prodLayerIds.length === 0) return [];
  const allowedByAnyTest = new Set<string>();
  for (const tl of testLayers) for (const lid of tl.allow) allowedByAnyTest.add(lid);
  const testLayerId = testLayers[0]!.id;
  const out: CheckAdvisory[] = [];
  for (const lid of prodLayerIds) {
    if (!allowedByAnyTest.has(lid)) {
      out.push({
        kind: "untestable_layer",
        detail: `Untestable layer '${lid}': not allowed in test layer '${testLayerId}' | ACTION: Add '${lid}' to '${testLayerId}.allow' in .tectum/contract.json so tests can statically import it.`,
      });
    }
  }
  return out;
}

export function computeAdvisories(
  graph: GraphIR,
  contract: JsonObject,
  isTestOnlyFile?: (rel: string) => boolean,
): CheckAdvisory[] {
  const isTestOnly = (rel: string): boolean => (isTestOnlyFile ? isTestOnlyFile(rel) : isTestFilePath(rel));
  return [
    ...detectCompetingEntrypoints(graph, contract, isTestOnly),
    ...detectScatteredExternalImports(graph, contract, isTestOnly),
    ...detectDivergingRegexConstants(graph, isTestOnly),
    ...detectUntestableLayers(contract),
  ];
}
