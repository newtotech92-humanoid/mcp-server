// Fails CI if anything under src/ can write to stdout, which would corrupt stdio JSON-RPC.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..", "src");
const ALLOWED = new Set([path.join("auth", "setup.ts")]);
const FORBIDDEN = /\bconsole\.(log|info|debug|trace|table|dir)\s*\(|process\.stdout\.write\s*\(/;

const violations = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith(".ts") && !ALLOWED.has(path.relative(ROOT, full))) {
      fs.readFileSync(full, "utf8")
        .split(/\r?\n/)
        .forEach((line, i) => {
          if (FORBIDDEN.test(line)) violations.push(`${path.relative(process.cwd(), full)}:${i + 1}: ${line.trim()}`);
        });
    }
  }
}
walk(ROOT);

if (violations.length > 0) {
  console.error("stdout writes are forbidden in src/ (use the stderr logger):\n" + violations.join("\n"));
  process.exit(1);
}
console.error("check-no-stdout: OK");
