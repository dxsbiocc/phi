# Plugin Contract v1.2 Upgrade Plan (`Phi` & `phi-site`)

> **Scope**: Upgrade `Phi` (`/Users/dengxsh/Downloads/Work/App/Phi`) and `phi-site` (`/Users/dengxsh/Downloads/Work/App/phi-site`) to natively support the modern 4-layer plugin architecture introduced in `phi-packages` (reference pilot: `resources/plugins/bulk-rna-seq`).
>
> **Backward Compatibility**: All existing v1.0 / v1.1 plugins (nested `environments/<name>/environment.yml` + `locks/<platform>.txt`, inline `phi.scripts` in `SKILL.md`) MUST continue to pass validation, registry build, installation, and UI rendering without breaking changes.

---

## 1. First-Principles Architectural Changes

A Phi plugin is a single source of truth (SSOT) consumed by three layers:
1. **Authoring (`phi-packages`)**: 4-layer orthogonal layout:
   - `agents/<Agent>.md` — Domain specialist persona, routing, guardrails.
   - `skills/<stage>/SKILL.md` — Agent-first instructions with `phi.tools: ./tools.yaml` (no bloated inline JSON schemas in frontmatter).
   - `skills/<stage>/tools.yaml` — Machine-readable CLI parameter dictionary (inputs, outputs, defaults, enums, script paths).
   - `skills/<stage>/scripts/*` + plugin-level `lib/_common.*` — Executable templates & shared utilities.
   - Flat `environments/` — Single environment per plugin using modern backends (`environments/r.yaml` for `phi-r`, `environments/pyproject.toml` + `uv.lock` for `uv`, plus optional `environments/environment.yml`). No mandatory legacy conda `locks/*.txt` when modern backends are declared.
2. **Core App (`Phi`)**: Schema validation, `build-registry.ts`, package installer (`copyPluginPackage`), environment resolution (`environment-refs.ts`), desktop UI details (`details.ts`, `dependency-manifest.ts`).
3. **Web Catalog (`phi-site`)**: Static/dynamic catalog & plugin detail rendering (`lib/packages.ts`, `lib/plugin-text.ts`, `components/plugin-detail-view.tsx`).

---

## 2. `Phi` Core Upgrade Plan

### Phase 1: Contract & Schema (`v1.2.0`)
- **Files**:
  - `src/main/agent/plugins/phi-package.ts` & `docs/contracts/plugin.schema.json`
  - `src/main/agent/packages/manifest.ts` & `docs/contracts/package.schema.json`
  - `src/main/agent/content/skill-schema.ts`
- **Changes**:
  1. `environments.<name>` in plugin & package schemas:
     - Allow flat or nested paths:
       - `spec`: `^environments/(?:[a-z][a-z0-9-]{0,62}/)?environment\\.yml$`
       - `r`: `^environments/(?:[a-z][a-z0-9-]{0,62}/)?r\\.yaml$`
       - `pyproject`: `^environments/(?:[a-z][a-z0-9-]{0,62}/)?pyproject\\.toml$`
     - Relax `required: ['spec']` to `anyOf: [{ required: ['spec'] }, { required: ['r'] }, { required: ['pyproject'] }]`.
     - Update TypeScript `PhiPluginEnvironmentDeclaration` (`spec?: string; r?: string; pyproject?: string`).
  2. `phiSkillBlockSchema`:
     - Add `tools: { type: 'string', pattern: '^\\./(?:[A-Za-z0-9._-]+/)*[A-Za-z0-9._-]+\\.ya?ml$' }`.
     - Keep `scripts` for backward compatibility; enforce mutual exclusion between `phi.tools` and `phi.scripts` in `validateSkill()`.

### Phase 2: Validator, `tools.yaml` Parser, and Package Installer
- **Files**:
  - `src/main/agent/plugins/validate.ts`
  - `src/main/agent/content/skill.ts`
  - `src/main/agent/plugins/store.ts`
- **Changes**:
  1. **Environment Validation (`validate.ts`)**:
     - Support both flat (`environments/<file>`) and nested (`environments/<name>/<file>`) layouts.
     - Determine environment directory `envDir` from declared `spec` / `r` / `pyproject`.
     - If `r` (`r.yaml`) or `pyproject` (`pyproject.toml`) is declared (or present in `envDir`), validate those files and **do not require** legacy conda `locks/<platform>.txt` unless `locks/` directory exists.
     - Preserve strict conda `locks/<platform>.txt` validation for legacy conda-only environments.
     - Expose `envDir`, optional `spec`, `rPath`, `pyprojectPath`, and `backend: 'phi-r' | 'uv' | 'conda'` on `ValidatedPluginEnvironment`.
  2. **`tools.yaml` Parsing (`skill.ts`)**:
     - When `phi.tools` is present, resolve and parse the YAML file inside `skillDir`.
     - Validate structure: top-level `tools` mapping; each entry must have a `script` path that exists inside `skillDir` (e.g., `./scripts/rna_de.R` or `scripts/rna_de.R`) and a `summary` (or `description`).
     - Expose normalized `toolDeclarations` (`SkillToolDeclaration[]`) on `ValidatedSkill` alongside legacy `phi.scripts` so downstream consumers (`details.ts`, `phi-site`, etc.) read one unified list.
     - Recognize `phi.tools` as declaring scripts (`skillHasScripts = hasScripts(skillDir) || scriptsDeclared || toolsDeclared`) so `phi.environment` enforcement stays accurate.
  3. **Plugin Package Installer (`store.ts`)**:
     - Add `lib` directory to `copyPluginPackage()` allowlist whenever `join(sourceRoot, 'lib')` exists so shared modules (`lib/_common.R`, `lib/_common.py`) are installed intact.
     - Compute environment directory from whichever of `declaration.spec`, `declaration.r`, or `declaration.pyproject` is set.

### Phase 3: Runtime Environment Resolution & Desktop UI Details
- **Files**:
  - `src/main/agent/content/environment-refs.ts`
  - `src/main/agent/plugins/dependency-manifest.ts`
  - `src/main/agent/plugins/details.ts`
- **Changes**:
  1. **Plugin Environment Descriptor (`environment-refs.ts`)**:
     - Resolve `envDir` from `declaration.spec ?? declaration.r ?? declaration.pyproject`.
     - When `envDir` has a modern backend (`uv.lock` / `pyproject.toml` or `r.lock.json` / `r.yaml`) and no conda `locks/<platform>.txt`, construct a valid `EnvironmentDescriptor` using the modern spec/lock fingerprint instead of throwing `environment lock is missing`.
  2. **Dependency Manifest Reader (`dependency-manifest.ts`)**:
     - Accept `r.yaml` and `pyproject.toml` in manifest candidates (both flat `environments/r.yaml` / `environments/pyproject.toml` and explicit manifest paths).
     - Parse `r.yaml` (`r`, `bioconductor`, `cran`, `bioc`, `github` entries) and `pyproject.toml` (`[project].dependencies`, `requires-python`) into `PhiPluginDependency[]`.
  3. **Plugin Details Aggregator (`details.ts`)**:
     - Include `tools.yaml` entries in `scriptToolDetails(plugin)` alongside legacy `phi.scripts` (avoid double-prefixing when a tool name already starts with `<toolPrefix>_`).
     - Pass `environments/r.yaml` or `environments/pyproject.toml` as fallback `explicitManifest` when `environment.yml` is absent or secondary.

---

## 3. `phi-site` Upgrade Plan

- **Files**:
  - `lib/packages.ts`
  - `lib/plugin-text.ts`
  - `components/plugin-detail-view.tsx`
  - `scripts/check-plugin-detail.ts`
  - `lib/plugin-text.test.ts`
- **Changes**:
  1. **Unified Script Tool Extraction (`lib/packages.ts`)**:
     - In `parsePluginSkill()`, read `phi.tools` (or fallback `tools.yaml` in skill dir) in addition to legacy `phi.scripts`.
     - Normalize `tools.yaml` entries (`name`, `script`, `summary`, `inputs`, `outputs`) into `PluginScriptTool` without duplicating `toolPrefix` (e.g., `rna_de` stays `rna_de`, not `rna_rna_de`).
  2. **Modern Environment Discovery & Parsing (`lib/packages.ts`)**:
     - Pass `phi-package.yaml`'s `environments` block into `loadEnvironmentSpec()` so declared paths (`environments/r.yaml`, `environments/pyproject.toml`, `environments/environment.yml`, or nested `environments/<name>/...`) are discovered first.
     - Add parsers for `r.yaml` (CRAN, Bioconductor, GitHub packages + R/Bioconductor versions) and `pyproject.toml` (Python `dependencies` + `requires-python`).
     - Fix private `plugin:<id>` environment title/description so it never falls back to built-in `phi:r` shared-runtime copy.
  3. **Detail View UI (`components/plugin-detail-view.tsx`, `lib/plugin-text.ts`)**:
     - Display script filename (`rna_de.R`) and parameter/output summary on tool cards when sourced from `tools.yaml`, instead of showing `审批: —`.
     - Display backend badge (`phi-r` / `uv` / `conda`) and raw `r.yaml` / `pyproject.toml` / `environment.yml` manifest in the Environment section.
  4. **Verification Script (`scripts/check-plugin-detail.ts`)**:
     - Add test fixtures for v1.2 plugin layout (`environments/r.yaml`, `tools.yaml`, `lib/_common.R`) and verify both v1.1 and v1.2 plugins render complete agents, skills, tools, and dependencies.

---

## 4. Acceptance Criteria

### `Phi` Acceptance Criteria
- [x] **AC-1 (Schema Parity)**: `plugin.schema.json` deep-equals `pluginManifestSchema`, and `package.schema.json` deep-equals `packageManifestSchema`.
- [x] **AC-2 (Validation Pass — New & Legacy)**: `validatePlugin()` succeeds on `phi-packages/resources/plugins/bulk-rna-seq` (flat `environments/r.yaml` + `tools.yaml` + `lib/_common.R` + no `locks/`) AND on all existing legacy plugins in `phi-packages/resources/plugins/*`.
- [x] **AC-3 (Registry Build)**: `build-registry.ts` / `validatePlugin()` accepts `phi-packages` v1.2 plugins and bundles `lib/_common.R`, `tools.yaml`, and `environments/r.yaml`.
- [x] **AC-4 (Atomic Install)**: `copyPluginPackage()` copies `lib/` and flat `environments/` into the installed version directory.
- [x] **AC-5 (Details & Dependency Manifest)**: `buildPhiPluginListItem()` returns all 18 `bulk-rna-seq` tools from `tools.yaml` and parses 50 R packages from `environments/r.yaml`.
- [x] **AC-6 (Automated Tests)**: 69/69 targeted unit tests pass (`phi-plugin-validate`, `phi-plugin-details`, `phi-plugin-dependency-manifest`, `phi-plugin-loader`, `content-skill`, `packages-manifest`) and `tsc --noEmit -p tsconfig.node.json` passes with 0 errors.

### `phi-site` Acceptance Criteria
- [x] **AC-7 (Tool Parsing)**: `loadPluginDetailFromItem()` for `bulk-rna-seq` returns all 18 tools with clean names (no `rna_rna_*` double prefix), descriptions, script paths, parameter counts, and owning skill names.
- [x] **AC-8 (Environment Parsing)**: `loadPluginDetailFromItem()` for `bulk-rna-seq` discovers `environments/r.yaml`, parses 50 R dependencies, displays `phi-r` backend info, and does not show the built-in `phi:r` fallback description.
- [x] **AC-9 (Backward Compatibility)**: `scripts/check-plugin-detail.ts` and `lib/plugin-text.test.ts` (5/5) pass for both legacy v1.1 and new v1.2 plugins.
- [x] **AC-10 (Typecheck)**: Zero new TypeScript errors introduced in `lib/packages.ts` and `components/plugin-detail-view.tsx`.
