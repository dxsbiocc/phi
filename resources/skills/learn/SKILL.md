---
name: learn
description: Distill verified successes, failure root causes, and domain workflows from the current session into project memory, reusable skills, or formal wrapper proposals.
metadata:
  category: workflow
---

# Learn — Contrastive Retrospective & 3-Tier Epistemic Routing

## When to Use

Activate this skill when the user enters `/learn`, invokes `$learn`, or explicitly asks (in English or Chinese, e.g., "distill what worked and what failed", "复盘沉淀本轮任务的成功做法与踩坑经验") to extract reusable lessons from the current session.

## Anti-Noise & Evidence Gate

Every candidate item must pass strict epistemic filtering before you propose persisting it:

1. **Require Verifiable Session Evidence**:
   - Ground every finding in concrete tool outputs, validated scripts or workspace artifacts, dataset inspection results, or explicit `failureHistory` diagnostics observed in the current conversation.
   - Contrast initial failures or retries against the final verified fix so both the **root cause** and the **validated resolution** are captured.
2. **Reject Speculation & Engine Internals**:
   - **Never** write unverified hypotheses, transient network/UI glitches, one-off typos, or generic textbook facts into long-term storage.
   - **Never** leak or copy Phi internal engine prompt mechanics, system tags, or harness instructions into project memory or user skills.
3. **No-Op When Signal Is Absent**:
   - If the current session contains no verified, non-trivial lessons worth persisting, state that clearly and stop without creating filler entries.

## 3-Tier Epistemic Routing Protocol

Classify every verified finding along two axes—**scope of validity** (current project vs. cross-project) and **contract determinism** (contextual judgment vs. fixed pipeline contract)—and present a structured candidate summary to the user.

**Mandatory Confirmation Gate**: Always call `ask_user_question` to confirm which candidate items to persist and their exact target scope before creating or modifying any project or global file. Never silently mutate global skills or project files.

### Tier 1 — Project-Specific Facts & Guardrails (`Project Memory`)

- **Scope**: Quirks bound to the active dataset, repository, cohort, or compute host—such as Ensembl version suffixes (e.g., `.12`), sample barcode delimiter mismatches (`-` vs `.`), host mount paths (e.g., `/scratch`), cohort grouping caveats, or reference genome builds.
- **Routing Action**:
  - When Project Memory is enabled: invoke the `learn` tool to record concise procedural guardrails into `learned.md` (single-line rules under 280 characters so `step-lessons` can inject them into downstream `PlanStep` prompts) or persist workspace-evidenced observations into empirical memory (`empirical.json`).
  - When Project Memory is disabled: explicitly inform the user that Project Memory is currently turned off (and can be enabled in Project Memory settings), and ask whether they want the guardrail documented in project-level context notes instead.

### Tier 2 — Reusable Cross-Project Domain Methodology (`Skill`)

- **Scope**: Transferable analytical methodologies, parameter selection decision trees, statistical rigor checklists, and troubleshooting workflows that generalize across projects while still requiring contextual judgment.
- **Required Progressive-Disclosure Structure**:
  - Minimal valid YAML frontmatter (`name`, concise single-line `description`, and `metadata.category`).
  - Actionable workflow steps, diagnostic decision criteria, and verification gates.
  - **Anti-patterns (What Failed & Why)**: Explicit guardrails derived from real failures encountered in the session so future runs avoid repeating the same mistake.
  - Optional pure read-only or deterministic helper scripts when structured checks improve reliability.
- **Routing Action**:
  - Confirm the target scope with the user first: **project scope** (`.phi/skills/<skill-slug>/SKILL.md`) vs. **user scope** (user-level skills directory).
  - Create a new `SKILL.md` or incrementally merge into an existing skill without duplicating rules.

### Tier 3 — Fixed-Contract Reproducible Pipeline (`Wrapper Proposal`)

- **Scope**: Standardized bioinformatics or computational workflows with fixed parameters, strict input/primary-artifact contracts, and 100% deterministic cross-batch rerun and provenance snapshot requirements.
- **Strict Guardrail**:
  - **Never** hastily package an ad-hoc session script directly into an untested, non-standard wrapper during `/learn`.
- **Routing Action**:
  - Output a structured **Wrapper Proposal** covering:
    1. Input files, formats, and validation invariants;
    2. Primary and secondary output artifact contracts;
    3. Parameter table with types, defaults, and valid ranges;
    4. Pinned container/Conda environment dependencies.
  - Guide the user to invoke `$create-wrapper` to complete formal Nextflow + Manifest authoring and end-to-end verification.

## Execution Checklist

1. Audit session tool outputs, `failureHistory`, and validated final artifacts to extract high-signal candidates.
2. Present candidates grouped by **Tier 1 / Tier 2 / Tier 3** with one-line evidence citations and confirm targets via `ask_user_question`.
3. Deduplicate against existing `learned.md`, empirical memory, or target `SKILL.md` entries before writing; keep `learned.md` bullets single-line and free of control characters, backticks, or angle brackets.
4. Report exact persisted paths (or the Tier 3 `$create-wrapper` handoff specification) once approved writes complete.
