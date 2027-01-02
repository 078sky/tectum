/** Dialect classification, extension tables, and module-path helpers for C++20, Objective-C++, and Metal. */

import path from "node:path";

export type CppDialect = "cpp" | "objcpp" | "metal";

const CPP_HEADER_EXTENSIONS = [".h", ".hpp", ".hh", ".hxx", ".inl", ".ipp", ".metalh"] as const;
const CPP_IMPL_EXTENSIONS = [".c", ".cpp", ".cc", ".cxx", ".mm", ".m"] as const;
const CPP_MODULE_EXTENSIONS = [".ixx", ".cppm", ".ccm"] as const;
const CPP_METAL_EXTENSIONS = [".metal"] as const;

export const CPP_ALL_EXTENSIONS: readonly string[] = [
  ...CPP_IMPL_EXTENSIONS,
  ...CPP_HEADER_EXTENSIONS,
  ...CPP_MODULE_EXTENSIONS,
  ...CPP_METAL_EXTENSIONS,
];

const HEADER_EXT_SET = new Set<string>(CPP_HEADER_EXTENSIONS);
const IMPL_EXT_SET = new Set<string>(CPP_IMPL_EXTENSIONS);

export function isHeaderExt(relPath: string): boolean {
  return HEADER_EXT_SET.has(path.posix.extname(relPath).toLowerCase());
}

export function isImplExt(relPath: string): boolean {
  return IMPL_EXT_SET.has(path.posix.extname(relPath).toLowerCase());
}

const ROOT_STRIP_RE = /^(?:src|include|sources|Sources|lib|libs|app|apps)\//;

export function moduleAndPackageCpp(relPath: string): { readonly module: string; readonly packageName: string | null } {
  const norm = relPath.replaceAll("\\", "/");
  const trimmed = norm.replace(ROOT_STRIP_RE, "");
  const noExt = trimmed.replace(/\.[^.]+$/, "");
  const parts = noExt.split("/").filter(Boolean);
  const mod = parts.join(".");
  const pkg = parts.length > 1 ? parts[0]! : null;
  return { module: mod, packageName: pkg };
}
