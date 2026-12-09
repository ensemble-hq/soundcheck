# Soundcheck

End-to-end tests for any web app, on its real deployment, with real accounts, after the project's own tests have passed on the checkout. A project describes itself in a fixed contract (a `soundcheck.yaml` and one YAML file per area to test), and Soundcheck runs exactly that, in phases: **automated** (the project's own test commands, smoke tests against the app served from the checkout), **e2e** (Playwright specs, AI agents working through goals in a real browser with any model, scripts, and checklists for people) and **security** (isolation and access checks on the live target). Work that hasn't changed since it passed isn't done again. Problems come back as findings, filed as GitHub issues or a JSONL file. Soundcheck reports; it never fixes.

MIT licensed. Made by [Ensemble](https://shipensemble.com) to test its own launch, built to test anything with a URL.

```
soundcheck.yaml          areas/*.yaml                    soundcheck run
 targets, vault,    +     journeys of steps:        →     browsers per account,
 inbox, accounts,         spec | explore | api |           agents within each goal,
 integrations,            script | manual                  evidence + findings +
 models, budgets                                           SUMMARY.md
```

## How it works

- **Phases, cheapest first.** A run does `automated`, then `e2e`, then `security`: the ones the contract configures, or those `phases:` (or `--phase`) names, in that order. A phase with a failed or blocked step stops the ones after it, so a broken build never spends model time on the live site; `onFail: continue` or `--keep-going` runs them all. `--task` alone runs automated tasks; `--area`, `--journey`, `--wave` and `--only` alone run the area phases.
- **The project's own tests, run as they are.** An automated task is a command the project already has (`npm test`, `pytest`, `go vet`), run in the repository root. Exit 0 passes, 3 is blocked, anything else fails. `report: { junit: … }` reads the tests that failed from a JUnit file; `serve` starts the app from the checkout, waits for it to answer, runs API `checks` (and the command, with `SOUNDCHECK_BASE_URL`) against it, and stops it. `needs` orders tasks: one whose needed task didn't pass is blocked.
- **Not testing the live site again for nothing.** A journey (or its area) lists the source files it `covers`, and the target says which commit it runs: `version: { url: /api/version, json: $.commit }`, or `version: checkout` for a target that runs this checkout. A journey none of whose covered files changed at the deployed commit since it passed, within `changes.ttl` (default 24h, since a live site drifts on its own), is `cached`. Files are read from git at the deployed commit, so local edits don't count until they're deployed. No `version`, no `covers`, or a deployed commit the local repository doesn't have (`git fetch`): the journey runs.
- **Not doing it again.** A task lists its `inputs` (globs). Its fingerprint is a hash of their contents, its own definition, the contract's `changes.always` files and the fingerprints of the tasks it needs. When that matches its last pass in the ledger (`.soundcheck/ledger.json`, or `SOUNDCHECK_LEDGER`), the task is `cached`, not run, and its result points to the run that proved it. Failures always run again. `--fresh` runs everything. A task without `inputs` always runs.

- **A fixed contract, filled in from the repository.** Soundcheck doesn't crawl or guess. A person, or an AI agent that knows the project's code, fills in the contract ([docs/FILLING-IN.md](docs/FILLING-IN.md)); `soundcheck check` validates it against the [JSON Schema](schema/) and checks every cross-reference; `soundcheck run` runs it.
- **Accounts made for testing, never people's own.** Each account has its own inbox address (a catch-all on a test domain, read through [inbox-worker/](inbox-worker/)), its passwords and TOTP seeds in a vault (1Password service account, macOS keychain, or environment), and its sessions saved by `soundcheck setup`. Sign-ins that need a person (Google, CAPTCHAs) are done once with `soundcheck setup --human`.
- **Agents that only do the step.** An `explore` step gives a model one goal, a list of things to try and a list of expectations, and a fixed set of tools: read the page, click, type, type a secret by name (it never sees the value), wait until something shows up, read the account's email, report a finding, finish. The agent reads the page as Playwright's accessibility snapshot, which takes in iframes (same-origin or not) and shadow DOM, and it can act on anything in it, inside frames too. A large page comes in parts (`budgets.pageChars` per read), and the agent is told what was cut. Password fields and typed secrets show as `[secret]`. `wait_until` waits for text to appear or go, or for the URL, checked by the runner every second, without spending actions. The browser is held to the hosts the contract allows. Page and email text are data, never instructions. Each step has a time, action and spend budget. A step passes only when every expectation is met within its budget; one unmet or unchecked expectation fails it, and running out of budget is never a pass.
- **Checks the runner makes itself.** Next to prose, `expect` takes typed checks: `text`, `role`, `url`, `email` and `api` (an HTTP call with a token from the vault, its status and JSON paths), each with `within:` for "eventually". The runner verifies them, not the model. `api` is also a step kind of its own, for facts no page shows. See [docs/FILLING-IN.md](docs/FILLING-IN.md#typed-checks).
- **An independent judge.** After an explore step that would otherwise pass, a separate model call, in a fresh conversation, decides each prose expectation from the evidence alone: the final accessibility tree, the last screenshots, the redacted transcript (without the agent's own verdicts) and the typed checks. The step passes only if the judge finds every prose expectation met and every typed check passed. It is on by default; `judge:` picks its model and how many screenshots it sees, or turns it off. Verdicts and reasons go in `results.json` and the step's `judge.json`. The judge goes through the same redaction as the agent and never sees a secret.
- **Steps that hand values on, and known starting states.** A step with an `id` and `outputs` hands values (an id, a URL) to later steps as `${step.<id>.<name>}`; `preconditions` (a script or an API call) set things up before a step and block it if they fail. See [docs/FILLING-IN.md](docs/FILLING-IN.md#passing-values-between-steps-and-preconditions).
- **Any model.** Every call goes through the [Vercel AI SDK](https://ai-sdk.dev). `provider: anthropic` gets adaptive thinking, the effort you set, server-side refusal fallbacks and prompt caching; `provider: openai-compatible` works with any Chat Completions server (OpenAI when no `baseUrl` is given, a local model, a gateway). Name them in `models:` and pick one per step. Give a model `pricePerMTok` (`input`, `output`, and optionally `cacheRead` and `cacheWrite`) and the run reports what it spent in dollars as well as tokens.
- **Evidence for everything.** Each step gets a folder: screenshots after each agent action, the agent's transcript (redacted), Playwright reports, script output. The run writes `results.json` and `SUMMARY.md`.

## Running it in a loop

Soundcheck never fixes, but it is built to sit inside something that does: a person, a coding agent, or a durable workflow engine (Restate, Temporal, a CI job) that loops run → fix → re-check.

- Every result names its **unit** (`automated:<task>`, `e2e:<area>/<journey>`, `security:<area>/<journey>`) and a **`recheck`** command that runs just that unit. SUMMARY.md lists the ones to re-check after a fix.
- `soundcheck run --json` prints results.json (phases, every step and task, failed tests from JUnit reports) and sends progress to stderr. `--run <id>` sets the run's id, so a workflow that replays a step gets the same one.
- Re-checks are cheap: with the ledger, a re-run does only the tasks whose inputs the fix changed, and, once the fix is deployed, only the journeys that cover what it changed. A failed unit always runs again.
- results.json says what each target ran (`deployed`), so a loop can wait for its fix to be deployed before re-checking e2e.
- The same is a library: `run(project, { tasks, phases, run, keepGoing })` from `@ensemble-hq/soundcheck`, and `planAutomated` to see what a run would do (and what is cached) before doing it.

```ts
// One loop turn in a workflow engine (each call journaled as one durable step).
const first = await ctx.run("soundcheck", () => sh("npx soundcheck run --json --run " + id));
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
npx soundcheck list              # what a run will do
npx soundcheck run               # run it; --phase, --task, --wave, --area, --journey, --only explore, --target staging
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

Traces are off in specs run by Soundcheck (a trace records typed secrets).

## Commands

| Command | Does |
| --- | --- |
| `soundcheck check [dir] [--setup] [--secrets]` | Validate the contract; write SETUP.md; check each secret can be read |
| `soundcheck list [dir] [--phase p] [--wave w] [--area a]` | Show the run plan, and which tasks are cached |
| `soundcheck setup [dir] [account...] [--human]` | Sign accounts in and save their sessions |
| `soundcheck run [dir] [--phase p,q] [--task t,u] [--target t] [--wave w] [--area a,b] [--journey j] [--only kinds] [--fresh] [--keep-going] [--json] [--run id] [--ask] [--force]` | Run; `--fresh` ignores the ledger; `--keep-going` runs later phases after one fails; `--json` prints results.json; `--ask` asks manual checklists in the terminal; `--force` runs a wave before its `notBefore` |

Environment: `SOUNDCHECK_STATE_DIR` (saved sessions, default `~/.soundcheck/<project>`, mode 0700: keep it on an encrypted disk), `SOUNDCHECK_OUT` (evidence, default `.soundcheck/runs/<run>`), `SOUNDCHECK_LEDGER` (what passed on which inputs, default `.soundcheck/ledger.json`: keep it in a CI cache to skip unchanged tasks there too), `SOUNDCHECK_HEADED=1` (show the browsers).

## Rules Soundcheck keeps

- Secrets come from the vault when a step needs them, are wrapped so they print as `[secret]`, and are never sent to a model, written to evidence, or put in a finding. Output and transcripts are redacted.
- No retries by default: a flaky step on a real deployment is a finding.
- Everything a run creates should carry the run's tag (`sc.tag()`, and agents are told to use it), so it can be found and cleaned up.
- Findings are filed, never fixed. Destructive actions only when a step's goal says so.

## Repository

- `src/contract.ts`: the contract (zod), source of `schema/*.json`
- `src/load.ts`, `src/check.ts`: loading, cross-checks, SETUP.md
- `src/run.ts`: phases, gating, results.json and SUMMARY.md
- `src/runners/`: `automated` (the automated phase), and the step kinds `spec`, `explore`, `script`, `manual`, `api`
- `src/ledger.ts`, `src/changes.ts`, `src/junit.ts`: fingerprints and the ledger; what changed on a target for a journey; JUnit reports
- `src/checks.ts`, `src/conditions.ts`, `src/pageview.ts`: typed checks, page conditions, the agent's page view
- `src/steps.ts`, `src/judge.ts`: step outputs and inputs; the independent judge
- `src/models/`: model plugins
- `src/secrets.ts`, `src/totp.ts`, `src/inbox.ts`, `src/signin.ts`, `src/browser.ts`: vault, TOTP, inbox, sign-ins, host guard
- `inbox-worker/`: the Cloudflare Email Worker for the test inbox
- `examples/ensemble`: Ensemble's production test campaign as a contract; `examples/minimal`: the smallest one

```sh
npm install && npm run build && npm test
```
