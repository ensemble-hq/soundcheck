/**
 * What a test suite's output says: counts (passed, failed, skipped), and each failure's name,
 * message and trace. From a report the framework writes (JUnit XML, TAP, jest's --json), or else
 * from the log's own words (the summary line most frameworks end with), or else nothing: the exit
 * code is the result. `parseProgress` reads a running suite's log so far, for "test n of total".
 *
 * Everything read here came out of the code being tested, so it is untrusted text: nothing is
 * evaluated, there is no XML parser, every list and string is capped, and no pattern can be made
 * to take long. A count is never guessed: where the output doesn't say, it is null.
 */

export const TEST_LIMITS = {
  /** The most failures kept (every failure is still counted). */
  maxFailures: 50,
  failureMessageChars: 2_000,
  failureTraceChars: 8_000,
} as const;

export interface TestFailure {
  name: string;
  message: string;
  trace: string;
}

export interface ParsedResults {
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  failures: TestFailure[];
}

export type TestRunner = "vitest" | "jest" | "mocha" | "node" | "pytest" | "go" | "cargo" | "make" | "unknown";

/** Which framework a command runs, from its own words (`vitest run`, `pytest -q`). */
export function runnerOf(text: string): TestRunner {
  if (/\bvitest\b/.test(text)) return "vitest";
  if (/\bjest\b/.test(text)) return "jest";
  if (/\bmocha\b/.test(text)) return "mocha";
  if (/\bnode\b.*--test\b|\btsx\b.*--test\b/.test(text)) return "node";
  if (/\bpytest\b/.test(text)) return "pytest";
  if (/\bgo test\b/.test(text)) return "go";
  if (/\bcargo test\b/.test(text)) return "cargo";
  if (/\bmake\b/.test(text)) return "make";
  return "unknown";
}

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
export const stripAnsi = (s: string): string => s.replace(ANSI, "");

const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const failure = (name: string, message: string, trace = ""): TestFailure => ({
  name: cap(name.trim(), 500),
  message: cap(message.trim(), TEST_LIMITS.failureMessageChars),
  trace: cap(trace.trim(), TEST_LIMITS.failureTraceChars),
});

function parseJson<T>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function decodeXml(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) => {
    const k = e.toLowerCase();
    if (k === "lt") return "<";
    if (k === "gt") return ">";
    if (k === "amp") return "&";
    if (k === "quot") return '"';
    if (k === "apos") return "'";
    const code = k.startsWith("#x") ? Number.parseInt(k.slice(2), 16) : Number.parseInt(k.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
  });
}
const attr = (tag: string, name: string) => {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m ? decodeXml(m[1]!) : "";
};

/**
 * JUnit XML (vitest, jest-junit, pytest, node:test, go-junit-report, Playwright): one scan over
 * `<testcase>`s. A tag's end is found outside quoted attributes, since a `>` may be left unescaped
 * in one (node:test does, in a test's name). Null when it isn't JUnit.
 */
export function parseJunit(xml: string): ParsedResults | null {
  if (!/<testsuites?[\s>]/.test(xml)) return null;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failures: TestFailure[] = [];
  const re = /<testcase\b((?:[^>"']|"[^"]*"|'[^']*')*?)(\/>|>([\s\S]*?)<\/testcase>)/g;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const open = m[1]!;
    const body = m[3] ?? "";
    const bad = /<(failure|error)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/\1>)/.exec(body);
    if (bad) {
      failed++;
      if (failures.length < TEST_LIMITS.maxFailures) {
        const cls = attr(` ${open}`, "classname");
        const name = attr(` ${open}`, "name");
        failures.push(failure(cls && !name.startsWith(cls) ? `${cls} > ${name}` : name, attr(` ${bad[2]}`, "message") || decodeXml(bad[3] ?? "").split("\n")[0] || "", decodeXml(bad[3] ?? "")));
      }
    } else if (/<skipped\b/.test(body)) skipped++;
    else passed++;
  }
  return { passed, failed, skipped, failures };
}

/** Jest's `--json` report. Null when it isn't one. */
export function parseJestJson(text: string): ParsedResults | null {
  const r = parseJson<{ numPassedTests?: unknown; numFailedTests?: unknown; numPendingTests?: unknown; numTodoTests?: unknown; testResults?: unknown }>(text);
  if (!r || typeof r.numFailedTests !== "number" || typeof r.numPassedTests !== "number") return null;
  const failures: TestFailure[] = [];
  for (const file of Array.isArray(r.testResults) ? (r.testResults as Array<{ assertionResults?: unknown }>) : []) {
    for (const t of Array.isArray(file?.assertionResults) ? (file.assertionResults as Array<Record<string, unknown>>) : []) {
      if (t?.status !== "failed" || failures.length >= TEST_LIMITS.maxFailures) continue;
      const trace = Array.isArray(t.failureMessages) ? (t.failureMessages as unknown[]).filter((x) => typeof x === "string").join("\n") : "";
      failures.push(failure(String(t.fullName ?? t.title ?? "a test"), trace.split("\n")[0] ?? "", trace));
    }
  }
  return { passed: r.numPassedTests, failed: r.numFailedTests, skipped: (Number(r.numPendingTests) || 0) + (Number(r.numTodoTests) || 0), failures };
}

/**
 * TAP (versions 12 to 14, as node:test, tape, prove and others write it). Counts the leaf test
 * points: a point right after deeper (indented) points closes their parent, and isn't a test of
 * its own. `# SKIP` and `# TODO` count as skipped. A failure's message is its YAML block's
 * `message` or `error`, its trace the `stack` (or the whole block). Null when it isn't TAP.
 */
export function parseTap(text: string): ParsedResults | null {
  const lines = stripAnsi(text).split("\n");
  const points: Array<{ indent: number; ok: boolean; name: string; directive: string; at: number }> = [];
  let bail: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.length > 4_000 ? lines[i]!.slice(0, 4_000) : lines[i]!;
    const m = /^(\s*)(not ok|ok)\b(?:\s+\d+)?(?:\s*-)?\s*(.*)$/.exec(raw);
    if (m) {
      const rest = m[3] ?? "";
      const hash = rest.search(/\s#\s|^#\s/);
      points.push({ indent: m[1]!.length, ok: m[2] === "ok", name: (hash >= 0 ? rest.slice(0, hash) : rest).trim(), directive: hash >= 0 ? rest.slice(hash).replace(/^\s*#\s*/, "") : "", at: i });
    } else if (/^\s*Bail out!/.test(raw)) bail = raw.replace(/^\s*Bail out!\s*/, "");
  }
  const plan = lines.some((l) => /^\s*\d+\.\.\d+\b/.test(l));
  if (!points.length && !plan && bail == null) return null;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const failures: TestFailure[] = [];
  points.forEach((p, i) => {
    if (i > 0 && points[i - 1]!.indent > p.indent) return; // a parent, closing its subtests
    if (/^(skip|todo)\b/i.test(p.directive)) skipped++;
    else if (p.ok) passed++;
    else {
      failed++;
      if (failures.length < TEST_LIMITS.maxFailures) {
        const yaml = yamlBlock(lines, p.at, p.indent);
        const message = yamlField(yaml, "message") ?? yamlField(yaml, "error") ?? "";
        failures.push(failure(p.name || "a test", message.split("\n").find((l) => l.trim()) ?? "", yamlField(yaml, "stack") ?? yaml.join("\n")));
      }
    }
  });
  if (bail != null) {
    failed++;
    if (failures.length < TEST_LIMITS.maxFailures) failures.push(failure("Bail out!", bail));
  }
  return { passed, failed, skipped, failures };
}

/** The YAML diagnostic block (`---` … `...`) after the test point on line `at`, its lines unindented. */
function yamlBlock(lines: readonly string[], at: number, indent: number): string[] {
  const start = lines[at + 1];
  if (start === undefined || !/^\s*---\s*$/.test(start) || start.search(/\S/) <= indent) return [];
  const pad = start.search(/\S/);
  const out: string[] = [];
  for (let i = at + 2; i < lines.length && out.length < 300; i++) {
    const l = lines[i]!;
    if (/^\s*\.\.\.\s*$/.test(l) && l.search(/\S/) === pad) break;
    out.push(l.slice(Math.min(pad, l.search(/\S|$/))));
  }
  return out;
}

/** A top-level field of a YAML block: a plain or quoted scalar, or a `|` block. */
function yamlField(block: readonly string[], key: string): string | null {
  const i = block.findIndex((l) => l.startsWith(`${key}:`));
  if (i < 0) return null;
  const v = block[i]!.slice(key.length + 1).trim();
  if (/^[|>][-+]?$/.test(v)) {
    const out: string[] = [];
    for (let j = i + 1; j < block.length && (/^\s/.test(block[j]!) || block[j] === ""); j++) out.push(block[j]!.replace(/^ {2}/, ""));
    return out.join("\n").trim();
  }
  return v.replace(/^'(.*)'$/, (_m, s: string) => s.replace(/''/g, "'")).replace(/^"(.*)"$/, "$1");
}

const count = (line: string, re: RegExp) => {
  const m = re.exec(line);
  return m ? Number(m[1]) : 0;
};

/** Blocks from each line `start` matches, up to the next: a failure's name and what came after it. */
function blocks(lines: readonly string[], start: RegExp, stop?: RegExp): TestFailure[] {
  const out: TestFailure[] = [];
  let name: string | null = null;
  let body: string[] = [];
  const flush = () => {
    if (name != null && out.length < TEST_LIMITS.maxFailures && !out.some((f) => f.name === name!.trim())) {
      const text = body.join("\n").trim();
      out.push(failure(name, text.split("\n").find((l) => l.trim()) ?? "", text));
    }
    name = null;
    body = [];
  };
  for (const raw of lines) {
    const line = raw.length > 4_000 ? raw.slice(0, 4_000) : raw;
    const m = start.exec(line);
    if (m) {
      flush();
      name = m[1] ?? line;
    } else if (name != null) {
      if (stop?.test(line)) flush();
      else if (body.length < 200) body.push(line);
    }
  }
  flush();
  return out;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What a log's own words say, for the frameworks that end with a summary. Null when they say nothing. */
export function parseLog(rawLog: string, runner: TestRunner = "unknown"): ParsedResults | null {
  const lines = stripAnsi(rawLog).split("\n");
  const tail = [...lines].reverse();
  const find = (re: RegExp) => tail.find((l) => re.test(l));

  const jest = find(/^\s*Tests:\s+.*\d+ total/);
  if (jest && (runner === "jest" || runner === "unknown" || runner === "make")) {
    return { passed: count(jest, /(\d+) passed/), failed: count(jest, /(\d+) failed/), skipped: count(jest, /(\d+) skipped/) + count(jest, /(\d+) todo/), failures: blocks(lines, /^\s*●\s+(.+)$/, /^\s*(Test Suites:|Tests:)/) };
  }
  const vitest = find(/^\s*Tests\s+.*\(\d+\)\s*$/);
  if (vitest) {
    return { passed: count(vitest, /(\d+) passed/), failed: count(vitest, /(\d+) failed/), skipped: count(vitest, /(\d+) skipped/) + count(vitest, /(\d+) todo/), failures: blocks(lines, /^\s*FAIL\s+(.+)$/, /^\s*(Test Files|Tests|Snapshots|⎯{3,})/) };
  }
  const pytest = find(/^=+ .*\b(passed|failed|error|errors|skipped|no tests ran)\b.* in [\d.]+s.* =+$/);
  if (pytest) {
    const summary = lines.filter((l) => /^(FAILED|ERROR) /.test(l));
    return {
      passed: count(pytest, /(\d+) passed/),
      failed: count(pytest, /(\d+) failed/) + count(pytest, /(\d+) errors?/),
      skipped: count(pytest, /(\d+) skipped/),
      failures: summary.slice(0, TEST_LIMITS.maxFailures).map((l) => {
        const [name, ...rest] = l.replace(/^(FAILED|ERROR) /, "").split(" - ");
        const block = blocks(lines, new RegExp(`^_+ ${escapeRegex((name ?? "").split("::").pop() ?? "")} _+$`), /^(_+ .* _+|=+ .* =+)$/)[0];
        return failure(name ?? l, rest.join(" - "), block?.trace ?? "");
      }),
    };
  }
  const cargo = lines.filter((l) => /^test result: /.test(l));
  if (cargo.length) {
    const sum = (re: RegExp) => cargo.reduce((n, l) => n + count(l, re), 0);
    return { passed: sum(/(\d+) passed/), failed: sum(/(\d+) failed/), skipped: sum(/(\d+) ignored/), failures: blocks(lines, /^---- (.+?) stdout ----$/, /^(failures:|test result:)/) };
  }
  if (runner === "go" || lines.some((l) => /^--- FAIL: /.test(l) || /^ok\s+\S+\s+[\d.]+s/.test(l))) {
    const goFails = blocks(lines, /^\s*--- FAIL: (\S+)/, /^(FAIL|ok)\s/);
    if (goFails.length || lines.some((l) => /^(ok|FAIL)\s+\S+/.test(l))) {
      // Without -v, `go test` doesn't name what passed.
      return { passed: null, failed: goFails.length, skipped: null, failures: goFails };
    }
  }
  const mocha = find(/^\s*\d+ passing\b/);
  if (mocha) {
    const failing = find(/^\s*\d+ failing\b/);
    return { passed: count(mocha, /(\d+) passing/), failed: failing ? count(failing, /(\d+) failing/) : 0, skipped: count(find(/^\s*\d+ pending\b/) ?? "", /(\d+) pending/), failures: blocks(lines, /^\s*\d+\) (.+)$/, /^\s*$/) };
  }
  const nodePass = find(/^(#|ℹ) pass \d+/);
  if (nodePass) {
    return {
      passed: count(nodePass, /pass (\d+)/),
      failed: count(find(/^(#|ℹ) fail \d+/) ?? "", /fail (\d+)/),
      skipped: count(find(/^(#|ℹ) skipped \d+/) ?? "", /skipped (\d+)/),
      failures: blocks(lines, /^\s*not ok \d+ - (.+)$/, /^\s*(ok \d+|not ok \d+|\.\.\.)/),
    };
  }
  return null;
}

export interface Progress {
  passed: number | null;
  failed: number | null;
  skipped: number | null;
  total: number | null;
}

/**
 * How far a running suite is, from its log so far. Counts only where the runner says each test as
 * it goes (TAP: `ok n` / `not ok n` at the top level; pytest's progress dots), and the total only
 * where it says it before the end (TAP's plan `1..N`, pytest's "collected N items"). Anything
 * else: nulls. Never a guess.
 */
export function parseProgress(rawLog: string): Progress {
  const lines = stripAnsi(rawLog).split("\n");
  const none = { passed: null, failed: null, skipped: null, total: null };
  const collected = lines.map((l) => /^collected (\d+) items?\b/.exec(l)).find(Boolean);
  const dots = lines.map((l) => (/^\S+\.py\s+([.FEsxX]+)(\s+\[\s*\d+%\])?\s*$/.exec(l) ?? /^([.FEsxX]+)\s+\[\s*\d+%\]\s*$/.exec(l))?.[1]).filter((d): d is string => !!d);
  if (collected || dots.length) {
    const all = dots.join("");
    const n = (re: RegExp) => (all.match(re) ?? []).length;
    return { passed: n(/\./g), failed: n(/[FE]/g), skipped: n(/[sxX]/g), total: collected ? Number(collected[1]) : null };
  }
  const plan = lines.map((l) => /^1\.\.(\d+)\s*$/.exec(l)).find(Boolean);
  const oks = lines.filter((l) => /^ok \d+\b/.test(l));
  const nots = lines.filter((l) => /^not ok \d+\b/.test(l));
  if (plan || oks.length || nots.length) {
    const skip = (l: string) => /#\s*(SKIP|TODO)\b/i.test(l);
    return { passed: oks.filter((l) => !skip(l)).length, failed: nots.filter((l) => !skip(l)).length, skipped: [...oks, ...nots].filter(skip).length, total: plan ? Number(plan[1]) : null };
  }
  return none;
}

/** A finished suite's own count of its tests. Null when its output didn't say. */
export function totalOf(p: Pick<ParsedResults, "passed" | "failed" | "skipped">): number | null {
  return p.passed == null && p.failed == null && p.skipped == null ? null : (p.passed ?? 0) + (p.failed ?? 0) + (p.skipped ?? 0);
}

export type ReportKind = "junit" | "tap" | "jest-json";

/** The report, when it reads as its kind; else the log's own words; else nothing (nulls). */
export function parseResults(input: { log: string; report?: string | null; reportKind?: ReportKind | null; runner?: TestRunner }): ParsedResults {
  const r = input.report;
  const fromReport = !r ? null : input.reportKind === "junit" ? parseJunit(r) : input.reportKind === "jest-json" ? parseJestJson(r) : input.reportKind === "tap" ? parseTap(r) : null;
  return fromReport ?? parseLog(input.log, input.runner) ?? { passed: null, failed: null, skipped: null, failures: [] };
}

/** A report's kind from its contents: JUnit XML, jest's JSON, or TAP. Null when it is none of them. */
export function reportKindOf(text: string): ReportKind | null {
  const head = text.slice(0, 4_000).trimStart();
  if (head.startsWith("<")) return /<testsuites?[\s>]/.test(text) ? "junit" : null;
  if (head.startsWith("{")) return "jest-json";
  if (/^(TAP version \d+|\s*(not )?ok\b|\s*\d+\.\.\d+)/m.test(head)) return "tap";
  return null;
}
