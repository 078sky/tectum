"""Standard Metal Shading Language C++20 prelude for cross-platform libclang AST parsing."""

from __future__ import annotations

import atexit
import os
import shutil
import tempfile

_METAL_STDLIB_HEADER = """#pragma once
#define __METAL_VERSION__ 400
#define kernel __attribute__((annotate("tectum:metal:kernel")))
#define vertex __attribute__((annotate("tectum:metal:vertex")))
#define fragment __attribute__((annotate("tectum:metal:fragment")))
#define mesh __attribute__((annotate("tectum:metal:mesh")))
#define object __attribute__((annotate("tectum:metal:object")))
#define device
#define constant
#define thread
#define threadgroup
#define threadgroup_imageblock
#define ray_data
#define object_data
#define visible
#define stitchable
#define coherent(x)
using int8_t = signed char;
using int16_t = short;
using int32_t = int;
using int64_t = long long;
using uint8_t = unsigned char;
using uint16_t = unsigned short;
using uint32_t = unsigned int;
using uint64_t = unsigned long long;
using size_t = unsigned long;
using ptrdiff_t = long;
using uchar = unsigned char;
using ushort = unsigned short;
using uint = unsigned int;
using ulong = unsigned long;
using half = _Float16;
using bfloat = __bf16;
template <typename T, int N> struct __metal_vec { T x, y, z, w; };
using half2 = __metal_vec<half, 2>;
using half3 = __metal_vec<half, 3>;
using half4 = __metal_vec<half, 4>;
using bfloat2 = __metal_vec<bfloat, 2>;
using bfloat3 = __metal_vec<bfloat, 3>;
using bfloat4 = __metal_vec<bfloat, 4>;
using float2 = __metal_vec<float, 2>;
using float3 = __metal_vec<float, 3>;
using float4 = __metal_vec<float, 4>;
using uint2 = __metal_vec<uint, 2>;
using uint3 = __metal_vec<uint, 3>;
using uint4 = __metal_vec<uint, 4>;
using int2 = __metal_vec<int, 2>;
using int3 = __metal_vec<int, 3>;
using int4 = __metal_vec<int, 4>;
using ushort2 = __metal_vec<ushort, 2>;
using ushort3 = __metal_vec<ushort, 3>;
using ushort4 = __metal_vec<ushort, 4>;
using short2 = __metal_vec<short, 2>;
using short3 = __metal_vec<short, 3>;
using short4 = __metal_vec<short, 4>;
using uchar2 = __metal_vec<uchar, 2>;
using uchar3 = __metal_vec<uchar, 3>;
using uchar4 = __metal_vec<uchar, 4>;
using char2 = __metal_vec<signed char, 2>;
using char3 = __metal_vec<signed char, 3>;
using char4 = __metal_vec<signed char, 4>;
struct float2x2 { float2 columns[2]; };
struct float3x3 { float3 columns[3]; };
struct float4x4 { float4 columns[4]; };
struct half2x2 { half2 columns[2]; };
struct half3x3 { half3 columns[3]; };
struct half4x4 { half4 columns[4]; };
template <typename T, int R, int C> struct simdgroup_matrix { simdgroup_matrix() = default; simdgroup_matrix(T) {} };
using simdgroup_float8x8 = simdgroup_matrix<float, 8, 8>;
using simdgroup_half8x8 = simdgroup_matrix<half, 8, 8>;
using simdgroup_bfloat8x8 = simdgroup_matrix<bfloat, 8, 8>;
namespace metal {
  enum class access { read, write, read_write, sample };
  enum class mem_flags { mem_none, mem_device, mem_threadgroup, mem_texture };
  template <typename T, access A = access::read> struct texture1d {};
  template <typename T, access A = access::read> struct texture2d {};
  template <typename T, access A = access::read> struct texture3d {};
  template <typename T, access A = access::read> struct texturecube {};
  struct sampler {};
  using ::simdgroup_matrix;
  using ::simdgroup_float8x8; using ::simdgroup_half8x8; using ::simdgroup_bfloat8x8;
  using ::half; using ::bfloat; using ::uchar; using ::ushort; using ::uint; using ::ulong;
  using ::half2; using ::half3; using ::half4; using ::bfloat2; using ::bfloat3; using ::bfloat4;
  using ::float2; using ::float3; using ::float4; using ::float2x2; using ::float3x3; using ::float4x4;
  using ::uint2; using ::uint3; using ::uint4; using ::int2; using ::int3; using ::int4;
  using ::ushort2; using ::ushort3; using ::ushort4; using ::uchar2; using ::uchar3; using ::uchar4;
}
"""

_METAL_EXTRA_HEADERS = (
    "metal_simdgroup_matrix",
    "metal_atomic",
    "metal_math",
    "metal_common",
    "metal_compute",
    "metal_pack",
    "metal_relational",
    "metal_integer",
    "metal_geometric",
    "metal_matrix",
    "metal_graphics",
)

_OBJC_FWD_HEADER = """#pragma once
#ifdef __OBJC__
#ifndef nil
#define nil ((id)0)
#endif
@class NSObject, NSException, NSArray, NSDictionary, NSData, NSURL, MTLBlitPassDescriptor, MTLComputePassDescriptor, MTLRenderPassDescriptor;
@interface NSString
+ (instancetype)stringWithUTF8String:(const char *)nullTerminatedCString;
@end
@protocol MTLDevice, MTLLibrary, MTLFunction, MTLCommandQueue, MTLCommandBuffer, MTLComputeCommandEncoder, MTLRenderCommandEncoder, MTLBlitCommandEncoder, MTLComputePipelineState, MTLBuffer, MTLTexture;
#endif
"""

_METAL_INC_DIR: str | None = None


def ensure_metal_include_dir() -> str:
    """Create a temporary directory containing standard Metal & ObjC forward-decl headers for libclang once per process."""
    global _METAL_INC_DIR
    if _METAL_INC_DIR is not None and os.path.isdir(_METAL_INC_DIR):
        return _METAL_INC_DIR
    td = tempfile.mkdtemp(prefix="tectum-metal-inc-")
    with open(os.path.join(td, "metal_stdlib"), "w", encoding="utf-8") as fh:
        fh.write(_METAL_STDLIB_HEADER)
    with open(os.path.join(td, "objc_fwd.h"), "w", encoding="utf-8") as fh:
        fh.write(_OBJC_FWD_HEADER)
    for name in _METAL_EXTRA_HEADERS:
        with open(os.path.join(td, name), "w", encoding="utf-8") as fh:
            fh.write("#pragma once\n#include <metal_stdlib>\n")
    mpp_dir = os.path.join(td, "MetalPerformancePrimitives")
    os.makedirs(mpp_dir, exist_ok=True)
    with open(os.path.join(mpp_dir, "MetalPerformancePrimitives.h"), "w", encoding="utf-8") as fh:
        fh.write("#pragma once\n#include <metal_stdlib>\nnamespace mpp { namespace tensor_ops {} }\n")
    _METAL_INC_DIR = td
    atexit.register(lambda d=td: shutil.rmtree(d, ignore_errors=True))
    return td


def find_macos_sdk_path() -> str | None:
    """Locate the macOS SDK without spawning external binaries."""
    sdkroot = os.environ.get("SDKROOT", "").strip()
    if sdkroot and os.path.isdir(sdkroot):
        return sdkroot
    for cand in (
        "/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk",
        "/Applications/Xcode.app/Contents/Developer/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk",
    ):
        if os.path.isdir(cand):
            return cand
    return None
