# Artifact contract

contractVersion: 1.0.0

An artifact is a result file a tool produced for the user (a figure, a table, a
report …) plus a small descriptor that says what it is and how it was made. Script
tools list the artifacts they wrote; the engine checks each descriptor and presents
the files in the conversation. The engine knows artifact kinds, never the domain
that produced them (decision 9 of the
[content distribution decision record](../decisions/content-distribution.md)). See
the [skill contract](skill.md) § 5.5.

## 1. Files

The descriptor sits beside the artifact and is named after it:

```text
figures/volcano.png
figures/volcano.png.phi-artifact.json
```

Both files are inside the project. The descriptor is UTF-8 JSON, at most 64 KiB, and
matches [artifact.schema.json](artifact.schema.json).

## 2. Descriptor

| Field             | Required | Rule                                                                                                                   |
| ----------------- | -------- | ---------------------------------------------------------------------------------------------------------------------- |
| `contractVersion` | yes      | `1.0.0`                                                                                                                |
| `kind`            | yes      | `figure`, `table`, `structure`, `molecule`, `network`, or `report`                                                     |
| `file`            | yes      | the artifact's file name; equals the descriptor's name without `.phi-artifact.json`                                    |
| `mediaType`       | yes      | the file's media type, for example `image/png`, `image/svg+xml`, `application/pdf`, `text/tab-separated-values`        |
| `title`           | yes      | 1–200 characters, shown to the user                                                                                    |
| `description`     | no       | at most 2000 characters                                                                                                |
| `provenance`      | yes      | § 2.1                                                                                                                  |
| `figure`          | no       | only for `kind: figure`: `{ widthPx?, heightPx?, format }`, `format` one of `png`, `pdf`, `svg`                        |
| `table`           | no       | only for `kind: table`: `{ rows?, columns? }` (non-negative integers; `columns` may instead be a list of column names) |

Unknown top-level keys are errors, except keys starting with `x-`, which are kept
and ignored (producer-specific data).

### 2.1 Provenance

| Field        | Required | Rule                                                                                       |
| ------------ | -------- | ------------------------------------------------------------------------------------------ |
| `createdAt`  | yes      | ISO 8601 timestamp with a time zone                                                        |
| `tool`       | yes      | the tool that made it, for example `viz_render`                                            |
| `skill`      | no       | the skill whose script made it                                                             |
| `inputs`     | no       | list of `{ path, sha256? }`: project-relative paths of the inputs that were read           |
| `script`     | no       | project-relative path of an edited script that produced it (for example a prepared plot.R) |
| `parameters` | no       | JSON object of the arguments that matter for reproducing it                                |

The engine adds `envId` from the run when it presents the artifact; producers do
not write it.

## 3. From a script tool to the conversation

1. A script tool's JSON output may contain `artifacts: [<project path>, …]` (skill
   contract § 5.5). Only the first 8 are presented; the rest are reported as a
   warning.
2. For each path the engine checks that the file exists inside the project and that
   its descriptor exists and is valid. A path that fails is dropped from
   presentation and reported to the model as a warning in the tool result, naming
   the problem; the tool call itself still succeeds.
3. The valid artifacts are presented in the conversation the same way as
   `present_files` (a card with the file, its title, and its kind), in the order
   listed. The tool result keeps `artifacts` so the model can refer to them.

### 3.1 Final user deliverables

Final delivery is a declaration, not file discovery. A PlanSpec may contain
`deliverables`, up to 16 exact project-relative file paths selected for the
user's request. The approved list is intentionally independent of step
`writes` and `checks`. Replans preserve it unless explicitly revised.
Choose stable output filenames during planning; a plan with no requested
file output leaves the list absent. Dynamically named results can still
be explicitly presented by the primary agent when known.

Upon completed plan execution, the desktop verifies the declared files and
persists the successful `files_presented` receipts before attempting the
model's follow-up summary. A durable settlement receipt prevents replayed
plan completion from repeating delivery; an interrupted inspection may
resume on replay. The summary never determines whether declared plan
results are delivered.

For ordinary conversations the `present_files` tool is the explicit
delivery signal. A reserved standalone final Markdown comment,
`<!-- phi:deliverables ["results/report.pdf"] -->`, is the fallback when a
successful closing response names deliverables not already presented.
Arbitrary prose paths, workspace writes, intermediate files, and directory
listings never become delivery candidates. No additional model call is
required.

Each declaration is bounded to 16 paths. Local metadata checks are
concurrent; an SSH batch uses one bounded metadata command against the
authorized remote workspace. Individual rejected paths do not discard
valid siblings. Receipts remain bounded to four files per timeline event
and are deduplicated within the task. File delivery checks existence and
workspace identity; they do not certify scientific correctness, freshness,
or completeness of the analysis.

## 4. Versioning

`contractVersion` follows the content distribution design §4.4: minor versions are
additive only (new kinds, new optional fields); anything else needs a decision record
and a deprecation window.
