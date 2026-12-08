/**
 * What an explore agent sees of a page: Playwright's accessibility snapshot in its AI mode, which
 * covers every frame (iframes included, same-origin or not) and open shadow roots, and numbers
 * each element with a ref (`e12`, or `f1e3` inside a frame) that actions take as `aria-ref=<ref>`.
 *
 * A snapshot can be large, so it is cut to a size budget in parts, and the agent is told what was
 * cut (how many lines and elements, and the headings in them) and how to read the rest. Values in
 * password fields and secrets the runner has typed are replaced with [secret] before anything here
 * reaches a model: the snapshot shows what is in each text box.
 */
import type { Page } from "@playwright/test";

/** The longest a single line of the snapshot may be; longer text is cut with a note. */
const LINE_MAX = 1000;

/** The whole page's AI snapshot. Refs stay valid until the next one. */
export async function snapshot(page: Page): Promise<string> {
  return page.ariaSnapshot({ mode: "ai", timeout: 15_000 });
}

/** The lines of `snap` for the element with `ref` and everything under it, or null. */
export function subtree(snap: string, ref: string): string | null {
  const lines = snap.split("\n");
  const at = lines.findIndex((l) => l.includes(`[ref=${ref}]`));
  if (at < 0) return null;
  const indent = (l: string) => l.length - l.trimStart().length;
  const base = indent(lines[at]);
  const out = [lines[at]];
  for (let i = at + 1; i < lines.length && indent(lines[i]) > base; i++) out.push(lines[i]);
  return out.map((l) => l.slice(base)).join("\n");
}

const cutLine = (l: string) => (l.length > LINE_MAX ? `${l.slice(0, LINE_MAX)}… [${l.length - LINE_MAX} more characters cut]` : l);

/**
 * Cuts a snapshot to `maxChars` per part, at line ends. Returns part `part` (1-based) and a note
 * saying what isn't shown; the note is empty when everything fits.
 */
export function fit(snap: string, maxChars: number, part = 1): { text: string; note: string; parts: number } {
  const raw = snap.split("\n");
  const lines = raw.map(cutLine);
  const parts: Array<{ from: number; to: number }> = [];
  let from = 0;
  let size = 0;
  for (let i = 0; i < lines.length; i++) {
    const n = lines[i].length + 1;
    if (size + n > maxChars && i > from) {
      parts.push({ from, to: i });
      from = i;
      size = 0;
    }
    size += n;
  }
  parts.push({ from, to: lines.length });
  const cut = raw.some((l) => l.length > LINE_MAX);
  if (parts.length === 1) return { text: lines.join("\n"), note: cut ? "[Some long lines were cut where marked.]" : "", parts: 1 };
  if (part < 1 || part > parts.length) return { text: "", note: `[There are ${parts.length} parts; ask for part 1 to ${parts.length}.]`, parts: parts.length };
  const p = parts[part - 1];
  const hidden = [...lines.slice(0, p.from), ...lines.slice(p.to)];
  const elements = hidden.filter((l) => /\[ref=/.test(l)).length;
  const headings = hidden.flatMap((l) => l.match(/^\s*- heading "([^"]+)"/)?.[1] ?? []).slice(0, 12);
  const note = [
    `[Part ${part} of ${parts.length}: lines ${p.from + 1}–${p.to} of ${lines.length}.`,
    `Not shown: ${hidden.length} lines with ${elements} elements${headings.length ? `, under headings ${headings.map((h) => `"${h}"`).join(", ")}` : ""}.`,
    `Read another part with read_page({ part: n }), or one region and everything in it with read_page({ within: "<ref>" }).]`,
  ].join(" ");
  return { text: lines.slice(p.from, p.to).join("\n"), note, parts: parts.length };
}

/**
 * Runs in each frame: the values of password fields, through open shadow roots. A string, not a
 * function, so no bundler helper can find its way into the page.
 */
const PASSWORDS = `(() => {
  const found = [];
  const walk = (root) => {
    for (const i of root.querySelectorAll("input")) if (i.type === "password" && i.value) found.push(i.value);
    for (const e of root.querySelectorAll("*")) if (e.shadowRoot) walk(e.shadowRoot);
  };
  walk(document);
  return found;
})()`;

/**
 * Values in password fields, in every frame and open shadow root. Fails closed: when a frame that
 * is still there can't be read, this throws, and the snapshot isn't shown.
 */
export async function passwordValues(page: Page): Promise<string[]> {
  const out = new Set<string>();
  for (const frame of page.frames()) {
    let vals: string[];
    try {
      vals = (await frame.evaluate(PASSWORDS)) as string[];
    } catch {
      if (frame.isDetached()) continue;
      throw new Error("could not check the page's password fields; read_page again");
    }
    for (const v of vals) out.add(v);
  }
  return [...out];
}

/**
 * Replaces each of `values` in `text` with [secret], longest first so no part of one is left.
 * A value shorter than 4 characters is replaced only where it stands alone (not inside a word),
 * so a short one doesn't take every matching letter out of the page.
 */
export function scrub(text: string, values: Iterable<string>): string {
  let out = text;
  for (const v of [...new Set(values)].filter((v) => v.length > 0).sort((a, b) => b.length - a.length)) {
    if (v.length >= 4) out = out.split(v).join("[secret]");
    else out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}])${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "gu"), "[secret]");
  }
  return out;
}
