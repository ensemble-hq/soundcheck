# Run events

`soundcheck run --events <file>` appends one JSON object per line to `<file>` as the run goes: when it starts and ends, each phase, area, unit and step, a running suite's test counts, and each finding. A host (a CI job, a job queue, a product that runs Soundcheck for its users) follows the file to show progress live. As a library, `run(project, { onEvent })` gets the same objects.

This page is the contract. [schema/events.schema.json](../schema/events.schema.json) is its JSON Schema (`@ensemble-hq/soundcheck/events.schema.json`), generated from [src/events.ts](../src/events.ts).

## The file

- **One event per line,** UTF-8 JSON, each line ending with `\n`. No line is ever split, rewritten or removed.
- **Appended, never truncated.** Each line is written with one `write` call to a file opened for appending, as the event happens, with no buffer in between: a reader that follows the file (`tail -f`, or reading on from the last offset) sees each line as soon as it exists. Read only up to the last `\n`; a line without one is still being written.
- **Several runs, one file.** Running again with the same `--events <file>` appends the new run's lines after the old ones. Each run starts with `run-started` and has its own `run` id and its own `seq`.
- `--events -` writes the lines to stdout instead (then `--json` can't be used).

## Every line

| Field | |
| --- | --- |
| `v` | The format's version: `1`. |
| `seq` | 1 for a run's first line, then one more for each line, heartbeats included. A gap means a line was lost. |
| `ts` | When it happened: ISO 8601, UTC, with milliseconds. |
| `run` | The run's id (`--run`, or made up). |
| `type` | What happened (below). |

**Ids.** Events about part of a run say which part:

- `phase`: `automated`, `e2e` or `security`.
- `unit`: what is re-checked as one, as `soundcheck list --json` names it: `automated:<task>`, `security:<check>`, or `<phase>:<area>/<journey>`.
- `area` and `journey`: the area's and journey's ids. An automated task's `area` is `automated` and its `journey` is the task's id; a security check's `area` is `checks` and its `journey` is the check's id (as in results.json).
- `step`: the step's index in its journey, from 0. A task or a check is step 0.

## Events

| `type` | Fields (besides the ones every line has) | When |
| --- | --- | --- |
| `run-started` | `attempt`, `phases`, `outDir`, `description`?, `changed`? (how many changed files, with `--changed`) | First. |
| `phase-started` | `phase` | A phase begins. |
| `preflight` | `phase`, `checks` (`[{ id, status, summary }]`, status `ok`, `renewed`, `warning` or `failed`), `ms` | Once, in the first phase that needs the target, before its units. |
| `area-started` | `phase`, `area`, `kind` (`tests`, `e2e` or `security`), `title`, `journeys` (how many this run selected) | An area with at least one selected journey begins. |
| `unit-started` | `phase`, `unit`, `area`, `journey`, `unitKind` (`task`, `check` or `journey`), `steps` (how many) | A unit begins: every selected unit has one, even one that turns out cached or blocked. |
| `step-started` | `phase`, `unit`, `area`, `journey`, `step`, `kind` (`spec`, `explore`, `script`, `manual`, `api`, `suite`, `task` or `check`), `id`?, `cases`?, `severity`? | A step starts running. |
| `progress` | `phase`, `unit`, `area`, `journey`, `step`, `passed`, `failed`, `skipped`, `total` | A running `suite` step's test counts changed. Each is a number, or `null` where the suite's output doesn't say. |
| `finding` | `finding` (the finding as findings.jsonl has it), and `phase`, `unit`, `area`, `journey`, `step` where known | A finding was filed. |
| `step-finished` | `phase`, `unit`, `area`, `journey`, `step`, `status`, `summary`, `record` (the step's entry in results.json's `steps`) | A step's result. Every step of a selected unit has one, run or not. |
| `unit-finished` | `phase`, `unit`, `area`, `journey`, `unitKind`, `status`, `steps` (how many steps had each status) | A unit ends. |
| `area-finished` | `phase`, `area`, `kind`, `status`, `journeys` (how many journeys had each status) | An area ends. |
| `phase-finished` | `phase`, `status` (`passed`, `failed` or `skipped`), `summary`, `ms`?, `tokens`? | A phase ends. |
| `heartbeat` | `unit`? (the one in progress), `steps` (results so far) | Every 15 seconds while the run goes on. |
| `run-finished` | `status` (`passed`, `failed`, `blocked`, `paused`, `waiting` or `error`), `exitCode`, `results` (results.json's path), `findings` (how many), `outputs`?, `error`? | Last. `error`: the run itself broke (exit code 2), and `error` says why. |

A `?` marks a field that is there only when it applies.

**Statuses.** A step's `status`: `passed`, `failed`, `blocked` (something outside the app stopped it), `waiting` (for a person), `skipped` (not run: an earlier step failed, it wasn't selected, or there was nothing to run) or `cached` (not run: unchanged since it passed). A unit's or an area's is the worst of its steps': `failed`, then `blocked`, then `waiting`; `cached` or `skipped` when all its steps were; else `passed`.

**`record`** carries what results.json has for the step: `recheck` (the command that runs just this unit again), `areaKind`, `kind`, `cases`, `severity`, `ms`, `evidence`, `findings` (how many it filed), `tokens`, `expectations` (an explore step's), and for a `suite` step `tests`:

```json
{ "total": 140, "passed": 138, "failed": 2, "skipped": 0,
  "failures": [{ "name": "billing > charges once", "message": "expected 1 to be 2", "trace": "…" }],
  "from": "junit", "mode": "related", "files": ["src/billing/charge.ts"] }
```

`from` says where the counts came from: `junit`, `tap` or `jest` (a report), `log` (the log's own summary) or `exit-code` (nothing said, so the counts are `null`). `mode` is `all`, `related` or `patterns` (see `--changed` in [FILLING-IN.md](FILLING-IN.md#the-projects-own-test-suites-as-steps)). At most 50 failures are listed, each message and trace capped; `failed` counts every one.

## Order

Within one run:

1. `run-started` is first and `run-finished` is last. A run killed from outside (a signal, the machine) has no `run-finished`; its last `heartbeat` says when it was last alive.
2. Phases come one after another, in the run's order: `phase-started`, what is in it, `phase-finished`. A phase that doesn't run because an earlier one failed has only a `phase-finished`, with `status: skipped`.
3. In a phase: its automated tasks (automated phase) or security checks (security phase) first, each a unit outside any area; then its areas, in order, each `area-started`, its units, `area-finished`.
4. A unit is `unit-started`, then its steps in order, then `unit-finished`. Units don't overlap.
5. A step that runs is `step-started`, then any `progress` and `finding` events, then `step-finished`. A step that doesn't run (cached, blocked by preflight or by an unmet need, skipped) has only its `step-finished`.
6. A `finding` comes before the `step-finished` of the step that filed it. Findings a Playwright spec files are reported when its step ends.
7. `heartbeat` can come anywhere between `run-started` and `run-finished`.

Areas of `kind: tests` run in the automated phase, after its tasks; `e2e` areas in the e2e phase; `security` areas in the security phase, after its checks.

## An example

A run of one suite (in a `tests` area) and one failing script step with a case ID, abridged: `record` is shortened, and paths are cut.

```jsonl
{"v":1,"seq":1,"ts":"2026-12-10T08:08:43.237Z","run":"sc-example","type":"run-started","attempt":1,"phases":["automated","e2e"],"outDir":"/work/app/.soundcheck/runs/sc-example"}
{"v":1,"seq":2,"ts":"2026-12-10T08:08:43.238Z","run":"sc-example","type":"phase-started","phase":"automated"}
{"v":1,"seq":3,"ts":"2026-12-10T08:08:43.238Z","run":"sc-example","type":"area-started","phase":"automated","area":"unit","kind":"tests","title":"Unit tests","journeys":1}
{"v":1,"seq":4,"ts":"2026-12-10T08:08:43.238Z","run":"sc-example","type":"unit-started","phase":"automated","unit":"automated:unit/api","area":"unit","journey":"api","unitKind":"journey","steps":1}
{"v":1,"seq":5,"ts":"2026-12-10T08:08:43.238Z","run":"sc-example","type":"step-started","phase":"automated","unit":"automated:unit/api","area":"unit","journey":"api","step":0,"kind":"suite"}
{"v":1,"seq":6,"ts":"2026-12-10T08:08:43.496Z","run":"sc-example","type":"progress","phase":"automated","unit":"automated:unit/api","area":"unit","journey":"api","step":0,"passed":0,"failed":0,"skipped":0,"total":2}
{"v":1,"seq":7,"ts":"2026-12-10T08:08:43.799Z","run":"sc-example","type":"progress","phase":"automated","unit":"automated:unit/api","area":"unit","journey":"api","step":0,"passed":1,"failed":0,"skipped":0,"total":2}
{"v":1,"seq":8,"ts":"2026-12-10T08:08:43.857Z","run":"sc-example","type":"progress","phase":"automated","unit":"automated:unit/api","area":"unit","journey":"api","step":0,"passed":2,"failed":0,"skipped":0,"total":2}
{"v":1,"seq":9,"ts":"2026-12-10T08:08:43.858Z","run":"sc-example","type":"step-finished","phase":"automated","unit":"automated:unit/api","area":"unit","journey":"api","step":0,"status":"passed","summary":"2 passed, 0 failed, 0 skipped","record":{"areaKind":"tests","kind":"suite","status":"passed","tests":{"total":2,"passed":2,"failed":0,"skipped":0,"failures":[],"from":"tap","mode":"all"},"ms":620}}
{"v":1,"seq":10,"ts":"2026-12-10T08:08:43.859Z","run":"sc-example","type":"unit-finished","phase":"automated","unit":"automated:unit/api","area":"unit","journey":"api","unitKind":"journey","status":"passed","steps":{"passed":1,"failed":0,"blocked":0,"waiting":0,"skipped":0,"cached":0}}
{"v":1,"seq":11,"ts":"2026-12-10T08:08:43.859Z","run":"sc-example","type":"area-finished","phase":"automated","area":"unit","kind":"tests","status":"passed","journeys":{"passed":1,"failed":0,"blocked":0,"waiting":0,"skipped":0,"cached":0}}
{"v":1,"seq":12,"ts":"2026-12-10T08:08:43.859Z","run":"sc-example","type":"phase-finished","phase":"automated","status":"passed","summary":"1 passed","ms":621}
{"v":1,"seq":13,"ts":"2026-12-10T08:08:43.859Z","run":"sc-example","type":"phase-started","phase":"e2e"}
{"v":1,"seq":14,"ts":"2026-12-10T08:08:43.859Z","run":"sc-example","type":"area-started","phase":"e2e","area":"web","kind":"e2e","title":"Web","journeys":1}
{"v":1,"seq":15,"ts":"2026-12-10T08:08:43.859Z","run":"sc-example","type":"unit-started","phase":"e2e","unit":"e2e:web/signup","area":"web","journey":"signup","unitKind":"journey","steps":1}
{"v":1,"seq":16,"ts":"2026-12-10T08:08:43.864Z","run":"sc-example","type":"step-started","phase":"e2e","unit":"e2e:web/signup","area":"web","journey":"signup","step":0,"kind":"script","cases":["D-01"],"severity":"major"}
{"v":1,"seq":17,"ts":"2026-12-10T08:08:43.870Z","run":"sc-example","type":"finding","phase":"e2e","unit":"e2e:web/signup","area":"web","journey":"signup","step":0,"finding":{"title":"Step 1 (script) failed","severity":"major","cases":["D-01"],"what":"no account made","area":"web","journey":"signup","step":0,"by":"runner","run":"sc-example","at":"2026-12-10T08:08:43.869Z","fingerprint":"7f456b2b578f3ff1"}}
{"v":1,"seq":18,"ts":"2026-12-10T08:08:43.870Z","run":"sc-example","type":"step-finished","phase":"e2e","unit":"e2e:web/signup","area":"web","journey":"signup","step":0,"status":"failed","summary":"no account made","record":{"areaKind":"e2e","kind":"script","cases":["D-01"],"severity":"major","status":"failed","findings":1,"ms":5}}
{"v":1,"seq":19,"ts":"2026-12-10T08:08:43.870Z","run":"sc-example","type":"unit-finished","phase":"e2e","unit":"e2e:web/signup","area":"web","journey":"signup","unitKind":"journey","status":"failed","steps":{"passed":0,"failed":1,"blocked":0,"waiting":0,"skipped":0,"cached":0}}
{"v":1,"seq":20,"ts":"2026-12-10T08:08:43.870Z","run":"sc-example","type":"area-finished","phase":"e2e","area":"web","kind":"e2e","status":"failed","journeys":{"passed":0,"failed":1,"blocked":0,"waiting":0,"skipped":0,"cached":0}}
{"v":1,"seq":21,"ts":"2026-12-10T08:08:43.871Z","run":"sc-example","type":"phase-finished","phase":"e2e","status":"failed","summary":"0 passed, 1 failed","ms":11}
{"v":1,"seq":22,"ts":"2026-12-10T08:08:43.871Z","run":"sc-example","type":"run-finished","status":"failed","exitCode":1,"results":"/work/app/.soundcheck/runs/sc-example/results.json","findings":1}
```

## What a host usually does with them

- **"Test 12 of 140":** the latest `progress` of the running `suite` step (`passed + failed + skipped` of `total`). `total` is `null` until the suite says it; some frameworks never do while running (their counts come with `step-finished`).
- **One row per kind of check:** group units by their area's `kind` (`area-started`, or `record.areaKind`): `tests` (automated tasks too), `e2e`, `security` (security checks too).
- **Thresholds:** each `finding` has a `severity` (`blocker`, `major`, `minor`, `note`); a failed step's `record.severity` is the one its contract gave. Every journey step that fails and filed no finding of its own is filed as one by the runner (`by: "runner"`, titled `Step <n> (<kind>) failed`), at the step's `severity`, `major` without one, so counting findings at or above a threshold covers failed steps too. Automated tasks and security checks that fail file nothing this way: read their `step-finished` status. A finding's `cases` are the step's.
- **Redaction:** summaries, failures and findings have already been through Soundcheck's redaction of the secrets it read. Output that a test prints of its own secrets is not something Soundcheck knows about: a host that stores the lines should redact them too.

## Versions

Within `v: 1`, new event types and new fields may be added; a reader ignores types and fields it doesn't know. Renaming or removing a field, or changing what one means, is a new `v`.

Before `v` existed (Soundcheck 0.1), the events had no `v`, `seq` or `ts` (they had `at`), named a step's result `step` instead of `step-finished`, and gave `phase-finished` the phase as an object. Version 1 replaces that format.
