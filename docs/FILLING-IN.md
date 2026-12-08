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

## The master file: soundcheck.yaml

```yaml
# yaml-language-server: $schema=node_modules/@ensemble-hq/soundcheck/schema/soundcheck.schema.json
version: 1
name: <product>
targets:                     # one per environment; the first is the default
  production: { url: https://app.example.com, hosts: ["*.preview.example.com"] }
vault: { kind: 1password, vault: "<Product> E2E", token: keychain:<product>-e2e-op }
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
budgets: { modelUsd: 50 }
findings: { kind: github-issues, repo: <org>/<repo>, label: soundcheck }
waves:                       # optional: which areas run together, and not before when
  - { id: first, areas: [accounts, core] }
```

Rules:

- **No secret is ever a value.** A field that holds one takes a reference: `vault:<item>/<field>`, `env:<NAME>` or `keychain:<service>`. The account's password lives in the vault item named by `credentials` (default `app-<account>`), field `password`.
- **Accounts are made for testing.** Their email defaults to `<account>@<inbox domain>`, so every message to them can be read. Never put a person's own account here.
- **`app.notes` is what the agents know about the product.** Use the product's own words for its nouns, so a goal like "start a Change" makes sense.
- **Hosts:** only list hosts the app itself lives on. Integration hosts (github.com and so on) are added for the accounts that use them.
- **Pick the sign-in kind** from what the login page does: `password-form` (with `emailCode` if it can ask for an emailed code), `email-code` (email, then a code or link), `human-once` (a person signs in once; for sites with CAPTCHAs or hardware keys), or `none`.

## Area files: areas/<area>.yaml

One file per area of the product. An area holds journeys; a journey is a list of steps run in order as one account (`as`). A step that fails or is blocked ends its journey.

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
            - The invite email arrives and links to the document.
            - The viewer can read but not edit.
          budget: 15m
      - script: { run: node scripts/check-audit-log.mjs, timeout: 5m }
      - manual: { who: a person with an iPhone, checklist: [The share email reads well in Apple Mail] }
```

Choosing a step kind:

| Use | When |
| --- | --- |
| `spec` | The path is stable and you can name every selector: sign-in, the core happy path, regressions. Cheap and repeatable. |
| `explore` | The path is worth trying the way a person would, including the awkward variations (back button, a second tab, changing your mind). Costs model time. |
| `script` | It isn't a browser: load, an API sweep, a CLI, a restart drill. Exit 0 passes, 3 is blocked, anything else fails. |
| `manual` | Only a person can: a phone, a voice, a hardware key, an app store, a judgment of taste. |

Writing a good explore step:

- **One goal, one sentence**, with the concrete thing to make or change. The agent does that and nothing else.
- **`try`** lists the variations to attempt, in order. Without it the agent takes the plain path.
- **`expect`** lists what must be true at the end, each checkable on the page or in the inbox. The step passes only if every one is met: one that is unmet, or that the agent could not check, fails the step. A step that runs out of its time, action or spend budget never passes; it is blocked (or failed, if something was unmet).
- Name things by what the person sees (button labels, page titles), not by CSS.
- Anything destructive (deleting, inviting, paying) only when the goal says so. Payments only with a `stripe-test` integration.

## Check it

```sh
npx soundcheck check            # every problem in every file, at once
npx soundcheck check --setup    # SETUP.md: accounts, vault items and keys a person must create
npx soundcheck list             # what a run would do
```

An AI filling this in should run `soundcheck check` until it reports no problems, then hand SETUP.md to the people who own the accounts.
