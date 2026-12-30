/** Shared dialect classification, extension tables, and module-path helpers for C++20, Objective-C++, and Metal. */

import path from "node:path";

export type CppDialect = "cpp" | "objcpp" | "metal";

const CPP_HEADER_EXTENSIONS = [".h", ".hpp", ".hh", ".hxx", ".inl", ".ipp", ".metalh"] as const;
const CPP_IMPL_EXTENSIONS = [".cpp", ".cc", ".cxx", ".mm", ".m"] as const;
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

export const METAL_STAGE_QUALIFIERS = new Set([
  "kernel",
  "vertex",
  "fragment",
  "mesh",
  "object",
]);

export const METAL_ADDR_SPACES = new Set([
  "device",
  "constant",
  "thread",
  "threadgroup",
  "threadgroup_imageblock",
  "ray_data",
  "object_data",
]);

export const METAL_GPU_ATTRS = new Set([
  "visible",
  "stitchable",
  "intersection",
  "kernel",
  "vertex",
  "fragment",
  "mesh",
  "object",
]);

export const CPP_CONTROL_KEYWORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "do",
  "switch",
  "case",
  "default",
  "return",
  "break",
  "continue",
  "goto",
  "try",
  "catch",
  "throw",
  "co_await",
  "co_yield",
  "co_return",
  "sizeof",
  "alignof",
  "decltype",
  "typeid",
  "noexcept",
  "requires",
  "static_assert",
  "delete",
  "new",
]);

export const CPP_STORAGE_AND_QUALIFIERS = new Set([
  "static",
  "inline",
  "constexpr",
  "consteval",
  "constinit",
  "extern",
  "virtual",
  "explicit",
  "friend",
  "mutable",
  "thread_local",
  "register",
  "volatile",
  "const",
  "restrict",
  "__restrict",
  "__restrict__",
  "override",
  "final",
  "noexcept",
  "typename",
  "export",
  "__strong",
  "__weak",
  "__unsafe_unretained",
  "__autoreleasing",
  "__bridge",
  "__bridge_retained",
  "__bridge_transfer",
  "_Nullable",
  "_Nonnull",
  "_Null_unspecified",
  "nullable",
  "nonnull",
  "__nullable",
  "__nonnull",
  "IBAction",
  "IBOutlet",
  "__forceinline",
  "__inline__",
  "__inline",
  ...METAL_STAGE_QUALIFIERS,
  ...METAL_ADDR_SPACES,
]);

export const CPP_PRIMITIVE_TYPES = new Set([
  "void",
  "bool",
  "char",
  "wchar_t",
  "char8_t",
  "char16_t",
  "char32_t",
  "short",
  "int",
  "long",
  "float",
  "double",
  "signed",
  "unsigned",
  "auto",
  "half",
  "bfloat",
  "size_t",
  "ssize_t",
  "ptrdiff_t",
  "intptr_t",
  "uintptr_t",
  "int8_t",
  "int16_t",
  "int32_t",
  "int64_t",
  "uint8_t",
  "uint16_t",
  "uint32_t",
  "uint64_t",
  "uint",
  "ushort",
  "uchar",
  "ulong",
  "BOOL",
  "NSInteger",
  "NSUInteger",
  "CGFloat",
  "instancetype",
  "id",
  "SEL",
  "Class",
  "IMP",
]);

export function isHeaderExt(relPath: string): boolean {
  return HEADER_EXT_SET.has(path.posix.extname(relPath).toLowerCase());
}

export function isImplExt(relPath: string): boolean {
  return IMPL_EXT_SET.has(path.posix.extname(relPath).toLowerCase());
}

const OBJC_HEADER_HINT_RE = /(?:^|\n)\s*(?:@interface|@protocol|@import|#import)\b/;
const METAL_HEADER_HINT_RE = /(?:#include\s*<metal_stdlib>|using\s+namespace\s+metal\b|\[\[\s*(?:buffer|texture|sampler|thread_position_in_grid|stage_in)\b)/;

/** Detect concrete dialect (`cpp`, `objcpp`, or `metal`) from extension and optional header cues. */
export function detectCppDialect(relPath: string, src?: string): CppDialect {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (ext === ".metal" || ext === ".metalh") return "metal";
  if (ext === ".mm" || ext === ".m") return "objcpp";
  if (ext === ".h" && src) {
    if (OBJC_HEADER_HINT_RE.test(src)) return "objcpp";
    if (METAL_HEADER_HINT_RE.test(src)) return "metal";
  }
  return "cpp";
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

export function countLinesCpp(src: string): number {
  if (src.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < src.length; i++) {
    if (src.charCodeAt(i) === 10) lines += 1;
  }
  if (src.charCodeAt(src.length - 1) === 10) lines -= 1;
  return Math.max(1, lines);
}
