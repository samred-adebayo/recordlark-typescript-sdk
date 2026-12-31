import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { expect, test } from "vite-plus/test";

const root = new URL("../", import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), "utf8");

test("the package has no runtime dependency", () => {
  const manifest = JSON.parse(read("package.json")) as Record<string, unknown>;
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
  ]) {
    expect(manifest[field], field).toBeUndefined();
  }
});

// The programs of an app that uses the package.
const programs = {
  "esm.mjs": `
import { Client, RefusedError } from "recordlark";
console.log(String(new Client({ off: true })), RefusedError.name);
`,
  "cjs.cjs": `
const { Client, RefusedError } = require("recordlark");
console.log(String(new Client({ off: true })), RefusedError.name);
`,
  "esm.mts": `
import { Client, RefusedError } from "recordlark";
import type {
  Actor, ActorType, Change, Changes, Config, Context, Event, Failure,
  Outcome, Party, Target, Tenant,
} from "recordlark";

const config: Config = { off: true, onError: (failure: Failure) => failure };
const type: ActorType = "user";
const outcome: Outcome = "success";
const actor: Actor = { type, id: "u" };
const party: Party = { type, id: "p" };
const tenant: Tenant = { id: "t" };
const target: Target = { id: "x" };
const change: Change = { from: 1, to: 2 };
const changes: Changes = { role: change };
const context: Context = { ip: "198.51.100.42" };
export const event: Event = {
  action: "a", outcome, tenant, targets: [target], changes, context,
  actor: { ...actor, onBehalfOf: party },
};
export const client: Client = new Client(config);
export const reason = (error: RefusedError): string => error.reason;
`,
  "cjs.cts": `
import { Client, RefusedError, type Event } from "recordlark";

export const event: Event = { action: "a", actor: { id: "u" } };
export const client: Client = new Client({ off: true });
export const reason = (error: RefusedError): string => error.reason;
`,
};

test("the built package works in an app of its own", () => {
  const app = mkdtempSync(join(tmpdir(), "recordlark-app-"));
  try {
    const installed = join(app, "node_modules", "recordlark");
    mkdirSync(installed, { recursive: true });
    const { files } = JSON.parse(read("package.json")) as { files: string[] };
    for (const path of ["package.json", ...files]) {
      cpSync(new URL(path, root), join(installed, path), { recursive: true });
    }
    for (const [name, text] of Object.entries(programs)) {
      writeFileSync(join(app, name), text);
    }
    writeFileSync(
      join(app, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          strict: true,
          noEmit: true,
          lib: ["ES2023"],
          // No type package, such as the one of Node.
          types: [],
        },
        files: ["esm.mts", "cjs.cts"],
      }),
    );

    const run = (...args: string[]) =>
      execFileSync(process.execPath, args, { cwd: app, encoding: "utf8" });
    for (const program of ["esm.mjs", "cjs.cjs"]) {
      expect(run(program)).toBe("recordlark client (off) RefusedError\n");
    }
    const tsc = fileURLToPath(new URL("node_modules/typescript/bin/tsc", root));
    // tsc writes its errors to its output, which the thrown error holds.
    expect(run(tsc, "--project", "tsconfig.json")).toBe("");
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
}, 60_000);

// A doc comment that holds the word "browser".
const warning = String.raw`\/\*\*(?:(?!\*\/)[\s\S])*browser(?:(?!\*\/)[\s\S])*\*\/\s*`;

test.each(["dist/index.d.mts", "dist/index.d.cts"])(
  "%s warns about browsers and imports nothing from Node",
  (path) => {
    const types = read(path);
    expect(types).toMatch(
      new RegExp(`${warning}(?:export )?(?:declare )?class Client\\b`),
    );
    expect(types).toMatch(new RegExp(`${warning}apiKey\\?:`));
    expect(types).not.toMatch(/from "|import\(|reference types/);
  },
);
