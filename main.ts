// Quality Momentum Equities — sandbox entrypoint (Node 22).
// The live bot runs outside the sandbox (bot.mjs). In here we only hand the
// bind receipt to the scorer: copy PREDICTED.json into the output folder.
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// Preferred sandbox locations first, then a local checkout fallback so the
// same file can be smoke-tested outside the sandbox.
const sources = ["/bot/PREDICTED.json", join(here, "PREDICTED.json"), "PREDICTED.json"];
const source = sources.find((p) => existsSync(p));
if (!source) {
  console.error("PREDICTED.json not found in /bot or next to main.ts");
  process.exit(1);
}

const raw = readFileSync(source, "utf8");
const parsed = JSON.parse(raw);
if (!parsed.handle || !parsed.order || !parsed.receipt) {
  console.error("PREDICTED.json is missing handle/order/receipt");
  process.exit(1);
}

const inSandbox = existsSync("/bot") || existsSync("/output");
const destDir = inSandbox ? "/output" : join(here, "output");
mkdirSync(destDir, { recursive: true });
const dest = join(destDir, "PREDICTED.json");
try {
  copyFileSync(source, dest);
} catch {
  writeFileSync(dest, raw);
}
console.log(`copied bind receipt for ${parsed.handle} -> ${dest}`);
