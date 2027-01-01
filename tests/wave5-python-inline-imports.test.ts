import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { JsonObject } from "../src/core/ir.ts";
import { buildRepoGraph } from "../src/engine/build-map.ts";
import { evaluateContract } from "../src/engine/gate.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf-8");
  }
}

test("REM-067 positive: Python inline import forms resolve write_only_field (0 FP) and callEdges across direct, aliased, module-aliased, dotted, relative, submod, local ctor/annotation, Pydantic, class method, if/try/async, and nested helper", () => {
  const dir = makeTempDir("tectum-w5-py-inline-pos-");
  try {
    writeFiles(dir, {
      "src/pkg/__init__.py": "",
      "src/pkg/models.py": [
        "from dataclasses import dataclass",
        "",
        "class BaseModel:",
        "    def model_dump(self) -> dict:",
        "        return {}",
        "    def model_dump_json(self) -> str:",
        "        return '{}'",
        "",
        "@dataclass",
        "class InnerLeaf:",
        "    leaf_code: str",
        "",
        "@dataclass",
        "class OuterRecord:",
        "    outer_id: int",
        "    children: list[InnerLeaf]",
        "",
        "@dataclass",
        "class AliasedItem:",
        "    alias_val: str",
        "",
        "@dataclass",
        "class ModAliasItem:",
        "    mod_alias_val: int",
        "",
        "@dataclass",
        "class DottedModItem:",
        "    dotted_mod_val: int",
        "",
        "@dataclass",
        "class RelativeItem:",
        "    rel_val: str",
        "",
        "@dataclass",
        "class SubmodItem:",
        "    submod_val: int",
        "",
        "@dataclass",
        "class DirectCtorItem:",
        "    ctor_a: int",
        "    ctor_b: str",
        "",
        "@dataclass",
        "class LocalAnnItem:",
        "    ann_val: float",
        "",
        "class PydanticDumpModel(BaseModel):",
        "    dump_x: int",
        "    dump_y: str",
        "",
        "class PydanticJsonModel(BaseModel):",
        "    json_k: str",
        "",
        "@dataclass",
        "class MethodItem:",
        "    method_val: int",
        "",
        "@dataclass",
        "class BranchItem:",
        "    branch_val: str",
        "",
        "@dataclass",
        "class TryItem:",
        "    try_val: int",
        "",
        "@dataclass",
        "class AsyncItem:",
        "    async_val: str",
        "",
        "@dataclass",
        "class NestedItem:",
        "    nested_val: int",
        "",
        "@dataclass",
        "class BuilderItem:",
        "    builder_val: int",
        "",
        "@dataclass",
        "class TrulyDeadModel:",
        "    never_read_field: int",
        "",
      ].join("\n"),
      "src/pkg/factories.py": [
        "from pkg.models import (",
        "    AliasedItem,",
        "    AsyncItem,",
        "    BranchItem,",
        "    BuilderItem,",
        "    DottedModItem,",
        "    InnerLeaf,",
        "    MethodItem,",
        "    ModAliasItem,",
        "    NestedItem,",
        "    OuterRecord,",
        "    PydanticDumpModel,",
        "    PydanticJsonModel,",
        "    RelativeItem,",
        "    SubmodItem,",
        "    TryItem,",
        ")",
        "",
        "class ItemBuilder:",
        "    def build(self) -> BuilderItem:",
        "        return BuilderItem(builder_val=9)",
        "",
        "def make_outer() -> list[OuterRecord]:",
        "    return [OuterRecord(outer_id=1, children=[InnerLeaf(leaf_code='x')])]",
        "",
        "def make_aliased() -> AliasedItem:",
        "    return AliasedItem(alias_val='a')",
        "",
        "def make_mod_alias() -> ModAliasItem:",
        "    return ModAliasItem(mod_alias_val=2)",
        "",
        "def make_dotted() -> DottedModItem:",
        "    return DottedModItem(dotted_mod_val=3)",
        "",
        "def make_rel() -> RelativeItem:",
        "    return RelativeItem(rel_val='r')",
        "",
        "def make_submod() -> SubmodItem:",
        "    return SubmodItem(submod_val=6)",
        "",
        "def make_pydantic_dump() -> PydanticDumpModel:",
        "    return PydanticDumpModel()",
        "",
        "def make_pydantic_json() -> PydanticJsonModel:",
        "    return PydanticJsonModel()",
        "",
        "def make_method_item() -> MethodItem:",
        "    return MethodItem(method_val=4)",
        "",
        "def make_branch_item() -> BranchItem:",
        "    return BranchItem(branch_val='b')",
        "",
        "def make_try_item() -> TryItem:",
        "    return TryItem(try_val=7)",
        "",
        "def make_async_item() -> AsyncItem:",
        "    return AsyncItem(async_val='z')",
        "",
        "def make_nested_item() -> NestedItem:",
        "    return NestedItem(nested_val=5)",
        "",
      ].join("\n"),
      "src/pkg/consumers.py": [
        "def consume_direct() -> list[dict]:",
        "    from dataclasses import asdict",
        "    from pkg.factories import make_outer",
        "    r = make_outer()",
        "    return [asdict(item) for item in r]",
        "",
        "def consume_aliased() -> dict:",
        "    from dataclasses import asdict",
        "    from pkg.factories import make_aliased as make_r",
        "    return asdict(make_r())",
        "",
        "def consume_mod_alias() -> dict:",
        "    from dataclasses import asdict",
        "    import pkg.factories as m",
        "    return asdict(m.make_mod_alias())",
        "",
        "def consume_dotted() -> dict:",
        "    from dataclasses import asdict",
        "    import pkg.factories",
        "    return asdict(pkg.factories.make_dotted())",
        "",
        "def consume_relative() -> dict:",
        "    from dataclasses import asdict",
        "    from .factories import make_rel",
        "    return asdict(make_rel())",
        "",
        "def consume_from_submod() -> dict:",
        "    from dataclasses import asdict",
        "    from pkg import factories",
        "    return asdict(factories.make_submod())",
        "",
        "def consume_direct_ctor() -> dict:",
        "    from dataclasses import asdict",
        "    from pkg.models import DirectCtorItem",
        "    x = DirectCtorItem(ctor_a=1, ctor_b='ok')",
        "    return asdict(x)",
        "",
        "def consume_local_ann(raw: object) -> dict:",
        "    from dataclasses import asdict",
        "    from pkg.models import LocalAnnItem",
        "    x: LocalAnnItem = raw  # type: ignore[assignment]",
        "    return asdict(x)",
        "",
        "def consume_pydantic_dump() -> dict:",
        "    from pkg.factories import make_pydantic_dump",
        "    return make_pydantic_dump().model_dump()",
        "",
        "def consume_pydantic_json() -> str:",
        "    from pkg.factories import make_pydantic_json",
        "    return make_pydantic_json().model_dump_json()",
        "",
        "class Exporter:",
        "    def export(self) -> dict:",
        "        from dataclasses import asdict",
        "        from pkg.factories import make_method_item",
        "        return asdict(make_method_item())",
        "",
        "def consume_if_branch(flag: bool) -> dict:",
        "    if flag:",
        "        from dataclasses import asdict",
        "        from pkg.factories import make_branch_item",
        "        return asdict(make_branch_item())",
        "    return {}",
        "",
        "def consume_try_block() -> dict:",
        "    try:",
        "        from dataclasses import asdict",
        "        from pkg.factories import make_try_item",
        "        return asdict(make_try_item())",
        "    except ValueError:",
        "        return {}",
        "",
        "async def consume_async() -> dict:",
        "    from dataclasses import asdict",
        "    from pkg.factories import make_async_item",
        "    return asdict(make_async_item())",
        "",
        "def consume_nested() -> dict:",
        "    def inner() -> dict:",
        "        from dataclasses import asdict",
        "        from pkg.factories import make_nested_item",
        "        return asdict(make_nested_item())",
        "    return inner()",
        "",
        "def consume_inline_builder() -> dict:",
        "    from dataclasses import asdict",
        "    from pkg.factories import ItemBuilder",
        "    b = ItemBuilder()",
        "    return asdict(b.build())",
        "",
      ].join("\n"),
      "src/cli.py": [
        "from pkg.consumers import (",
        "    Exporter,",
        "    consume_aliased,",
        "    consume_async,",
        "    consume_direct,",
        "    consume_direct_ctor,",
        "    consume_dotted,",
        "    consume_from_submod,",
        "    consume_if_branch,",
        "    consume_inline_builder,",
        "    consume_local_ann,",
        "    consume_mod_alias,",
        "    consume_nested,",
        "    consume_pydantic_dump,",
        "    consume_pydantic_json,",
        "    consume_relative,",
        "    consume_try_block,",
        ")",
        "",
        "def main() -> None:",
        "    consume_direct()",
        "    consume_aliased()",
        "    consume_mod_alias()",
        "    consume_dotted()",
        "    consume_relative()",
        "    consume_from_submod()",
        "    consume_direct_ctor()",
        "    consume_local_ann(None)",
        "    consume_pydantic_dump()",
        "    consume_pydantic_json()",
        "    Exporter().export()",
        "    consume_if_branch(True)",
        "    consume_try_block()",
        "    consume_async()",
        "    consume_nested()",
        "    consume_inline_builder()",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Models", rank: 0, globs: ["src/pkg/models.py"], allow: [] },
        { id: "L1_Factories", rank: 1, globs: ["src/pkg/factories.py"], allow: ["L0_Models"] },
        { id: "L2_Consumers", rank: 2, globs: ["src/pkg/**"], allow: ["L0_Models", "L1_Factories"] },
        { id: "L3_CLI", rank: 3, globs: ["src/cli.py"], allow: ["L0_Models", "L1_Factories", "L2_Consumers"] },
      ],
      entry_doors: ["src/cli.py"],
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models"],
      },
      hygiene: {
        strict_entry_doors: true,
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    const wof = res.violations.filter((v) => v.rule === "write_only_field");
    assert.equal(
      wof.length,
      1,
      `expected ONLY TrulyDeadModel.never_read_field to flag write_only_field, got: ${JSON.stringify(wof)}`,
    );
    assert.ok(
      wof[0]!.detail.includes("src/pkg/models.py:") && wof[0]!.detail.includes("'TrulyDeadModel.never_read_field'"),
      JSON.stringify(wof),
    );

    // Verify GraphIR callEdges also resolve across all inline-imported factory forms
    const graph = buildRepoGraph(dir, contract, { useCache: false });
    const hasEdge = (fromFn: string, toFn: string): boolean =>
      graph.callEdges.some(
        (ce) =>
          ce.fromFile === "src/pkg/consumers.py" &&
          ce.fromFn === fromFn &&
          ce.toFile === "src/pkg/factories.py" &&
          ce.toFn === toFn,
      );

    for (const [fromFn, toFn] of [
      ["consume_direct", "make_outer"],
      ["consume_aliased", "make_aliased"],
      ["consume_mod_alias", "make_mod_alias"],
      ["consume_dotted", "make_dotted"],
      ["consume_relative", "make_rel"],
      ["consume_from_submod", "make_submod"],
      ["consume_pydantic_dump", "make_pydantic_dump"],
      ["consume_pydantic_json", "make_pydantic_json"],
      ["Exporter.export", "make_method_item"],
      ["consume_if_branch", "make_branch_item"],
      ["consume_try_block", "make_try_item"],
      ["consume_async", "make_async_item"],
      ["inner", "make_nested_item"],
      ["consume_inline_builder", "ItemBuilder.build"],
    ] as const) {
      assert.ok(
        hasEdge(fromFn, toFn),
        `expected callEdge src/pkg/consumers.py::${fromFn} -> src/pkg/factories.py::${toFn}; edges=${JSON.stringify(graph.callEdges.filter((e) => e.fromFile === "src/pkg/consumers.py"))}`,
      );
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("REM-067 positive: inline cycle-breaking lazy import stays non-cycle (value: false, 0 cycle violations) while keeping callEdge", () => {
  const dir = makeTempDir("tectum-w5-py-inline-cyc-");
  try {
    writeFiles(dir, {
      "src/pkg/__init__.py": "",
      "src/pkg/cyc_a.py": [
        "from pkg.cyc_b import b_fn",
        "",
        "def a_fn() -> int:",
        "    return b_fn() + 1",
        "",
      ].join("\n"),
      "src/pkg/cyc_b.py": [
        "def b_fn() -> int:",
        "    return 10",
        "",
        "def lazy_back() -> int:",
        "    from pkg.cyc_a import a_fn",
        "    return a_fn()",
        "",
      ].join("\n"),
      "src/cli.py": [
        "from pkg.cyc_a import a_fn",
        "from pkg.cyc_b import lazy_back",
        "",
        "def main() -> int:",
        "    return a_fn() + lazy_back()",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Pkg", rank: 0, globs: ["src/pkg/**"], allow: [] },
        { id: "L1_CLI", rank: 1, globs: ["src/cli.py"], allow: ["L0_Pkg"] },
      ],
      allowed_cycles: [],
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    assert.equal(res.ok, true, JSON.stringify(res.violations));
    assert.deepEqual(res.violations.filter((v) => v.rule === "cycle"), []);

    const graph = buildRepoGraph(dir, contract, { useCache: false });
    const lazyEdge = graph.edges.find((e) => e.from === "src/pkg/cyc_b.py" && e.to === "src/pkg/cyc_a.py");
    assert.ok(lazyEdge, `expected edge cyc_b -> cyc_a: ${JSON.stringify(graph.edges)}`);
    assert.equal(lazyEdge.value, false, `inline lazy import must remain non-value edge (value: false): ${JSON.stringify(lazyEdge)}`);
    assert.ok(
      graph.callEdges.some(
        (ce) =>
          ce.fromFile === "src/pkg/cyc_b.py" &&
          ce.fromFn === "lazy_back" &&
          ce.toFile === "src/pkg/cyc_a.py" &&
          ce.toFn === "a_fn",
      ),
      JSON.stringify(graph.callEdges),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("REM-067 adversarial fail-closed: unserialized inline factory, same-name scope collisions (fn, mod alias, model, top-level shadow), param/local/nested shadowing, and dead library main()/__main__ under strict_entry_doors", () => {
  const dir = makeTempDir("tectum-w5-py-inline-neg-");
  try {
    writeFiles(dir, {
      "src/pkg/__init__.py": "",
      "src/pkg/unser.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class UnserModel:",
        "    unser_secret: int",
        "",
        "def make_unser() -> UnserModel:",
        "    return UnserModel(unser_secret=42)",
        "",
      ].join("\n"),
      "src/pkg/mod_a.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class ModelA:",
        "    secret_a: int",
        "",
        "@dataclass",
        "class CollideDto:",
        "    a_only: int",
        "",
        "def make_item() -> ModelA:",
        "    return ModelA(secret_a=1)",
        "",
      ].join("\n"),
      "src/pkg/mod_b.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class ModelB:",
        "    secret_b: int",
        "",
        "@dataclass",
        "class CollideDto:",
        "    b_only: int",
        "",
        "def make_item() -> ModelB:",
        "    return ModelB(secret_b=2)",
        "",
      ].join("\n"),
      "src/pkg/mod_c.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class ModelC:",
        "    secret_c: int",
        "",
        "def make_mod_item() -> ModelC:",
        "    return ModelC(secret_c=3)",
        "",
      ].join("\n"),
      "src/pkg/mod_d.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class ModelD:",
        "    secret_d: int",
        "",
        "def make_mod_item() -> ModelD:",
        "    return ModelD(secret_d=4)",
        "",
      ].join("\n"),
      "src/pkg/top_shadow_a.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class TopShadowedModel:",
        "    top_only_field: int",
        "",
        "def make_shadowed() -> TopShadowedModel:",
        "    return TopShadowedModel(top_only_field=1)",
        "",
      ].join("\n"),
      "src/pkg/top_shadow_b.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class InlineWinnerModel:",
        "    inline_winner_field: int",
        "",
        "def make_shadowed() -> InlineWinnerModel:",
        "    return InlineWinnerModel(inline_winner_field=2)",
        "",
      ].join("\n"),
      "src/pkg/shadow_models.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class ParamShadowModel:",
        "    p_field: int",
        "",
        "@dataclass",
        "class LocalShadowModel:",
        "    l_field: int",
        "",
        "@dataclass",
        "class OuterInlineShadowModel:",
        "    o_field: int",
        "",
        "@dataclass",
        "class ModParamShadowModel:",
        "    mp_field: int",
        "",
        "@dataclass",
        "class AsdictShadowModel:",
        "    ad_field: int",
        "",
        "def make_param_shadow() -> ParamShadowModel:",
        "    return ParamShadowModel(p_field=1)",
        "",
        "def make_local_shadow() -> LocalShadowModel:",
        "    return LocalShadowModel(l_field=2)",
        "",
        "def make_outer_shadow() -> OuterInlineShadowModel:",
        "    return OuterInlineShadowModel(o_field=3)",
        "",
        "def make_mod_param_shadow() -> ModParamShadowModel:",
        "    return ModParamShadowModel(mp_field=4)",
        "",
        "def make_asdict_shadow() -> AsdictShadowModel:",
        "    return AsdictShadowModel(ad_field=5)",
        "",
      ].join("\n"),
      "src/pkg/dead_models.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class DeadMainModel:",
        "    dead_main_field: int",
        "",
        "@dataclass",
        "class DeadGuardModel:",
        "    dead_guard_field: int",
        "",
        "def make_dead_main() -> DeadMainModel:",
        "    return DeadMainModel(dead_main_field=1)",
        "",
        "def make_dead_guard() -> DeadGuardModel:",
        "    return DeadGuardModel(dead_guard_field=2)",
        "",
      ].join("\n"),
      "src/pkg/dead_lib.py": [
        "def main() -> dict:",
        "    from dataclasses import asdict",
        "    from pkg.dead_models import make_dead_main",
        "    return asdict(make_dead_main())",
        "",
        "if __name__ == '__main__':",
        "    from dataclasses import asdict",
        "    from pkg.dead_models import make_dead_guard",
        "    asdict(make_dead_guard())",
        "",
      ].join("\n"),
      "src/pkg/consumer.py": [
        "import pkg.shadow_models as sm",
        "from pkg.shadow_models import make_local_shadow, make_param_shadow",
        "from pkg.top_shadow_a import make_shadowed",
        "",
        "def unserialized_inline() -> object:",
        "    from pkg.unser import make_unser",
        "    r = make_unser()",
        "    return r",
        "",
        "def fn_a() -> dict:",
        "    from dataclasses import asdict",
        "    from pkg.mod_a import make_item",
        "    return asdict(make_item())",
        "",
        "def fn_b() -> object:",
        "    from pkg.mod_b import make_item",
        "    return make_item()",
        "",
        "def fn_mod_c() -> dict:",
        "    from dataclasses import asdict",
        "    import pkg.mod_c as m",
        "    return asdict(m.make_mod_item())",
        "",
        "def fn_mod_d() -> object:",
        "    import pkg.mod_d as m",
        "    return m.make_mod_item()",
        "",
        "def fn_dto_a() -> dict:",
        "    from dataclasses import asdict",
        "    from pkg.mod_a import CollideDto",
        "    return asdict(CollideDto(a_only=1))",
        "",
        "def fn_dto_b() -> object:",
        "    from pkg.mod_b import CollideDto",
        "    return CollideDto(b_only=2)",
        "",
        "def fn_inline_shadows_top() -> dict:",
        "    from dataclasses import asdict",
        "    from pkg.top_shadow_b import make_shadowed",
        "    return asdict(make_shadowed())",
        "",
        "def fn_calls_top_unserialized() -> object:",
        "    return make_shadowed()",
        "",
        "def shadow_param(make_param_shadow: object) -> dict:",
        "    from dataclasses import asdict",
        "    return asdict(make_param_shadow())  # type: ignore[operator]",
        "",
        "def shadow_local() -> dict:",
        "    from dataclasses import asdict",
        "    make_local_shadow = lambda: {}",
        "    return asdict(make_local_shadow())",
        "",
        "def shadow_outer_inline() -> object:",
        "    from pkg.shadow_models import make_outer_shadow",
        "    def inner(make_outer_shadow: object) -> dict:",
        "        from dataclasses import asdict",
        "        return asdict(make_outer_shadow())  # type: ignore[operator]",
        "    return inner",
        "",
        "def shadow_mod_param(sm: object) -> dict:",
        "    from dataclasses import asdict",
        "    return asdict(sm.make_mod_param_shadow())  # type: ignore[attr-defined]",
        "",
        "def shadow_asdict_param(asdict: object) -> dict:",
        "    from pkg.shadow_models import make_asdict_shadow",
        "    return asdict(make_asdict_shadow())  # type: ignore[operator]",
        "",
      ].join("\n"),
      "src/cli.py": [
        "from pkg.consumer import (",
        "    fn_a,",
        "    fn_b,",
        "    fn_calls_top_unserialized,",
        "    fn_dto_a,",
        "    fn_dto_b,",
        "    fn_inline_shadows_top,",
        "    fn_mod_c,",
        "    fn_mod_d,",
        "    shadow_asdict_param,",
        "    shadow_local,",
        "    shadow_mod_param,",
        "    shadow_outer_inline,",
        "    shadow_param,",
        "    unserialized_inline,",
        ")",
        "",
        "def main() -> None:",
        "    unserialized_inline()",
        "    fn_a()",
        "    fn_b()",
        "    fn_mod_c()",
        "    fn_mod_d()",
        "    fn_dto_a()",
        "    fn_dto_b()",
        "    fn_inline_shadows_top()",
        "    fn_calls_top_unserialized()",
        "    shadow_param(lambda: {})",
        "    shadow_local()",
        "    shadow_outer_inline()",
        "    shadow_mod_param(object())",
        "    shadow_asdict_param(lambda x: {})",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        {
          id: "L0_Models",
          rank: 0,
          globs: [
            "src/pkg/unser.py",
            "src/pkg/mod_a.py",
            "src/pkg/mod_b.py",
            "src/pkg/mod_c.py",
            "src/pkg/mod_d.py",
            "src/pkg/top_shadow_a.py",
            "src/pkg/top_shadow_b.py",
            "src/pkg/shadow_models.py",
            "src/pkg/dead_models.py",
          ],
          allow: [],
        },
        { id: "L1_App", rank: 1, globs: ["src/pkg/**"], allow: ["L0_Models"] },
        { id: "L2_CLI", rank: 2, globs: ["src/cli.py"], allow: ["L0_Models", "L1_App"] },
      ],
      entry_doors: ["src/cli.py"],
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models", "L1_App"],
      },
      hygiene: {
        strict_entry_doors: true,
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    const wof = res.violations.filter((v) => v.rule === "write_only_field");
    const details = wof.map((v) => v.detail);

    // Serialized models MUST have 0 violations
    for (const liveSym of ["ModelA.secret_a", "ModelC.secret_c", "CollideDto.a_only", "InlineWinnerModel.inline_winner_field"]) {
      assert.ok(
        !details.some((d) => d.includes(`'${liveSym}'`)),
        `expected '${liveSym}' to be serialized (0 write_only_field), got: ${JSON.stringify(details)}`,
      );
    }

    // All unserialized / scope-colliding / shadowed / dead-main models MUST STILL flag write_only_field
    const mustFlag: readonly [string, string][] = [
      ["src/pkg/unser.py", "UnserModel.unser_secret"],
      ["src/pkg/mod_b.py", "ModelB.secret_b"],
      ["src/pkg/mod_d.py", "ModelD.secret_d"],
      ["src/pkg/mod_b.py", "CollideDto.b_only"],
      ["src/pkg/top_shadow_a.py", "TopShadowedModel.top_only_field"],
      ["src/pkg/shadow_models.py", "ParamShadowModel.p_field"],
      ["src/pkg/shadow_models.py", "LocalShadowModel.l_field"],
      ["src/pkg/shadow_models.py", "OuterInlineShadowModel.o_field"],
      ["src/pkg/shadow_models.py", "ModParamShadowModel.mp_field"],
      ["src/pkg/shadow_models.py", "AsdictShadowModel.ad_field"],
      ["src/pkg/dead_models.py", "DeadMainModel.dead_main_field"],
      ["src/pkg/dead_models.py", "DeadGuardModel.dead_guard_field"],
    ];
    for (const [file, sym] of mustFlag) {
      assert.ok(
        details.some((d) => d.includes(`${file}:`) && d.includes(`'${sym}'`)),
        `expected write_only_field for ${file} '${sym}', got: ${JSON.stringify(details)}`,
      );
    }
    assert.equal(wof.length, mustFlag.length, `unexpected extra write_only_field violations: ${JSON.stringify(details)}`);

    // Exception suppression + stale_exception when inline serializer resolves write_only_field
    const withExc = evaluateContract(
      dir,
      {
        ...contract,
        exceptions: {
          write_only_fields: [
            { file: "src/pkg/unser.py", symbol: "UnserModel.unser_secret", reason: "pending serializer" },
            { file: "src/pkg/mod_a.py", symbol: "ModelA.secret_a", reason: "stale after inline asdict" },
          ],
        },
      },
      { useCache: false },
    );
    assert.ok(
      !withExc.violations.some((v) => v.rule === "write_only_field" && v.detail.includes("'UnserModel.unser_secret'")),
      JSON.stringify(withExc.violations),
    );
    assert.ok(
      withExc.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("write_only_fields")),
      `expected stale_exception for already-serialized ModelA.secret_a: ${JSON.stringify(withExc.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("REM-067 inline broken_call, broken_import (with exception + stale_exception), and fnNonCallRefs unused_export negative control", () => {
  const dir = makeTempDir("tectum-w5-py-inline-checks-");
  try {
    writeFiles(dir, {
      "src/pkg/__init__.py": "",
      "src/pkg/target_a.py": [
        "def calc(alpha: int) -> int:",
        "    return alpha",
        "",
      ].join("\n"),
      "src/pkg/target_b.py": [
        "def calc(beta: int) -> int:",
        "    return beta",
        "",
      ].join("\n"),
      "src/pkg/other.py": [
        "def dup_fn() -> int:",
        "    return 10",
        "",
        "def other_source() -> int:",
        "    return 20",
        "",
      ].join("\n"),
      "src/pkg/callers.py": [
        "from pkg.target_a import calc",
        "",
        "def top_good() -> int:",
        "    return calc(alpha=1)",
        "",
        "def bad_direct() -> int:",
        "    from pkg.target_a import calc",
        "    return calc(nonexistent_kw=1)",
        "",
        "def bad_alias() -> int:",
        "    from pkg.target_a import calc as c",
        "    return c(bad_kw=2)",
        "",
        "def bad_mod_alias() -> int:",
        "    import pkg.target_a as ta",
        "    return ta.calc(wrong_kw=3)",
        "",
        "def good_scope_a() -> int:",
        "    from pkg.target_a import calc",
        "    return calc(alpha=1)",
        "",
        "def good_scope_b() -> int:",
        "    from pkg.target_b import calc",
        "    return calc(beta=2)",
        "",
        "def bad_scope_collision() -> int:",
        "    from pkg.target_b import calc",
        "    return calc(alpha=1)",
        "",
        "def bad_inline_import() -> object:",
        "    from pkg.target_a import missing_symbol",
        "    return missing_symbol",
        "",
      ].join("\n"),
      "src/pkg/service.py": [
        "def dup_fn() -> int:",
        "    return 1",
        "",
        "def aliased_shadow() -> int:",
        "    return 2",
        "",
        "def live_local_cb() -> int:",
        "    return 3",
        "",
        "def live_non_call() -> object:",
        "    from pkg.other import dup_fn",
        "    return dup_fn",
        "",
        "def live_aliased_non_call() -> object:",
        "    from pkg.other import other_source as aliased_shadow",
        "    return aliased_shadow",
        "",
        "def live_call() -> int:",
        "    from pkg.other import dup_fn",
        "    return dup_fn()",
        "",
        "def live_uses_local_cb() -> object:",
        "    return live_local_cb",
        "",
      ].join("\n"),
      "src/cli.py": [
        "from pkg.callers import (",
        "    bad_alias,",
        "    bad_direct,",
        "    bad_inline_import,",
        "    bad_mod_alias,",
        "    bad_scope_collision,",
        "    good_scope_a,",
        "    good_scope_b,",
        "    top_good,",
        ")",
        "from pkg.service import live_aliased_non_call, live_call, live_non_call, live_uses_local_cb",
        "",
        "def main() -> None:",
        "    top_good()",
        "    bad_direct()",
        "    bad_alias()",
        "    bad_mod_alias()",
        "    good_scope_a()",
        "    good_scope_b()",
        "    bad_scope_collision()",
        "    bad_inline_import()",
        "    live_non_call()",
        "    live_aliased_non_call()",
        "    live_call()",
        "    live_uses_local_cb()",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Lib", rank: 0, globs: ["src/pkg/target_a.py", "src/pkg/target_b.py", "src/pkg/other.py"], allow: [] },
        { id: "L1_Svc", rank: 1, globs: ["src/pkg/**"], allow: ["L0_Lib"] },
        { id: "L2_CLI", rank: 2, globs: ["src/cli.py"], allow: ["L0_Lib", "L1_Svc"] },
      ],
      entry_doors: ["src/cli.py"],
      hygiene: {
        strict_entry_doors: true,
        forbid_broken_calls: true,
        forbid_broken_imports: true,
        forbid_unused_exports_layers: ["L0_Lib", "L1_Svc"],
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });

    // 1. Inline broken_call catches direct, aliased, module-aliased, and top-level-shadowing scope collision (while valid calls pass)
    const bc = res.violations.filter((v) => v.rule === "broken_call");
    assert.equal(bc.length, 4, `expected exactly 4 broken_call violations, got: ${JSON.stringify(bc)}`);
    assert.ok(bc.some((v) => v.detail.includes("nonexistent_kw") && v.detail.includes("src/pkg/target_a.py")), JSON.stringify(bc));
    assert.ok(bc.some((v) => v.detail.includes("bad_kw") && v.detail.includes("src/pkg/target_a.py")), JSON.stringify(bc));
    assert.ok(bc.some((v) => v.detail.includes("wrong_kw") && v.detail.includes("src/pkg/target_a.py")), JSON.stringify(bc));
    assert.ok(bc.some((v) => v.detail.includes("alpha") && v.detail.includes("src/pkg/target_b.py")), JSON.stringify(bc));

    // 2. Inline broken_import catches missing_symbol from src/pkg/target_a.py
    const bi = res.violations.filter((v) => v.rule === "broken_import");
    assert.equal(bi.length, 1, `expected exactly 1 broken_import violation, got: ${JSON.stringify(bi)}`);
    assert.ok(
      bi[0]!.detail.includes("src/pkg/callers.py:") &&
        bi[0]!.detail.includes("'missing_symbol'") &&
        bi[0]!.detail.includes("'src/pkg/target_a.py'"),
      JSON.stringify(bi),
    );

    // 3. fnNonCallRefs / call shadowing: inline import aliasing a same-named module-level function MUST NOT mark unused module-level function live
    const ue = res.violations.filter((v) => v.rule === "unused_export");
    assert.ok(
      ue.some((v) => v.detail.includes("src/pkg/service.py:") && v.detail.includes("'dup_fn'")),
      `expected src/pkg/service.py::dup_fn to flag unused_export, got: ${JSON.stringify(ue)}`,
    );
    assert.ok(
      ue.some((v) => v.detail.includes("src/pkg/service.py:") && v.detail.includes("'aliased_shadow'")),
      `expected src/pkg/service.py::aliased_shadow to flag unused_export, got: ${JSON.stringify(ue)}`,
    );
    assert.ok(
      !ue.some((v) => v.detail.includes("'live_local_cb'")),
      `expected genuinely referenced local callback live_local_cb to stay live: ${JSON.stringify(ue)}`,
    );
    assert.ok(
      !ue.some((v) => v.detail.includes("src/pkg/other.py:")),
      `expected src/pkg/other.py exports to be live via inline imports, got: ${JSON.stringify(ue)}`,
    );

    // 4. broken_import exception suppression + stale_exception once fixed
    const suppressed = evaluateContract(
      dir,
      {
        ...contract,
        exceptions: {
          broken_imports: [{ file: "src/pkg/callers.py", symbol: "missing_symbol", reason: "temp" }],
        },
      },
      { useCache: false },
    );
    assert.deepEqual(suppressed.violations.filter((v) => v.rule === "broken_import"), []);
    assert.deepEqual(suppressed.violations.filter((v) => v.rule === "stale_exception"), []);

    // Fix the inline import while keeping the exception -> stale_exception MUST fire
    writeFiles(dir, {
      "src/pkg/callers.py": fs
        .readFileSync(path.join(dir, "src/pkg/callers.py"), "utf-8")
        .replace("from pkg.target_a import missing_symbol\n    return missing_symbol", "from pkg.target_a import calc\n    return calc(alpha=1)"),
    });
    const stale = evaluateContract(
      dir,
      {
        ...contract,
        exceptions: {
          broken_imports: [{ file: "src/pkg/callers.py", symbol: "missing_symbol", reason: "temp" }],
        },
      },
      { useCache: false },
    );
    assert.ok(
      stale.violations.some((v) => v.rule === "stale_exception" && v.detail.includes("broken_imports")),
      `expected stale_exception for fixed inline broken_import: ${JSON.stringify(stale.violations)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("REM-067 HIGH-1: function- & method-scoped `if TYPE_CHECKING:` marks typeOnly: true, emits 0 runtime callEdges, 0 inline_import FP, and still catches write_only_field & unused_export", () => {
  const dir = makeTempDir("tectum-w5-py-high1-tc-");
  try {
    writeFiles(dir, {
      "src/pkg/__init__.py": "",
      "src/pkg/models.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class LiveNormal:",
        "    live_val: int",
        "",
        "@dataclass",
        "class TcSecret:",
        "    secret_field: int",
        "",
        "@dataclass",
        "class TcMethodSecret:",
        "    method_secret_field: int",
        "",
        "def make_tc_secret() -> TcSecret:",
        "    return TcSecret(secret_field=1)",
        "",
        "def make_tc_method_secret() -> TcMethodSecret:",
        "    return TcMethodSecret(method_secret_field=2)",
        "",
      ].join("\n"),
      "src/pkg/tc_consumer.py": [
        "from dataclasses import asdict",
        "from typing import TYPE_CHECKING",
        "from pkg.models import LiveNormal",
        "",
        "def run_tc(x: LiveNormal) -> dict:",
        "    if TYPE_CHECKING:",
        "        from pkg.models import TcSecret, make_tc_secret",
        "        _y: TcSecret = make_tc_secret()",
        "    return asdict(x)",
        "",
        "class TcService:",
        "    def handle(self, x: LiveNormal) -> dict:",
        "        if TYPE_CHECKING:",
        "            from pkg.models import TcMethodSecret, make_tc_method_secret",
        "            _z: TcMethodSecret = make_tc_method_secret()",
        "        return asdict(x)",
        "",
      ].join("\n"),
      "src/cli.py": [
        "from pkg.models import LiveNormal",
        "from pkg.tc_consumer import TcService, run_tc",
        "",
        "def main() -> None:",
        "    run_tc(LiveNormal(live_val=1))",
        "    TcService().handle(LiveNormal(live_val=2))",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Models", rank: 0, globs: ["src/pkg/models.py"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/pkg/**"], allow: ["L0_Models"] },
        { id: "L2_CLI", rank: 2, globs: ["src/cli.py"], allow: ["L0_Models", "L1_App"] },
      ],
      entry_doors: ["src/cli.py"],
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models"],
      },
      hygiene: {
        strict_entry_doors: true,
        forbid_inline_imports_layers: ["L1_App"],
        forbid_unused_exports_layers: ["L0_Models"],
      },
    };

    const graph = buildRepoGraph(dir, contract, { useCache: false });
    const tcFile = graph.files["src/pkg/tc_consumer.py"]!;
    const localImps = tcFile.imports.filter((imp) => imp.local);
    assert.equal(localImps.length, 2, `expected 2 local TYPE_CHECKING imports: ${JSON.stringify(localImps)}`);
    for (const imp of localImps) {
      assert.equal(imp.typeOnly, true, `expected typeOnly: true on local TYPE_CHECKING import: ${JSON.stringify(imp)}`);
    }

    // 0 runtime callEdges to make_tc_secret / make_tc_method_secret
    const tcCallEdges = graph.callEdges.filter(
      (ce) =>
        ce.fromFile === "src/pkg/tc_consumer.py" &&
        ce.toFile === "src/pkg/models.py" &&
        (ce.toFn === "make_tc_secret" || ce.toFn === "make_tc_method_secret"),
    );
    assert.deepEqual(tcCallEdges, [], `expected 0 runtime callEdges inside TYPE_CHECKING: ${JSON.stringify(tcCallEdges)}`);

    const res = evaluateContract(dir, contract, { useCache: false });
    // 0 false-positive inline_import violations
    assert.deepEqual(
      res.violations.filter((v) => v.rule === "inline_import"),
      [],
      JSON.stringify(res.violations),
    );
    // write_only_field still flags TcSecret.secret_field and TcMethodSecret.method_secret_field (not LiveNormal)
    const wof = res.violations.filter((v) => v.rule === "write_only_field");
    assert.ok(wof.some((v) => v.detail.includes("'TcSecret.secret_field'")), JSON.stringify(wof));
    assert.ok(wof.some((v) => v.detail.includes("'TcMethodSecret.method_secret_field'")), JSON.stringify(wof));
    assert.ok(!wof.some((v) => v.detail.includes("'LiveNormal.live_val'")), JSON.stringify(wof));
    assert.equal(wof.length, 2, JSON.stringify(wof));

    // unused_export still flags make_tc_secret and make_tc_method_secret
    const ue = res.violations.filter((v) => v.rule === "unused_export");
    assert.ok(ue.some((v) => v.detail.includes("'make_tc_secret'")), JSON.stringify(ue));
    assert.ok(ue.some((v) => v.detail.includes("'make_tc_method_secret'")), JSON.stringify(ue));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("REM-067 HIGH-2: nested function lexical scope isolation (`outer.<locals>.inner`) isolates serializers, broken_call, callEdges, and nested inline class builder", () => {
  const dir = makeTempDir("tectum-w5-py-high2-nested-");
  try {
    writeFiles(dir, {
      "src/pkg/__init__.py": "",
      "src/pkg/models.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class OuterDead:",
        "    outer_dead: int",
        "",
        "@dataclass",
        "class InnerLive:",
        "    inner_live: int",
        "",
        "@dataclass",
        "class NestedBuilderItem:",
        "    nb_live_field: int",
        "",
        "def make_outer() -> OuterDead:",
        "    return OuterDead(outer_dead=1)",
        "",
        "def make_inner() -> InnerLive:",
        "    return InnerLive(inner_live=2)",
        "",
        "class NestedBuilder:",
        "    def build(self) -> NestedBuilderItem:",
        "        return NestedBuilderItem(nb_live_field=3)",
        "",
      ].join("\n"),
      "src/pkg/mod_a.py": [
        "def calc(alpha: int) -> int:",
        "    return alpha",
        "",
      ].join("\n"),
      "src/pkg/mod_b.py": [
        "def calc(beta: int) -> int:",
        "    return beta",
        "",
      ].join("\n"),
      "src/pkg/nested_app.py": [
        "def outer_ser_iso() -> dict:",
        "    from pkg.models import make_outer",
        "    _dead = make_outer()",
        "    def inner() -> dict:",
        "        from dataclasses import asdict",
        "        from pkg.models import make_inner",
        "        return asdict(make_inner())",
        "    return inner()",
        "",
        "def outer_calc_iso() -> int:",
        "    from pkg.mod_a import calc",
        "    def inner() -> int:",
        "        from pkg.mod_b import calc",
        "        return calc(beta=1)",
        "    return inner() + calc(alpha=2)",
        "",
        "def outer_calc_bad() -> int:",
        "    from pkg.mod_a import calc",
        "    def inner() -> int:",
        "        from pkg.mod_b import calc",
        "        return calc(beta=1)",
        "    return inner() + calc(beta=9)",
        "",
        "def outer_nested_builder() -> dict:",
        "    def inner() -> dict:",
        "        from dataclasses import asdict",
        "        from pkg.models import NestedBuilder",
        "        b = NestedBuilder()",
        "        return asdict(b.build())",
        "    return inner()",
        "",
      ].join("\n"),
      "src/cli.py": [
        "from pkg.nested_app import outer_calc_bad, outer_calc_iso, outer_nested_builder, outer_ser_iso",
        "",
        "def main() -> None:",
        "    outer_ser_iso()",
        "    outer_calc_iso()",
        "    outer_calc_bad()",
        "    outer_nested_builder()",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Models", rank: 0, globs: ["src/pkg/models.py", "src/pkg/mod_a.py", "src/pkg/mod_b.py"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/pkg/**"], allow: ["L0_Models"] },
        { id: "L2_CLI", rank: 2, globs: ["src/cli.py"], allow: ["L0_Models", "L1_App"] },
      ],
      entry_doors: ["src/cli.py"],
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models"],
      },
      hygiene: {
        strict_entry_doors: true,
        forbid_broken_calls: true,
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });

    // 1. Nested serializer in inner() MUST NOT leak to outer_ser_iso()'s OuterDead, while InnerLive & NestedBuilderItem have 0 FP
    const wof = res.violations.filter((v) => v.rule === "write_only_field");
    assert.equal(wof.length, 1, `expected ONLY OuterDead.outer_dead to flag write_only_field: ${JSON.stringify(wof)}`);
    assert.ok(wof[0]!.detail.includes("'OuterDead.outer_dead'"), JSON.stringify(wof));

    // 2. outer_calc_iso has 0 broken_call (inner's mod_b.calc does NOT leak into outer's post-inner calc(alpha=2)),
    // while outer_calc_bad's calc(beta=9) DOES flag broken_call against mod_a.py!
    const bc = res.violations.filter((v) => v.rule === "broken_call");
    assert.equal(bc.length, 1, `expected exactly 1 broken_call (outer_calc_bad), got: ${JSON.stringify(bc)}`);
    assert.ok(bc[0]!.detail.includes("beta") && bc[0]!.detail.includes("src/pkg/mod_a.py"), JSON.stringify(bc));

    // 3. GraphIR callEdges resolve outer_calc_iso -> mod_a.py::calc AND nested inner -> mod_b.py::calc
    const graph = buildRepoGraph(dir, contract, { useCache: false });
    assert.ok(
      graph.callEdges.some(
        (ce) =>
          ce.fromFile === "src/pkg/nested_app.py" &&
          ce.fromFn === "outer_calc_iso" &&
          ce.toFile === "src/pkg/mod_a.py" &&
          ce.toFn === "calc",
      ),
      `expected outer_calc_iso -> mod_a.py::calc: ${JSON.stringify(graph.callEdges)}`,
    );
    assert.ok(
      graph.callEdges.some(
        (ce) =>
          ce.fromFile === "src/pkg/nested_app.py" &&
          ce.fromFn === "inner" &&
          ce.fromScope === "outer_calc_iso.<locals>.inner" &&
          ce.toFile === "src/pkg/mod_b.py" &&
          ce.toFn === "calc",
      ),
      `expected outer_calc_iso.<locals>.inner -> mod_b.py::calc: ${JSON.stringify(graph.callEdges)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("REM-067 HIGH-3: inline import shadowing blocks fallthrough to top-level symbol or model (external alias & non-model function)", () => {
  const dir = makeTempDir("tectum-w5-py-high3-shadow-");
  try {
    writeFiles(dir, {
      "src/pkg/__init__.py": "",
      "src/pkg/models.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class ShadowedSecret:",
        "    shadowed_field: int",
        "",
        "@dataclass",
        "class TargetDto:",
        "    dto_dead_field: int",
        "",
        "def make_secret() -> ShadowedSecret:",
        "    return ShadowedSecret(shadowed_field=1)",
        "",
      ].join("\n"),
      "src/pkg/mod_a.py": [
        "def TargetDto() -> dict:",
        "    return {}",
        "",
      ].join("\n"),
      "src/pkg/caller.py": [
        "from dataclasses import asdict",
        "from pkg.models import TargetDto, make_secret",
        "",
        "def run_shadow_ext() -> dict:",
        "    from json import dumps as make_secret",
        "    return asdict(make_secret({}))  # type: ignore[arg-type]",
        "",
        "def run_shadow_dto() -> dict:",
        "    from pkg.mod_a import TargetDto",
        "    return asdict(TargetDto())  # type: ignore[arg-type]",
        "",
      ].join("\n"),
      "src/cli.py": [
        "from pkg.caller import run_shadow_dto, run_shadow_ext",
        "",
        "def main() -> None:",
        "    run_shadow_ext()",
        "    run_shadow_dto()",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Models", rank: 0, globs: ["src/pkg/models.py", "src/pkg/mod_a.py"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/pkg/**"], allow: ["L0_Models"] },
        { id: "L2_CLI", rank: 2, globs: ["src/cli.py"], allow: ["L0_Models", "L1_App"] },
      ],
      entry_doors: ["src/cli.py"],
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models"],
      },
      hygiene: {
        strict_entry_doors: true,
        forbid_unused_exports_layers: ["L0_Models", "L1_App"],
      },
    };

    const graph = buildRepoGraph(dir, contract, { useCache: false });
    const bogusEdges = graph.callEdges.filter(
      (ce) => ce.fromFile === "src/pkg/caller.py" && ce.toFile === "src/pkg/models.py" && ce.toFn === "make_secret",
    );
    assert.deepEqual(bogusEdges, [], `expected 0 bogus callEdges to shadowed make_secret: ${JSON.stringify(bogusEdges)}`);

    const res = evaluateContract(dir, contract, { useCache: false });
    const wof = res.violations.filter((v) => v.rule === "write_only_field");
    assert.ok(wof.some((v) => v.detail.includes("'ShadowedSecret.shadowed_field'")), JSON.stringify(wof));
    assert.ok(wof.some((v) => v.detail.includes("'TargetDto.dto_dead_field'")), JSON.stringify(wof));
    assert.equal(wof.length, 2, JSON.stringify(wof));

    const ue = res.violations.filter((v) => v.rule === "unused_export");
    assert.ok(ue.some((v) => v.detail.includes("src/pkg/models.py:") && v.detail.includes("'make_secret'")), JSON.stringify(ue));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("REM-067 HIGH-4: serializer detection respects shadowing of `dataclasses` param, nested `asdict` param, and comprehension target `asdict`", () => {
  const dir = makeTempDir("tectum-w5-py-high4-ser-");
  try {
    writeFiles(dir, {
      "src/pkg/__init__.py": "",
      "src/pkg/models.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class DcShadowModel:",
        "    dc_field: int",
        "",
        "@dataclass",
        "class NestedAsdictModel:",
        "    na_field: int",
        "",
        "@dataclass",
        "class CompAsdictModel:",
        "    ca_field: int",
        "",
        "@dataclass",
        "class RealSerModel:",
        "    real_field: int",
        "",
        "def make_dc() -> DcShadowModel:",
        "    return DcShadowModel(dc_field=1)",
        "",
        "def make_na() -> NestedAsdictModel:",
        "    return NestedAsdictModel(na_field=2)",
        "",
        "def make_ca() -> CompAsdictModel:",
        "    return CompAsdictModel(ca_field=3)",
        "",
        "def make_real() -> RealSerModel:",
        "    return RealSerModel(real_field=4)",
        "",
      ].join("\n"),
      "src/pkg/ser_shadow.py": [
        "import dataclasses",
        "from dataclasses import asdict",
        "from pkg.models import make_ca, make_dc, make_na, make_real",
        "",
        "def f_shadow_dc(dataclasses: object) -> object:",
        "    return dataclasses.asdict(make_dc())  # type: ignore[attr-defined]",
        "",
        "def f_shadow_nested_asdict() -> object:",
        "    from dataclasses import asdict",
        "    def inner(asdict: object) -> object:",
        "        return asdict(make_na())  # type: ignore[operator]",
        "    return inner",
        "",
        "def f_shadow_comp_asdict(items: list) -> list:",
        "    return [asdict(make_ca()) for asdict in items]",
        "",
        "def f_real_ser() -> dict:",
        "    return asdict(make_real())",
        "",
      ].join("\n"),
      "src/cli.py": [
        "from pkg.ser_shadow import f_real_ser, f_shadow_comp_asdict, f_shadow_dc, f_shadow_nested_asdict",
        "",
        "def main() -> None:",
        "    f_shadow_dc(object())",
        "    f_shadow_nested_asdict()",
        "    f_shadow_comp_asdict([])",
        "    f_real_ser()",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        { id: "L0_Models", rank: 0, globs: ["src/pkg/models.py"], allow: [] },
        { id: "L1_App", rank: 1, globs: ["src/pkg/**"], allow: ["L0_Models"] },
        { id: "L2_CLI", rank: 2, globs: ["src/cli.py"], allow: ["L0_Models", "L1_App"] },
      ],
      entry_doors: ["src/cli.py"],
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models"],
      },
      hygiene: {
        strict_entry_doors: true,
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    const wof = res.violations.filter((v) => v.rule === "write_only_field");
    assert.ok(wof.some((v) => v.detail.includes("'DcShadowModel.dc_field'")), JSON.stringify(wof));
    assert.ok(wof.some((v) => v.detail.includes("'NestedAsdictModel.na_field'")), JSON.stringify(wof));
    assert.ok(wof.some((v) => v.detail.includes("'CompAsdictModel.ca_field'")), JSON.stringify(wof));
    assert.ok(!wof.some((v) => v.detail.includes("'RealSerModel.real_field'")), JSON.stringify(wof));
    assert.equal(wof.length, 3, JSON.stringify(wof));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("REM-067 MEDIUM-2: per-scope importedFiles/imp_mods isolation and importlib.import_module scope isolation", () => {
  const dir = makeTempDir("tectum-w5-py-med2-iso-");
  try {
    writeFiles(dir, {
      "src/pkg/__init__.py": "",
      "src/pkg/builder_a.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class ModelA:",
        "    a_dead_field: int",
        "",
        "class BuilderA:",
        "    def assemble(self) -> ModelA:",
        "        return ModelA(a_dead_field=1)",
        "",
      ].join("\n"),
      "src/pkg/builder_b.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class ModelB:",
        "    b_val: int",
        "",
        "class BuilderB:",
        "    def assemble(self) -> ModelB:",
        "        return ModelB(b_val=2)",
        "",
      ].join("\n"),
      "src/pkg/svc_mod.py": [
        "class Svc:",
        "    def process_item(self) -> int:",
        "        return 1",
        "",
      ].join("\n"),
      "src/pkg/other_mod.py": [
        "OTHER_VAL = 99",
        "",
      ].join("\n"),
      "src/pkg/dyn_models.py": [
        "from dataclasses import dataclass",
        "",
        "@dataclass",
        "class DynModel:",
        "    dyn_field: int",
        "",
        "def make_dyn() -> DynModel:",
        "    return DynModel(dyn_field=7)",
        "",
      ].join("\n"),
      "src/pkg/iso_app.py": [
        "import importlib",
        "from pkg.svc_mod import Svc",
        "",
        "svc = Svc()",
        "",
        "def unrelated_fn() -> object:",
        "    from pkg.builder_a import BuilderA",
        "    return BuilderA",
        "",
        "def serialize_b(obj: object) -> dict:",
        "    from dataclasses import asdict",
        "    return asdict(obj.assemble())  # type: ignore[attr-defined]",
        "",
        "def fn_a() -> object:",
        "    import pkg.other_mod as svc",
        "    return svc",
        "",
        "def fn_b() -> int:",
        "    return svc.process_item()",
        "",
        "def loader() -> object:",
        "    return importlib.import_module('pkg.dyn_models')",
        "",
        "def other_fn() -> dict:",
        "    from dataclasses import asdict",
        "    return asdict(pkg.dyn_models.make_dyn())  # type: ignore[name-defined]",
        "",
      ].join("\n"),
      "src/cli.py": [
        "from pkg.iso_app import fn_a, fn_b, loader, other_fn, serialize_b, unrelated_fn",
        "",
        "def main() -> None:",
        "    unrelated_fn()",
        "    serialize_b(object())",
        "    fn_a()",
        "    fn_b()",
        "    loader()",
        "    other_fn()",
        "",
      ].join("\n"),
    });

    const contract: JsonObject = {
      schema_version: 2,
      languages: ["python"],
      scan_roots: ["src"],
      scan_extensions: [".py"],
      layers: [
        {
          id: "L0_Models",
          rank: 0,
          globs: [
            "src/pkg/builder_a.py",
            "src/pkg/builder_b.py",
            "src/pkg/svc_mod.py",
            "src/pkg/other_mod.py",
            "src/pkg/dyn_models.py",
          ],
          allow: [],
        },
        { id: "L1_App", rank: 1, globs: ["src/pkg/**"], allow: ["L0_Models"] },
        { id: "L2_CLI", rank: 2, globs: ["src/cli.py"], allow: ["L0_Models", "L1_App"] },
      ],
      entry_doors: ["src/cli.py"],
      data_boundaries: {
        forbid_write_only_fields_layers: ["L0_Models"],
      },
      hygiene: {
        strict_entry_doors: true,
      },
    };

    const res = evaluateContract(dir, contract, { useCache: false });
    const wof = res.violations.filter((v) => v.rule === "write_only_field");

    // 1. unrelated_fn()'s inline import of BuilderA MUST NOT bias serialize_b(obj.assemble()) -> ModelA.a_dead_field MUST still flag
    assert.ok(wof.some((v) => v.detail.includes("'ModelA.a_dead_field'")), JSON.stringify(wof));

    // 3. loader()'s importlib.import_module('pkg.dyn_models') MUST NOT leak into unrelated other_fn() -> DynModel.dyn_field MUST still flag
    assert.ok(wof.some((v) => v.detail.includes("'DynModel.dyn_field'")), JSON.stringify(wof));

    // 2. fn_a()'s inline `import pkg.other_mod as svc` MUST NOT swallow fn_b()'s call to global `svc.process_item()`
    const graph = buildRepoGraph(dir, contract, { useCache: false });
    assert.ok(
      graph.callEdges.some(
        (ce) =>
          ce.fromFile === "src/pkg/iso_app.py" &&
          ce.fromFn === "fn_b" &&
          ce.toFile === "src/pkg/svc_mod.py" &&
          ce.toFn === "Svc.process_item",
      ),
      `expected fn_b -> Svc.process_item callEdge: ${JSON.stringify(graph.callEdges)}`,
    );
    // And NO leaked callEdge from serialize_b -> BuilderA.assemble
    assert.ok(
      !graph.callEdges.some(
        (ce) =>
          ce.fromFile === "src/pkg/iso_app.py" &&
          ce.fromFn === "serialize_b" &&
          ce.toFile === "src/pkg/builder_a.py" &&
          ce.toFn === "BuilderA.assemble",
      ),
      `unexpected leaked callEdge serialize_b -> BuilderA.assemble: ${JSON.stringify(graph.callEdges)}`,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
