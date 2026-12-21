---
name: create-skill
description: Author or incrementally update a reusable Phi Skill (SKILL.md with optional references and deterministic script tools), validate it with capability_validate, and hot-reload it into the session.
metadata:
  category: workflow
---

# Create Skill

## When to Use

Activate this skill when the user asks to create, distill, or update a reusable **Skill**, or when `$learn` routes a verified cross-project methodology to Tier 2.

## Boundary Check (Skill vs. Memory vs. Agent vs. Wrapper)

Before creating a skill, confirm that **Skill** is the right abstraction:
- **Use Project Memory (`learned.md`)** instead if the rule only applies to one dataset, host path, or repository.
- **Use an Agent (`$create-agent`)** instead if the task requires an isolated context window, a restricted tool allowlist, or an independent reviewer/delegation role.
- **Use a Wrapper (`$create-wrapper`)** instead if the task is a fixed-contract, 100% deterministic Nextflow pipeline with locked inputs/outputs.
- **Use a Skill** when the knowledge is a reusable workflow, parameter decision tree, checklist, or troubleshooting playbook that still requires contextual judgment.

## Mandatory Pre-Write Checks

1. **Deduplicate First**: Check existing skills in `<cwd>/.phi/skills/` and `~/.phi/skills/` (and installed skills via `capability_search`) to avoid creating overlapping skills. Prefer merging into an existing skill when the topic matches.
2. **Confirm Scope via `ask_user_question`**: Always confirm before writing:
   - Skill slug (`^[a-z0-9][a-z0-9-]{0,63}$`, must match the folder name)
   - Target scope: **project** (`<cwd>/.phi/skills/<slug>/SKILL.md`) or **user-global** (`~/.phi/skills/<slug>/SKILL.md`)
   - Whether to create new or merge into an existing skill.

## Phi Skill Contract (v1.2.0)

```text
<scope-root>/<skill-slug>/
  SKILL.md              # Required: YAML frontmatter + concise actionable instructions
  references/           # Optional: deep reference docs loaded only when needed
  scripts/              # Optional: deterministic helper scripts (.py, .R, .sh, .js, .mjs)
```

### Frontmatter Rules

- `name`: lowercase alphanumeric + hyphens (`^[a-z0-9][a-z0-9-]{0,63}$`), **exact match** with the parent directory name.
- `description`: concise single-line summary stating what the skill does and when to trigger it.
- `metadata`: string-to-string map (e.g. `category: workflow` or `category: analysis`).
- Optional `phi:` block (only when declaring script tools or environments):
  - `toolPrefix`: `^[a-z][a-z0-9]{1,11}$` (cannot use reserved prefixes: `skill`, `env`, `http`, `wrapper`, `agent`, `db`, `mcp`, `capability`, `find`).
  - `scripts`: array of `{ name, description, run, args, approval: 'read' | 'write', output?, timeoutSeconds? }`.
  - `networkHosts`: array of `{ host, purpose, dataSent? }` if scripts contact external hosts.

### Progressive-Disclosure Body Structure

Keep `SKILL.md` concise and high-signal:
1. **When to Use** — explicit trigger conditions.
2. **Workflow / Decision Criteria** — concrete, verifiable steps.
3. **Anti-patterns (What Failed & Why)** — real failure modes and exact fixes grounded in verified evidence.
4. **Verification Gate** — how to confirm the work succeeded before reporting done.

Move long tables, schemas, or examples into `references/*.md` and link them from `SKILL.md`.

## Mandatory Validation & Hot-Reload Gate

After writing or editing `SKILL.md`:
1. Call `capability_validate({ kind: "skill", path: "<skill-dir>", reload: true })`.
2. If any `errors` are returned, fix every error and re-run `capability_validate` until `ok: true` with 0 errors.
3. Report the validated path, summary, and any warnings to the user.
