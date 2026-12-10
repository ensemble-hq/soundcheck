/** Writes schema/soundcheck.schema.json, schema/area.schema.json and schema/events.schema.json from their definitions (run by `npm run build`). */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { Area, Master, RunSpec } from "./contract.js";
import { RunEventSchema } from "./events.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, "schema");
fs.mkdirSync(dir, { recursive: true });
const write = (name: string, title: string, schema: z.ZodType, io: "input" | "output" = "input", description?: string) => {
  const json = { $id: `https://github.com/ensemble-hq/soundcheck/schema/${name}`, title, ...(description ? { description } : {}), ...z.toJSONSchema(schema, { io, unrepresentable: "any" }) };
  fs.writeFileSync(path.join(dir, name), JSON.stringify(json, null, 2) + "\n");
};
write("soundcheck.schema.json", "Soundcheck master file (soundcheck.yaml)", Master);
write("area.schema.json", "Soundcheck area file (areas/*.yaml)", Area);
write("run-spec.schema.json", "Soundcheck run spec (runs/*.yaml)", RunSpec);
write("events.schema.json", "Soundcheck run event (one line of --events)", RunEventSchema, "output", "One JSON object per line of the file `soundcheck run --events <file>` appends to. See docs/EVENTS.md.");
console.log(`wrote ${path.relative(process.cwd(), dir)}/soundcheck.schema.json, area.schema.json, run-spec.schema.json and events.schema.json`);
