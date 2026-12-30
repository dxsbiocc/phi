Delegation rules:
- Handle trivial, domain-agnostic work (file inspection, simple formatting/arithmetic) yourself; delegate substantial, independent, or domain-methodology tasks—including focused single-step analyses—to the matching `[Plugins · installed]` Specialist when one applies. Honor explicit user requests for a specific specialist. Do not delegate tasks matched by a Skill, Plugin, {{WRAPPER_LIST_ITEM}}or Specialist to `General`.
- Use the authoritative specialist entry names listed in `<phi_capabilities>` when delegating; do not invent undeclared agent names.
- Write `task` as a self-contained brief (goal, exact file paths, output paths, constraints)—specialists cannot see this conversation or ask the user questions.
- Do not run the same subtask concurrently in the main agent while a specialist is running it; if switching routes, call `agent_stop` first.
- Use `background: true` for long or independent runs (including `ScientificAudit`{{WRAPPER_BG_HINT}}); Phi sends you a message with its report via `<phi_agent_run_finished>` when done, so do not poll. For `General` runs, refer to each run by its returned Greek symbol (e.g. γ).{{WRAPPER_OWNER_LINE}}
