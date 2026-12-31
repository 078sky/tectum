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

export const CPP_POST_TYPE_QUALIFIERS = new Set([
  "const",
  "volatile",
  "restrict",
  "__restrict",
  "__restrict__",
  "__strong",
  "__weak",
  "__unsafe_unretained",
  "__autoreleasing",
  "_Nullable",
  "_Nonnull",
  "_Null_unspecified",
  "nullable",
  "nonnull",
  "__nullable",
  "__nonnull",
]);

export const CPP_TYPE_PREFIX_ONLY_KW = new Set([
  ...CPP_POST_TYPE_QUALIFIERS,
  "struct",
  "class",
  "union",
  "enum",
  "typename",
  "signed",
  "unsigned",
  "short",
  "long",
  "register",
  "mutable",
  ...METAL_ADDR_SPACES,
]);

const CPP_FN_SPECIFIERS = new Set([
  "static",
  "inline",
  "__inline",
  "__inline__",
  "__forceinline",
  "constexpr",
  "consteval",
  "constinit",
  "virtual",
  "explicit",
  "extern",
  "friend",
  "export",
  "IBAction",
  ...METAL_STAGE_QUALIFIERS,
]);

export function cleanCppReturnType(raw: string): string {
  const parts = raw.trim().split(/\s+/).filter(Boolean);
  let start = 0;
  while (start < parts.length && CPP_FN_SPECIFIERS.has(parts[start]!)) start += 1;
  return parts.slice(start).join(" ") || "void";
}

const SMART_WRAPPER_RE = /^(?:std::)?(?:unique_ptr|shared_ptr|weak_ptr|optional|reference_wrapper)\s*<(.+)>$/;
const EXTERNAL_NS_PREFIXES = new Set([
  "std", "simd", "posix", "boost", "fmt", "absl", "llvm", "eigen", "torch", "mlx", "cv", "dispatch",
]);
const EXTERNAL_OBJC_TYPE_RE = /^(?:id<|(?:NS|MTL|CF|CG|CV|CI|AV|CA|UI|WK|SK|SC|CL|CM|GL|VK|OS_)[A-Z])/;

/** Unwrap cv-qualifiers, pointers/refs, and owning smart-pointer/optional wrappers to the underlying C++ type name. */
export function unwrapCppTypeName(rawType: string): { readonly type: string; readonly isSmartWrapper: boolean } {
  let s = rawType.trim().replace(/^::/, "");
  let isSmartWrapper = false;
  for (let pass = 0; pass < 4; pass++) {
    s = s.replace(/^(?:(?:const|volatile|struct|class|union|enum|typename|mutable|static|inline|thread_local|register|device|constant|thread|threadgroup|__strong|__weak|__unsafe_unretained)\s+)+/, "");
    s = s.replace(/(?:\s*(?:\*|&&?|\bconst\b|\bvolatile\b|\brestrict\b|\b_Nullable\b|\b_Nonnull\b|\bnullable\b|\bnonnull\b|\[\s*[^\]]*\s*\]))+$/, "").trim();
    const wm = SMART_WRAPPER_RE.exec(s);
    if (!wm?.[1]) break;
    isSmartWrapper = true;
    // Take first top-level template argument (e.g. `std::unique_ptr<T, Deleter>` -> `T`)
    const inner = wm[1];
    let depth = 0;
    let firstArg = inner;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (ch === "<" || ch === "(") depth += 1;
      else if (ch === ">" || ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) { firstArg = inner.slice(0, i); break; }
    }
    s = firstArg.trim().replace(/^::/, "");
  }
  if (!EXTERNAL_OBJC_TYPE_RE.test(s)) {
    const lt = s.indexOf("<");
    if (lt !== -1) s = s.slice(0, lt).trim();
  }
  return { type: s, isSmartWrapper };
}

export function isExternalCppType(unwrappedType: string): boolean {
  if (!unwrappedType) return false;
  if (EXTERNAL_OBJC_TYPE_RE.test(unwrappedType)) return true;
  if (CPP_PRIMITIVE_TYPES.has(unwrappedType)) return true;
  const firstSeg = unwrappedType.split("::")[0] ?? "";
  return EXTERNAL_NS_PREFIXES.has(firstSeg);
}

export const CPP_STORAGE_AND_QUALIFIERS = new Set([
  ...CPP_FN_SPECIFIERS,
  ...CPP_POST_TYPE_QUALIFIERS,
  "mutable",
  "thread_local",
  "register",
  "override",
  "final",
  "noexcept",
  "typename",
  "__bridge",
  "__bridge_retained",
  "__bridge_transfer",
  "IBOutlet",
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
