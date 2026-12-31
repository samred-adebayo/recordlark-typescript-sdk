import { readFileSync } from "node:fs";

import { expect, test } from "vite-plus/test";

test("the package has no runtime dependency", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>;
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    expect(manifest[field], field).toBeUndefined();
  }
});
