# Phi Project Instructions

- Every 3 assistant turns while implementing this project, review `docs/roadmap/internal-beta-implementation.md` before choosing or continuing work.
- Use that roadmap check to keep scope aligned with the internal beta: prefer small, roadmap-backed increments and avoid unrelated placeholder features, broad migrations, or public-distribution work.
- Mention the roadmap check briefly in progress/final notes when it affects the next implementation choice.

## Production-Default Wiring & Anti-Bypass Verification Contract

- **No shadow-only or flag-gated "done"**: Never claim a user-facing capability (discovery, plugins, skills, subagents, prompt injection, tool routing) is implemented if the production entry point defaults to `shadow`, `false`, or an unset flag that no production caller passes.
- **Test the real production entry point with default options**: Unit tests that call helper functions directly or pass test-only overrides (such as `mode: 'inject'` or `dynamicDiscoveryMode: 'inject'`) do **not** prove wiring. Add an end-to-end test through the real production entry (`createSession`, `createPhiAgentSession`, etc.) with **default arguments**, intercepting the final payload sent to the LLM (`systemPrompt` / `tools`) and asserting the expected block/tool is present.
- **Zero-dead-wiring check**: Before reporting completion, run `rg` over `src/` (excluding `tests/`) to verify every new or claimed-wired function, flag, and capability kind has a live, reachable production caller and is not silently filtered out (`continue` / `filter` / omitted union member).
- **Per-surface verification (no bundled claims)**: When touching capability discovery or execution, verify and report each surface separately — Main session (skills), Main session (plugins), `PlanStep` subagent, and `General`/specialist delegation — rather than inferring coverage from wrapper-only tests.
- **Proof of Wiring in completion report**: Any completion report for runtime/prompt/capability changes must include: (1) exact production call chain (`file:line`), (2) actual intercepted LLM `systemPrompt`/tool evidence under default options, (3) test command + output, and (4) explicit list of any remaining disabled defaults or excluded types.

## Frontend Feature Boundary Contract

- Renderer page-level features belong under `src/renderer/src/features/<feature>/`.
- Page-level feature entry files should be named `<Feature>View.tsx` and live at the feature root. Embedded feature surfaces may use precise names such as `<Feature>Panel.tsx`.
- Feature-private UI belongs in `features/<feature>/components/`.
- Feature-private logic belongs in `features/<feature>/lib/`.
- Feature-private hooks belong in `features/<feature>/hooks/`.
- Domain-specific subfolders inside a feature are allowed when they make that feature easier to read, for example `features/analysis/notebook/`.
- `src/renderer/src/components` and `src/renderer/src/lib` are shared layers. Put code there only when at least two features use it, or when it is truly application-level infrastructure.
- Do not add new page-level `*View.tsx` files to `src/renderer/src/components`. Existing legacy views should migrate into feature folders when touched for substantial work.
- Files over 600 lines require an explicit split-or-keep judgment. Files over 1000 lines are architecture debt unless they are documented as temporary legacy exceptions.
- Splitting is for stability, readability, test boundaries, and maintainability. Do not split mechanically when a cohesive file is already small and clear.
- Run `npm run check:architecture` after frontend structure changes; `npm run lint` also runs this check.
- Interface localization: detect the system language for the initial English / Simplified Chinese default, then honor any saved manual choice. When adding UI copy or changing language behavior, read [ui-localization.md](docs/architecture/ui-localization.md) for dictionary ownership, live switching, state retention, and stable data identifiers.

See `docs/architecture/frontend-feature-boundaries.md` for examples and migration guidance.
