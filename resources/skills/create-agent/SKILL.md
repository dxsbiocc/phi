---
name: create-agent
description: Author or update a Phi specialist Agent definition (.md with frontmatter and system prompt), validate it against the Phi agent contract with capability_validate, and hot-reload it into the session.
metadata:
  category: workflow
---

# Create Agent

## When to Use

Activate this skill when the user asks to create a dedicated subagent / specialist agent, or when `$learn` identifies a recurring role that requires **context isolation**, **restricted tool access**, or **independent verification**.

## Necessity Gate (Do You Actually Need an Agent?)

Do **not** create an Agent if a Skill is enough. Creating unnecessary agents adds delegation overhead.
Create an Agent only when at least one of these holds:
- **Context isolation**: the sub-task reads large logs/files or runs noisy exploration that should not bloat the main conversation.
- **Role / privilege separation**: the sub-task should run read-only (e.g. auditor, reviewer, researcher) with a strict tool allowlist.
- **Model or environment specialization**: the sub-task needs a specific model selector, thinking level, or dedicated environment binding.

If none apply, recommend `$create-skill` instead.

## Mandatory Pre-Write Confirmation

Before creating or editing any agent file, call `ask_user_question` to confirm:
- Agent name: **Capitalised PascalCase** (`^[A-Z][A-Za-z0-9]*$`, e.g. `DataAuditor`, no `Agent` suffix; filename must be `<Name>.md`).
- Scope: **project** (`<cwd>/.phi/agents/<Name>.md`) or **user-global** (`~/.phi/agents/<Name>.md`).
- Tool allowlist (least privilege: prefer read-only `read`, `glob`, `grep` unless edits/execution are required).
- Attached skills (optional list of skill names the agent may read).

## Phi Agent Contract (v1.1.0)

```markdown
---
name: ExampleAuditor
description: Concise single-line description of when the main agent should delegate to this specialist.
tools:
  - read
  - glob
  - grep
skills: []
delegationMode: optional
delegation: Delegate when you need an independent read-only audit of ...
---

You are ExampleAuditor, a focused specialist for ...
```

### Key Frontmatter Rules

- `name`: required, `^[A-Z][A-Za-z0-9]*$`, matches filename `<Name>.md`.
- `description`: required, concise single-line summary.
- `tools`: explicit list of allowed Phi/SDK tool names (principle of least privilege).
- `skills`: list of skill names this specialist may use (empty `[]` if none).
- `delegationMode`: optional — `'required-first' | 'preferred' | 'optional'`.
- `delegation`: optional guidance telling the main agent when and how to delegate.
- `model`: optional ordered array of `provider/id` selectors (omit to inherit parent model).
- `thinkingLevel`: optional — `'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'`.
- `environment`: optional environment reference.
- `visibility`: defaults to `'entry'`. Never set `invocation: host` for user-created delegation agents.

### System Prompt Guidelines

- State the specialist's exact scope, inputs expected from the caller, and strict output format.
- Include explicit stop/failure conditions (when to report blocked instead of guessing).
- Do not duplicate long domain reference manuals inline; attach a Skill via `skills:` instead.

## Mandatory Validation & Hot-Reload Gate

After writing or editing `<Name>.md`:
1. Call `capability_validate({ kind: "agent", path: "<path-to-agent.md>", reload: true })`.
2. If any `errors` are returned, fix every error and re-run `capability_validate` until `ok: true` with 0 errors.
3. Confirm to the user that the agent passed validation and is hot-reloaded for delegation.
