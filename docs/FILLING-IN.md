# Filling in the contract

This page is for whoever writes a project's `soundcheck.yaml` and `areas/*.yaml`: a person, or an AI agent that knows the project's repository (Claude Code, Cursor, any coding agent). Give it this page and the JSON Schemas in `schema/`, and ask it to fill in the contract for the repository it is working in.

Soundcheck never looks at the site to work out what to test. It runs exactly what these files say. So everything it needs has to be written down here, from what the repository and the people who own it know.

## What to read first, in the repository

1. How people sign in: the login page's route and its form fields (ids, names, `autocomplete`), whether it asks for an emailed code, which third-party sign-ins exist.
2. Where it runs: the production URL, staging, and the other hosts the app itself uses (API, previews, a docs site).
3. Who uses it: the roles (owner, admin, member, viewer, guest) and what each one may do.
4. What it connects to: GitHub, Google, Slack, Linear, Stripe, anything with its own sign-in.
5. What matters most: the paths that make or lose money or trust (sign-up, the core action, billing, sharing, deleting), and the plan or launch checklist if there is one.
6. Existing end-to-end tests (Playwright specs) that can be reused as `spec:` steps.
7. How the project tests itself today: the test, lint and type-check scripts (`package.json`, `Makefile`, `pyproject.toml`), the CI workflow, and how to start the app locally. These become automated tasks.

## The master file: soundcheck.yaml

```yaml
# yaml-language-server: $schema=node_modules/@ensemble-hq/soundcheck/schema/soundcheck.schema.json
version: 1
name: <product>
targets:                     # one per environment; the first is the default
  production: { url: https://app.example.com, hosts: ["*.preview.example.com"], health: /api/health }
vault: { kind: 1password, vault: "<Product> E2E", token: keychain:<product>-e2e-op }
# or Bitwarden Secrets Manager (`bws secret list <project> --output json` with BWS_ACCESS_TOKEN):
# vault: { kind: bitwarden, project: "00000000-0000-0000-0000-000000000000" }
inbox: { kind: cloudflare-worker, domain: e2e.example.com, url: vault:inbox/url, token: vault:inbox/token }
app:
  signIn: { kind: password-form, url: /login, fields: { email: "#email", password: "#password" } }
  notes: <three or four sentences: what the product is and its main nouns, for the agents>
accounts:                    # one per role a journey needs, never real people
  owner: { role: Owns the workspace and its billing, integrations: [github] }
integrations:
  github: { kind: github, org: <product>-e2e }
models:
  explorer: { provider: anthropic, model: claude-opus-5-5, effort: medium }
judge: { model: explorer }   # optional: the independent judge's model (default: the step's own); `false` turns it off
budgets: { modelUsd: 50 }
findings: { kind: github-issues, repo: <org>/<repo>, label: soundcheck }
waves:                       # optional: which areas run together, and not before when
  - { id: first, areas: [accounts, core] }
ledger: { kind: postgres, url: env:DATABASE_URL }   # optional: default a file; or redis, s3
outputs: { kind: s3, bucket: <bucket>, prefix: soundcheck/runs/ }   # optional: upload run folders
preflight: { sessionPath: /settings }   # optional: a page only a signed-in account can open
accessibility: true          # optional: axe-core on the pages steps visit (npm i -D axe-core)
```

Rules:

- **No secret is ever a value.** A field that holds one takes a reference: `vault:<item>/<field>`, `env:<NAME>` or `keychain:<service>`. The account's password lives in the vault item named by `credentials` (default `app-<account>`), field `password`.
- **Accounts are made for testing.** Their email defaults to `<account>@<inbox domain>`, so every message to them can be read. Never put a person's own account here.
- **The inbox** is `cloudflare-worker` (the Worker in `inbox-worker/`, behind a catch-all on a test domain) or `http`: any service that answers one URL with an address's mail, bodies included, given a bearer token by reference. If something already catches the app's mail (a mail catcher in front of staging, the platform the app runs on), use `http`; [HTTP-INBOX.md](HTTP-INBOX.md) is what it must answer.
- **`app.notes` is what the agents know about the product.** Use the product's own words for its nouns, so a goal like "start a Change" makes sense.
- **Hosts:** only list hosts the app itself lives on. Integration hosts (github.com and so on) are added for the accounts that use them.
- **`ledger` and `outputs` only matter off one machine.** Leave them out for a person or a single CI runner. When runs are spread over workers (a job queue, a workflow engine), give the ledger a `postgres`, `redis` or `s3` store so they share what passed, and `outputs` an S3 bucket so run folders don't stay on a worker. Their URLs and keys are references like any secret; the worker can set `SOUNDCHECK_LEDGER` and `SOUNDCHECK_OUTPUTS` instead.
- **`health`** is a path that answers when the app is up (a health or status endpoint), for preflight. Without it, the target's URL is asked; any answer below 500 counts.
- **`preflight.sessionPath`** is a page that sends a signed-out visitor to the sign-in page (settings, a dashboard). Without it, preflight opens the target's root, which tells nothing if the root is a public landing page. Leave `sessions: renew` (the default) for unattended runs: an expired session is signed in again before anything runs. `check` blocks the account's journeys instead, for sign-ins that send email someone would notice.
- **`accessibility`**: turn it on for apps people use in a browser. `tags` picks the standard (default WCAG 2.2 AA and below); `disable` takes axe rule ids the team has accepted; `exclude` takes CSS selectors of third-party widgets the team can't fix. Leave `failOn` at `never` to start, and raise it (`major`) once the backlog is cleared, so new problems fail the step that finds them.
- **Pick the sign-in kind** from what the login page does: `password-form` (with `emailCode` if it can ask for an emailed code), `email-code` (email, then a code or link), `human-once` (a person signs in once; for sites with CAPTCHAs or hardware keys), or `none`.

## Automated tasks: the project's own tests

The `automated` phase runs before anything touches the live site. Each task is a command the project already has; Soundcheck doesn't write tests. Take them from the CI workflow and the package scripts, in the order CI runs them.

```yaml
root: ../..                  # the repository root, from this file (default: this folder)
changes: { always: [package-lock.json, tsconfig.base.json] }   # changing these runs every task again
automated:
  tasks:
    - { id: typecheck, run: npm run typecheck, inputs: ["src/**", "tsconfig.json"] }
    - id: unit
      run: npx vitest run --reporter=default --reporter=junit --outputFile.junit=reports/unit.xml
      inputs: ["src/**", "test/**", "vitest.config.ts"]
      report: { junit: reports/unit.xml }   # the tests that failed, by name
      needs: [typecheck]
    - id: smoke                             # the app from the checkout, answering
      serve: { run: npm start, url: "http://localhost:3000", ready: /api/health, within: 90s }
      checks:
        - api: { url: /api/health, json: { "$.db": ok } }
      inputs: ["src/**"]
```

- **`run`** is a shell command, run in the repository root (or `cwd`). Exit 0 passes, 3 is blocked, anything else fails. Make it non-interactive: the command gets no terminal (use `vitest run`, not `vitest`).
- **`inputs`** are the files the task depends on, as globs from the repository root (`!` excludes). Be generous: a file left out means a change to it won't run the task again. A task with no `inputs` always runs; so does one with `cache: false` (use it for a task that makes files later tasks need, like a build, since a cached task doesn't make them).
- **`report: { junit }`** when the test runner can write JUnit XML (vitest, jest-junit, pytest `--junitxml`, `go-junit-report`): failed tests come back by name. A report with failures fails the task even if the command exits 0.
- **`serve`** for a smoke test: the command that starts the app locally, the URL it answers on, and a path that answers once it's ready. `checks` are `api` checks (as in area files) against it; `run`, if given, gets `SOUNDCHECK_BASE_URL`. The app is stopped when the task ends.
- **`needs`** names earlier tasks that must pass first.
- Leave out anything slow and flaky against third parties: that belongs in an area, on the real deployment.

`phases: [automated, e2e, security]` sets the order (that one is the default), and `onFail: continue` runs later phases after one fails (by default a failure stops them).

## The project's own test suites, as steps

A task runs a command and says passed or failed. When the counts matter (how many tests, which failed and why, how far a running suite has got), or when a run should test only what a change touches, make each suite a `suite` step in an area of `kind: tests`:

```yaml
# areas/unit.yaml
id: unit
title: Unit tests
kind: tests                  # runs in the automated phase, after the tasks, on the checkout
journeys:
  - id: api
    description: The API's unit tests.
    steps:
      - suite:
          cwd: packages/api                                   # from the repository root
          run: npx vitest run --reporter=default --reporter=junit --outputFile.junit=reports/unit.xml {files}
          report: { junit: packages/api/reports/unit.xml }    # from the repository root
          related: npx vitest related --run --passWithNoTests --reporter=default --reporter=junit --outputFile.junit=reports/unit.xml {files}
          patterns: ["packages/api/**/*.test.ts"]
          timeout: 20m
  - id: worker
    steps:
      - suite: { cwd: worker, run: "python -m pytest --junitxml=reports/junit.xml", report: { junit: worker/reports/junit.xml }, patterns: ["worker/tests/**/test_*.py"] }
```

- **`run`** is the test command, run with sh in `cwd`. Make it non-interactive (`vitest run`, not `vitest`). `{files}` is where test files go when only some run (below); it is nothing when the whole suite runs.
- **`report`** names a report the command writes, from the repository root: `junit` (vitest, jest-junit, pytest `--junitxml`, `node --test --test-reporter=junit`, go-junit-report), `tap` (`node --test --test-reporter=tap`, tape), or `jest` (`jest --json --outputFile=…`). Make the command write it every run (create its folder first if the tool won't). Without a report, Soundcheck reads the log's own summary (vitest, jest, pytest, go test, cargo, mocha, node:test, or TAP), and failing that only the exit code says. A report or summary with a failure fails the step whatever the exit code; exit 0 with no tests counted is `skipped` ("no tests ran"); 126 and 127 (the command isn't there) and 3 are blocked.
- **The result:** passed, failed and skipped counts (null where the output doesn't say: `go test` without `-v` doesn't name what passed), and each failure's name, message and trace, in results.json's `tests` and in the events. While it runs, frameworks that say each test as they go (TAP, pytest) report their counts so far.
- **`related`** and **`patterns`** are for `--changed` (below). Give `related` when the runner has a "related tests" mode: `npx vitest related --run --passWithNoTests {files}`, `npx jest --findRelatedTests --passWithNoTests {files}`. `--passWithNoTests` matters: a change can touch no test at all. Give `patterns` (globs from the repository root) for the suite's test files, so a runner without one can run just the changed tests.
- **`env`** takes references, like a script's.
- Keep the tasks for what has no tests to count (type checks, linters, builds); a suite step for each test suite.

### Running only what a change touches

`soundcheck run --changed changed.txt`, with the change's files one per line from the repository root (`git diff --name-only main... > changed.txt`; `-` reads them from stdin), runs:

- **journeys** whose `covers` (their area's and their own) match a changed file, and those without `covers` (they can't say what they touch, so they run). A changed file in `changes.always` runs them all. Others aren't selected.
- **suite steps** on what the change reaches: `related` with the changed files as `{files}`; else, with `patterns`, only the changed files that are test files, given to `run` as `{files}` (or after it); else the whole suite. Files are given relative to the suite's `cwd`, each quoted; files the change deleted are left out. Nothing to run makes the step `skipped`. A changed file in `changes.always` runs the whole suite.
- **automated tasks** as usual: their `inputs` already decide.

`soundcheck list --changed changed.txt` shows what that run would do. `--journey` narrows it further: ids, or `<area>/<journey>` where two areas use the same id.

## Security checks that need no model

```yaml
security:
  audit: { instructions: "Each project belongs to one team; only its members may see or change it." }
  dependencies: true                  # osv-scanner (or npm audit) on the checkout
  secrets: { ignore: ["test/fixtures/**"] }   # gitleaks on the checkout
  headers: { pages: [/, /login, /app] }       # the target's headers and cookies
  exposed: { paths: [/admin/debug, /metrics] }  # more paths that must not be served
```

- **Turn on the four scanners** unless there's a reason not to, and `audit` when a model key is available. `true` takes a check's defaults.
- **`dependencies`** needs osv-scanner on PATH (it reads every lockfile it knows), or `tool: npm-audit` with a package-lock.json. `ignore` takes advisory ids the team has accepted (`GHSA-…`, `CVE-…`); write down why in a comment.
- **`secrets`** needs gitleaks on PATH. If the repository has a `.gitleaks.toml`, it counts. Put test fixtures with fake keys in `ignore` rather than turning the check off.
- **`headers.pages`**: the sign-in page and a page behind it, as well as `/`. A target on `http://localhost` gets no HTTPS findings.
- **`exposed.paths`**: admin, debug and metrics paths the app has that must not be public, from its routes and its server config.
- **`audit`** needs a model: it uses `models.auditor` if there is one, else `explorer`. Write `instructions` from what you know of the app: its tenancy model (what a user must never see of another's), its roles, the routes that touch money or other people's data. Put generated code and fixtures in `exclude`. `maxFiles` (default 300) caps one run; unchanged files don't count, so a large codebase gets through over a few runs. `verify` defaults to the same model in a fresh conversation; a different model family is a stronger second opinion.
- **`failOn`** on any check (default `major`): findings this severe or worse fail it; lesser ones are filed and it passes.
- In CI, install the scanners before the run (both have release binaries and GitHub Actions). Without one, its check is blocked, never passed.

## Descriptions

Give every automated task, area, journey and step a `description`: one or two sentences on what it checks, in the product's words ("A note typed in is saved and shown again after a reload", not "tests NoteEditor"). They are what a person or an agent reads in `soundcheck list --json` to choose what to run for a change, so say what behaviour breaks if it fails, and name the feature the way the code and the team do. A step whose goal already says it all can go without.

## Area files: areas/<area>.yaml

One file per area of the product. An area holds journeys; a journey is a list of steps run in order as one account (`as`). A step that fails or is blocked ends its journey. An area's `kind` says what it holds: `e2e` (the default: journeys through the app), `security` (isolation and access checks: an outsider trying another account's URLs, a viewer trying to edit) or `tests` (the project's own suites, [above](#the-projects-own-test-suites-as-steps)). Results and events group by it. The kind sets the phase it runs in: `tests` in the automated phase, `e2e` in the e2e phase, `security` in the security phase, after the e2e one. `phase:` can say otherwise; an area with only `phase: security` is of kind `security`.

```yaml
# yaml-language-server: $schema=node_modules/@ensemble-hq/soundcheck/schema/area.schema.json
id: sharing
title: Sharing a document
journeys:
  - id: share-with-viewer
    as: owner
    steps:
      - spec: e2e/sharing.spec.ts           # a Playwright spec, when one exists
      - explore:                             # an agent with a browser
          goal: Share the run's document with viewer@e2e.example.com as read-only.
          startAt: /documents
          try:
            - Share from the document's menu, then change the role before it's accepted.
          expect:
            - The viewer can read but not edit.     # prose: checked by the agent
            - { text: Shared with viewer }           # typed: checked by the runner
            - { email: { to: viewer, subject: shared with you }, within: 2m }
          budget: 15m
      - api:                                 # an HTTP call the runner checks
          url: /api/documents?shared=true
          token: vault:api-owner/token
          json: { "$.items.length": 1, "$.items[0].role": viewer }
          within: 30s
      - script: { run: node scripts/check-audit-log.mjs, timeout: 5m }
      - manual: { who: a person with an iPhone, checklist: [The share email reads well in Apple Mail] }
```

### What a journey covers

So that a run doesn't test what hasn't changed on the live site, give each area (or journey) the source files it exercises, and give the target a way to say which commit it runs:

```yaml
# soundcheck.yaml
targets:
  production: { url: https://app.example.com, version: { url: /api/version, json: $.commit } }
  local: { url: http://localhost:3000, version: checkout }   # runs this checkout
changes: { always: [package-lock.json], ttl: 24h }

# areas/billing.yaml
id: billing
covers: ["src/billing/**", "src/components/checkout/**", "!**/*.test.ts"]
journeys:
  - id: upgrade
    covers: ["src/plans/**"]          # added to the area's
```

- Find what each area exercises from the routes, pages, API handlers and services it reaches. Be generous: a file left out means a change to it won't run the journey again. Shared code everything uses (auth, layout, the API client) belongs in every area that depends on it, or in `changes.always`.
- `version.url` is an endpoint the app already has (a health or version route, a build header page) that answers the deployed commit; if there is none, leave `version` out and say so to the people who own the app. Without it, every journey runs.
- A journey that passed stays passed for `changes.ttl` at most: the live site changes in ways the code doesn't (data, third parties, configuration).

Choosing a step kind:

| Use | When |
| --- | --- |
| `spec` | The path is stable and you can name every selector: sign-in, the core happy path, regressions. Cheap and repeatable. |
| `explore` | The path is worth trying the way a person would, including the awkward variations (back button, a second tab, changing your mind). Costs model time. |
| `api` | A fact another system, or the app's own API, can confirm: a record created, a webhook's effect. One HTTP call, checked by the runner (below). |
| `script` | It isn't a browser: load, an API sweep, a CLI, a restart drill. Exit 0 passes, 3 is blocked, anything else fails. |
| `manual` | Only a person can: a phone, a voice, a hardware key, an app store, a judgment of taste. |
| `suite` | The project's own test suite, with its counts and failures ([above](#the-projects-own-test-suites-as-steps)). In a `kind: tests` area. |

Writing a good explore step:

- **One goal, one sentence**, with the concrete thing to make or change. The agent does that and nothing else.
- **`try`** lists the variations to attempt, in order. Without it the agent takes the plain path.
- **`expect`** lists what must be true at the end, each checkable on the page or in the inbox. The step passes only if every one is met: one that is unmet, or that the agent could not check, fails the step. A step that runs out of its time, action or spend budget never passes; it is blocked (or failed, if something was unmet).
- **Prose expectations are judged twice:** by the agent, and then by an independent judge that sees only the evidence (the final page, screenshots, the transcript, the typed checks). Write each so that the page or an email it read would show it. A step can set `judge: false`, or `judge: { model: <key> }` for another model.
- **Prefer a typed check** wherever the expectation can be stated exactly (below): the runner verifies it, so it doesn't rest on the agent's word.
- Name things by what the person sees (button labels, page titles), not by CSS.
- Anything destructive (deleting, inviting, paying) only when the goal says so. Payments only with a `stripe-test` integration.

## Case IDs and severity

When the project has a test plan with numbered cases (a QA playbook, a launch checklist), give each step the IDs of the cases it carries, spelled as the plan spells them, and the plan's severity for them:

```yaml
- explore:
    goal: Invite viewer@e2e.example.com to the run's document as a viewer.
    expect: [The invitation shows as pending]
  cases: [S-03, S-04]
  severity: major              # blocker, major, minor or note
```

- **`cases`** show in results.json, SUMMARY.md, the events and `soundcheck list`, so a run can be read against the plan. Every finding filed for the step carries them; its GitHub issue's title starts with them (`[S-03, S-04] …`) and its body lists them. `soundcheck run --case S-03` runs only the steps with that case (and the earlier steps whose outputs they use), on-demand journeys included; a run spec (`--spec <file>`) can list them too.
- **`severity`** is how bad it is when the step fails. Any journey step that fails and filed no finding itself is filed as one by the runner (`Step <n> (<kind>) failed`) at this severity, `major` without one. It is also a floor: an explore agent's findings for the step, a spec's `finding` fixture and a manual check answered "no" are never lower (a manual "no" is at least `major`). A host applies its thresholds ("block on major or worse") to findings' severities.
- A plan's own words map onto the four: "critical" or "P0" is `blocker`, "polish" or "cosmetic" is `note`.

## Typed checks

An `expect` item is either prose, which the agent checks, or a typed check, which the runner makes itself on the page the agent leaves, once the agent finishes (passed or failed; a blocked step leaves them unchecked). The agent is told about typed checks but doesn't report them.

| Check | Passes when |
| --- | --- |
| `{ text: Saved }` | Visible text containing it is on the page, in any frame or shadow root (case ignored). |
| `{ role: button, name: Publish }` | An element with that ARIA role (and accessible name, part of it is enough) is visible. |
| `{ url: "/documents/\\w+$" }` | The page's URL matches the regular expression. |
| `{ email: { to: viewer, subject: invited, body: accept } }` | An email reached the address (an account id, an address, or by default the journey's account) since the step started, its subject and text matching the regular expressions (case ignored). Needs `inbox`. |
| `{ api: { url, method, token, tokenHeader, headers, body, status, json } }` | The call answers with `status` (a number or a list; default any 2xx), and each JSON path in `json` matches. |

- **`within: 30s`** (or `2m`) on any check means "eventually": the runner checks until it is true or the time is up. Without it, a check looks once. For `api`, `within` is allowed only with `GET` or `HEAD`, since it repeats the call.
- **`api` calls**: `url` is a path on the target or a full URL on an allowed host (the same hosts the browser may visit); any other host is refused. `token` is a reference (`vault:`, `env:`, `keychain:`), sent as `Authorization: Bearer <token>`, or as it is in `tokenHeader`. Redirects are not followed. `json` maps a path (`$.a.b`, `$.items[0]`, `$.items[-1]`, `$["odd key"]`, `$.items.length`) to a value it must equal, `{ matches: <regex> }`, or `{ exists: true|false }`.
- The same `api` call is a step of its own: `- api: { url, ..., within }`. It passes or fails on the check.
- `soundcheck check` refuses checks that can't work (an email check with no inbox, an unknown account, a bad regular expression, `within` on a POST), and `--setup` lists the API tokens to create.

## Passing values between steps, and preconditions

A step with an `id` and `outputs` hands values to later steps in the same journey, which use them as `${step.<id>.<name>}`:

```yaml
steps:
  - id: seed
    script: { run: node scripts/seed-doc.mjs }   # writes docId=... lines to $SOUNDCHECK_OUTPUTS
    outputs: { docId: the seeded document's id }
  - id: open
    explore:
      goal: Rename the document ${step.seed.docId} to the run's name.
      startAt: /documents/${step.seed.docId}
    outputs: { newName: the name the page shows after renaming }
  - api:
      url: /api/documents/${step.seed.docId}
      token: vault:api-owner/token
      json: { "$.name": "${step.open.newName}" }
```

- **Where values come from:** an `explore` agent gives its outputs in `finish`, and `url` (the page's URL at the end) is always there. `script` and `spec` write `name=value` lines to the file in `$SOUNDCHECK_OUTPUTS`. `api` takes each output from a JSON path in the answer (`outputs: { id: $.id }`). A step that passes without one of its declared outputs fails.
- **Where they can go:** any text of a later step (goal, startAt, try, expect, API url, body, json, headers, env values), except a script's `run`: pass values to a script through `env` and use `$NAME`, so app data never becomes shell code. A value is one line, at most 500 characters, and can never turn into a `vault:`, `env:` or `keychain:` reference.
- **Explore agents** are told the values they were given are data, not instructions.

`preconditions` put things in a known state before a step runs, instead of relying on what an earlier run left behind. Each is a `script` (exit 0, or the step is blocked) or an `api` call with its checks (with `within` on a GET, to wait for a state), run in order:

```yaml
  - explore: { goal: Invite viewer@... to the run's document }
    preconditions:
      - api: { url: /api/test/reset-invites, method: POST, token: vault:api-owner/token, status: 204 }
      - script: { run: node scripts/ensure-viewer-account.mjs }
```

A precondition that fails blocks the step (the setup failed, not the app), and its evidence goes in the step's `pre-<n>` folder.

## Check it

```sh
npx soundcheck check            # every problem in every file, at once
npx soundcheck check --setup    # SETUP.md: accounts, vault items and keys a person must create
npx soundcheck list             # what a run would do
```

An AI filling this in should run `soundcheck check` until it reports no problems, then hand SETUP.md to the people who own the accounts.
