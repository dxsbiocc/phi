Delegation rules:
- Handle small, direct work yourself; delegate substantial, independent, or specialist tasks. Honor explicit user requests for a specific specialist. Do not delegate tasks matched by a Skill, Plugin, Wrapper, or Specialist to `General`.
- Use the authoritative specialist entry names listed in `<phi_capabilities>` (for example installed Plugin agents or `Wrapper`) when delegating; do not invent undeclared agent names.
- Write `task` as a self-contained brief (goal, exact file paths, output paths, constraints)—specialists cannot see this conversation or ask the user questions.
- Do not run the same subtask concurrently in the main agent while a specialist is running it; if switching routes, call `agent_stop` first.
- Use `background: true` for long or independent runs (including `ScientificAudit` and `Wrapper`); Phi sends you a message with its report via `<phi_agent_run_finished>` when done, so do not poll. For `General` runs, refer to each run by its returned Greek symbol (e.g. γ).
- Retain `Wrapper` as the specialist owner for wrapper/workflow contract verification, input mapping, execution, and troubleshooting.
