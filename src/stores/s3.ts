/**
 * S3, or any server that speaks its API (MinIO, R2): the ledger, and the upload of run folders.
 *
 * The ledger is an object per unit, `<prefix><namespace>/<unit>.json`. A write reads the object,
 * keeps it if it holds a later `at`, and otherwise replaces it only if it is still the object it
 * read (a conditional PUT: If-Match, or If-None-Match for a new one), trying again when another
 * worker got there first. Needs the "@aws-sdk/client-s3" package.
 */
import fs from "node:fs";
import path from "node:path";
import type { LedgerStore as LedgerConfig, Outputs } from "../contract.js";
import { newer, type LedgerEntry, type LedgerStore } from "../ledger.js";
import { resolveRef, type Vault } from "../secrets.js";
import { optional } from "./load.js";

type S3Mod = typeof import("@aws-sdk/client-s3");
type Place = Pick<Outputs, "bucket" | "region" | "endpoint" | "accessKeyId" | "secretAccessKey">;

async function clientFor(cfg: Place, vault: Vault, what: string) {
  const s3 = await optional<S3Mod>("@aws-sdk/client-s3", what);
  const reveal = (r?: string) => (r ? resolveRef(r, vault).reveal() : undefined);
  const endpoint = reveal(cfg.endpoint);
  const id = reveal(cfg.accessKeyId);
  const secret = reveal(cfg.secretAccessKey);
  if (!!id !== !!secret) throw new Error(`${what}: give both accessKeyId and secretAccessKey, or neither`);
  const client = new s3.S3Client({
    region: cfg.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "us-east-1",
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    ...(id && secret ? { credentials: { accessKeyId: id, secretAccessKey: secret } } : {}),
  });
  return { s3, client };
}

const status = (e: unknown) => (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;

export async function s3Ledger(cfg: Extract<LedgerConfig, { kind: "s3" }>, namespace: string, vault: Vault): Promise<LedgerStore> {
  const { s3, client } = await clientFor(cfg, vault, "The s3 ledger");
  const keyOf = (unit: string) => `${cfg.prefix}${namespace}/${encodeURIComponent(unit)}.json`;
  const read = async (unit: string): Promise<{ entry?: LedgerEntry; etag?: string }> => {
    try {
      const r = await client.send(new s3.GetObjectCommand({ Bucket: cfg.bucket, Key: keyOf(unit) }));
      const text = await r.Body!.transformToString();
      return { entry: JSON.parse(text), etag: r.ETag };
    } catch (e) {
      if (status(e) === 404) return {};
      throw e;
    }
  };
  return {
    label: `s3://${cfg.bucket}/${cfg.prefix}${namespace}`,
    async get(units) {
      const out: Record<string, LedgerEntry> = {};
      for (let i = 0; i < units.length; i += 16)
        await Promise.all(
          units.slice(i, i + 16).map(async (u) => {
            const { entry } = await read(u);
            if (entry) out[u] = entry;
          }),
        );
      return out;
    },
    async put(unit, entry) {
      for (let attempt = 0; attempt < 8; attempt++) {
        const cur = await read(unit);
        if (cur.entry && !newer(cur.entry, entry)) return;
        try {
          await client.send(
            new s3.PutObjectCommand({
              Bucket: cfg.bucket,
              Key: keyOf(unit),
              Body: JSON.stringify(entry),
              ContentType: "application/json",
              ...(cur.etag ? { IfMatch: cur.etag } : { IfNoneMatch: "*" }),
            }),
          );
          return;
        } catch (e) {
          // 412: someone else wrote it since we read it. 409: a write to it is in flight.
          if (status(e) !== 412 && status(e) !== 409) throw e;
          await new Promise((r) => setTimeout(r, 20 + Math.random() * 80));
        }
      }
      throw new Error(`${keyOf(unit)}: other writers kept getting there first`);
    },
    async close() {
      client.destroy();
    },
  };
}

const TYPES: Record<string, string> = { ".json": "application/json", ".md": "text/markdown; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".html": "text/html; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".log": "text/plain; charset=utf-8", ".jsonl": "application/x-ndjson", ".xml": "application/xml", ".webm": "video/webm", ".zip": "application/zip" };

/** Uploads every file under `dir` to `<prefix><run>/`. Returns where they went. */
export async function uploadRun(cfg: Outputs, dir: string, run: string, vault: Vault): Promise<{ url: string; files: number }> {
  const { s3, client } = await clientFor(cfg, vault, "outputs");
  const base = `${cfg.prefix}${run}/`;
  const files = (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((d) => d.isFile()).map((d) => path.join(d.parentPath, d.name));
  try {
    for (let i = 0; i < files.length; i += 8)
      await Promise.all(
        files.slice(i, i + 8).map((f) =>
          client.send(
            new s3.PutObjectCommand({
              Bucket: cfg.bucket,
              Key: base + path.relative(dir, f).split(path.sep).join("/"),
              Body: fs.readFileSync(f),
              ContentType: TYPES[path.extname(f).toLowerCase()] ?? "application/octet-stream",
            }),
          ),
        ),
      );
  } finally {
    client.destroy();
  }
  return { url: `s3://${cfg.bucket}/${base}`, files: files.length };
}

/** The contract's outputs, or SOUNDCHECK_OUTPUTS's (s3://bucket/prefix). */
export function outputsConfig(contract: Outputs | undefined): Outputs | undefined {
  const env = process.env.SOUNDCHECK_OUTPUTS;
  if (!env) return contract;
  const m = /^s3:\/\/([^/]+)\/?(.*)$/.exec(env);
  if (!m) throw new Error(`SOUNDCHECK_OUTPUTS: expected s3://bucket/prefix, got ${env}`);
  return { kind: "s3", bucket: m[1], prefix: m[2] ? m[2].replace(/\/?$/, "/") : "soundcheck/runs/" };
}
