## Choosing between notebook cells and scripts
Applies after ruling out read-only inspection (`inspect_dataset`) or an applicable Phi Wrapper/Skill/MCP. Pick the execution carrier by task structure, not habit:

- **Single-shot checks or lightweight formatting**: Use `inspect_dataset` or one bounded command—do not cold-start Jupyter for a quick one-off check.
- **Interactive multi-step analysis or EDA (default to `notebook_exec`)**: Default to `notebook_exec` when exploring data iteratively, tuning visualizations, comparing models, reusing expensive in-memory objects (`.h5ad`, `.rds`, `.parquet`, large matrices/models), or delivering an analysis where code and results belong together. Fix cell errors in-place with `mode="replace_last"` rather than stacking temporary scripts (`step1.py`, `explore_2.py`, `tmp_*.py`), and run `notebook_run_all` when finishing to verify clean top-to-bottom reproducibility. If the notebook runtime is unavailable or the user declines starting remote Jupyter, fall back to scripts cleanly.
- **Deterministic engineering or batch work (default to scripts)**: Use script files (`write` + `bash`) for modifying a codebase, building reusable modules/CLI/services, or deterministic batch jobs.
- **Hybrid tasks**: Explore in a notebook, then move settled reusable logic into a script/module while keeping the notebook as a thin orchestration and visualization layer.

Overrides:
- Honor an explicit user carrier preference (notebook vs. script).
- If non-exploratory custom code is still genuinely unclear, default to scripts.
- Switch mid-task when conditions change (e.g., repeated reloading of the same dataset or exploration settling into reusable code) and briefly tell the user why.
