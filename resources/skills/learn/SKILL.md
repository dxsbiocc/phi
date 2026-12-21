---
name: learn
description: Distill verified successes, failure root causes, and domain workflows from the current session (or selected project memories) into Project Memory, Skills, Agents, Wrapper proposals, or Plugins.
metadata:
  category: workflow
---

# Learn — Contrastive Retrospective & Epistemic Capability Routing

## When to Use

Activate this skill when the user enters `/learn`, invokes `$learn`, promotes verified project memories, or explicitly asks (in English or Chinese, e.g., "distill what worked and what failed", "复盘沉淀本轮任务的成功做法与踩坑经验") to extract reusable lessons.

## Anti-Noise & Evidence Gate

Every candidate item must pass strict epistemic filtering before you propose persisting it:

1. **Require Verifiable Session Evidence**:
   - Ground every finding in concrete tool outputs, validated scripts or workspace artifacts, dataset inspection results, or explicit `failureHistory` diagnostics observed in the current conversation (or explicitly quoted project memory entries).
   - Contrast initial failures or retries against the final verified fix so both the **root cause** and the **validated resolution** are captured.
2. **Reject Speculation & Engine Internals**:
   - **Never** write unverified hypotheses, transient network/UI glitches, one-off typos, or generic textbook facts into long-term storage.
   - **Never** leak or copy Phi internal engine prompt mechanics, system tags, or harness instructions into project memory, skills, agents, or plugins.
3. **No-Op When Signal Is Absent**:
   - If the current session contains no verified, non-trivial lessons worth persisting, state that clearly and stop without creating filler entries.

## Epistemic Routing Protocol (4 Capability Tiers + Plugin Bundling)

Classify every verified finding along three orthogonal axes—**scope** (single-project vs. cross-project), **isolation** (shared main context vs. isolated specialist role), and **determinism** (contextual judgment vs. fixed pipeline contract)—and present a structured candidate summary to the user.

**Mandatory Confirmation Gate**: Always call `ask_user_question` to confirm which candidate items to persist, their target tier, and exact destination scope before creating or modifying any project or global file. Never silently mutate global capabilities or project files.

### Tier 1 — Project-Specific Facts & Guardrails (`Project Memory`)

- **Scope**: Quirks bound to the active dataset, repository, cohort, or compute host—such as Ensembl version suffixes (e.g., `.12`), sample barcode delimiter mismatches (`-` vs `.`), host mount paths (e.g., `/scratch`), cohort grouping caveats, or reference genome builds.
- **Routing Action**:
  - When Project Memory is enabled: invoke the `learn` tool to record concise procedural guardrails into `learned.md` (single-line rules under 280 characters so `step-lessons` can inject them into downstream `PlanStep` prompts) or persist workspace-evidenced observations into empirical memory (`empirical.json`).
  - When Project Memory is disabled: explicitly inform the user that Project Memory is currently turned off (and can be enabled in Memory settings), and ask whether they want the guardrail documented in project-level notes instead.

### Tier 2 — Reusable Cross-Project Domain Methodology (`Skill` → `$create-skill`)

- **Scope**: Transferable analytical methodologies, parameter selection decision trees, statistical rigor checklists, and troubleshooting workflows that generalize across projects while still requiring contextual judgment.
- **Routing Action**:
  - Follow `$create-skill` (`skill://create-skill`) to deduplicate against existing skills, confirm scope (`.phi/skills/<slug>/SKILL.md` vs. `~/.phi/skills/<slug>/SKILL.md`), write/merge the progressive-disclosure `SKILL.md` (with **Anti-patterns**), and run `capability_validate({ kind: "skill", path: ..., reload: true })`.

### Tier 3 — Isolated Specialist Role (`Agent` → `$create-agent`)

- **Scope**: Recurring subtasks that genuinely need an **isolated context window**, **least-privilege tool allowlist** (e.g. read-only auditor/reviewer), or **dedicated model/environment policy**.
- **Routing Action**:
  - Follow `$create-agent` (`skill://create-agent`) to pass the necessity gate, confirm scope (`.phi/agents/<Name>.md` vs. `~/.phi/agents/<Name>.md`), author the contract-compliant `.md` file, and run `capability_validate({ kind: "agent", path: ..., reload: true })`.

### Tier 4 — Fixed-Contract Reproducible Pipeline (`Wrapper Proposal` → `$create-wrapper`)

- **Scope**: Standardized bioinformatics or computational workflows with fixed parameters, strict input/primary-artifact contracts, and 100% deterministic cross-batch rerun and provenance snapshot requirements.
- **Strict Guardrail**:
  - **Never** hastily package an ad-hoc session script directly into an untested, non-standard wrapper during `/learn`.
- **Routing Action**:
  - Output a structured **Wrapper Proposal** covering: (1) input files & invariants, (2) primary/secondary output artifact contracts, (3) parameter table with types/defaults/ranges, and (4) pinned container/Conda environment dependencies.
  - Guide the user to invoke `$create-wrapper` to complete formal Nextflow + Manifest authoring and end-to-end verification.

### Bundling Option — Multi-Component Distribution (`Plugin` → `$create-plugin`)

- **When to Suggest**: Only when the distilled output spans multiple interdependent skills/agents and/or a shared runtime environment intended for versioned reuse or team distribution.
- **Routing Action**: Follow `$create-plugin` (`skill://create-plugin`), validate with `capability_validate({ kind: "plugin", path: ... })`, and hand off the directory for local plugin installation.

## Execution Checklist

- [ ] Audit session tool outputs, verified artifacts, and resolved failures; discard speculative or noisy items.
- [ ] Classify each verified lesson into Tier 1 (Memory), Tier 2 (Skill), Tier 3 (Agent), Tier 4 (Wrapper Proposal), or Plugin bundle.
- [ ] Present the candidate list and call `ask_user_question` for explicit user approval of target tier and scope.
- [ ] Execute approved writes and run `capability_validate(..., reload: true)` for every created/updated skill or agent (or `reload: false` for plugin directories).
- [ ] Summarize what was persisted, validated, and reloaded.
