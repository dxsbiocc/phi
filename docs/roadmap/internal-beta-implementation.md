# Phi Internal Beta Implementation Roadmap

Date: 2026-09-05
Updated: 2026-09-29 — content distribution (see [content-distribution decisions](../decisions/content-distribution.md)).
Updated: 2026-10-23 — remote runtime status; post-beta order for group chat and the mobile companion.
Updated: 2026-11-15 — scientific trust work items (P1 addition, not a scope change; historical T1–T8 plan archived in Git history).
Updated: 2026-12-11 — execution resource serialization design (post-beta increment), OS sandbox landing gaps, and release/workspace hygiene gates.

This roadmap turns the internal beta decisions into implementation phases. The beta success criterion is a reliable local desktop workbench for heavy Pi/OMX users: project-bound sessions, multiple concurrent runs, understandable approvals, visible resources, and recoverable local history.

## P0: Data Model And Session Runtime

Goal: replace the single-active-session assumption with stable Phi sessions and per-session runs.

- Introduce a Phi session registry backed by `~/.phi/sessions/{sessionId}/`.
- Create session directories with `manifest.json`, `messages.jsonl`, `tool-outputs/`, and `artifacts/`.
- Give every new ordinary or project session a stable `sessionId` before first send.
- Introduce `runId` for each user submission.
- Make `messages.jsonl` append-oriented and `manifest.json` the mutable summary/state file.
- Store per-session model and thinking level in the session manifest.
- Store project default model/thinking in Phi-owned project state under `~/.phi`, not in project directories.
- Stop relying on `sessionFile` as UI identity. Treat SDK session files as implementation details.
- Allow clean reset of old beta session data. Do not build a broad old-session migration layer.
- Add tests for session creation, stable IDs, manifest persistence, append-only event writing, and unavailable-model handling.

## P0: Multi-Session Execution

Goal: let session switching be navigation while background runs continue.

- Replace global active run state with a session runner registry keyed by `sessionId`.
- Keep one active run per session and allow up to 4 running or approval-blocked sessions globally.
- Block new runs above the soft limit instead of queueing.
- Route SDK/runtime events to the correct session manifest and message stream by `sessionId` and `runId`.
- Keep background sessions receiving, persisting, and summarizing events while not visible.
- Make stop generation target only the selected session's active run.
- Keep app exit behavior simple: stop all running sessions, cancel pending approvals, mark interrupted runs, and close.
- Ensure switching sessions does not abort, dispose, or otherwise interrupt the previous session.
- Add regression tests for switching while streaming, stopping one session without stopping another, and restart-after-interruption state.

## P0: Approval State

Goal: keep project safety clear while supporting background work.

- Keep project conversations defaulting to `ask`; ordinary conversations default to `auto`.
- Continue gating `bash`, `powershell`, `edit`, and `write` in `ask` mode.
- Make project permission mode a live project policy that affects existing sessions on future calls.
- Add durable approval events: `approval_requested`, `approval_approved`, `approval_denied`, and `approval_cancelled`.
- Give approval requests stable `approvalId`s and associate them with `sessionId`, `runId`, and `toolCallId`.
- Keep approval promises in memory only.
- Show a global approval dialog for background requests with session name, project name, cwd, tool name, and command/path summary.
- Provide an "open session" action from approval UI.
- Mark permission denial as failed run state and record the denial in the timeline.
- Do not auto-timeout approvals in the beta.
- Add tests for background approval routing, denial state, stopping with pending approval, and project permission changes affecting existing sessions.

## P0: Sidebar And Timeline State

Goal: make concurrent work legible.

- Add sidebar session states: `idle`, `running`, `needs_approval`, `failed`, and `completed_unread`.
- Persist stable summary state and unread/attention markers in session manifests.
- Sort sessions by recent activity and surface `needs_approval`, `running`, and `failed` within each group.
- Clear completed/failed unread markers when the user opens the session. Do not clear active approval state on open.
- Show distinct state treatments for completed, failed, and permission-requested sessions.
- Keep completed state brief for active sessions and unread for background sessions.
- Add elapsed time display for running sessions.
- Throttle background preview updates; do not update sidebars on every streamed token.
- Add tests for state transitions, unread clearing, failure acknowledgement, and sorting priority.

## P0: Model Scope

Goal: support global providers with project/session-specific model selection.

- Keep provider auth and available provider/model discovery global.
- Add project default model/thinking fields.
- Add session model/thinking fields and make them win over project defaults.
- New sessions inherit the most recent successfully selected model and retain that preference across app restarts. Project defaults apply before a global choice has been saved; when neither is set, default directly to a concrete configured model compatible with the local or remote session target; existing sessions keep their own selection.
- Do not expose a non-concrete `Automatic` model option in the composer selector; when no configured model is compatible with the current session or project target (including SSH remote sessions lacking gateway-compatible models), show a red unconfigured warning and prompt provider setup.
- Place current-session model controls in the chat/session context, not only global settings.
- Disable model/thinking switching while a session is `running` or `needs_approval`.
- Treat model changes as affecting the next run only.
- Show saved unavailable models without silently falling back. Require a valid model before sending.
- Default thinking to `high` when supported, otherwise the highest supported regular level; disable for non-reasoning models.
- Add tests for inheritance, switching rules, unavailable models, and per-session run creation.

## P1: Project Registry And Resource Visibility

Goal: make local project boundaries explicit without polluting repositories.

- Store project state in `~/.phi/projects.json` or an equivalent Phi-owned registry.
- Use `realpath` for project identity while preserving the user-selected display path.
- Prevent duplicate normalized project paths.
- Mark unavailable project paths and block new sessions until relocated or removed.
- Keep relocation optional for P1 if time allows; otherwise show unavailable and allow removal.
- Do not create project `.phi/` directories on add.
- Prefer `.phi` resources while retaining `.pi` and `.omp` compatibility.
- Keep skill and MCP _content_ read-only in the app (no in-app editing). Enabling, disabling, and installing units from catalogs is allowed under P1: Content Distribution.
- Display skill source, scope, disabled state, file path, and diagnostics.
- Display MCP configured status, config source, command, args, env keys, and diagnostics.
- Do not actively read or inject project `.env`.
- Add tests for project duplicate detection, unavailable projects, resource precedence, and read-only resource display data.

## P1: Tool Output And Message Rendering

Goal: preserve enough evidence for heavy users without overwhelming the renderer.

- Store raw tool output locally.
- Fold long outputs by default and expose expand/open full output controls.
- Move very large outputs into `tool-outputs/` or artifacts and reference them from timeline events.
- Keep tool calls as independent stored events while grouping visually by run/tool group.
- Add clickable local paths for absolute paths and current-project relative paths.
- Prefer revealing files in the system file manager over executing risky file types.
- Add code block language labels and copy buttons.
- Keep raw HTML disabled in Markdown rendering.
- Save SDK-provided thinking content, folded by default.
- Add tests for output truncation metadata, artifact references, path recognition, Markdown safety, and code block copy controls where practical.

## Deferred: Pi Developer Extension Management

Goal: avoid exposing a global legacy package manager as if it were a project capability.

- Do not show the pi.dev catalog, install/remove controls, or developer-extension references in the internal-beta UI.
- OMP may continue loading externally configured Pi extensions for compatibility.
- Reconsider a Phi surface only after project-scoped enablement, live-session behavior, and an end-to-end callable integration are defined and tested.
- Keep the user-facing word "plugin" reserved for Phi plugins.

## P1: Runtime Foundation And Content Distribution (steps 0–5)

Goal: give Phi its own managed runtime so skills, specialist agents, notebooks, and wrappers stop depending on the host, then make content installable on top of it. Built inside-out; no public distribution in the beta.

Foundation decisions: [content-distribution.md](../decisions/content-distribution.md) and [environment.md](../contracts/environment.md). (Historical runtime foundation and distribution plans archived in Git history.)

- Step 0 — preparation: clean `resources/` leftovers and block new ones; delete the `create-database-connector` skill; commit `scripts/eval/`; dependency inventory for all script content.
- Step 1 — runtime and environment model: bundled `uv` for Python across all 4 platforms, built-in `phi-r` (shared portable R runtime + read-only store + isolated `libPath`) for R on Windows/macOS, and on-demand `micromamba` (`dl.omicsagent.cn` primary + `micro.mamba.pm` fallback, never downloaded on Windows) for Linux R and POSIX Nextflow wrappers; `~/.phi/runtime`; environments built from explicit locks, read-only, reference-counted.
- Step 2 — execution primitive: `runInEnvironment` with sanitised variables; isolation tests locally and in CI gate everything after.
- Step 3 — skills in environments: `skill_run`, declared script tools, `phi-python`, all script skills migrated.
- Step 4 — agents bound to environments: bash injection for specialist sessions; visualization rewritten as the `scripts/viz.py` CLI with declared script tools (tool names unchanged) running in the shared `phi-r` environment, and removed from the engine; `env_request` for extra packages. Includes the omp delegation spike.
- Step 5 — remaining consumers: Nextflow and Jupyter default to managed environments, with explicit, version-checked host versions for Nextflow and host kernels for notebooks; MCP stdio; environment panel.
- The main agent's bash originally used the host environment; as of 2026-12-10 (`083eb406`, `1c5b8260`), it uses managed-first per-ecosystem shim routing (historical design archived in Git history).
- Plugins (step 6), content distribution (step 7), and remote / HPC runtime (step 8) follow after the beta, except the local skill catalog and enablement, which may land in the beta if time allows.
- Status (2026-10-23): SSH projects now use the remote OMP RPC runtime exclusively; the rollback flag and desktop-side remote agent tools are removed. Legacy SSH sessions remain readable but cannot continue. First-use asset delivery remains release-verification work and does not change the internal beta's local workbench scope.
- Windows x64 acceptance (zero-WSL2 native path, **still pending clean-machine verification**): install the NSIS preview on a clean Windows account (no system Python, R, Rtools, Conda, or WSL2) and verify local chat, `uv`-backed Python environments, `phi-r`-backed R environments, and Notebook execution with top-bar progress and completion toast. Nextflow wrappers are hidden/disabled on Windows with remote Linux/HPC guidance. **Cutover gate (completed 2026-12-11 in `167577e6`)**: `ensure.ts` uses `backend-dispatch.ts`, and the implicit `win32-x64 -> linux-x64 (wsl2)` fallback in `resolveManagedLockPlatform` (`src/main/agent/envs/platform.ts`) has been retired.

## P1: Scientific Trust (completion, accuracy, reproducibility)

Status: **Substantially implemented (audited 2026-12-11; reconciled with `env_request`/SSH/CRAN on 2026-12-29).** Core T1–T8 items have landed; treat this section as a completed baseline with incremental follow-ups only, not an unstarted P1 backlog.

Goal: make a finished run carry evidence that it did what it reported, so a scientific result can be inspected and re-run rather than trusted on the agent's word.

Historical plan archived in Git history (originally T1–T8). This was an addition inside the existing P1 wrapper reliability and P2 polish scope, not a new product surface.

- T1 (done): one primary-output verdict for every run path (shared validator across local single-wrapper, composition, and remote jobs).
- T2 (done): snapshot the manifest into the run directory at creation, so upgrading a wrapper cannot retroactively change what an old run records.
- T3 (done, updated 2026-12-29): write the executing managed `envId`, lock digest, remote host identity, and `sourcePackages` (CRAN source builds) into saved notebook metadata, so a `.ipynb` identifies its own environment.
- T4 (done): capture Nextflow version, container runtime and image digest, host OS/arch and environment digest at run time; write `unknown` with a reason rather than omitting a field.
- T5 (done): reject invalid samplesheet inputs consistently and report duplicate mates, ambiguous lanes, and missing mates for explicitly paired-end input before submission.
- T6 (done, extended to remote SSH): optional closed-list machine verification on plan steps (`file_exists`, `non_empty_file`, `json_valid`, `table_schema`) plus scientific cross-check and staleness tracking.
- T7 (done): optional `expect` assertions on manifest outputs (non-empty, minimum rows, required columns, parse-as), so an empty or truncated output is not reported as usable.
- T8 (scoped/closed 2026-12-29): declared QC metric extraction remains bounded to the initial local wrapper set (`qc-extractors.ts`); do not add new bespoke log parsers in main process (future remote QC summaries should be emitted as structured JSON from the remote job side).
- Session provenance extension (2026-12-29): `exportPhiSession` now emits `provenance.json` (`phi-session-provenance-v1`) covering the primary `env_request` + remote SSH + CRAN `sourcePackages` workflow and written artifacts.

Does not include: provenance signing, remote attestation, deterministic bit-identical replay, a generic verification framework, or any change to the run state machine, approval model, or kernel protocol.

## P1: In-App Terminal (local, manual)

Goal: replace the terminal placeholder in the workspace side panel with a real local shell the user owns, and let the agent draft commands without ever running them.

Milestones T0–T5 (historical V1 plan archived in Git history); T1–T3 form the minimum internally usable terminal, T4–T5 complete V1.

Status (2026-10-06): merged into `main` and rendered inside the two-slot workbench; macOS manual checks (IME input, model drafts/explanations, drag resize, and terminal exit) completed in v0.1.3.

- T0 gate first: prove the PTY backend (`pi-natives` `PtySession` in a dedicated Bun worker, or `node-pty` as fallback) works in dev, `out/`, and the unpacked app, including resize, backpressure, and process-group cleanup. No mock-only panel ships if T0 fails.
- macOS local shells only. Terminals are grouped by project (or task directory for ordinary workspaces), survive panel collapse and chat switches, and close with the main window; no PTY restore across app restarts.
- Shell environment is an allowlist; Phi variables such as `PI_CODING_AGENT_DIR` and provider keys never reach the shell. The terminal is the user's own environment, not the runtime foundation's execution primitive.
- Terminal cleanup joins `cleanupMainWindowRuntime()` and fits inside the 2-second app quit budget.
- Bounded output: batching, ACK-based flow control, capped replay buffer and scrollback; terminal output is kept in memory only and is not logged.
- Agent assistance is tool-less: "write a command" and "explain selection" produce editable drafts; only an explicit user "send to terminal" writes to the PTY. No terminal tools are registered for the chat agent.
- Remote projects show "remote terminal comes later" and never fall back to a local shell.
- Add tests for IPC sender/frame checks, workspace resolution, lifecycle and idempotent close, environment allowlist, input transactions, output flow control, and draft-never-executes; verify real PTY behavior with a separate local smoke script.

## P1: Internal Logs

Goal: retain privacy-aware operational evidence without exposing support internals as user settings.

- Do not add a user-facing diagnostics settings page or raw support-summary export.
- Keep explicit full session export separate, with a clear warning that it includes conversation and tool output.
- Write logs to `~/.phi/logs`.
- Retain logs for 14 days by default.
- Avoid duplicating full tool output in ordinary logs.
- Add tests for log redaction and retention cleanup.

## P2: UX Polish And Beta Release Readiness

Goal: make the internal beta comfortable without expanding scope.

- Add minimal shortcuts: new session, focus input/search, and close dialogs.
- Keep search as local list filtering only.
- Render Markdown files with the existing renderer and use the existing CodeMirror for in-place editing. Text files share content search, explicit conflict-safe saves, and recoverable local drafts; show unsaved changes with a yellow marker on the file tab. Edit only complete UTF-8 previews within the current writable workspace.
- Continue using SDK/runtime automatic session names and support manual rename.
- Hide or clean up unsent and unrenamed empty sessions.
- Add lightweight read-only Git status: branch and dirty marker.
- Refresh Git status on project enter/switch, run completion, and manual refresh only.
- Show edit/write targets in the timeline and provide external reveal/open actions.
- Do not build a full diff viewer, command palette, drag-and-drop attachments, system notifications, automatic updates, or first-class OMX team/swarm dashboard in the beta.
- Update README with internal beta scope, manual update expectations, and macOS security prompt notes. Upgrades keep data in `~/.phi` (decided 2026-11-05); the README does not warn about resets.
- Run `bun run test`, `bun run lint`, `bun run typecheck`, and `bun run build` before beta handoff.

### Release And Workspace Hygiene Gates (2026-12-11)

Goal: keep releases reproducible and the working tree free of stale merged work.

- Keep `main` and the newest release tag in step. Earlier on 2026-12-11, `main` drifted 34 commits ahead of `v0.2.15` before PRs #37–#39 shipped in `v0.2.16` (PR #40, `3e10f308`); avoid letting large gaps accumulate without an explicit release decision.
- Releases are triggered by pushing the tag (`vX.Y.Z`); the Release workflow then builds and drafts the GitHub release. A manual `workflow_dispatch` run is not a release path, and its failure does not block a release — but any failing `Verify` job must be understood before tagging.
- Before tagging, run on `main`: `bun run typecheck`, `bun run lint` (0 errors, warnings within the `--max-warnings` budget), `bun run test`, and `bun run build`.
- After a branch merges, discard working-tree changes that `main` already contains, and delete untracked duplicates of tracked documents. Verify first with `git diff main -- <paths>`: an empty result means the local content already matches `main`; a non-empty result means the local copy is older or divergent and needs a decision, not a blind restore.
- Do not treat an untracked file as new work until it is compared against the tracked version on `main`. A stale untracked copy of a tracked document silently blocks branch switches.

## Public Biological Database Access

Status (2026-10-03): the experimental DB Connector core has been removed from this
release. The main agent reads public REST URLs with its existing `read` tool and uses
`download_file` directly for database files. Existing local connector settings are
ignored rather than deleted.

Public biological databases are now provided via installable MCP connectors in `phi-packages` (`phi.omicsagent.cn`).

## After Internal Beta: Group Chat And Mobile Companion

2026-10-24 scope clarification: the current kernel plan delivers one execution mode for local and remote sessions with UI decoupling. Personal/laboratory editions, membership, shared resources and communication (historical planning archived in Git history) belong to the **next major version**. Current work only preserves compatible design boundaries; it does not implement personal identity storage or a multi-user foundation. Laboratory collaboration precedes personal friend networking within that future version. This note does not authorize coding or expand current-beta scope.

Decided 2026-10-23 (historical design archived in Git history). None of this enters the beta.

1. Close out the beta first: P2 polish and the remote default-on checks.
2. G1a — desktop group chat: one user with several Phi specialist agents in one conversation; members run in parallel as child runs, with per-member output directories (design §16).
3. C0–C6 — mobile companion V1 for iPhone (Android in a later upgrade): PWA through a self-hosted TLS-passthrough relay (Tailscale Serve optional), local projects only; the contract reserves remote-project fields.
4. G1b — group chat on the phone, after C5 and G1a.
5. V1.1 — remote (SSH / HPC) projects and remote group chat on the phone, only after the remote runtime is on by default.

### Event-Driven Assistant Branch Disposition (2026-12-11)

`origin/codex/event-driven-assistant` (15 commits absent from `main`, 155 files, +13.5k lines, branched from the 2026-11-18 baseline) was evaluated and **not merged**:

- `git merge-tree` reports 61 conflicts (54 content, 5 modify/delete, 2 add/add). Per-commit cherry-pick simulation still conflicts 18–40 times, because later commits depend on files introduced earlier in the same branch.
- Its goals — several concurrent tasks per chat, replaying interrupted runs after exit — contradict P0 decisions in this roadmap: one active run per session, and marking interrupted runs on exit.
- Its own plan document is titled as a next-major-version plan and states that it proceeds on a separate branch while beta fixes ship independently.

Retained for later: execution-time resource serialization (AST rewrite, batch edit, and file-write races; concurrent shell isolation). `main` today has dispatch-time conflict detection only (`src/main/agent/agents/write-leases.ts`); there is no execution-time admission, no atomic read-modify-write, and no resource scheduler. See [execution-resource-serialization.zh-CN.md](../design/execution-resource-serialization.zh-CN.md) for the first-principles analysis, design, and acceptance criteria. Any future adoption must be re-implemented against current `main` rather than cherry-picked.

## Deferred Until After Internal Beta

- Public distribution, formal signing/notarization, and automatic updates.
- Full command palette.
- Cross-session full-text search.
- Drag-and-drop file/image attachments.
- In-app editing of AGENTS.md, Skills, or MCP config.
- Runtime / content distribution steps 6–8: Phi plugins (visualization packaged as the first plugin), content distribution (packages, catalogs, wrapper and connector packaging, signed remote registry, installer slimming), remote / HPC runtime; side tracks: data access redesign, multi-agent orchestration on omp.
- Full diff/review UI and Git operations.
- System notifications.
- Dedicated OMX team/swarm dashboard.
- Remembered approval allowlists or path/command rules.
- Agent-driven capability expansion (additional sources, project capability creation via `capability_create`) and its safety controls (historical draft archived in Git history).
- Project-level provider credential isolation.
- Phi-specific model registry editor.
- Automatic sync or import/export beyond backup-friendly local files.
- Terminal follow-ups: SSH / remote project terminals, Windows and unverified Linux support, viewing or taking over agent-run shells, command completion tracking, split panes, terminal settings page, and using Phi-managed environments inside the terminal.
