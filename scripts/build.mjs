#!/usr/bin/env node
/**
 * Build and Python syntax-check driver for Tectum.
 *
 * Flags:
 *   --if-missing  Skip build when dist/ outputs and Python bridge modules already exist.
 *   --py-compile  Byte-compile all Python bridge modules into a temp cache directory.
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(ROOT, "dist");
const DIST_SRC_DIR = path.join(DIST_DIR, "src");
const PY_SRC_DIR = path.join(ROOT, "src/extractors/languages/python");
const PY_DIST_DIR = path.join(DIST_SRC_DIR, "extractors/languages/python");
const CPP_SRC_DIR = path.join(ROOT, "src/extractors/languages/cpp");
const CPP_DIST_DIR = path.join(DIST_SRC_DIR, "extractors/languages/cpp");
const TSC_BIN = path.join(ROOT, "node_modules/typescript/bin/tsc");

const BRIDGE_DIRS = [
  { src: PY_SRC_DIR, dist: PY_DIST_DIR },
  { src: CPP_SRC_DIR, dist: CPP_DIST_DIR },
];

function listBridgeFiles(srcDir) {
  return fs
    .readdirSync(srcDir)
    .filter((name) => name.endsWith(".py"))
    .sort();
}

function isDistComplete() {
  const required = [
    path.join(DIST_SRC_DIR, "cli.js"),
    path.join(DIST_SRC_DIR, "index.js"),
    path.join(DIST_SRC_DIR, "index.d.ts"),
    ...BRIDGE_DIRS.flatMap(({ src, dist }) => listBridgeFiles(src).map((name) => path.join(dist, name))),
  ];
  return required.every((filePath) => fs.existsSync(filePath));
}

function compilePythonBridge() {
  const pyFiles = BRIDGE_DIRS.flatMap(({ src }) => listBridgeFiles(src).map((name) => path.join(src, name)));
  if (pyFiles.length === 0) {
    throw new Error(`No Python bridge modules found in ${PY_SRC_DIR}`);
  }
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "tectum-pycache-"));
  try {
    const env = { ...process.env, PYTHONUTF8: "1", PYTHONPYCACHEPREFIX: cacheDir };
    const run = (bin) => spawnSync(bin, ["-m", "py_compile", ...pyFiles], { cwd: ROOT, stdio: "inherit", env });
    let pyBin = process.env.TECTUM_PYTHON || "python3";
    let result = run(pyBin);
    if (
      !process.env.TECTUM_PYTHON &&
      process.platform === "win32" &&
      (result.error?.code === "ENOENT" || result.status === 9009)
    ) {
      pyBin = "python";
      result = run(pyBin);
    }
    if (result.error) throw new Error(`Failed to spawn ${pyBin}: ${result.error.message}`);
    if (result.status !== 0) process.exit(result.status ?? 1);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
}

function rewriteDeclarationExtensions(dir) {
  // TypeScript's `rewriteRelativeImportExtensions` rewrites emitted .js files,
  // but emitted .d.ts declarations can retain relative `.ts` specifiers under NodeNext.
  const specifierRe = /(from\s+|import\()(['"])(\.\.?\/[^'"]+)\.ts(['"])/g;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      rewriteDeclarationExtensions(fullPath);
    } else if (entry.name.endsWith(".d.ts")) {
      const original = fs.readFileSync(fullPath, "utf-8");
      const rewritten = original.replace(specifierRe, (_, prefix, q1, mod, q2) => `${prefix}${q1}${mod}.js${q2}`);
      if (rewritten !== original) {
        fs.writeFileSync(fullPath, rewritten, "utf-8");
      }
    }
  }
}

function build() {
  fs.rmSync(DIST_DIR, { recursive: true, force: true });

  const tsc = spawnSync(process.execPath, [TSC_BIN, "-p", path.join(ROOT, "tsconfig.build.json")], {
    cwd: ROOT,
    stdio: "inherit",
  });
  if (tsc.error) throw new Error(`Failed to invoke tsc: ${tsc.error.message}`);
  if (tsc.status !== 0) process.exit(tsc.status ?? 1);

  for (const { src, dist } of BRIDGE_DIRS) {
    const pyFiles = listBridgeFiles(src);
    if (pyFiles.length === 0) {
      throw new Error(`No Python bridge modules found in ${src}`);
    }
    fs.mkdirSync(dist, { recursive: true });
    for (const name of pyFiles) {
      fs.copyFileSync(path.join(src, name), path.join(dist, name));
    }
  }

  try {
    fs.chmodSync(path.join(DIST_SRC_DIR, "cli.js"), 0o755);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? err.code : "";
    if (code !== "EPERM" && code !== "ENOSYS") throw err;
  }

  rewriteDeclarationExtensions(DIST_SRC_DIR);
}

const args = new Set(process.argv.slice(2));
if (args.has("--py-compile")) {
  compilePythonBridge();
} else if (!args.has("--if-missing") || !isDistComplete()) {
  build();
}
