/**
 * The contract: what a project fills in for Soundcheck to test it. Two kinds of file:
 *
 * - `soundcheck.yaml`, the master file: targets, the vault, the inbox, how the app signs in,
 *   accounts, integrations, models, budgets, findings, waves, and where the area files are.
 * - `areas/<area>.yaml`, one per test area: journeys, each a list of steps run as one account.
 *
 * Soundcheck never guesses: it runs what these files say and refuses files that don't validate.
 * The JSON Schema in schema/soundcheck.schema.json is generated from these definitions
 * (src/schema-gen.ts), so editors can complete and check the YAML.
 *
 * Secrets are never values here: a field that holds one takes a reference (see `Ref`).
 */
import { z } from "zod";

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lower-case letters, digits and dashes");

/**
 * A reference to a value held elsewhere, resolved only when a step needs it:
 * `vault:<item>/<field>` (the configured vault), `env:<NAME>`, `keychain:<service>` (macOS),
 * or a plain string for values that are not secret.
 */
export const Ref = z.string().min(1).describe("vault:<item>/<field>, env:<NAME>, keychain:<service>, or a plain non-secret value");

const Selectors = z.object({
  email: z.string().default("input[type=email]"),
  password: z.string().default("input[type=password]"),
  code: z.string().default("input[autocomplete=one-time-code]"),
  submit: z.string().default("button[type=submit]"),
});

export const SignIn = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("password-form").describe("Email and password on a page; an emailed code when the app asks for one"),
    url: z.string().default("/login"),
    fields: Selectors.prefault({}),
    emailCode: z.object({ subject: z.string().default("code|verify|sign") }).optional().describe("Read a code from the inbox when the form asks for one"),
    signedIn: z.string().optional().describe("A URL pattern (regex) the browser reaches when signed in. Default: any page that isn't `url`"),
  }),
  z.object({
    kind: z.literal("email-code").describe("Email, then a code or link sent to the inbox"),
    url: z.string().default("/login"),
    fields: Selectors.prefault({}),
    subject: z.string().default("code|verify|sign"),
    signedIn: z.string().optional(),
  }),
  z.object({ kind: z.literal("human-once").describe("A person signs in once in a kept browser profile (`soundcheck setup --human`)") }),
  z.object({ kind: z.literal("none").describe("The app needs no sign-in") }),
]);

export const Target = z.object({
  url: z.url(),
  hosts: z.array(z.string()).default([]).describe("Other hosts the app itself lives on (API, previews), which agents may visit"),
  version: z
    .union([
      z.literal("checkout").describe("This target runs the repository as it is checked out (a local or CI deployment)"),
      z
        .object({
          url: z.string().describe("A path on the target (or a URL on an allowed host) that answers with the deployed commit"),
          json: z.string().optional().describe("A JSON path to the commit in the answer, like $.commit. Default: the whole answer, as text"),
          token: z.string().optional().describe("A reference (vault:, env:, keychain:) sent as `Authorization: Bearer <token>`"),
          tokenHeader: z.string().optional().describe("Send the token, as it is, in this header instead"),
        })
        .strict(),
    ])
    .optional()
    .describe("Which commit the target runs, so a journey whose `covers` files are unchanged at that commit since it passed is not run again. Without it, every journey runs"),
  health: z.string().optional().describe("A path (or a URL on an allowed host) that answers when the app is up, checked before a run spends anything. Default: the target's URL. Any answer below 500 counts as up"),
});

export const Severity = z.enum(["blocker", "major", "minor", "note"]);
export type Severity = z.infer<typeof Severity>;

export const Vault = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("1password"), vault: z.string(), token: Ref.optional().describe("The service-account token. Default: OP_SERVICE_ACCOUNT_TOKEN") }),
  z.object({
    kind: z.literal("bitwarden"),
    project: z.string().min(1).describe("The Bitwarden Secrets Manager project UUID"),
    token: Ref.optional().describe("Machine account token. Default: BWS_ACCESS_TOKEN"),
    serverUrl: z.url().optional().describe("Self-hosted Bitwarden server URL (passed as --server-url)"),
  }),
  z.object({ kind: z.literal("keychain"), prefix: z.string().default("soundcheck") }),
  z.object({ kind: z.literal("env"), prefix: z.string().default("SOUNDCHECK_SECRET") }),
]);

/** A reference that must not be a plain value: for secrets that may never be written into the contract. */
export const SecretRef = z
  .string()
  .regex(/^(vault|env|keychain):.+/, "a reference (vault:<item>/<field>, env:<NAME> or keychain:<service>), never the value itself")
  .describe("vault:<item>/<field>, env:<NAME> or keychain:<service>: never the value itself");

export const Inbox = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("cloudflare-worker").describe("inbox-worker/ in this package, behind a catch-all Email Routing rule"),
    domain: z.string(),
    url: Ref,
    token: Ref,
  }),
  z
    .object({
      kind: z.literal("http").describe("Any service that lists the mail sent to an address: GET <url>?to=<address>&since=<epoch ms> with `Authorization: Bearer <token>`, answering { messages: [...] } (docs/HTTP-INBOX.md)"),
      domain: z.string().describe("The domain the test accounts' addresses are at (<account>@<domain>)"),
      url: Ref.describe("The URL that lists messages, or a reference to it"),
      token: SecretRef.describe("The bearer token, by reference (vault:, env:, keychain:); never the value"),
    })
    .strict(),
]);

export const Account = z.object({
  email: z.string().optional().describe("Default: <account id>@<inbox domain>"),
  role: z.string().optional().describe("What this account is for, in words: shown to agents and in SETUP.md"),
  credentials: z.string().optional().describe("The vault item with this account's `password` for the app. Default: app-<account id>"),
  integrations: z.array(id).default([]),
});

export const Integration = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("github"), account: z.string().default("github-{account}").describe("Vault item with username, password and the TOTP field"), org: z.string().optional() }),
  z.object({ kind: z.literal("google"), signIn: z.literal("human-once").default("human-once") }),
  z.object({ kind: z.literal("linear") }),
  z.object({ kind: z.literal("slack"), workspace: z.string() }),
  z.object({ kind: z.literal("stripe-test").describe("Stripe's public test cards are given to agents; a live Checkout page stops the step") }),
  z.object({
    kind: z.literal("custom"),
    hosts: z.array(z.string()).min(1),
    signIn: SignIn,
    account: z.string().optional().describe("Vault item for this integration's sign-in"),
  }),
]);

export const Model = z.object({
  provider: z.enum(["anthropic", "openai-compatible"]),
  model: z.string(),
  baseUrl: Ref.optional(),
  apiKey: Ref.optional().describe("Default: the provider's own environment variable"),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
  maxOutputTokens: z.number().int().positive().default(16000),
  pricePerMTok: z
    .object({
      input: z.number(),
      output: z.number(),
      cacheRead: z.number().optional().describe("Default: the input price"),
      cacheWrite: z.number().optional().describe("Default: the input price"),
    })
    .optional()
    .describe("Dollars per million tokens, for the spend budget"),
});

export const Budgets = z.object({
  modelUsd: z.number().positive().optional(),
  modelTokens: z.number().int().positive().optional(),
  exploreMinutes: z.number().positive().default(15),
  exploreActions: z.number().int().positive().default(120),
  pageChars: z.number().int().min(2000).default(24000).describe("The most characters of a page's accessibility tree an explore agent gets from one read_page; a larger page comes in parts, and the agent is told what was cut"),
  stopAt: z.number().min(0).max(1).default(0.8).describe("Pause the run at this share of a budget"),
});

export const Findings = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("jsonl") }),
  z.object({ kind: z.literal("github-issues"), repo: z.string().regex(/^[^/]+\/[^/]+$/), label: z.string().default("soundcheck"), token: Ref.optional().describe("Default: GITHUB_TOKEN, else the gh CLI") }),
]);

export const Judge = z
  .union([
    z.literal(false).describe("No judge: prose expectations rest on the agent's word"),
    z.object({
      model: id.optional().describe("A key of `models`. Default: the step's own model, in a fresh conversation"),
      screenshots: z.number().int().min(0).max(10).default(3).describe("How many of the step's last screenshots the judge sees"),
    }),
  ])
  .describe("An independent judge for explore steps' prose expectations: a separate model call that sees only the evidence");

export const Wave = z.object({ id, areas: z.array(id).min(1), notBefore: z.iso.datetime({ offset: true }).optional() });



/**
 * Typed checks, verified by the runner rather than a model (src/checks.ts): in an explore step's
 * `expect` next to prose, and as the `api` step.
 */
export const Duration = z.string().regex(/^\d+(\.\d+)?[sm]$/, "seconds or minutes, like 30s or 2m");
const within = Duration.optional().describe("Poll until true, for at most this long (30s, 2m). Default: check once");

/** How a value in an API answer must look: equal to a plain value, matching a regex, or (not) there. */
export const JsonMatch = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.object({ matches: z.string().describe("A regular expression the value (as text) matches") }).strict(),
  z.object({ exists: z.boolean() }).strict(),
]);

export const ApiCall = z
  .object({
    url: z.string().describe("A path on the target, or a full URL on an allowed host"),
    method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]).default("GET"),
    token: Ref.optional().describe("The token, by reference (vault:<item>/<field>, env:<NAME>, keychain:<service>), sent as `Authorization: Bearer <token>`"),
    tokenHeader: z.string().optional().describe("Send the token, as it is, in this header instead"),
    headers: z.record(z.string(), z.string()).optional().describe("Values may be references, resolved when the call is made"),
    body: z.unknown().optional().describe("Sent as JSON"),
    status: z.union([z.number().int(), z.array(z.number().int())]).optional().describe("The status, or statuses, to accept. Default: any 2xx"),
    json: z.record(z.string(), JsonMatch).optional().describe('JSON paths in the answer, and what each must be: { "$.items[0].state": "ready", "$.items.length": 2, "$.id": { exists: true } }'),
  })
  .strict();
export type ApiCall = z.infer<typeof ApiCall>;

export const EmailCheck = z
  .object({
    to: z.string().optional().describe("An account id, or an address at the inbox domain. Default: the journey's account"),
    subject: z.string().optional().describe("A regular expression the subject matches (case ignored)"),
    body: z.string().optional().describe("A regular expression the text matches (case ignored)"),
  })
  .strict();

export const TypedCheck = z.union([
  z.object({ text: z.string().min(1).describe("Visible text on the page, in any frame (case ignored, part of a line is enough)"), within }).strict(),
  z.object({ role: z.string().min(1).describe("An ARIA role, like button, link, heading, dialog"), name: z.string().optional().describe("Its accessible name (part of it is enough)"), within }).strict(),
  z.object({ url: z.string().min(1).describe("A regular expression the page's URL matches"), within }).strict(),
  z.object({ email: EmailCheck, within }).strict(),
  z.object({ api: ApiCall, within }).strict(),
]);
export type TypedCheck = z.infer<typeof TypedCheck>;

const ScriptBody = z.object({
  run: z.string(),
  timeout: z.string().regex(/^\d+[sm]$/).default("10m"),
  env: z.record(z.string(), z.string()).optional().describe("Values may be references (vault:, env:, keychain:), resolved when the step runs, and ${step.<id>.<name>}"),
  interactive: z.boolean().default(false).describe("The script talks to a person at the terminal (a drill): it gets the terminal's input, and its output is shown as well as logged"),
});

/** Something that must be true, or be made true, before a step runs. If it fails, the step is blocked. */
export const Precondition = z.union([
  z.object({ script: ScriptBody }).strict().describe("Run a command first (to seed a record, reset an account); exit 0 or the step is blocked"),
  z.object({ api: ApiCall.extend({ within }) }).strict().describe("Make an HTTP call first, and check its answer; with within (GET or HEAD), wait for a state"),
]);

const outputName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "letters, digits and _");

/** A timeout: seconds, minutes or hours. */
const Timeout = z.string().regex(/^\d+[smh]$/, "seconds, minutes or hours, like 90s, 10m or 1h");
/** Keys every step kind takes. */
const description = z.string().max(300).optional().describe("One or two sentences: what this checks, in the product's words. Shown by `soundcheck list --json`, so a person or an agent can pick what to run for a change");

const common = {
  description,
  id: id.optional().describe("Names the step, so later steps in the journey can use its outputs as ${step.<id>.<name>}"),
  cases: z
    .array(z.string().min(1))
    .optional()
    .describe("Test case IDs covered by this step, spelled as the project's own test plan spells them, like [D-01]. `--case` runs the steps with them; results, events, `soundcheck list` and the step's findings carry them"),
  severity: Severity.optional().describe(
    "Severity of the finding the runner files when this step fails and filed none of its own (default major). Also the lowest severity of the findings an explore agent, a manual check or a spec's `finding` fixture files for the step",
  ),
  outputs: z
    .record(outputName, z.string())
    .optional()
    .describe("Values this step hands to later ones. explore: name → what it is (the agent gives it in finish; `url`, the page's URL at the end, is always there). script and spec: name → what it is (the command writes name=value lines to $SOUNDCHECK_OUTPUTS). api: name → a JSON path in the answer"),
  preconditions: z.array(Precondition).optional().describe("Run before the step, in order, to put things in a known state; one that fails blocks the step"),
};

export const SpecStep = z.object({ spec: z.string(), env: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(), ...common });
export const ExploreStep = z.object({
  explore: z.object({
    goal: z.string().min(1).describe("One sentence. `${env:NAME}` is filled from the environment (not for secrets), here and in startAt, try and expect"),
    startAt: z.string().optional().describe("A path on the target to open first"),
    try: z.array(z.string()).default([]),
    expect: z
      .array(z.union([z.string(), TypedCheck]))
      .default([])
      .describe("What must be true at the end. Prose is checked by the agent (and the judge); typed checks (text, role, url, email, api) by the runner itself"),
    budget: z.string().regex(/^\d+m$/).optional().describe("Minutes, like 20m. Default: budgets.exploreMinutes"),
    model: id.default("explorer").describe("A key of `models`"),
    navigator: z
      .union([id, z.literal(false)])
      .optional()
      .describe("Smaller model key in `models` for browser navigation/clicks/reads while `model` orchestrates, or `false` to disable"),
    judge: z
      .union([z.literal(false), z.object({ model: id })])
      .optional()
      .describe("This step's judge: `false` for none, or another model. Default: the master file's `judge`"),
  }),
  ...common,
});
export const ScriptStep = z.object({ script: ScriptBody, ...common });
export const ManualStep = z.object({ manual: z.object({ who: z.string().default("a person"), checklist: z.array(z.string()).min(1) }), ...common });
export const ApiStep = z.object({
  api: ApiCall.extend({ within }).describe("An HTTP call the runner makes and checks: for what isn't on a page, like a record another system created"),
  ...common,
});
/** Where a suite reads its results from, when the framework writes a report. */
const SuiteReport = z
  .union([
    z.object({ junit: z.string().describe("A JUnit XML file (vitest, jest-junit, pytest --junitxml, node --test-reporter=junit, go-junit-report)") }).strict(),
    z.object({ tap: z.string().describe("A TAP file (node --test-reporter=tap, tape, prove)") }).strict(),
    z.object({ jest: z.string().describe("Jest's JSON report (jest --json --outputFile=…)") }).strict(),
  ])
  .describe("A report the command writes, relative to the repository root. Without one (or when it is missing or doesn't read), the log's own summary is read, and failing that, the exit code is the result");

export const SuiteStep = z.object({
  suite: z
    .object({
      run: z.string().min(1).describe("The test command, run with sh in `cwd`. `{files}`, if it has it, is replaced by the test files to run (nothing when the whole suite runs)"),
      cwd: z.string().optional().describe("The suite's folder, relative to the repository root. Default: the root"),
      timeout: Timeout.default("15m"),
      patterns: z
        .array(z.string())
        .optional()
        .describe("Globs (from the repository root; `!` excludes) of this suite's test files. With --changed and no `related`, only the changed files that match them run (given to `run` as {files}, or after it)"),
      related: z
        .string()
        .optional()
        .describe("With --changed: the command that runs only the tests related to the changed files, with {files} where they go, like `npx vitest related --run --passWithNoTests {files}` or `npx jest --findRelatedTests --passWithNoTests {files}`"),
      report: SuiteReport.optional(),
      env: z.record(z.string(), z.string()).optional().describe("Values may be references (vault:, env:, keychain:), resolved when the step runs, and ${step.<id>.<name>}"),
    })
    .strict()
    .describe("A test suite: the project's own test command, its passed, failed and skipped counts, and each failure's message and trace"),
  ...common,
});
export const Step = z.union([SpecStep, ExploreStep, ScriptStep, ManualStep, ApiStep, SuiteStep]);

export const Journey = z.object({
  id,
  title: z.string().optional(),
  description,
  covers: z.array(z.string()).optional().describe("Globs (from the repository root; `!` excludes) of the source files this journey exercises, added to the area's. With the target's `version`, a journey none of whose files changed since it passed is not run again"),
  as: id.optional().describe("The account the journey runs as. Required unless every step is manual or a script"),
  target: id.optional(),
  onDemand: z.boolean().default(false).describe("Runs only when named with --journey: for journeys that can happen once, like a first sign-up"),
  steps: z.array(Step).min(1),
});

/** What an area holds, for grouping in results and events: the project's tests, end-to-end journeys, or security probes. */
export const AreaKind = z.enum(["tests", "e2e", "security"]);
export type AreaKind = z.infer<typeof AreaKind>;

export const Area = z
  .object({
    id,
    title: z.string(),
    description: z.string().optional(),
    kind: AreaKind.optional().describe("What the area holds: tests (the project's own test suites), e2e (journeys through the app) or security (isolation and access probes). Shown in results and events, for grouping. Default: from `phase` (automated → tests, security → security, e2e → e2e)"),
    covers: z.array(z.string()).optional().describe("Globs (from the repository root) of the source files every journey in this area exercises"),
    phase: z
      .enum(["automated", "e2e", "security"])
      .optional()
      .describe("The phase this area runs in: automated on the checkout (after the automated tasks), e2e on the target, security for isolation and access checks on the live target. Default: from `kind` (tests → automated, security → security), else e2e"),
    journeys: z.array(Journey).min(1),
  })
  .transform((a) => {
    const phase = a.phase ?? (a.kind === "tests" ? "automated" : a.kind === "security" ? "security" : "e2e");
    const kind: AreaKind = a.kind ?? (phase === "automated" ? "tests" : phase);
    return { ...a, phase, kind };
  });

/**
 * Phases: what a run does, in order. `automated` runs the project's own test commands on the
 * checkout; `e2e` runs the areas on the target; `security` runs the areas marked `phase: security`.
 * Cheap first: a failed phase stops the ones after it unless `onFail: continue`.
 */
export const PhaseId = z.enum(["automated", "e2e", "security"]);
export type PhaseId = z.infer<typeof PhaseId>;
export const PHASE_ORDER: PhaseId[] = ["automated", "e2e", "security"];

export const AutomatedTask = z
  .object({
    id,
    title: z.string().optional(),
    description,
    run: z.string().optional().describe("The command, run with sh in the repository root (or `cwd`). Exit 0 passes, 3 is blocked, anything else fails"),
    cwd: z.string().optional().describe("Where to run it, relative to the repository root"),
    timeout: Timeout.default("15m"),
    env: z.record(z.string(), z.string()).optional().describe("Values may be references (vault:, env:, keychain:), resolved when the task runs"),
    inputs: z
      .array(z.string())
      .optional()
      .describe("Globs (from the repository root; `!` excludes) of the files this task depends on. When none of them changed since it last passed, the task is not run again. Without inputs it always runs"),
    cache: z.boolean().default(true).describe("false: always run, even when the inputs are unchanged (for a task that makes files later tasks need, like a build)"),
    needs: z.array(id).optional().describe("Earlier tasks that must pass first; if one doesn't, this one is blocked"),
    report: z.object({ junit: z.string().describe("A JUnit XML file the command writes, relative to the repository root") }).strict().optional().describe("Read per-test results from a report the command writes"),
    serve: z
      .object({
        run: z.string().describe("Starts the app (npm start, docker compose up …); stopped when the task ends"),
        url: z.url().describe("Where it answers, like http://localhost:3000"),
        ready: z.string().default("/").describe("A path (or URL) polled until it answers 2xx or 3xx"),
        within: Duration.default("60s"),
        env: z.record(z.string(), z.string()).optional(),
      })
      .strict()
      .optional()
      .describe("For a smoke test: start the app from the checkout, then run `checks` (and `run`, with SOUNDCHECK_BASE_URL) against it"),
    checks: z
      .array(z.object({ api: ApiCall, within }).strict())
      .optional()
      .describe("API checks against the served app (needs `serve`)"),
  })
  .strict();
export type AutomatedTask = z.infer<typeof AutomatedTask>;

const failOn = z
  .enum(["blocker", "major", "minor", "note"])
  .default("major")
  .describe("Findings this severe or worse fail the check; lesser ones are filed and it passes");
/** `true` (its defaults) or the check's settings; either way an object once loaded. */
const on = <T extends z.ZodObject>(o: T) =>
  z
    .union([z.literal(true), o])
    .transform((v): z.output<T> => (v === true ? o.parse({}) : v) as z.output<T>)
    .optional();

/**
 * Security checks that need no model: scanners on the checkout, and plain HTTP checks against the
 * target. Each is `true` for its defaults, or an object. Each is a unit (`security:<check>`).
 */
export const SecurityChecks = z
  .object({
    dependencies: on(
      z
        .object({
          tool: z.enum(["osv-scanner", "npm-audit"]).optional().describe("Default: osv-scanner when it is installed, else npm audit when there is a package-lock.json"),
          path: z.string().default(".").describe("Where to scan, relative to `root`"),
          inputs: z.array(z.string()).optional().describe("Globs whose change scans again. Default: lockfiles and manifests"),
          ignore: z.array(z.string()).default([]).describe("Advisory ids (GHSA-…, CVE-…) accepted for now: not filed"),
          failOn,
        })
        .strict(),
    ).describe("Known vulnerabilities in the project's dependencies. Cached while the lockfiles are unchanged, for `changes.ttl` (new advisories come out daily)"),
    secrets: on(
      z
        .object({
          path: z.string().default(".").describe("Where to scan, relative to `root`"),
          ignore: z.array(z.string()).default([]).describe("Globs of files whose findings aren't filed (fixtures, test keys)"),
          failOn,
        })
        .strict(),
    ).describe("Secrets in the checkout's files, found by gitleaks (the project's .gitleaks.toml counts). Values are never read into Soundcheck: gitleaks redacts them"),
    headers: on(
      z
        .object({
          pages: z.array(z.string()).min(1).default(["/"]).describe("Paths on the target to check"),
          failOn,
        })
        .strict(),
    ).describe("The target's security headers and cookies: HTTPS, HSTS, clickjacking protection, CSP, nosniff, cookie flags"),
    exposed: on(
      z
        .object({
          paths: z.array(z.string()).default([]).describe("More paths that must not be served, on top of the built-in list (.git, .env, keys, dumps, status pages)"),
          failOn,
        })
        .strict(),
    ).describe("Files and pages the target must not serve"),
    audit: on(
      z
        .object({
          model: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).optional().describe("A key of `models`. Default: `auditor` if there is one, else `explorer`"),
          paths: z.array(z.string()).optional().describe("Globs (from `root`) of the files to read. Default: source files of the usual languages. Files that hold secrets (.env*, keys, certificates, credentials) are never read, whatever this says"),
          exclude: z.array(z.string()).default([]).describe("Globs to leave out as well: generated code, fixtures"),
          instructions: z.string().optional().describe("What matters most in this app: its tenancy model, its roles, the routes that handle money. Added to the auditor's instructions"),
          maxFiles: z.number().int().positive().default(300).describe("The most files one run audits; files already audited and unchanged don't count"),
          verify: z
            .union([z.literal(false), z.object({ model: z.string().regex(/^[a-z0-9][a-z0-9-]*$/) })])
            .optional()
            .describe("Each finding is checked against the code by an independent model call before it is filed. Default: the audit's model, in a fresh conversation; `false` files them unchecked"),
          failOn,
        })
        .strict(),
    ).describe("An AI audit of the source code. Needs a model key. Incremental: only files that changed are read again. Values shaped like secrets are replaced before anything is sent"),
  })
  .strict();
export type SecurityChecks = z.infer<typeof SecurityChecks>;

/**
 * What a run checks before it spends anything: the target answers, the keys it needs can be read,
 * a browser starts, and each account's saved session still works.
 */
export const Preflight = z
  .union([
    z.literal(false).describe("No preflight: every unit finds out for itself"),
    z
      .object({
        sessions: z
          .enum(["renew", "check", "off"])
          .default("renew")
          .describe("renew: an account whose saved session no longer works is signed in again (password-form and email-code sign-ins) before anything runs; check: its journeys are blocked instead; off: sessions aren't checked"),
        sessionPath: z.string().optional().describe("A path only a signed-in account can open (it sends anyone else to the sign-in page), to tell a working session. Default: the target's root"),
      })
      .strict(),
  ])
  .describe("Checks made before a run spends model tokens or browser time; a problem blocks only the journeys and checks that depend on it");
export type Preflight = z.infer<typeof Preflight>;

/**
 * Accessibility: axe-core on every page of the app that explore and spec steps visit, once per
 * page per run. Pages are told apart by their path, with ids taken out (/projects/:id).
 */
export const Accessibility = on(
  z
    .object({
      tags: z
        .array(z.string())
        .min(1)
        .default(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .describe("The axe-core rule tags to check: wcag2a, wcag2aa, wcag21aa, wcag22aa, best-practice, …"),
      disable: z.array(z.string()).default([]).describe("axe-core rule ids not to check, like color-contrast"),
      exclude: z.array(z.string()).default([]).describe("CSS selectors of parts of pages to leave out, like a third-party widget"),
      pages: z.number().int().positive().default(50).describe("The most pages one run checks"),
      failOn: z
        .enum(["blocker", "major", "minor", "note", "never"])
        .default("never")
        .describe("Issues this severe or worse fail the step that found them. Default: never (they are filed as findings, and the step stands on its own checks)"),
    })
    .strict(),
).describe("Accessibility checks (axe-core) on the app's pages that explore and spec steps visit; needs the axe-core package");
export type Accessibility = NonNullable<z.infer<typeof Accessibility>>;

/** Where in S3 (or anything that speaks its API: MinIO, R2, GCS's interop) something is kept. */
const S3Place = {
  bucket: z.string().min(1),
  region: z.string().optional().describe("Default: AWS_REGION, else us-east-1"),
  endpoint: Ref.optional().describe("For an S3-compatible server (MinIO, R2): its URL. Default: AWS, or AWS_ENDPOINT_URL_S3"),
  accessKeyId: Ref.optional().describe("Default: the AWS SDK's own credential chain (env, profile, role)"),
  secretAccessKey: Ref.optional(),
};
const namespace = z
  .string()
  .regex(/^[A-Za-z0-9._-]+$/)
  .optional()
  .describe("Keeps this project's entries apart from others' in a shared store. Default: the contract's name, in lower case with dashes");

export const LedgerStore = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("file"), path: z.string().optional().describe("Relative to this file. Default: .soundcheck/ledger.json") }).strict(),
    z
      .object({
        kind: z.literal("postgres"),
        url: Ref.describe("A postgres:// connection string: keep it in the vault or the environment"),
        table: z.string().regex(/^[a-z_][a-z0-9_]*$/).default("soundcheck_ledger").describe("Made if missing"),
        namespace,
      })
      .strict(),
    z.object({ kind: z.literal("redis"), url: Ref.describe("A redis:// or rediss:// URL"), prefix: z.string().default("soundcheck:ledger:"), namespace }).strict(),
    z.object({ kind: z.literal("s3"), ...S3Place, prefix: z.string().default("soundcheck/ledger/"), namespace }).strict(),
  ])
  .describe("Where the ledger is kept. Workers on more than one machine share it through postgres, redis or s3. SOUNDCHECK_LEDGER overrides it: a file path, or a postgres://, redis://, rediss:// or s3://bucket/prefix URL");
export type LedgerStore = z.infer<typeof LedgerStore>;

export const Outputs = z
  .discriminatedUnion("kind", [z.object({ kind: z.literal("s3"), ...S3Place, prefix: z.string().default("soundcheck/runs/") }).strict()])
  .describe("Where each run's folder (results.json, SUMMARY.md, evidence) is uploaded when the run ends. SOUNDCHECK_OUTPUTS=s3://bucket/prefix overrides it");
export type Outputs = z.infer<typeof Outputs>;

export const Master = z.object({
  version: z.literal(1),
  name: z.string(),
  targets: z.record(id, Target).refine((t) => Object.keys(t).length > 0, "at least one target"),
  defaultTarget: id.optional(),
  vault: Vault.optional(),
  inbox: Inbox.optional(),
  app: z.object({
    signIn: SignIn,
    surfaces: z.object({ api: z.string().optional(), mcp: z.string().optional(), cli: z.string().optional() }).default({}),
    notes: z.string().optional().describe("What the app is, in a few sentences, for agents"),
  }),
  accounts: z.record(id, Account).default({}),
  integrations: z.record(id, Integration).default({}),
  models: z.record(id, Model).default({}),
  navigator: id.optional().describe("Default model key in `models` for routine browser navigation during explore steps"),
  budgets: Budgets.prefault({}),
  findings: Findings.default({ kind: "jsonl" }),
  rules: z.object({ retries: z.number().int().min(0).default(0), screenshotEveryAction: z.boolean().default(true) }).prefault({}),
  judge: Judge.default({ screenshots: 3 }).describe("On by default for every explore step with prose expectations; `false` turns it off"),
  waves: z.array(Wave).default([]),
  areas: z.union([z.string(), z.array(z.string())]).default("areas/*.yaml"),
  root: z.string().default(".").describe("The repository's root, relative to this file: where automated tasks run and their `inputs` start"),
  phases: z.array(PhaseId).min(1).optional().describe("The phases a run does, in this order. Default: the configured ones, in the order automated, e2e, security"),
  onFail: z.enum(["stop", "continue"]).default("stop").describe("stop: a phase with a failed or blocked step or task stops the phases after it"),
  changes: z
    .object({
      always: z.array(z.string()).default([]).describe("Globs whose change runs every automated task and every covered journey again (lockfiles, shared config)"),
      ttl: z
        .string()
        .regex(/^\d+[mhd]$/, "minutes, hours or days, like 90m, 24h or 7d")
        .default("24h")
        .describe("How long a journey's pass on the live target stands: after this it runs again even if nothing it covers changed"),
    })
    .prefault({}),
  automated: z.object({ tasks: z.array(AutomatedTask).min(1) }).optional().describe("The project's own tests, run on the checkout: unit and integration suites, type checks, linters, smoke tests"),
  security: SecurityChecks.optional().describe("Security checks that need no model; journeys in `phase: security` areas run after them"),
  ledger: LedgerStore.default({ kind: "file" }),
  outputs: Outputs.optional(),
  preflight: Preflight.prefault({}),
  accessibility: Accessibility,
});

export const StepKindSchema = z.enum(["spec", "explore", "script", "manual", "api", "suite"]);
export type StepKind = z.infer<typeof StepKindSchema>;

export const RunSpec = z
  .object({
    version: z.literal(1).optional(),
    name: z.string().optional(),
    phases: z.array(PhaseId).optional(),
    tasks: z.array(id).optional(),
    checks: z.array(id).optional(),
    units: z.array(z.string().min(1)).optional().describe("Exactly these units, as `soundcheck list --json` names them"),
    description: z.string().max(300).optional().describe("Why this run, in results.json and SUMMARY.md"),
    target: id.optional(),
    wave: id.optional(),
    areas: z.array(id).optional(),
    journeys: z.array(id).optional(),
    cases: z.array(z.string().min(1)).optional(),
    only: z.array(StepKindSchema).optional(),
    fresh: z.boolean().optional(),
    keepGoing: z.boolean().optional(),
    force: z.boolean().optional(),
    preflight: z.boolean().optional().describe("false skips the preflight, like --no-preflight"),
  })
  .strict();

export type Master = z.infer<typeof Master>;
export type Area = z.infer<typeof Area>;
export type Journey = z.infer<typeof Journey>;
export type Step = z.infer<typeof Step>;
export type Model = z.infer<typeof Model>;
export type Integration = z.infer<typeof Integration>;
export type SignIn = z.infer<typeof SignIn>;
export type Precondition = z.infer<typeof Precondition>;
export type RunSpec = z.infer<typeof RunSpec>;
