import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

for (const [name, canonicalUrl] of [
  ["config.schema.json", "https://llmdoc.tokenroll.ai/schemas/config.schema.json"],
  ["probes.schema.json", "https://llmdoc.tokenroll.ai/schemas/probes.schema.json"]
]) {
  const sourcePath = fileURLToPath(new URL(`../../cli/schemas/${name}`, import.meta.url));
  const publishedPath = fileURLToPath(new URL(`../dist/schemas/${name}`, import.meta.url));
  const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
  const published = JSON.parse(fs.readFileSync(publishedPath, "utf8"));

  assert.deepEqual(published, source, `Published ${name} differs from the CLI source schema.`);
  assert.equal(published.$id, canonicalUrl, `Published ${name} uses an unexpected canonical URL.`);
}

console.log("published schema checks: ok");
