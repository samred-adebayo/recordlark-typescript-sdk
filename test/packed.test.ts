import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "vite-plus/test";

import { type App, makeApp, read, root } from "./app.js";
import { service } from "./fakes.js";

const files = [
  "LICENSE",
  "README.md",
  "dist/index.cjs",
  "dist/index.d.cts",
  "dist/index.d.mts",
  "dist/index.mjs",
  "package.json",
];

let app: App;
beforeAll(async () => {
  app = await makeApp();
}, 120_000);
afterAll(() => {
  app?.remove();
});

const installed = (path: string) =>
  readFileSync(join(app.dir, "node_modules", "recordlark", path), "utf8");
const manifest = () =>
  JSON.parse(installed("package.json")) as Record<string, unknown>;

test("the packed file holds exactly these files", () => {
  const list = execFileSync("tar", ["-tzf", app.tarball], { encoding: "utf8" });
  expect(list.trim().split("\n").sort()).toEqual(
    files.map((file) => `package/${file}`),
  );
});

test("the packed manifest is ready to publish", () => {
  const repository =
    "https://github.com/samred-adebayo/recordlark-typescript-sdk";
  expect(manifest()).toMatchObject({
    name: "recordlark",
    version: "0.1.0",
    license: "MIT",
    // pnpm pack writes the address in this longer form.
    repository: { type: "git", url: `git+${repository}.git` },
    homepage: `${repository}#readme`,
    bugs: `${repository}/issues`,
    keywords: [
      "audit",
      "audit-log",
      "audit-trail",
      "events",
      "nodejs",
      "recordlark",
    ],
  });
  for (const field of ["private", "author", "contributors", "maintainers"]) {
    expect(manifest()[field], field).toBeUndefined();
  }
});

test("nothing but recordlark is installed, and nothing runs then", () => {
  expect(app.installed).toEqual(["recordlark"]);
  const lock = JSON.parse(
    readFileSync(join(app.dir, "package-lock.json"), "utf8"),
  ) as { packages: Record<string, unknown> };
  expect(Object.keys(lock.packages)).toEqual(["", "node_modules/recordlark"]);
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "bundleDependencies",
    "bundledDependencies",
  ]) {
    expect(manifest()[field], field).toBeUndefined();
  }
  const scripts = (manifest()["scripts"] ?? {}) as Record<string, string>;
  for (const script of ["preinstall", "install", "postinstall", "prepare"]) {
    expect(scripts[script], script).toBeUndefined();
  }
});

// The names of all that a program imports or requires.
function imports(code: string): string[] {
  const forms = [
    /^\s*(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/gm,
    /^\s*import\s*["']([^"']+)["']/gm,
    /\b(?:require|import)\(\s*["']([^"']+)["']/g,
  ];
  return forms.flatMap((form) =>
    Array.from(code.matchAll(form), (match) => match[1] ?? ""),
  );
}

test("the source and the built files import only Node.js", () => {
  const sources = readdirSync(join(root, "src")).flatMap((name) =>
    imports(read(`src/${name}`)),
  );
  expect(sources).toContain("node:crypto");
  expect(sources.filter((name) => !/^(\.\/|\.\.\/|node:)/.test(name))).toEqual(
    [],
  );
  for (const file of files.filter((file) => file.startsWith("dist/"))) {
    const found = imports(installed(file));
    if (!file.includes(".d.")) expect(found, file).toContain("node:crypto");
    expect(
      found.filter((name) => !name.startsWith("node:")),
      file,
    ).toEqual([]);
  }
});

test("no packed file names a person or a computer", () => {
  const { repository } = manifest() as { repository: { url: string } };
  const match = /(github\.com\/([^/]+)\/[^/]+?)\.git$/.exec(repository.url);
  const [, address = "", account = ""] = match ?? [];
  expect(account).not.toBe("");
  for (const file of files) {
    const text = installed(file);
    expect(text, file).not.toMatch(/[\w.+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}/i);
    expect(text, file).not.toMatch(/\/Users\/|\/home\/|[a-z]:\\Users\\/i);
    expect(text.replaceAll(address, ""), file).not.toContain(account);
  }
});

// An app that records one event each way.
const settings = `{
  url: process.env.RECORDLARK_URL ?? "",
  apiKey: process.env.RECORDLARK_API_KEY ?? "",
}`;
const event = `{ action: "user.login", actor: { id: "u1" } }`;
const uses = `
  await client.recordAndWait(${event});
  client.record(${event});
  await client.close();
`;
const esm = `
import { Client } from "recordlark";
const client = new Client(${settings});
${uses}`;
const programs = {
  "esm.mts": esm,
  "esm.mjs": esm,
  "cjs.cts": `
import recordlark = require("recordlark");
const client = new recordlark.Client(${settings});
async function main(): Promise<void> {${uses}}
void main();
`,
  "cjs.cjs": `
const { Client } = require("recordlark");
const client = new Client(${settings});
async function main() {${uses}}
main();
`,
};

test("TypeScript, import and require send events from the install", async () => {
  for (const [name, text] of Object.entries(programs)) app.write(name, text);
  app.link("@types/node");
  const compiled = await app.compile("packed", ["esm.mts", "cjs.cts"]);
  expect(compiled.stdout).toBe("");
  const { version } = manifest();

  for (const program of ["out/esm.mjs", "out/cjs.cjs", "esm.mjs", "cjs.cjs"]) {
    const { url, requests } = await service();
    const ran = await app.node([program], {
      RECORDLARK_URL: url,
      RECORDLARK_API_KEY: "rk_test",
    });
    expect(ran, program).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(
      requests.map((request) => request.path),
      program,
    ).toEqual(["/v1/events", "/v1/events/batch"]);
    for (const request of requests) {
      expect(request.headers["recordlark-sdk"], program).toBe(
        `node/${String(version)}`,
      );
    }
  }
}, 120_000);
