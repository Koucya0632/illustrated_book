import { readdirSync } from "node:fs";
import path from "node:path";

// Do not depend on the invoking shell's handling of ** or directory depth.
export function discoverUnitTests(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const name = path.join(directory, entry.name);
    if (entry.isDirectory()) return discoverUnitTests(name);
    return entry.isFile() && entry.name.endsWith(".test.ts") ? [name] : [];
  }).sort();
}
