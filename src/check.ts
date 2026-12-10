/**
 * `soundcheck check`: is the contract complete, and is everything it names in place?
 * Validation and cross-references come from load(). This adds the list of things a person has to
 * create before a run (vault items, the inbox, model keys, human sign-ins), written as SETUP.md,
 * and with `--secrets`, whether each of those can actually be read (values are never shown).
 */
import type { Project } from "./load.js";
import { credentialsItem, emailOf } from "./load.js";
import { Vault, resolveRef } from "./secrets.js";

export interface Need {
  what: string;
  /** How to check it: a vault field, or a reference. */
  probe?: { item: string; field: string } | { ref: string } | { totp: string };
  human?: boolean;
}

export function needs(p: Project): Need[] {
  const m = p.master;
  const out: Need[] = [];
  if (m.inbox) {
    out.push({
      what:
        m.inbox.kind === "http"
          ? `An inbox for *@${m.inbox.domain}: a service that lists each address's mail at its URL (docs/HTTP-INBOX.md)`
          : `An inbox for *@${m.inbox.domain}: deploy inbox-worker/ and route the domain's mail to it (catch-all)`,
    });
    out.push({ what: `Inbox URL (${m.inbox.url})`, probe: { ref: m.inbox.url } });
    out.push({ what: `Inbox token (${m.inbox.token})`, probe: { ref: m.inbox.token } });
  }
  if (m.vault?.kind === "1password") out.push({ what: `1Password vault "${m.vault.vault}" and a read-only service account for it`, probe: m.vault.token ? { ref: m.vault.token } : undefined });
  if (m.vault?.kind === "bitwarden")
    out.push({ what: `Bitwarden Secrets Manager project "${m.vault.project}" and machine account token`, probe: m.vault.token ? { ref: m.vault.token } : { ref: "env:BWS_ACCESS_TOKEN" } });
  const usesPassword = m.app.signIn.kind === "password-form";
  for (const [id, a] of Object.entries(m.accounts)) {
    let email = "";
    try {
      email = emailOf(p, id);
    } catch {}
    out.push({ what: `App account "${id}"${email ? ` (${email})` : ""}${a.role ? `: ${a.role}` : ""}` });
    if (usesPassword) out.push({ what: `  vault item ${credentialsItem(p, id)}, field password`, probe: { item: credentialsItem(p, id), field: "password" } });
    if (m.app.signIn.kind === "human-once") out.push({ what: `  a person signs ${id} in to the app once: soundcheck setup --human ${id}`, human: true });
    for (const name of a.integrations) {
      const integ = m.integrations[name];
      switch (integ?.kind) {
        case "github": {
          const item = integ.account.replace("{account}", id);
          out.push({ what: `  GitHub account for ${id}${integ.org ? `, member of ${integ.org}` : ""}, two-factor by authenticator app` });
          out.push({ what: `  vault item ${item}, field username`, probe: { item, field: "username" } });
          out.push({ what: `  vault item ${item}, field password`, probe: { item, field: "password" } });
          out.push({ what: `  vault item ${item}, its one-time password (1Password) or totp-seed`, probe: { totp: item } });
          break;
        }
        case "google":
          out.push({ what: `  Google account for ${id}; a person signs it in once: soundcheck setup --human ${id}`, human: true });
          break;
        case "linear":
          out.push({ what: `  Linear account for ${id} on its email (signs in with an emailed code)` });
          break;
        case "slack":
          out.push({ what: `  ${id} in Slack workspace ${integ.workspace} on its email (signs in with an emailed code)` });
          break;
        case "stripe-test":
          out.push({ what: `  The app's Stripe account in test mode for this target` });
          break;
        case "custom":
          out.push({ what: `  ${name} account for ${id} (${integ.hosts.join(", ")})`, human: integ.signIn.kind === "human-once" });
          if (integ.account) out.push({ what: `  vault item ${integ.account}, field password`, probe: { item: integ.account, field: "password" } });
          break;
      }
    }
  }
  for (const [key, model] of Object.entries(m.models)) {
    const ref = model.apiKey ?? (model.provider === "anthropic" ? "env:ANTHROPIC_API_KEY" : "env:OPENAI_API_KEY");
    out.push({ what: `Model "${key}" (${model.provider} ${model.model}): API key ${ref}`, probe: { ref } });
  }
  const apiTokens = new Set<string>();
  for (const a of p.areas)
    for (const j of a.journeys)
      for (const st of j.steps) {
        if ("api" in st && st.api.token) apiTokens.add(st.api.token);
        if ("explore" in st) for (const x of st.explore.expect) if (typeof x !== "string" && "api" in x && x.api.token) apiTokens.add(x.api.token);
      }
  for (const ref of apiTokens) out.push({ what: `API token for checks: ${ref}`, probe: { ref } });
  const isRef = (v: string) => /^(vault|env|keychain):/.test(v);
  for (const a of p.areas)
    for (const j of a.journeys)
      for (const st of j.steps)
        if ("suite" in st) for (const v of Object.values(st.suite.env ?? {})) if (isRef(v)) out.push({ what: `Suite in ${a.id}/${j.id}: ${v}`, probe: { ref: v } });
  for (const t of m.automated?.tasks ?? []) {
    const refs = new Set<string>();
    for (const v of [...Object.values(t.env ?? {}), ...Object.values(t.serve?.env ?? {})]) if (isRef(v)) refs.add(v);
    for (const c of t.checks ?? []) {
      if (c.api.token) refs.add(c.api.token);
      for (const v of Object.values(c.api.headers ?? {})) if (isRef(v)) refs.add(v);
    }
    for (const ref of refs) out.push({ what: `Automated task "${t.id}": ${ref}`, probe: { ref } });
  }
  if (m.security?.dependencies) out.push({ what: `For the dependency check: ${m.security.dependencies.tool === "npm-audit" ? "npm, and a package-lock.json" : "osv-scanner on PATH (https://google.github.io/osv-scanner/)"}${m.security.dependencies.tool ? "" : ", or npm audit with a package-lock.json"}` });
  if (m.security?.secrets) out.push({ what: "For the secrets check: gitleaks on PATH (https://github.com/gitleaks/gitleaks)" });
  if (m.security?.audit) out.push({ what: `For the code audit: the key of model "${m.security.audit.model ?? (m.models.auditor ? "auditor" : "explorer")}" (each changed source file is sent to it, with secret-shaped values replaced)` });
  if (m.accessibility) out.push({ what: "For accessibility checks: the axe-core package (npm i -D axe-core)" });
  const l = m.ledger;
  if (l.kind === "postgres" || l.kind === "redis") {
    out.push({ what: `A ${l.kind} database for the ledger, shared by every machine that runs Soundcheck (${l.kind === "postgres" ? `table ${l.table}, made if missing` : `keys under ${l.prefix}`}); npm i ${l.kind === "postgres" ? "pg" : "redis"}` });
    if (isRef(l.url)) out.push({ what: `  its URL (${l.url})`, probe: { ref: l.url } });
  }
  for (const [what, place] of [
    ["the ledger", l.kind === "s3" ? l : undefined],
    ["run folders", m.outputs],
  ] as const) {
    if (!place) continue;
    out.push({ what: `S3 bucket ${place.bucket} for ${what} (prefix ${place.prefix}), with read and write access; npm i @aws-sdk/client-s3` });
    for (const ref of [place.endpoint, place.accessKeyId, place.secretAccessKey]) if (ref && isRef(ref)) out.push({ what: `  ${ref}`, probe: { ref } });
  }
  if (m.findings.kind === "github-issues")
    out.push({ what: `Findings go to ${m.findings.repo} issues with label "${m.findings.label}": a token that can open issues there (${m.findings.token ?? "GITHUB_TOKEN or gh"})`, probe: m.findings.token ? { ref: m.findings.token } : undefined });
  return out;
}

/** Tries each probe. Returns what could not be read; never a value. */
export async function probe(p: Project, list: Need[]): Promise<Map<Need, string>> {
  const vault = new Vault(p.master.vault);
  const bad = new Map<Need, string>();
  for (const n of list) {
    if (!n.probe) continue;
    try {
      if ("ref" in n.probe) resolveRef(n.probe.ref, vault);
      else if ("totp" in n.probe) vault.totp(n.probe.totp);
      else vault.read(n.probe.item, n.probe.field);
    } catch (e) {
      bad.set(n, (e as Error).message);
    }
  }
  return bad;
}

export function setupDoc(p: Project, list: Need[], bad?: Map<Need, string>): string {
  const mark = (n: Need) => (!bad ? "[ ]" : !n.probe ? "[ ]" : bad.has(n) ? "[ ]" : "[x]");
  return [
    `# Setting up Soundcheck for ${p.master.name}`,
    "",
    "Generated by `soundcheck check --setup` from soundcheck.yaml. Create each of these, then run `soundcheck check --secrets` to confirm the readable ones, and `soundcheck setup` to sign the accounts in.",
    "Secrets go in the vault only: never in this file, the repo, chat or logs.",
    "",
    ...list.map((n) => `${n.what.startsWith("  ") ? "  " : ""}- ${mark(n)} ${n.what.trim()}${n.human ? " (needs a person)" : ""}${bad?.has(n) ? ` (not readable: ${bad.get(n)})` : ""}`),
    "",
  ].join("\n");
}
