# Soundcheck

End-to-end tests for any web app, on its real deployment, with real accounts, after the project's own tests have passed on the checkout. A project describes itself in a fixed contract (a `soundcheck.yaml` and one YAML file per area to test), and Soundcheck runs exactly that, in phases: **automated** (the project's own test commands, smoke tests against the app served from the checkout), **e2e** (Playwright specs, AI agents working through goals in a real browser with any model, scripts, and checklists for people) and **security** (isolation and access checks on the live target). Work that hasn't changed since it passed isn't done again. Problems come back as findings, filed as GitHub issues or a JSONL file. Soundcheck reports; it never fixes.

MIT licensed. Made by [Ensemble](https://shipensemble.com) to test its own launch, built to test anything with a URL.

```
soundcheck.yaml          areas/*.yaml                    soundcheck run
 targets, vault,    +     journeys of steps:        →     browsers per account,
 inbox, accounts,         spec | explore | api |           agents within each goal,
 integrations,            script | manual | suite          evidence + findings +
 models, budgets                                           SUMMARY.md
```

## How it works

- **Phases, cheapest first.** A run does `automated`, then `e2e`, then `security`: the ones the contract configures, or those `phases:` (or `--phase`) names, in that order. A phase with a failed or blocked step stops the ones after it, so a broken build never spends model time on the live site; `onFail: continue` or `--keep-going` runs them all. `--task` alone runs automated tasks, `--check` alone security checks; `--area`, `--journey`, `--wave` and `--only` alone run the area phases.
- **The project's own tests, run as they are.** An automated task is a command the project already has (`npm test`, `pytest`, `go vet`), run in the repository root. Exit 0 passes, 3 is blocked, anything else fails. `report: { junit: … }` reads the tests that failed from a JUnit file; `serve` starts the app from the checkout, waits for it to answer, runs API `checks` (and the command, with `SOUNDCHECK_BASE_URL`) against it, and stops it. `needs` orders tasks: one whose needed task didn't pass is blocked.
- **Test suites with their counts.** A `suite` step, in an area of `kind: tests` (run in the automated phase, after the tasks), runs a test command in its folder and reads what it did from the JUnit, TAP or jest report it writes, else from the log's own summary (vitest, jest, pytest, go test, cargo, mocha, node:test), else from the exit code: passed, failed and skipped counts, and each failure's name, message and trace. While it runs, its counts so far come as `progress` events. With `--changed`, it runs only what the change reaches: the runner's own related mode (`vitest related`, `jest --findRelatedTests`), or the changed test files.
- **Security checks that need no model.** The contract's `security:` turns on four checks, run first in the security phase: `dependencies` (osv-scanner, or npm audit, on the checkout), `secrets` (gitleaks on the checkout, with `--redact`, so no secret value ever reaches Soundcheck), `headers` (HTTPS, HSTS, clickjacking protection, CSP, nosniff and cookie flags on the target's pages; cookie values are never kept) and `exposed` (`.git`, `.env`, keys, dumps and status pages the target must not serve, judged against its own not-found answer so a single-page app isn't flagged; bodies are never kept). Each issue is a finding; findings at `failOn` (default `major`) or worse fail the check. The checkout checks are cached while their files are unchanged (dependencies only for `changes.ttl`, since new advisories come out daily); a scanner that isn't installed blocks its check. `--check secrets` runs one. Security journeys (`phase: security` areas) run after them.
- **An AI code audit, checked twice.** `security.audit` has a model read the checkout's source files and report vulnerabilities an attacker could use (access control, auth, injection, SSRF, XSS, path traversal, crypto, secrets handling), each with a file, a line and a fix. Then an independent model call, in a fresh conversation, checks each claim against the code: what it confirms is filed, what depends on code it can't see is filed as an unconfirmed note, what it rejects is dropped (and kept in `audit.json`). Files that hold secrets (`.env*`, keys, certificates, credentials, Terraform state) are never read, and anything shaped like a secret in the files it does read is replaced with `[redacted]` before it is sent. It is incremental by file: a file's verified findings are kept in the ledger against its contents, so a run reads only the files that changed. On the model budget it stops, keeps what it finished, and the next run carries on.
- **Preflight before any spend.** Before the first phase that needs the target, a run checks what it is about to use: each target its browser steps open answers (its `health` path, or its URL), and which commit it runs; each model's key can be read; a browser starts; each account's saved session still works. A session that has expired is signed in again and saved (`preflight.sessions: renew`, the default, for `password-form` and `email-code` sign-ins), or, with `check`, its journeys are blocked with the command that fixes it. A problem blocks only what depends on it, before a token or a browser minute is spent, and the run's status is `blocked` (exit 3). The checks are in results.json (`preflight`), SUMMARY.md and a `preflight` event. `soundcheck preflight` runs them alone; `--no-preflight` or `preflight: false` skips them.
- **Accessibility, on the pages the steps already visit.** With `accessibility:` in the contract, axe-core checks each page of the app that explore and spec steps show, once per page per run (pages are told apart by their path, ids taken out: `/projects/:id`). Each problem (a rule on a page) is a finding, `major` for axe's critical and serious, `minor` for moderate, `note` for minor, named across runs by rule and page. It costs no model tokens. The step stands on its own checks unless `failOn` says otherwise. Only selectors and axe's summaries are kept, never the page's HTML, and values in password fields are taken out first. Needs `npm i -D axe-core`.
- **Findings are known across runs.** Every finding has a fingerprint (the audit's: file, category and title, not the line). With `findings: { kind: github-issues }`, one that already has an open issue links to it (`known`) instead of opening another.
- **Case IDs and severity.** A step can name the cases of the project's own test plan it carries (`cases: [D-01]`) and how bad its failure is (`severity: blocker | major | minor | note`). Its findings carry the case IDs; a failed step that filed nothing itself is filed as a finding at its severity (`major` by default), so a host can block on "major or worse"; `--case` runs only the steps for some cases; results.json, SUMMARY.md, the events and `soundcheck list` show both.
- **Not testing the live site again for nothing.** A journey (or its area) lists the source files it `covers`, and the target says which commit it runs: `version: { url: /api/version, json: $.commit }`, or `version: checkout` for a target that runs this checkout. A journey none of whose covered files changed at the deployed commit since it passed, within `changes.ttl` (default 24h, since a live site drifts on its own), is `cached`. Files are read from git at the deployed commit, so local edits don't count until they're deployed. No `version`, no `covers`, or a deployed commit the local repository doesn't have (`git fetch`): the journey runs.
- **Not doing it again.** A task lists its `inputs` (globs). Its fingerprint is a hash of their contents, its own definition, the contract's `changes.always` files and the fingerprints of the tasks it needs. When that matches its last pass in the ledger (`.soundcheck/ledger.json` by default; see [Shared ledger](#running-it-in-a-loop) for Postgres, Redis or S3), the task is `cached`, not run, and its result points to the run that proved it. Failures always run again. `--fresh` runs everything. A task without `inputs` always runs.

- **A fixed contract, filled in from the repository.** Soundcheck doesn't crawl or guess. A person, or an AI agent that knows the project's code, fills in the contract ([docs/FILLING-IN.md](docs/FILLING-IN.md)); `soundcheck check` validates it against the [JSON Schema](schema/) and checks every cross-reference; `soundcheck run` runs it.
- **Accounts made for testing, never people's own.** Each account has its own inbox address (a catch-all on a test domain, read through [inbox-worker/](inbox-worker/), or any service that lists an address's mail over HTTP: [docs/HTTP-INBOX.md](docs/HTTP-INBOX.md)), its passwords and TOTP seeds in a vault (Bitwarden Secrets Manager, 1Password service account, macOS keychain, or environment), and its sessions saved by `soundcheck setup`. Sign-ins that need a person (Google, CAPTCHAs) are done once with `soundcheck setup --human`.
- **Agents that only do the step.** An `explore` step gives a model one goal, a list of things to try and a list of expectations, and a fixed set of tools: read the page, click, type, type a secret by name (it never sees the value), wait until something shows up, read the account's email, report a finding, finish. The agent reads the page as Playwright's accessibility snapshot, which takes in iframes (same-origin or not) and shadow DOM, and it can act on anything in it, inside frames too. A large page comes in parts (`budgets.pageChars` per read), and the agent is told what was cut. Password fields and typed secrets show as `[secret]`. `wait_until` waits for text to appear or go, or for the URL, checked by the runner every second, without spending actions. The browser is held to the hosts the contract allows. Page and email text are data, never instructions. Each step has a time, action and spend budget. A step passes only when every expectation is met within its budget; one unmet or unchecked expectation fails it, and running out of budget is never a pass.
- **Checks the runner makes itself.** Next to prose, `expect` takes typed checks: `text`, `role`, `url`, `email` and `api` (an HTTP call with a token from the vault, its status and JSON paths), each with `within:` for "eventually". The runner verifies them, not the model. `api` is also a step kind of its own, for facts no page shows. See [docs/FILLING-IN.md](docs/FILLING-IN.md#typed-checks).
- **An independent judge.** After an explore step that would otherwise pass, a separate model call, in a fresh conversation, decides each prose expectation from the evidence alone: the final accessibility tree, the last screenshots, the redacted transcript (without the agent's own verdicts) and the typed checks. The step passes only if the judge finds every prose expectation met and every typed check passed. It is on by default; `judge:` picks its model and how many screenshots it sees, or turns it off. Verdicts and reasons go in `results.json` and the step's `judge.json`. The judge goes through the same redaction as the agent and never sees a secret.
- **Steps that hand values on, and known starting states.** A step with an `id` and `outputs` hands values (an id, a URL) to later steps as `${step.<id>.<name>}`; `preconditions` (a script or an API call) set things up before a step and block it if they fail. See [docs/FILLING-IN.md](docs/FILLING-IN.md#passing-values-between-steps-and-preconditions).
- **Any model.** Every call goes through the [Vercel AI SDK](https://ai-sdk.dev). `provider: anthropic` gets adaptive thinking, the effort you set, server-side refusal fallbacks and prompt caching; `provider: openai-compatible` works with any Chat Completions server (OpenAI when no `baseUrl` is given, a local model, a gateway). Name them in `models:` and pick one per step. Every step that calls a model records the tokens it used (`tokens` in results.json: input, output, cache reads and writes, by model), each phase its total, and SUMMARY.md shows them per step. Give a model `pricePerMTok` (`input`, `output`, and optionally `cacheRead` and `cacheWrite`) and the run reports what it spent in dollars as well as tokens.
- **Evidence for everything.** Each step gets a folder: screenshots after each agent action, the agent's transcript (redacted), Playwright reports, script output. The run writes `results.json` and `SUMMARY.md`.

## Running it in a loop

Soundcheck never fixes, but it is built to sit inside something that does: a person, a coding agent, or a durable workflow engine that loops run → fix → re-check. It has no code for any engine: Restate, Temporal, a Postgres job queue (pg-boss, Graphile Worker), BullMQ on Redis or a CI job each run it as a shell step or call it as a library.

- **Units and re-checks.** Every result names its **unit** (`automated:<task>`, `e2e:<area>/<journey>`, `security:<check>`, `security:<area>/<journey>`) and a **`recheck`** command that runs just that unit (`soundcheck run . --unit e2e:web/save`). SUMMARY.md lists the ones to re-check after a fix.
- **Picking what a change needs.** `soundcheck list --json` is the catalog: every unit with its `description` (tasks, journeys and steps take one; areas too), what it depends on (`inputs` or `covers`), its steps (with their `cases` and `severity`), whether a run now would do it or find it `cached`, and its re-check command. An agent reads it with the change's diff, picks the units the change touches, and runs exactly those: `soundcheck run --unit automated:lint,e2e:web/save --description "Fix: notes lost on reload"`. The description goes in results.json and SUMMARY.md. A journey runs whole: its steps depend on the ones before.
- **Or let the covers pick.** `soundcheck run --changed changed.txt` (the change's files, one per line, as `git diff --name-only` prints them; `-` for stdin) runs the journeys whose `covers` match one of them (and those without `covers`), and each suite step on only the tests the change reaches. `--journey` narrows it to a list a host chose (ids, or `<area>/<journey>`).
- **Results while it runs.** results.json is rewritten (whole, by rename) after every step: `status` is `running` until the run ends, `updatedAt` says when it last moved, and every result so far is in `steps`. A run that died leaves what it did; one whose `updatedAt` stopped moving is dead.
- **Events.** `--events <file>` (or `-` for stdout) appends progress as JSON lines, each written as it happens, each with a version (`v`), a sequence number, a time and the ids of what it is about: the run, each phase, area, unit and step starting and finishing (each step's result as it lands), a running suite's test counts (`progress`), each finding, the preflight, and a `heartbeat` every 15 seconds naming the unit in progress. The format is a contract: [docs/EVENTS.md](docs/EVENTS.md), with a JSON Schema in [schema/events.schema.json](schema/events.schema.json). In a worker, pass them on as the job's progress or the activity's heartbeat. As a library: `run(project, { onEvent })`.
- **Exit codes.** `0` passed (or cached), `1` failed, `3` blocked (something couldn't run: preflight found the target down, a key missing or a session expired, or a scanner isn't installed), `4` paused (the model budget ran out), `5` waiting for a person (a manual step), `2` couldn't run at all (a bad contract, an error). results.json has the same as `status` and `exitCode`.
- **Retries.** `--run <id>` sets the run's id, so a workflow that replays a step gets the same one; running an id again counts an `attempt`. Units that passed come back `cached`; failed and unfinished ones run again.
- **Shared ledger.** On one machine the ledger is a file. With workers on several, keep it where they all reach it: `ledger: { kind: postgres, url: env:DATABASE_URL }`, `{ kind: redis, url: env:REDIS_URL }` or `{ kind: s3, bucket: … }` in the contract, or `SOUNDCHECK_LEDGER=postgres://…` (`redis://`, `rediss://`, `s3://bucket/prefix`, or a path) for the worker. Each store keeps one entry per unit and, of two writes to one unit, the later; workers side by side lose nothing. A store that can't be reached costs the cache (everything runs), never the run. Each needs its client: `npm i pg`, `npm i redis` or `npm i @aws-sdk/client-s3`. Anything else: implement `LedgerStore` (get, put, close).
- **Run folders off the worker.** `outputs: { kind: s3, bucket: …, prefix: … }` (or `SOUNDCHECK_OUTPUTS=s3://bucket/prefix`) uploads the run folder when the run ends, and results.json says where (`outputs`). S3-compatible servers (R2, RustFS, MinIO) work with `endpoint`.
- **Cheap re-checks.** With the ledger, a re-run does only the tasks whose inputs the fix changed, and, once the fix is deployed, only the journeys that cover what it changed. results.json says what each target ran (`deployed`), so a loop can wait for its fix to be deployed before re-checking e2e.
- **As a library.** `run(project, { tasks, phases, run, keepGoing, onEvent })` from `@ensemble-hq/soundcheck` returns the records, `status` and `attempt`; `catalog` (what `list --json` prints), `planAutomated` and `planSecurity` show what a run would do (and what is cached) before doing it.

```ts
// One loop turn in a workflow engine (each call journaled as one durable step).
const first = await ctx.run("soundcheck", () => sh(`npx soundcheck run --json --run ${id}`));
for (const unit of failedUnits(first)) {
  await ctx.run(`fix ${unit.unit}`, () => fixWithAgent(unit));          // your fixer, not Soundcheck
  await ctx.run(`recheck ${unit.unit}`, () => sh(unit.recheck + " --json"));
}
```

## Quick start

```sh
npm i -D @ensemble-hq/soundcheck @playwright/test
npx playwright install chromium
```

Write `soundcheck.yaml` and `areas/*.yaml` (start from [examples/minimal](examples/minimal) or have your coding agent follow [docs/FILLING-IN.md](docs/FILLING-IN.md)), then:

```sh
npx soundcheck check --setup     # validate; SETUP.md lists the accounts and vault items to create
npx soundcheck check --secrets   # confirm every secret can be read (values never shown)
npx soundcheck setup             # sign each account in, save the sessions
npx soundcheck setup --human owner   # for sign-ins a person must do
npx soundcheck preflight         # the target answers, keys can be read, sessions still work
npx soundcheck list              # what a run will do
npx soundcheck run               # run it; --phase, --task, --wave, --area, --journey, --only explore, --changed files.txt, --target staging
```

## Playwright specs

A `spec:` step runs one of your Playwright files as the journey's account. Import `test` from Soundcheck and `page` starts signed in and held to the allowed hosts:

```ts
import { test, expect } from "@ensemble-hq/soundcheck/test";

test("shares a document", async ({ page, as, sc, finding }) => {
  await page.goto("/documents/new");
  await page.getByLabel("Title").fill(sc.tag("doc"));        // names carry the run tag
  const viewer = await as("viewer");                          // a second account, signed in
  // ...
  await finding({ title: "Share dialog has no close button", severity: "minor", what: "..." });
});
```

Traces are off in specs run by Soundcheck (a trace records typed secrets). With `accessibility:` in the contract, each page a spec shows is checked once it settles; a page the test leaves at once may be missed, and the page it ends on is always checked.

## Commands

| Command | Does |
| --- | --- |
| `soundcheck check [dir] [--setup] [--secrets]` | Validate the contract; write SETUP.md; check each secret can be read |
| `soundcheck list [dir] [--phase p] [--wave w] [--area a] [--journey j] [--changed file] [--json]` | Show the run plan, and which tasks are cached |
| `soundcheck setup [dir] [account...] [--human]` | Sign accounts in and save their sessions |
| `soundcheck preflight [dir] [--target t] [--unit u,v] [--phase p] [--area a] [--json]` | What a run with the same options would check first; exit 3 when something would be blocked |
| `soundcheck run [dir] [--unit u,v] [--description why] [--phase p,q] [--task t,u] [--check c,d] [--target t] [--wave w] [--area a,b] [--journey j,k] [--only kinds] [--changed file] [--fresh] [--keep-going] [--no-preflight] [--json] [--events file] [--run id] [--ask] [--force]` | Run; `--journey` takes ids or `<area>/<journey>`; `--changed` runs only what a change touches; `--fresh` ignores the ledger; `--keep-going` runs later phases after one fails; `--no-preflight` skips the preflight checks; `--json` prints results.json; `--events` appends progress as JSON lines ([docs/EVENTS.md](docs/EVENTS.md)); `--ask` asks manual checklists in the terminal; `--force` runs a wave before its `notBefore` |

Environment: `SOUNDCHECK_STATE_DIR` (saved sessions, default `~/.soundcheck/<project>`, mode 0700: keep it on an encrypted disk), `SOUNDCHECK_OUT` (evidence, default `.soundcheck/runs/<run>`), `SOUNDCHECK_LEDGER` (what passed on which inputs: a path, default `.soundcheck/ledger.json`, or a `postgres://`, `redis://`, `rediss://` or `s3://bucket/prefix` URL shared by every worker), `SOUNDCHECK_OUTPUTS` (`s3://bucket/prefix` to upload each run folder to), `SOUNDCHECK_GITHUB_API` (GitHub Enterprise's API, for findings as issues), `SOUNDCHECK_HEADED=1` (show the browsers).

## Rules Soundcheck keeps

- Secrets come from the vault when a step needs them, are wrapped so they print as `[secret]`, and are never sent to a model, written to evidence, or put in a finding. Output and transcripts are redacted.
- No retries by default: a flaky step on a real deployment is a finding.
- Everything a run creates should carry the run's tag (`sc.tag()`, and agents are told to use it), so it can be found and cleaned up.
- Findings are filed, never fixed. Destructive actions only when a step's goal says so.

## Repository

- `src/contract.ts`: the contract (zod), source of `schema/soundcheck.schema.json` and `schema/area.schema.json`
- `src/load.ts`, `src/check.ts`: loading, cross-checks, SETUP.md
- `src/run.ts`: phases, gating, results.json and SUMMARY.md
- `src/runners/`: `automated` (the automated phase), and the step kinds `spec`, `explore`, `script`, `manual`, `api`, `suite`
- `src/results.ts`: what a test suite's report or log says (JUnit, TAP, jest's JSON, the frameworks' summaries), and its progress
- `src/events.ts`: the run events' format (docs/EVENTS.md), source of `schema/events.schema.json`
- `src/ledger.ts`, `src/stores/`, `src/changes.ts`, `src/junit.ts`: fingerprints and the ledger; its Postgres, Redis and S3 stores, and run-folder uploads; what changed on a target for a journey; JUnit reports
- `src/checks.ts`, `src/conditions.ts`, `src/pageview.ts`: typed checks, page conditions, the agent's page view
- `src/steps.ts`, `src/judge.ts`: step outputs and inputs; the independent judge
- `src/models/`: model plugins
- `src/secrets.ts`, `src/totp.ts`, `src/inbox.ts`, `src/signin.ts`, `src/browser.ts`: vault, TOTP, inbox (the Worker's, or any http one), sign-ins, host guard
- `inbox-worker/`: the Cloudflare Email Worker for the test inbox
- `examples/ensemble`: Ensemble's production test campaign as a contract; `examples/minimal`: the smallest one

```sh
npm install && npm run build && npm test
```

The ledger stores' tests run against real servers when they are given, and are skipped otherwise:

```sh
docker run -d --rm -p 55432:5432 -e POSTGRES_PASSWORD=sc postgres:17-alpine
docker run -d --rm -p 56379:6379 redis:8-alpine
docker run -d --rm -p 59000:9000 -e RUSTFS_ACCESS_KEY=scadmin -e RUSTFS_SECRET_KEY=scsecret123 rustfs/rustfs   # then make bucket sc-test
SOUNDCHECK_TEST_POSTGRES=postgres://postgres:sc@127.0.0.1:55432/postgres \
SOUNDCHECK_TEST_REDIS=redis://127.0.0.1:56379 \
SOUNDCHECK_TEST_S3=http://scadmin:scsecret123@127.0.0.1:59000/sc-test npm test
```
