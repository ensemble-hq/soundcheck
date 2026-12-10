/**
 * Reads a JUnit XML report: the format most test runners can write (vitest, jest-junit, pytest,
 * go-junit-report, Playwright, …). Only what an automated task's result needs: counts, and the
 * tests that failed with the first line of why. A small reader rather than an XML library: the
 * format is flat, and a report it can't read only costs the per-test detail.
 */

export interface FailedTest {
  name: string;
  /** The suite or class, when the report gives one. */
  suite?: string;
  file?: string;
  message: string;
}

export interface JunitReport {
  tests: number;
  failed: number;
  skipped: number;
  failures: FailedTest[];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) =>
      e[0] === "#" ? String.fromCodePoint(e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (ENTITIES[e] ?? m),
    );

function attrs(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out[m[1]] = decode(m[3] ?? m[4] ?? "");
  return out;
}

export function readJunit(xml: string): JunitReport {
  const r: JunitReport = { tests: 0, failed: 0, skipped: 0, failures: [] };
  // A tag ends at a `>` outside quotes: node:test leaves `>` unescaped in attribute values.
  for (const m of xml.matchAll(/<testcase\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    r.tests++;
    const a = attrs(m[1]);
    const body = m[2] ?? "";
    const bad = body.match(/<(failure|error)\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/\1>)/);
    if (bad) {
      r.failed++;
      const fa = attrs(bad[2]);
      const text = decode(fa.message || bad[3] || fa.type || "failed").trim();
      r.failures.push({
        name: a.name ?? "(unnamed)",
        ...(a.classname ? { suite: a.classname } : {}),
        ...(a.file ? { file: a.file } : {}),
        message: (text.split("\n").find((l) => l.trim()) ?? "failed").trim().slice(0, 300),
      });
    } else if (/<skipped\b/.test(body)) r.skipped++;
  }
  return r;
}
