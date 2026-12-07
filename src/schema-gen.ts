/** Writes schema/soundcheck.schema.json and schema/area.schema.json from the contract (run by `npm run build`). */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { Area, Master } from "./contract.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, "schema");
fs.mkdirSync(dir, { recursive: true });
const write = (name: string, title: string, schema: z.ZodType) => {
  const json = { $id: `https://github.com/ensemble-hq/soundcheck/schema/${name}`, title, ...z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) };
  fs.writeFileSync(path.join(dir, name), JSON.stringify(json, null, 2) + "\n");
};
write("soundcheck.schema.json", "Soundcheck master file (soundcheck.yaml)", Master);
write("area.schema.json", "Soundcheck area file (areas/*.yaml)", Area);
console.log(`wrote ${path.relative(process.cwd(), dir)}/soundcheck.schema.json and area.schema.json`);
