---
name: create-plugin
description: Scaffold and validate a distributable Phi Plugin directory (phi-package.yaml bundling skills, agents, and optional environments) using capability_validate so it can be installed from a local directory.
metadata:
  category: workflow
---

# Create Plugin

## When to Use

Activate this skill when the user wants to package and distribute a cohesive bundle of **Skills**, **Agents**, and optional **Environments** as a versioned **Phi Plugin**, or when `$learn` recommends bundling multiple interdependent capabilities.

If only a single standalone skill or agent is needed for local use, prefer `$create-skill` or `$create-agent` instead of a full plugin.

## Mandatory Pre-Write Confirmation

Before creating the plugin directory, call `ask_user_question` to confirm:
- Plugin `id`: lowercase slug (`^[a-z][a-z0-9-]{1,63}$`, e.g. `sc-qc-suite`).
- `toolPrefix`: short unique prefix (`^[a-z][a-z0-9]{1,11}$`, not reserved: `skill`, `env`, `http`, `wrapper`, `agent`, `db`, `mcp`, `capability`, `find`).
- Target output directory (e.g. `<cwd>/<plugin-id>` or a user-specified folder).
- Included components: which `skills/`, `agents/`, and optional `environments/` to bundle.

## Phi Plugin Contract (v1.2.0)

```text
<plugin-dir>/
  phi-package.yaml
  skills/
    <skill-slug>/
      SKILL.md
  agents/
    <AgentName>.md
  environments/           # Optional: only when scripts/agents require a dedicated runtime
    <env-name>/
      environment.yml     # or pyproject.toml / r.yaml
```

### Required `phi-package.yaml` Fields

```yaml
schemaVersion: 1
id: my-plugin
type: plugin
version: 0.1.0
title: My Plugin
summary: Concise description of the bundled capabilities (max 300 chars).
toolPrefix: myplug
components:
  skills:
    - skills/my-skill
  agents:
    - agents/MySpecialist.md
```

### Contract Guardrails

- Do **not** create reserved directories `mcp/`, `wrappers/`, or `orchestrator/` inside a plugin.
- Every path in `components.skills` must match `^skills/[a-z0-9][a-z0-9-]{0,63}$` and contain a valid `SKILL.md`.
- Every path in `components.agents` must match `^agents/[A-Z][A-Za-z0-9]*\.md$` and pass agent contract validation.
- Follow `$create-skill` and `$create-agent` conventions for each bundled component.
- Never silently install or overwrite an already-installed plugin in `~/.phi/packages/`.

## Mandatory Validation & Install Handoff

After authoring the plugin files:
1. Call `capability_validate({ kind: "plugin", path: "<plugin-dir>" })`.
2. Fix every reported error across `phi-package.yaml`, bundled skills, bundled agents, and environments until `ok: true` with 0 errors.
3. Present the validated plugin directory path and summary, and instruct the user to install it via **Settings → Plugins → Install from local directory** (where Phi previews and confirms installation).
