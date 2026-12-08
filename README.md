# Soundcheck

End-to-end tests for any web app, on its real deployment, with real accounts. A project describes itself in a fixed contract (a `soundcheck.yaml` and one YAML file per area to test), and Soundcheck runs exactly that: Playwright specs, AI agents working through goals in a real browser with any model, scripts, and checklists for people. Problems come back as findings, filed as GitHub issues or a JSONL file. Soundcheck reports; it never fixes.

MIT licensed. Made by [Ensemble](https://shipensemble.com) to test its own launch, built to test anything with a URL.

```
soundcheck.yaml          areas/*.yaml                    soundcheck run
 targets, vault,    +     journeys of steps:        →     browsers per account,
 inbox, accounts,         spec | explore | api |           agents within each goal,
 integrations,            script | manual                  evidence + findings +
 models, budgets                                           SUMMARY.md
```

## How it works

- **A fixed contract, filled in from the repository.** Soundcheck doesn't crawl or guess. A person, or an AI agent that knows the project's code, fills in the contract ([docs/FILLING-IN.md](docs/FILLING-IN.md)); `soundcheck check` validates it against the [JSON Schema](schema/) and checks every cross-reference; `soundcheck run` runs it.
- **Accounts made for testing, never people's own.** Each account has its own inbox address (a catch-all on a test domain, read through [inbox-worker/](inbox-worker/)), its passwords and TOTP seeds in a vault (1Password service account, macOS keychain, or environment), and its sessions saved by `soundcheck setup`. Sign-ins that need a person (Google, CAPTCHAs) are done once with `soundcheck setup --human`.
- **Agents that only do the step.** An `explore` step gives a model one goal, a list of things to try and a list of expectations, and a fixed set of tools: read the page, click, type, type a secret by name (it never sees the value), wait until something shows up, read the account's email, report a finding, finish. The agent reads the page as Playwright's accessibility snapshot, which takes in iframes (same-origin or not) and shadow DOM, and it can act on anything in it, inside frames too. A large page comes in parts (`budgets.pageChars` per read), and the agent is told what was cut. Password fields and typed secrets show as `[secret]`. `wait_until` waits for text to appear or go, or for the URL, checked by the runner every second, without spending actions. The browser is held to the hosts the contract allows. Page and email text are data, never instructions. Each step has a time, action and spend budget. A step passes only when every expectation is met within its budget; one unmet or unchecked expectation fails it, and running out of budget is never a pass.
- **Checks the runner makes itself.** Next to prose, `expect` takes typed checks: `text`, `role`, `url`, `email` and `api` (an HTTP call with a token from the vault, its status and JSON paths), each with `within:` for "eventually". The runner verifies them, not the model. `api` is also a step kind of its own, for facts no page shows. See [docs/FILLING-IN.md](docs/FILLING-IN.md#typed-checks).
- **An independent judge.** After an explore step that would otherwise pass, a separate model call, in a fresh conversation, decides each prose expectation from the evidence alone: the final accessibility tree, the last screenshots, the redacted transcript (without the agent's own verdicts) and the typed checks. The step passes only if the judge finds every prose expectation met and every typed check passed. It is on by default; `judge:` picks its model and how many screenshots it sees, or turns it off. Verdicts and reasons go in `results.json` and the step's `judge.json`. The judge goes through the same redaction as the agent and never sees a secret.
- **Steps that hand values on, and known starting states.** A step with an `id` and `outputs` hands values (an id, a URL) to later steps as `${step.<id>.<name>}`; `preconditions` (a script or an API call) set things up before a step and block it if they fail. See [docs/FILLING-IN.md](docs/FILLING-IN.md#passing-values-between-steps-and-preconditions).
- **Any model.** `provider: anthropic` (the Anthropic SDK; adaptive thinking, the effort you set, server-side refusal fallbacks) or `provider: openai-compatible` (any Chat Completions server: OpenAI, a local model, a gateway). Name them in `models:` and pick one per step.
- **Evidence for everything.** Each step gets a folder: screenshots after each agent action, the agent's transcript (redacted), Playwright reports, script output. The run writes `results.json` and `SUMMARY.md`.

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
npx soundcheck run               # run it; --wave, --area, --journey, --only explore, --target staging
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
| `soundcheck list [dir] [--wave w] [--area a]` | Show the run plan |
| `soundcheck setup [dir] [account...] [--human]` | Sign accounts in and save their sessions |
| `soundcheck run [dir] [--target t] [--wave w] [--area a,b] [--journey j] [--only kinds] [--ask] [--force]` | Run; `--ask` asks manual checklists in the terminal; `--force` runs a wave before its `notBefore` |

Environment: `SOUNDCHECK_STATE_DIR` (saved sessions, default `~/.soundcheck/<project>`, mode 0700: keep it on an encrypted disk), `SOUNDCHECK_OUT` (evidence, default `.soundcheck/runs/<run>`), `SOUNDCHECK_HEADED=1` (show the browsers).

## Rules Soundcheck keeps

- Secrets come from the vault when a step needs them, are wrapped so they print as `[secret]`, and are never sent to a model, written to evidence, or put in a finding. Output and transcripts are redacted.
- No retries by default: a flaky step on a real deployment is a finding.
- Everything a run creates should carry the run's tag (`sc.tag()`, and agents are told to use it), so it can be found and cleaned up.
- Findings are filed, never fixed. Destructive actions only when a step's goal says so.

## Repository

- `src/contract.ts`: the contract (zod), source of `schema/*.json`
- `src/load.ts`, `src/check.ts`: loading, cross-checks, SETUP.md
- `src/runners/`: `spec`, `explore`, `script`, `manual`, `api`
- `src/checks.ts`, `src/conditions.ts`, `src/pageview.ts`: typed checks, page conditions, the agent's page view
- `src/steps.ts`, `src/judge.ts`: step outputs and inputs; the independent judge
- `src/models/`: model plugins
- `src/secrets.ts`, `src/totp.ts`, `src/inbox.ts`, `src/signin.ts`, `src/browser.ts`: vault, TOTP, inbox, sign-ins, host guard
- `inbox-worker/`: the Cloudflare Email Worker for the test inbox
- `examples/ensemble`: Ensemble's production test campaign as a contract; `examples/minimal`: the smallest one

```sh
npm install && npm run build && npm test
```
