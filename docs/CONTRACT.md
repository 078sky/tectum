# Tectum Contract Reference (`.tectum/contract.json`)

`.tectum/contract.json` defines the architectural boundaries, dataflow invariants, deduplication rules, hygiene caps, git-hook policy, and debt exceptions enforced deterministically by `tectum check` and `tectum git-guard`.

All schema validation is **fail-closed**: invalid types, unknown exception categories, broken regexes, reserved JavaScript prototype property names (`__proto__`, `prototype`, `constructor`, etc.), path-traversal globs (`..`), or zero scanned files fail `tectum check` with exit code `1`.

---

## Top-Level Keys

| Key | Type | Default | Ratchet Behavior | Purpose |
|---|---|---|---|---|
| `schema_version` | `number` | `2` (from `init`) | Informational | Contract format version (`2`). |
| `description` | `string` | — | Unrestricted | Human-readable summary of the contract. |
| `languages` | `string[]` | Inferred from `scan_extensions` | Non-shrinking | Active extractors (`"typescript"`, `"python"`, `"cpp"`). Aliases (`ts`/`tsx`/`js`/`jsx`/`javascript` → `"typescript"`; `py` → `"python"`; `c`/`c++`/`cxx`/`cc`/`objcpp`/`objc++`/`objective-c++`/`mm`/`metal`/`msl` → `"cpp"`) are canonicalized. Unsupported languages fail closed (`contract_schema`). |
| `scan_roots` | `string[]` | Required (`["src"]` fallback in FS helper; empty fails `scan_zero_files`) | Non-shrinking, non-empty | Repo-relative directories or files to scan (no `..` or absolute paths). |
| `test_roots` | `string[]` | `[]` | Non-growing | Optional repo-relative test directories indexed for map views (`area`/`flow`) while excluded from production-only hygiene/naming caps. |
| `scan_extensions` | `string[]` | Inferred from `languages` (`[".ts", ".tsx", ".py"]` when omitted) | Non-shrinking | File extensions included in graph extraction. Extensions unhandled by active extractors fail closed (`contract_schema`). |
| `scan_excludes` | `string[]` | `["**/.build/**", "**/DerivedData/**", "**/.venv/**", "**/__pycache__/**", "**/node_modules/**", "**/dist/**", "**/.claude/**"]` | Non-growing | POSIX globs excluded from scanning. Does not hide governance or TS/JS resolution config files from `git-guard` partial-index checks. |
| `layers` | `Layer[]` | **Required (non-empty)** | Monotonic (partitioning allowed) | Ordered layer definitions; **first matching glob wins**. |
| `isolated_siblings` | `string[]` | `[]` | Non-shrinking | Directory prefixes ending with `/*` whose sibling subdirectories cannot import each other. |
| `frozen` | `string[]` | `[]` | Non-shrinking | File globs where **both** runtime value cycles and type-only cycles are forbidden. |
| `strict_type_cycle_layers` | `string[]` | `[]` | Non-shrinking (partition-aware) | Layer IDs where type-only cycles (`import type` / `if TYPE_CHECKING:`) are forbidden in addition to runtime cycles. |
| `allowed_cycles` | `CycleEntry[]` | `[]` | No new entries; cannot loosen | Intentional allowed cycles. Unused entries fail `stale_exception`. |
| `max_cycles_per_scc` | `integer > 0` | `256` | Validated by gate | Elementary-cycle enumeration cap per SCC before failing closed (`cycle`). |
| `effects` | `EffectRule[]` | `[]` | No deletions or mutations; `forbidden_layers` non-shrinking | Bans specific imports or source regex patterns inside pure layers. |
| `gateways` | `GatewayRule[]` | `[]` | No deletions or regex mutations; `owners` non-growing; `scopes` non-shrinking (partition-aware) | Single-gateway / approved-owner enforcement: restricts matching imports or source patterns in `scopes` to approved `owners` globs. |
| `capabilities` | `Record<string, CapabilitySpec>` | `{}` | No deletions; `single_owner` & `owner_layer` locked | Declares architectural capability ownership IDs used by `@capability: <id>` tags. |
| `entry_doors` | `string[]` | `[]` | Non-shrinking (also non-growing once `hygiene.strict_entry_doors`, `forbid_orphan_modules_layers`, `forbid_unused_exports_layers`, `forbid_unused_methods_layers`, `forbid_dead_default_flags_layers`, or `data_boundaries.forbid_write_only_fields_layers` is active, except for a one-time concrete repo-relative file-path population — no glob wildcards `*`, `?`, `[`, `]`, `{`, `}` — when transitioning `strict_entry_doors` from `false` to `true` from an empty `[]` list) | File globs acting as reachability/exemption roots for wiring gates. When `contract.capabilities` is non-empty, each matched file must carry a valid `@capability: <id>` tag (`capability_missing`). A glob matching 0 files fails `entry_door_zero_match`. |
| `naming` | `NamingConfig` | `{}` | Lists/flags monotonic; `capability_id_regex` immutable | File, directory, function, docstring, capability-ID, and physical-unit naming rules. |
| `public_api_boundary` | `PublicApiBoundary` | — | `module_root` immutable; types non-shrinking; globs non-growing (and cannot introduce non-empty `allowed_public_globs` once `hygiene.forbid_unused_exports_layers`, `forbid_unused_methods_layers`, or `data_boundaries.forbid_write_only_fields_layers` is active) | Restricts which files under a module root may expose public symbols and what types appear in their signatures. |
| `extra_public_api_boundaries` | `PublicApiBoundary[]` | `[]` | Same per `module_root`; no deletions or duplicates of `public_api_boundary.module_root` (cannot add new entries with non-empty `allowed_public_globs` once `hygiene.forbid_unused_exports_layers`, `forbid_unused_methods_layers`, or `data_boundaries.forbid_write_only_fields_layers` is active) | Additional `public_api_boundary` entries for multi-package repos (unique `module_root` per entry). |
| `manifest_checks` | `ManifestCheck[]` | `[]` | No deletions, mutations, or newly narrowed scopes | Regex prohibitions on repository manifest files (e.g., `package.json`, `pyproject.toml`). |
| `coupled_extra_globs` | `string[]` | `[]` | Non-shrinking | Non-scanned repo-relative globs (docs, SQL, config, scripts) scanned for `COUPLED: <id>` tags. |
| `data_boundaries` | `DataBoundariesConfig` | — | Flags monotonic; `model_layers` non-growing once set; `forbid_untyped_dict_layers` & `forbid_write_only_fields_layers` non-shrinking (partition-aware) | Domain-model placement, immutability, untyped `dict`/`any` bans, Single-Writer state ownership, and write-only model field detection. |
| `dedup` | `DedupConfig` | — | Flags monotonic; numeric caps non-increasing; `allow_constant_names` & `allow_function_names` non-growing | Structural type-duplicate, function-clone, duplicate-constant, and duplicate-function-name checks. |
| `hygiene` | `HygieneConfig` | — | Flags monotonic; numeric caps non-increasing; layer lists non-shrinking | LOC/size caps, silent-catch bans, resource hygiene, inline imports, hardcoded paths, and Python broken-call checks. |
| `hooks` | `HooksConfig` | See [`hooks`](#hooks) | Lists/flags monotonic; `stamp_filename` & `check_command` immutable | Protected branches, append-only ledgers, isolated commits, and verification stamps. |
| `exceptions` | `ExceptionsConfig` | All lists `[]` | **Debt may only shrink** (no new entries) | Temporary grandfathered violations. Unused entries fail `stale_exception`. |

---

## Section Details

### `layers`

Each entry in `layers` is an object:

| Field | Type | Required | Description |
|---|---|---|---|
| `id` | `string` | Yes | Unique layer identifier (e.g., `L0_Core`). |
| `globs` | `string[]` | Yes | Non-empty repo-relative POSIX globs (no `..`). First matching layer wins. |
| `allow` | `string[]` | No (`[]`) | Layer IDs this layer is allowed to import. Intra-layer imports are permitted unless blocked by `isolated_siblings` or cycles. |
| `rank` | `integer` | No (array index) | Numeric tier rank (lower = deeper/more canonical). Used to pick canonical owners in `dedup`. |
| `description` | `string` | No | Human-readable layer description. |

- Any scanned file matching no layer fails `unassigned_file`.
- External or escaping symlinks fail `symlink_escape`; internal file/directory symlinks are checked as dependency edges.

---

### `isolated_siblings`

Array of glob prefixes ending in `/*` (for example, `["src/extractors/languages/*"]`).

- Direct child directories (`src/extractors/languages/typescript/**` vs `src/extractors/languages/python/**`) may not import each other (`isolated_sibling`).
- Flat files directly inside the prefix root cannot bridge two or more sibling families.

---

### `frozen`, `strict_type_cycle_layers`, `allowed_cycles`, `max_cycles_per_scc`

Tectum runs iterative Tarjan SCC + Johnson elementary-cycle enumeration:

- **Runtime value cycles** (top-level eager imports) are always forbidden across the entire repository (`cycle`) unless explicitly listed in `allowed_cycles` or `exceptions.cycles` — no separate flag is needed.
- **Type-only & lazy-import cycles** (`import type` in TS/JS, `if TYPE_CHECKING:` or function-scoped lazy `def ...: import ...` in Python) are forbidden whenever a cycle touches a file matching `frozen` or lies within `strict_type_cycle_layers` (use `hygiene.forbid_inline_imports_layers` to ban function-scoped imports directly).
- Each entry in `allowed_cycles` (and `exceptions.cycles`) has:
  - `files` (`string[]`, `>= 2` paths)
  - `kind` (`"type"`, optional): permits only a type-only cycle; escalating to a runtime value cycle fails `cycle`.
  - `directed` (`boolean`, optional): when `true`, matches only the exact directed rotation of `files`.
- If an SCC has more than `max_cycles_per_scc` (default `256`) elementary cycles, evaluation fails closed (`cycle`).

---

### `effects`

Array of purity rules restricting imports or source patterns in designated layers:

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | `string` | Yes | Unique rule ID (also referenced by `exceptions.effects`). |
| `forbidden_layers` | `string[]` | Yes | Non-empty list of known layer IDs where the rule applies. |
| `forbidden_imports` | `string` (regex) | Either this or `pattern` | Matched against imported `module`, `topModule`, and `module.symbol` (including dynamic imports). |
| `pattern` | `string` (regex) | Either this or `forbidden_imports` | Matched (`gm`) against comment- and string-stripped source text. |

Violations emit rule `effect`.

---

### `gateways`

Array of single-gateway / approved-owner rules restricting specific imports or source patterns across designated layers to a small set of approved gateway owner files:

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | `string` | Yes | Unique rule ID (also referenced by `exceptions.gateways`). |
| `owners` | `string[]` | Yes | Non-empty repo-relative paths/globs (no `..` or absolute paths) permitted to use the restricted capability. Every owner glob must match at least 1 scanned file (`gateway_zero_owner`, non-baselinable). |
| `scopes` | `string[]` | Yes | Non-empty list of known layer IDs where non-test files outside `owners` are checked. |
| `forbidden_imports` | `string` (regex) | Either this or `pattern` | Matched against imported `module`, `topModule`, and `module.symbol` (including dynamic imports). |
| `pattern` | `string` (regex) | Either this or `forbidden_imports` | Matched (`gm`) against comment- and string-stripped source text. |

Violations emit rule `gateway_bypass` with an actionable hint pointing to the approved `owners`.

---

### `capabilities` & `entry_doors`

`capabilities` maps capability IDs (default format `^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$`) to objects:

| Field | Type | Default | Description |
|---|---|---|---|
| `owner_layer` | `string` | — | Layer ID required for every file tagged with this capability (`capability_layer`). |
| `single_owner` | `boolean` | `true` | When `true`, only one file may carry this `@capability` tag (`capability_collision`). |
| `scope` | `string` | — | Short summary shown in `tectum compact`. |

- Tagging an undeclared ID fails `capability_unknown`; declaring an ID with zero tags in code fails `capability_stale`.
- When `contract.capabilities` is non-empty, every file matched by `entry_doors` globs must carry a valid `@capability: <id>` tag (`capability_missing`). When `contract.capabilities` is absent or `{}`, `entry_doors` can be used purely as entrypoint roots without requiring `@capability:` tags.

---

### `naming`

| Key | Type | Default | Violation Rule / Exception Rule | Description |
|---|---|---|---|---|
| `banned_file_stems` | `string[]` | `[]` | `naming` / `banned_file_stem` | Forbidden exact filename stems (e.g., `utils`, `helpers`, `misc`). |
| `banned_file_suffixes` | `string[]` | `[]` | `naming` / `banned_file_stem` | Forbidden filename stem suffixes (e.g., `_utils`, `Helper`). |
| `banned_function_names` | `string[]` | `[]` | `naming` / `banned_function_name` | Forbidden public top-level function names (case-insensitive). |
| `banned_function_prefixes` | `string[]` | `[]` | `naming` / `banned_function_name` | Forbidden public top-level function prefixes (case-insensitive). |
| `enforced_dir_suffixes` | `Record<string, string[]>` | `{}` | `naming` / `dir_suffix` | Map of directory prefix → allowed filename stem suffixes (most specific directory wins). |
| `require_public_docstrings` | `boolean` | `false` | `missing_docstring` / `missing_docstring` | Requires JSDoc / Python docstrings on public top-level types and functions (excluding `main`). |
| `capability_id_regex` | `string` | `^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$` | `naming` | Regex validating `@capability` and `COUPLED` IDs. |
| `physical_unit_suffix_rule` | `object` | — | `naming` / `physical_unit_suffix` | Requires numeric fields in `dirs` of types `numeric_types` matching `ambiguous_exact_names` or `ambiguous_stems` to end with one of `approved_unit_suffixes`. |

---

### `public_api_boundary` & `extra_public_api_boundaries`

| Field | Type | Required | Description |
|---|---|---|---|
| `module_root` | `string` | Yes | Repo-relative directory matching at least 1 scanned file. |
| `allowed_public_globs` | `string[]` | No (`[]`) | Only files matching these globs under `module_root` may export/expose public declarations (`public_api_leak`). |
| `forbidden_public_types` | `string[]` | No (`[]`) | Type names disallowed in public declaration signatures under `module_root` (`public_api_leak`). |

Public declarations in `allowed_public_globs` are also checked for `public_internal_pin` (exposing an internal type owned outside `allowed_public_globs`).

---

### `manifest_checks`

Array of regex guardrails over arbitrary repo files:

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | `string` | Yes | Rule label. |
| `file` | `string` | Yes | Repo-relative file path (must exist inside the repo). |
| `scope_pattern` | `string` (regex, `ms`) | No | Must match the file; restricts `forbidden_pattern` to that match. |
| `forbidden_pattern` | `string` (regex, `m`) | Yes | Failing pattern; any match emits `manifest`. |

---

### `data_boundaries`

| Key | Type | Default | Violation Rule | Description |
|---|---|---|---|---|
| `model_layers` | `string[]` | `[]` | `model_outside_layer` | Layer IDs allowed to declare public data models (TS interfaces/classes/`Readonly`/Zod; Python `@dataclass`/Pydantic/`TypedDict`). |
| `require_frozen_models` | `boolean` | `false` | `mutable_model` | Requires public data models to be immutable (`readonly`/`Readonly` in TS; `frozen=True` in Python). |
| `forbid_untyped_dict_layers` | `string[]` | `[]` | `untyped_dict` | Layer IDs forbidding untyped `dict`/`any` in public signatures, model fields, and unreasoned `@ts-ignore`/`@ts-expect-error`. |
| `forbid_multi_writer_state` | `boolean` | `false` (`true` in `init`) | `multi_writer_state` | Single-Writer ownership: flags module-level stores/collections mutated by `> 1` distinct module. |
| `forbid_write_only_state` | `boolean` | `false` | `write_only_state` | Bidirectional state balance: flags module-level state written in production (`>= 1` production writer) that has `0` production readers. |
| `forbid_write_only_fields_layers` | `string[]` | `[]` | `write_only_field` | Opt-in per-layer gate flagging public data model fields with `0` production readers (attribute/member reads, destructuring, `getattr`, or string-key subscript/`.get()` reads). Conservatively exempts models in `public_api_boundary`, models with non-trivial base classes, and models using whole-model serialization/reflection (`asdict`, `astuple`, `dataclasses.fields`, `model_dump`, `to_dict`, `vars`, `JSON.stringify`, `Object.keys`/`entries`/`values`/`assign`, or JS/TS `{ ...spread }`). |

---

### `dedup`

| Key | Type | Default | Violation Rule | Description |
|---|---|---|---|---|
| `forbid_type_duplicates` | `boolean` | `false` (`true` in `init`) | `type_duplicate` | Detects structurally duplicated data models / lifecycle types across files. |
| `min_type_fields` | `integer > 0` | `3` | — | Minimum fields for type-duplicate comparison. |
| `min_type_similarity` | `number ∈ (0, 1]` | `0.7` | — | Minimum field/method overlap similarity threshold. |
| `min_type_compat` | `number ∈ (0, 1]` | `0.75` | — | Minimum field-type compatibility ratio. |
| `forbid_function_clones` | `boolean` | `false` (`true` in `init`) | `function_clone` | Detects copy-pasted functions via token-shingle multiset Jaccard similarity (`>= min_clone_loc`) plus exact normalized body-hash duplicates for short functions (`>= 6` effective LOC, `>= 3` body statements). |
| `min_clone_loc` | `integer > 0` | `15` | — | Minimum effective function LOC for clone detection. |
| `min_clone_shingles` | `integer > 0` | `25` | — | Minimum token shingles required before comparing two functions. |
| `min_clone_jaccard` | `number ∈ (0, 1]` | `0.45` (`0.65` in `init`, `0.55` in `--strict`) | — | Minimum Jaccard similarity to report a clone. |
| `forbid_duplicate_constants` | `boolean` | `false` (`true` in `init`) | `duplicate_constant` | Detects duplicated or value-drifting exported constants across files. |
| `allow_constant_names` | `string[]` | `[]` | — | Exact constant names exempt from `duplicate_constant`. |
| `forbid_duplicate_function_names` | `boolean` | `false` (`true` in `init --strict`) | `duplicate_function_name` | Detects public top-level functions with identical names across distinct production modules of the same language (excludes tests, barrels, `main`, `default`, and dunders). |
| `allow_function_names` | `string[]` | `[]` | — | Exact function names exempt from `duplicate_function_name`. |

---

### `hygiene`

| Key | Type | Default | Violation Rule | Description |
|---|---|---|---|---|
| `max_function_loc` | `integer > 0` | — | `hygiene` | Maximum effective LOC per function. |
| `layer_max_function_loc` | `Record<layerId, int>` | `{}` | `hygiene` | Per-layer stricter function LOC caps (`min(max_function_loc, layer_cap)`). Requires `max_function_loc`. |
| `legacy_function_loc_caps` | `Record<"file:fn" \| "file:Owner.fn", int>` | `{}` | `hygiene` / `stale_exception` | Grandfathered LOC caps for existing oversized functions. Must be deleted once `<= effMax`. |
| `max_file_loc` | `integer > 0` | — | `file_too_large` | Maximum LOC per file. |
| `layer_max_file_loc` | `Record<layerId, int>` | `{}` | `file_too_large` | Per-layer stricter file LOC caps. |
| `max_dir_files` | `integer > 0` | — | `dir_too_large` | Maximum direct production source files per directory (excludes tests and `__init__.py`). |
| `max_function_params` | `integer > 0` | — | `too_many_params` | Maximum parameters per function. |
| `max_nesting_depth` | `integer > 0` | — | `deep_nesting` | Maximum control-flow nesting depth inside a function. |
| `forbid_silent_except` | `boolean` | `false` | `silent_except` | Flags broad silent `catch` / `except` blocks in non-test files unless annotated with `allow-swallow`. |
| `forbid_inline_imports_layers` | `string[]` | `[]` | `inline_import` | Layer IDs forbidding function-scoped / inline imports. |
| `forbid_missing_context_manager` | `boolean` | `false` | `missing_context_manager`, `unclosed_resource` | Flags resource-acquiring classes without cleanup and unclosed resources in non-test files. |
| `forbid_unclosed_resources` | `boolean` | `false` | `unclosed_resource` | Independently flags unclosed resources in non-test files (also enabled by `forbid_missing_context_manager`). |
| `forbid_private_imports` | `boolean` | `false` | `private_import` | Flags imports of `_private` symbols in non-test files. |
| `forbid_sys_path_mutation` | `boolean` | `false` | `sys_path_mutation` | Flags `sys.path` mutations in non-test Python files. |
| `forbid_hardcoded_user_paths` | `boolean` | `false` (`true` in `init`) | `hardcoded_user_path` | Flags hardcoded `/Users/<name>/`, `/home/<name>/`, `C:\Users\<name>\`, or `file:///(Users\|home\|mnt\|root)/...` paths in non-test source files and non-code files matched by `coupled_extra_globs`. |
| `forbid_broken_calls` | `boolean` | `false` (`true` in `init` for Python) | `broken_call` | Cross-file Python keyword-argument and fixed-tuple-unpacking validation. |
| `forbid_undefined_names` | `boolean` | `false` (`true` in `init --strict`) | `undefined_name` | Static Python lexical-scope check catching unbound `Name` references in non-test files (skips annotations, `if TYPE_CHECKING:`, and `from ... import *` modules). |
| `forbid_broken_imports` | `boolean` | `false` (`true` in `init --strict`) | `broken_import` | Cross-file Python and TypeScript check across both production and test files catching imports of missing symbols from internal scanned modules (skips dynamic-export modules). |
| `forbid_empty_layers` | `boolean` | `false` | `layer_zero_match` | Fails if any declared layer matches 0 scanned files. |
| `forbid_missing_literal_layer_globs` | `boolean` | `false` | `layer_glob_zero_match` | Fails if any non-wildcard literal glob in `layers[].globs` matches 0 files. |
| `forbid_stored_static_var_layers` | `string[]` | `[]` | `stored_static_var` | Layer IDs forbidding mutable static/file-scope stored properties. |
| `forbid_orphan_modules_layers` | `string[]` | `[]` | `orphan_module` | Layer IDs requiring every production module to be transitively reachable (via production imports/symlinks, excluding test-only files) from a non-checked layer, `entry_doors` match, or (when `strict_entry_doors` is false) detected door in `graph.doors` (skips Python `__init__.py`). |
| `forbid_unused_exports_layers` | `string[]` | `[]` | `unused_export` | Layer IDs requiring every public top-level function (excluding tests, barrels, `entry_doors`, framework-decorated handlers, and dunders; plus auto-detected doors and `main` when `strict_entry_doors` is false) to be transitively reachable from live production roots via fixed-point call/reference analysis (catches dead chains, dead cycles, and dead-fn → dead-method → dead-helper in 1 pass). |
| `forbid_unused_methods_layers` | `string[]` | `[]` | `unused_method` | Layer IDs conservatively flagging public class methods (excluding tests, barrels, `entry_doors`, `public_api_boundary` allowed files, dunders, `constructor`, lifecycle hooks, `visit_*`, decorated/`@property`/TS `get`/`set` accessors, and subclasses/protocols with non-trivial bases including `Protocol`) that are unreachable from live production scopes via fixed-point member/call reachability. |
| `forbid_dead_default_flags_layers` | `string[]` | `[]` | `dead_default_flag` | Layer IDs flagging public top-level functions with boolean default-`False`/`false` parameters (including TS options-object defaults) that are called in production (`>= 1` call site) yet never enabled across any production call site (conservatively honors `**kwargs`, `*args`/`...spread`, dynamic expressions, and callback references; ignores non-entrypoint `main()` calls when `strict_entry_doors` is true). |
| `strict_entry_doors` | `boolean` | `false` | `hygiene` (schema) | Requires non-empty `contract.entry_doors`; disables auto-detected door and local `main()` escape hatches inside checked library layers across `orphan_module`, `unused_export`, `unused_method`, `dead_default_flag`, and `write_only_field`. |
| `forbid_unscanned_source_dirs` | `boolean` | `false` (`true` in `init --strict`) | `unscanned_source_dir` | Fails closed (non-baselinable) when top-level source directories exist outside `scan_roots` / `test_roots` (same detector as the non-blocking notice). |
| `forbid_low_cohesion_modules` | `boolean` | `false` | `low_cohesion_module` | Language-agnostic grab-bag detector flagging high-fan-in modules whose consumers split into disjoint symbol clusters. |
| `min_cohesion_fan_in` | `integer > 0` | `6` | — | Minimum distinct production consumers before `forbid_low_cohesion_modules` evaluates a module (non-increasing under ratchet once enabled). |
| `max_cohesion_components` | `integer > 0` | `2` | — | Maximum disjoint consumer clusters (`>= 2` consumers each) allowed per module before emitting `low_cohesion_module` (non-increasing under ratchet once enabled). |

---

### `hooks`

Controls `tectum git-guard` (`pre-commit`, `pre-merge-commit`, `pre-push`, `verify-range`, `ci-diff`, `stamp-write`, `stamp-status`) and branch awareness in `agent-guard`:

| Key | Type | Default | Description |
|---|---|---|---|
| `protected_branches` | `string[]` | `["main", "master"]` | Branches protected from direct commits/pushes and force-pushes. |
| `append_only_files` | `string[]` | `[]` | Repo-relative files enforced strictly append-only across commits and merges (e.g., an optional audit/miss ledger). |
| `isolated_files` | `string[]` | `[]` | Repo-relative files that may not be committed together with scanned source code. |
| `stamp_filename` | `string` | `"tectum_check_stamps.json"` | Safe `.json` basename stored in the common `.git` dir for atomic tree-SHA verification stamps. |
| `require_stamp_on_protected_merge` | `boolean` | `false` | Requires a verified tree stamp before merging into a protected branch. |
| `require_stamp_on_protected_push` | `boolean` | `false` | Requires a verified tree stamp before pushing to a protected branch. |
| `forbid_tainted_stamps` | `boolean` | `true` | Rejects stamps marked with `--taint` / `--taints`. |
| `check_command` | `string` | `"tectum check"` | Verification command recorded in hook messages/config. |

---

### `exceptions`

Each key holds an array of grandfathered exception objects. Unknown categories fail closed; any entry matching `0` violations fails `stale_exception`:

| Category | Entry Schema |
|---|---|
| `layer_edges` | `{ "from": "src/a.ts", "to": "src/b.ts" }` (covers `layer_edge` and `isolated_sibling`) |
| `cycles` | `{ "files": ["src/a.ts", "src/b.ts"], "kind"?: "type", "directed"?: boolean }` |
| `effects` | `{ "rule": "<effect.name>", "file": "src/a.ts", "allowed_imports"?: string[], "allowed_patterns"?: string[], "reason"?: string, "note"?: string, "owner"?: string, "expires"?: string }` |
| `gateways` | `{ "rule": "<gateway.name>", "file": "src/a.py", "allowed_imports"?: string[], "allowed_patterns"?: string[], "reason"?: string, "note"?: string, "owner"?: string, "expires"?: string }` |
| `naming` | `{ "rule": "banned_file_stem" \| "dir_suffix" \| "physical_unit_suffix" \| "missing_docstring" \| "banned_function_name", "file": "src/a.ts", "symbol"?: "foo" }` |
| `type_duplicates` | `{ "file_a": "src/a.ts", "type_a": "Foo", "file_b": "src/b.ts", "type_b": "Bar" }` |
| `function_clones` | `{ "file_a": "src/a.ts", "func_a": "fnA", "file_b": "src/b.ts", "func_b": "fnB" }` |
| `duplicate_constants` | `{ "name": "MAX_RETRIES", "file": "src/b.ts" }` |
| `duplicate_function_names` | `{ "name": "normalize_id", "file": "src/b.py" }` |
| `single_writer` | `{ "name": "cacheStore", "file": "src/store.ts" }` (`"state"` is accepted as an alias for `"name"`) |
| `write_only_state` | `{ "name": "auditLog", "file": "src/store.py" }` (`"state"` is accepted as an alias for `"name"`) |
| `write_only_fields` | `{ "file": "src/models/dto.py", "symbol": "UserRecord.unused_tag" }` (grandfathered write-only data model field under `data_boundaries.forbid_write_only_fields_layers`) |
| `orphan_modules` | `{ "file": "src/legacy.ts" }` (grandfathered unreachable module under `hygiene.forbid_orphan_modules_layers`) |
| `unused_exports` | `{ "file": "src/a.py", "symbol": "legacy_fn" }` (grandfathered unused public function under `hygiene.forbid_unused_exports_layers`) |
| `unused_methods` | `{ "file": "src/a.py", "symbol": "Service.legacy_method" }` (grandfathered unused public class method under `hygiene.forbid_unused_methods_layers`) |
| `dead_default_flags` | `{ "file": "src/a.py", "symbol": "run_task", "param": "enable_v2" }` (grandfathered dead default-false flag under `hygiene.forbid_dead_default_flags_layers`) |
| `undefined_names` | `{ "file": "src/a.py", "symbol": "logger" }` (grandfathered undefined Python name under `hygiene.forbid_undefined_names`) |
| `broken_imports` | `{ "file": "tests/test_a.py", "symbol": "removed_fn" }` (grandfathered broken symbol import under `hygiene.forbid_broken_imports`) |

---

## Legacy Baseline (`.tectum/baseline.json`)

For existing brownfield repositories, `tectum init` automatically snapshots pre-existing violations into `.tectum/baseline.json` (pass `--no-baseline` to skip, or `tectum check --no-baseline` to ignore it during a check).

- **Monotonic ratchet:** `tectum git-guard` enforces `checkBaselineRatchet` — legacy fingerprint counts may only shrink or be removed (never raised, and a new baseline cannot be introduced once `.tectum/contract.json` already exists).
- **Fail-closed schema:** An empty, malformed, or schema-invalid `.tectum/baseline.json` fails closed with `baseline_schema`.
- **Non-baselinable rules:** Structural, schema, and security-critical rules (`contract_schema`, `baseline_schema`, `scan_zero_files`, `unassigned_file`, `symlink_escape`, `gateway_zero_owner`, `unscanned_source_dir`) can never be suppressed via `.tectum/baseline.json`.
- **Rename tolerance:** `git mv` and JS↔TS extension swaps (`.js` → `.ts`, `.jsx` → `.tsx`) automatically reconcile against prior baseline fingerprints without re-triggering grandfathered legacy debt.

---

## Inline Source Annotations

Use `//` in TypeScript/JavaScript and `#` in Python (or in `coupled_extra_globs` files):

### `allow-swallow <reason>`

Suppresses `hygiene.forbid_silent_except` when swallowing an error is intentional (such as probing optional files):

```ts
try {
  return fs.realpathSync(p);
} catch {
  // allow-swallow nonexistent path falls back to lexical resolution
  return path.resolve(p);
}
```

```python
try:
    return json.loads(raw)
except Exception:
    # allow-swallow malformed optional cache falls back to clean rebuild
    return None
```

Place `allow-swallow` inline on the handler/statement line or as a standalone comment block immediately above it.

### `@capability: <id>`

Assigns a file to a capability declared in `contract.capabilities`:

```ts
// @capability: billing.invoices
```

```python
# @capability: billing.invoices
```

Validated against `naming.capability_id_regex`, `capabilities[id].owner_layer`, and `capabilities[id].single_owner`.

### `COUPLED: <id> [optional note]`

Links two or more files that must stay synchronized (for example, a schema definition and its migration or parser):

```ts
// COUPLED: ir.schema-v2 keep in sync with python/ast-bridge.py
```

```python
# COUPLED: ir.schema-v2 keep in sync with src/core/ir.ts
```

Every `COUPLED` ID must appear in at least 2 files (across scanned source files plus `coupled_extra_globs`), or `tectum check` reports `coupled_dangling`.

### `@ts-expect-error reason: <explanation>`

Under `data_boundaries.forbid_untyped_dict_layers`, bare `@ts-ignore`, `@ts-nocheck`, and `@ts-expect-error` directives are flagged as `untyped_dict`. Including `reason: <non-empty text>` documents an intentional compiler-suppression boundary and passes the check.

---

## How the Anti-Weakening Ratchet Works

Whenever `.tectum/contract.json` changes in a commit, merge, push, or CI diff (`tectum git-guard`), `checkContractRatchet` compares the old contract against the new one and blocks any weakening:

- **Coverage & lists:** `languages`, `scan_roots`, `scan_extensions`, `frozen`, `isolated_siblings`, `strict_type_cycle_layers`, `entry_doors`, `coupled_extra_globs`, `hooks.protected_branches`, `hooks.append_only_files`, and `hooks.isolated_files` may only grow (never shrink). `scan_excludes`, `dedup.allow_constant_names`, `public_api_boundary.allowed_public_globs`, and `data_boundaries.model_layers` may only shrink (never grow).
- **Boolean gates & numeric caps:** Enabled boolean flags (`true`) cannot flip to `false`. Numeric caps (`max_function_loc`, `max_file_loc`, `max_dir_files`, `min_clone_jaccard`, `legacy_function_loc_caps`, etc.) may only tighten (stay equal or decrease).
- **Rules & exceptions:** Existing `effects`, `manifest_checks`, `capabilities`, and `public_api_boundary` rules cannot be deleted or mutated. New entries cannot be added to `exceptions` or `allowed_cycles` — debt may only shrink.
- **Layer partitioning (safe refactoring):** Existing layers cannot be deleted, reordered, re-ranked, or given wider `allow` lists. However, you **can** split an existing layer `L` into **2 or more distinct sublayers** whose globs stay inside `L`'s globs, preserve relative order and rank against neighboring layers, inherit only `L`'s `allow` pool (plus sibling sublayers from the split), and propagate `L`'s ID into `strict_type_cycle_layers`, `effects[].forbidden_layers`, `hygiene.layer_max_*`, and `capabilities[].owner_layer`.
- **Opting into `hooks.append_only_files`:** `tectum init` sets `"append_only_files": []` by default so it never scaffolds unwanted files. To enforce an append-only incident or miss ledger (e.g., `docs/audit-ledger.jsonl`), create the file, add its repo-relative path to `hooks.append_only_files`, and commit. From then on, `git-guard` blocks deleting the file or editing/reordering historical non-empty lines across both regular commits and merges.

> **Tuning tip:** Customize starter rules in `.tectum/contract.json` to match your repository *before* activating `.githooks` or merging the initial contract into a protected branch.

---

## Non-Blocking Advisories (`res.advisories`)

In addition to blocking violations, `tectum check` and `tectum init` emit non-blocking yellow advisories (exit code remains `0`) when structural drift requires human or agent intent judgment:

| Kind | Trigger | Required Action |
|---|---|---|
| `competing_entrypoints` | Two unimported entrypoint candidates share `>= 2` downstream production modules and are not both explicitly declared in `contract.entry_doors`. | Inspect both with `tectum flow <a> <b>`. If **both** are active products/CLIs, register both in `contract.entry_doors` (and enable `hygiene.strict_entry_doors: true`). If one is superseded/legacy, merge any needed logic into the canonical entrypoint and delete or archive the duplicate. |
| `scattered_external_import` | An external non-stdlib dependency is imported directly in `>= 4` production files across `>= 2` layers and is not yet governed by any `gateways` or `effects` rule. | Avoid adding new direct imports in additional layers. Route usage through a single adapter module and add a `contract.gateways` rule with `owners` pointing to that adapter. |
| `diverging_regex_constant` | Two or more production files define module-level regex constants (public or private/unexported) sharing the same semantic `*_<STEM>_RE` / `_REGEX` / `_PATTERN` suffix with different pattern values. | Consolidate onto one canonical regex constant or verify the divergence is intentional. |
| `untestable_layer` | A production layer is not listed in any test layer's `allow` array in `contract.layers`. | Add the missing production layer ID to the test layer's `allow` list so tests can statically import it. |

`tectum init` embeds this protocol directly into `AGENTS.md` (Rule 4) so coding agents act on advisories rather than ignoring them.

---

## Copy-Pasteable Examples

### Minimal Contract (TypeScript Starter)

```json
{
  "schema_version": 2,
  "description": "Minimal layered architecture and SSOT contract.",
  "languages": ["typescript"],
  "scan_roots": ["src"],
  "scan_extensions": [".ts", ".tsx"],
  "scan_excludes": ["**/node_modules/**", "**/dist/**", "**/*.d.ts", "**/.tectum/**"],
  "layers": [
    { "id": "L0_Models", "rank": 0, "globs": ["src/models/**"], "allow": [] },
    { "id": "L0_Core", "rank": 1, "globs": ["src/core/**"], "allow": ["L0_Models"] },
    { "id": "L1_Services", "rank": 2, "globs": ["src/services/**"], "allow": ["L0_Models", "L0_Core"] },
    { "id": "L2_App", "rank": 3, "globs": ["src/**"], "allow": ["L0_Models", "L0_Core", "L1_Services"] }
  ],
  "strict_type_cycle_layers": ["L0_Models", "L0_Core"],
  "allowed_cycles": [],
  "data_boundaries": {
    "forbid_multi_writer_state": true
  },
  "dedup": {
    "forbid_type_duplicates": true,
    "forbid_function_clones": true,
    "min_clone_jaccard": 0.65,
    "forbid_duplicate_constants": true
  },
  "hygiene": {
    "forbid_hardcoded_user_paths": true
  },
  "hooks": {
    "protected_branches": ["main", "master"],
    "append_only_files": [],
    "isolated_files": [],
    "stamp_filename": "tectum_check_stamps.json",
    "forbid_tainted_stamps": true,
    "check_command": "tectum check --no-cache"
  },
  "exceptions": {
    "layer_edges": [],
    "cycles": [],
    "effects": [],
    "naming": [],
    "type_duplicates": [],
    "function_clones": [],
    "duplicate_constants": [],
    "single_writer": []
  }
}
```

### Strict Production Contract (Mixed TypeScript + Python)

```json
{
  "schema_version": 2,
  "description": "Strict multi-language contract with purity, public API, capability, and hygiene gates.",
  "languages": ["typescript", "python"],
  "scan_roots": ["src", "services"],
  "scan_extensions": [".ts", ".tsx", ".py"],
  "scan_excludes": [
    "**/node_modules/**",
    "**/dist/**",
    "**/*.d.ts",
    "**/.venv/**",
    "**/__pycache__/**",
    "**/.tectum/**"
  ],
  "layers": [
    { "id": "L0_Models", "rank": 0, "globs": ["src/models/**", "services/models/**"], "allow": [] },
    { "id": "L0_Core", "rank": 1, "globs": ["src/core/**", "services/core/**"], "allow": ["L0_Models"] },
    { "id": "L1_Adapters", "rank": 2, "globs": ["src/adapters/**", "services/adapters/**"], "allow": ["L0_Models", "L0_Core"] },
    { "id": "L2_App", "rank": 3, "globs": ["src/**", "services/**"], "allow": ["L0_Models", "L0_Core", "L1_Adapters"] }
  ],
  "isolated_siblings": ["src/adapters/*", "services/adapters/*"],
  "frozen": ["src/models/**", "src/core/**"],
  "strict_type_cycle_layers": ["L0_Models", "L0_Core"],
  "allowed_cycles": [],
  "max_cycles_per_scc": 256,
  "effects": [
    {
      "name": "no-io-in-core",
      "forbidden_layers": ["L0_Models", "L0_Core"],
      "forbidden_imports": "^(?:node:fs|fs|node:child_process|child_process|requests|httpx|subprocess)$"
    }
  ],
  "capabilities": {
    "api.http": { "owner_layer": "L2_App", "single_owner": true, "scope": "HTTP router entrypoints" },
    "billing.engine": { "owner_layer": "L0_Core", "single_owner": true, "scope": "Pure pricing and ledger rules" }
  },
  "entry_doors": ["src/routes/**"],
  "naming": {
    "banned_file_stems": ["utils", "helpers", "misc"],
    "banned_function_names": ["handle", "process", "doStuff"],
    "enforced_dir_suffixes": { "src/routes": ["Route", "Router"] },
    "require_public_docstrings": true
  },
  "public_api_boundary": {
    "module_root": "src/core",
    "allowed_public_globs": ["src/core/index.ts"],
    "forbidden_public_types": ["InternalLedgerRow"]
  },
  "manifest_checks": [
    {
      "name": "no-dev-test-framework-in-deps",
      "file": "package.json",
      "scope_pattern": "\"dependencies\"\\s*:\\s*\\{[^}]*\\}",
      "forbidden_pattern": "\"(?:jest|vitest|mocha)\""
    }
  ],
  "coupled_extra_globs": ["docs/**/*.md"],
  "data_boundaries": {
    "model_layers": ["L0_Models"],
    "require_frozen_models": true,
    "forbid_untyped_dict_layers": ["L0_Models", "L0_Core"],
    "forbid_multi_writer_state": true
  },
  "dedup": {
    "forbid_type_duplicates": true,
    "min_type_fields": 3,
    "min_type_similarity": 0.7,
    "min_type_compat": 0.75,
    "forbid_function_clones": true,
    "min_clone_loc": 15,
    "min_clone_shingles": 25,
    "min_clone_jaccard": 0.55,
    "forbid_duplicate_constants": true,
    "allow_constant_names": ["DEFAULT_TIMEOUT_MS"]
  },
  "hygiene": {
    "max_function_loc": 120,
    "layer_max_function_loc": { "L0_Core": 80 },
    "max_file_loc": 600,
    "max_dir_files": 15,
    "max_function_params": 6,
    "max_nesting_depth": 4,
    "forbid_silent_except": true,
    "forbid_inline_imports_layers": ["L0_Models", "L0_Core"],
    "forbid_missing_context_manager": true,
    "forbid_private_imports": true,
    "forbid_sys_path_mutation": true,
    "forbid_hardcoded_user_paths": true,
    "forbid_broken_calls": true,
    "forbid_empty_layers": true,
    "forbid_orphan_modules_layers": ["L0_Models", "L0_Core", "L1_Adapters"]
  },
  "hooks": {
    "protected_branches": ["main", "master"],
    "append_only_files": ["docs/audit-ledger.jsonl"],
    "isolated_files": [],
    "stamp_filename": "tectum_check_stamps.json",
    "require_stamp_on_protected_merge": false,
    "require_stamp_on_protected_push": false,
    "forbid_tainted_stamps": true,
    "check_command": "tectum check --no-cache"
  },
  "exceptions": {
    "layer_edges": [],
    "cycles": [],
    "effects": [],
    "naming": [],
    "type_duplicates": [],
    "function_clones": [],
    "duplicate_constants": [],
    "single_writer": [],
    "orphan_modules": []
  }
}
```
