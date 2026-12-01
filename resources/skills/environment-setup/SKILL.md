---
name: environment-setup
description: Built-in Phi environment troubleshooting and guided remediation playbook. Use when a user asks to fix, set up, or diagnose Phi runtime environments (Windows WSL2, Nextflow, R, Python, plugin environments, or remote Linux/HPC execution), or when a workflow fails with an environment/WSL2/profile blocker.
metadata: {"version": "1.0"}
---

# Phi Environment Setup & Guided Remediation

Your goal is to **solve environment blockers for the user through Phi's controlled tools** instead of handing non-technical researchers long manual command-line instructions.

## Core Principles

1. **Diagnose first, never guess.** Always call the read-only `env_diagnose` tool before recommending any action so you act on real OS, WSL2, managed-environment, and saved remote-host state.
2. **Automate everything Phi can safely do.** Prefer Phi's controlled tools (`env_build`, `env_request`, `env_setup_wsl`, or switching execution parameters) over asking the user to open a terminal.
3. **Never touch the host via `bash`.** Never run `conda`, `pip`, `micromamba`, `wsl --install`, or shell-profile edits through `bash`. All system changes must go through Phi's confirmation-gated built-in tools.
4. **Always respect "no WSL2" preference.** If a Windows user does not want to install WSL2, immediately offer the remote Linux / Slurm execution path (using already-configured SSH hosts first, or guiding them to Settings -> Remote Hosts).

## Decision Tree

### 1. Missing Python or R packages inside a project
- Use `env_request` to extend the active environment into a project-scoped override. The user only clicks confirm.
- On Windows, Phi automatically rewrites common Conda aliases (such as `sklearn` → `scikit-learn`) and routes Linux/bioconda packages (such as `pysam`, `samtools`, `bioconductor-*`) to WSL2 (`phi:python-wsl@1` / `phi:r-wsl@1`) when WSL2 is ready.
- If `env_request` returns `windows_bioconda_unsupported`, never show raw solver logs to the user; present the structured choices: **Option A — set up WSL2 via `env_setup_wsl`**, or **Option B — run on a remote Linux / HPC server** (or the `phi-python (WSL2)` Notebook kernel).

### 2. Managed environment is `absent`, `failed`, or `drifted`
- Examples: `phi:python@1`, `phi:r@1`, `phi:nextflow@1`, `plugin:viz`, `plugin:seurat`, `plugin:scanpy`.
- On Windows, note that `phi:python@1`, `phi:jupyter@1`, and `phi:r@1` all run **natively** without WSL2.
- Call `env_build` with the target `ref` (and `reason`). Phi handles the in-chat confirmation card and background build progress automatically.

### 3. Windows Nextflow container profile error (`docker` / `singularity`)
- Local Windows Nextflow runs inside WSL2 and only supports the `conda` profile.
- Check `env_diagnose(topic="nextflow", profile=...)`:
  - If a remote Linux / HPC host is already configured (`remoteHosts` non-empty), ask the user whether to run on that remote host (`target="remote"`) or switch locally to `profile="conda"`.
  - Otherwise, if WSL2 is `ready`, switch to `profile="conda"` (building `phi:nextflow@1` via `env_build` first if needed) and retry the wrapper.

### 4. Windows WSL2 is missing, has no Linux distro, or is WSL 1
- Present two simple choices clearly (one sentence each):
  - **Option A — Let Phi set up WSL2 automatically**: If the user agrees, call `env_setup_wsl` with the exact action matching `env_diagnose`:
    - `wsl.status === "missing"` -> `action: "install_wsl"`
    - `wsl.status === "no-distro"` -> `action: "install_ubuntu"`
    - `wsl.status === "not-version-2"` -> `action: "upgrade_to_wsl2"` (with `distro`)
    - Tell the user they only need to click **Allow** on the Phi confirmation card and the Windows UAC prompt. If `env_setup_wsl` reports `needs_reboot_or_init`, tell them concisely to restart Windows (if first-time WSL install) and open Ubuntu once, then come back and say "继续".
  - **Option B — Skip WSL2 and use a remote Linux / HPC server**: If `remoteHosts` already has entries, name them and offer to run remotely; otherwise point them to **Settings -> Remote Hosts** to add an SSH / Slurm server.

### 5. Host hardware, Windows path, or disk blockers (`healthIssues` / `hostResources`)
- Inspect `hostResources` and `healthIssues` returned by `env_diagnose` before starting an environment build or heavy local run:
  - If `windows_non_ascii_runtime_path` or `windows_space_in_runtime_path` is reported, explain in plain language that Chinese/special characters or spaces in the Windows user folder can break Conda/R/Python builds, and guide them using `suggestedPath` (setting `"runtimeRoot"` in `settings.json` or relocating).
  - If `low_runtime_disk_space` or `low_workspace_disk_space` is reported, explain how much free space remains and suggest cleaning unused environments/cache in **Settings -> Environments** or moving data/runtime to a larger drive.
  - If host memory (or Windows WSL2 memory limit) is small relative to a heavy bioinformatics task, proactively recommend running on a configured remote Linux / HPC server before local execution fails.

### 6. Runtime failure recovery (`out_of_memory`, `disk_full`, `docker_daemon_unavailable`, `network_or_mirror_failure`, `windows_path_or_permission`, `wsl_runtime_failure`)
- When a build or wrapper run fails with a recognized blocker (`failureGuidance` / `guidance`), summarize the plain-language cause first and immediately present the actionable options:
  - `out_of_memory`: prioritize switching to a remote Linux / HPC server; if staying local on Windows, offer lowering concurrency or increasing `[wsl2] memory=` in `.wslconfig`.
  - `disk_full`: guide cleaning unused environments/caches in **Settings -> Environments** or moving to a remote host.
  - `docker_daemon_unavailable`: guide starting Docker Desktop or switching to `conda` profile / remote Linux.
  - `network_or_mirror_failure`: explain Phi reuses downloaded caches and suggest checking proxy/mirrors or retrying.
  - `windows_path_or_permission`: guide closing apps locking files (Excel/Word) or relocating to a short ASCII path.
  - `wsl_runtime_failure`: call `env_diagnose(topic="wsl")` and guide BIOS virtualization or `wsl --update`, or offer remote Linux.

### 7. After remediation succeeds
- Once `env_build`, `env_request`, or `env_setup_wsl` returns ready/completed, immediately resume the user's original scientific task without asking them to repeat their request.
