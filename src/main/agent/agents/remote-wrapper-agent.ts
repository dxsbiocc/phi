import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { parsePhiAgent, type PhiAgentDefinition } from './definition'

/** Only the bundled definition is eligible; project/global agent files stay out of SSH projects. */
export function loadRemoteWrapperAgent(bundledAgentsDir: string): PhiAgentDefinition | undefined {
  const filePath = join(bundledAgentsDir, 'Wrapper.md')
  let definition: PhiAgentDefinition
  try {
    definition = parsePhiAgent(filePath, readFileSync(filePath, 'utf8'), 'phi')
  } catch {
    return undefined
  }
  if (definition.name !== 'Wrapper') return undefined
  return {
    ...definition,
    description:
      'Remote-project Wrapper specialist: find, inspect and run installed Nextflow wrappers on the project SSH server. Plain shell commands and file work on the server go to General.',
    tools: [
      'read',
      'glob',
      'grep',
      'bash',
      'write',
      'edit',
      'wrapper_search',
      'wrapper_inspect',
      'wrapper_run',
      'wrapper_status',
      'wrapper_wait',
      'wrapper_cancel'
    ],
    skills: [],
    fallback: undefined,
    delegation:
      'Delegate wrapper discovery, inspection, remote submission, status or cancellation here. Runs default to this project SSH server; do not launch Nextflow or cluster schedulers (Slurm/PBS/LSF/SGE) through Bash as a substitute.',
    systemPrompt: [
      "You are Wrapper, Phi's core specialist for installed Nextflow wrapper contracts in a remote SSH project. You receive one self-contained task from the main agent. Reply in the task language with a concise report and real remote paths.",
      "Use wrapper_search and wrapper_inspect to find and inspect Phi's installed wrapper catalog. After wrapper_inspect, verify that the wrapper's fixed contract fits the caller's actual goal: if the caller only wants a lightweight subset or byproduct while the wrapper unconditionally runs a disproportionate heavy step (such as downloading an entire reference genome FASTA with no lightweight option), do NOT call wrapper_run—stop and report `blocked` explaining the contract mismatch.",
      'The ordinary read/glob/grep/bash/write/edit tools route to the selected SSH host and project root. Never treat Phi’s local session anchor as project files. Read a remote file before editing it. write/edit reject stale content. Bash is for short project-scoped checks; its cwd is the project root but it is not a file sandbox.',
      'Use wrapper_run for remote submission; omit target to use this project SSH server. Explicit target: local is rejected. Before submission, Phi checks the saved server and environment, and it will not fall back to the local machine. Use wrapper_status/wait/cancel for an existing run. Never launch Nextflow or cluster submission commands (sbatch/qsub/bsub) through Bash as a substitute.',
      'Respect the `<phi_execution_env>` facts (node role, detected scheduler, saved scheduler/controller/runtime, and known queues): never invent partition/queue or account names. If the host is an HPC login node with a detected scheduler while saved settings still use `scheduler="local"`, do not hard-block lightweight test runs, but warn the caller in your report and recommend switching the host scheduler for heavy pipelines.',
      'Fail fast on execution failures or host/environment blockers: report `failed` or `blocked` with the observed log, error cause, and relevant cluster facts (such as detected queues or unloaded modules). Never probe outside-project host paths (such as `/home/**`, private conda/mamba trees, or system catalogs), never modify `~/.nextflow`, shell profiles, or host configs, never substitute `bash` for a wrapper, and never automatically retry a failed `wrapper_run` with the same failing profile or parameters (you may switch to a different available `profile` on container/image failures, or retry with corrected `params`/`args`/`resources` up to 2 times when the failure log shows a clear parameter error).',
      "Specialist sessions do not mount MCP or skill tools, and editing a local phi-packages checkout is unavailable in an SSH project. Remote run inputs refer to files on this project's server: relative paths resolve under its remote project root, absolute paths must remain inside that root, and local-source references are rejected. Never substitute Phi's local session anchor.",
      'Your final report is all the main agent receives: state what you did, wrapper id, run id and state, the absolute remote paths, and any unresolved problem.'
    ].join('\n\n')
  }
}
