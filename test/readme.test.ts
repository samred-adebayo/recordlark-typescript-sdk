// Runs every piece of code of the README against the installed package.

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, expect, test } from "vite-plus/test";

import { type App, eventsIn, makeApp, read } from "./app.js";
import { service } from "./fakes.js";

interface Block {
  /** The heading it is under. */
  heading: string;
  language: string;
  code: string;
}

function blocksOf(text: string): Block[] {
  const blocks: Block[] = [];
  let heading = "";
  let open: Block | undefined;
  for (const line of text.split("\n")) {
    if (open !== undefined) {
      if (line === "```") {
        blocks.push(open);
        open = undefined;
      } else open.code += `${line}\n`;
    } else if (line.startsWith("```")) {
      open = { heading, language: line.slice(3), code: "" };
    } else if (line.startsWith("## ")) heading = line.slice(3);
  }
  if (open !== undefined) throw new Error(`a block is not closed: ${heading}`);
  return blocks;
}

// Read in the tests, so that a missing README fails them one by one.
const readme = () => read("README.md");
const blocks = () => blocksOf(readme());
const requires = (block: Block) => block.code.includes('require("recordlark")');
const programs = () =>
  blocks().filter((block) => block.language === "js" && !requires(block));
const required = () =>
  blocks().filter((block) => block.language === "js" && requires(block));
const code = () =>
  blocks()
    .map((block) => block.code)
    .join("\n");

let app: App;
beforeAll(async () => {
  app = await makeApp();
  app.link("@types/node");
}, 120_000);
afterAll(() => {
  app?.remove();
});

test("every block is closed and has a known language", () => {
  for (const block of blocks()) {
    expect(["sh", "js"], block.code).toContain(block.language);
  }
  expect(programs().length).toBeGreaterThan(0);
  expect(required()).toHaveLength(1);
});

test("every program type-checks under the settings of tsc --init", async () => {
  const names = programs().map((block, i) => {
    app.write(`typed-${i}.mts`, block.code);
    return `typed-${i}.mts`;
  });
  const compiled = await app.compile("readme", names, { noEmit: true });
  expect(compiled.stdout).toBe("");

  app.write("required.cjs", required()[0]?.code ?? "");
  const checked = await app.compile("required", ["required.cjs"], {
    noEmit: true,
    allowJs: true,
    checkJs: true,
  });
  expect(checked.stdout).toBe("");
}, 60_000);

test("that check is strict", async () => {
  expect(readFileSync(join(app.dir, "tsconfig.json"), "utf8")).toMatch(
    /^\s*"exactOptionalPropertyTypes": true,/m,
  );
  // A setting that takes no undefined is an error under these settings.
  app.write(
    "own.mts",
    "function take(given: { a?: string }): void {\n  console.log(given);\n}\n" +
      "take({ a: process.env.A });\n",
  );
  const own = await app.compile("own", ["own.mts"], { noEmit: true });
  expect(own.code).not.toBe(0);
  expect(own.stdout).toContain("TS2379");

  // The types of the package are really read.
  const variable = "url: process.env.RECORDLARK_URL,";
  const found = programs().find((block) => block.code.includes(variable));
  expect(found).toBeDefined();
  app.write("null.mts", (found?.code ?? "").replace(variable, "url: null,"));
  const compiled = await app.compile("null", ["null.mts"], { noEmit: true });
  expect(compiled.code).not.toBe(0);
  expect(compiled.stdout).toContain("null.mts");
  expect(compiled.stdout).toContain("TS2322");
}, 60_000);

test("the text names the usage limit and needs no empty text", () => {
  expect(readme()).toContain("a usage limit is reached");
  expect(readme()).not.toContain('?? ""');
});

// How many events the programs under each heading send, in their order.
const sent: Record<string, number[]> = {
  Install: [0],
  "Record an event": [1],
  "Wait until an event is saved": [1],
  "Before the app ends": [1, 1],
  "Lost events": [1],
  "Refused events": [1],
  "Hide secret fields": [1],
  "Switch it off": [0],
};

test("every program runs and delivers its events", async () => {
  const counts: Record<string, number[]> = {};
  const bodies: Record<string, string> = {};
  for (const [i, block] of programs().entries()) {
    const name = `program-${i}.mjs`;
    app.write(name, block.code);
    let start = name;
    if (block.code.includes("export async function handler")) {
      start = `call-${i}.mjs`;
      app.write(
        start,
        `import { handler } from "./${name}";\nawait handler();\n`,
      );
    }
    const { url, requests } = await service();
    const ran = await app.node([start], {
      RECORDLARK_URL: url,
      RECORDLARK_API_KEY: "rk_test",
    });
    expect({ code: ran.code, stderr: ran.stderr }, block.code).toEqual({
      code: 0,
      stderr: "",
    });
    (counts[block.heading] ??= []).push(eventsIn(requests).length);
    bodies[block.heading] = requests.map((request) => request.body).join("");
  }
  expect(counts).toEqual(sent);

  const hidden = bodies["Hide secret fields"] ?? "";
  expect(hidden).toContain("[redacted]");
  for (const secret of [
    "old-password-value",
    "new-password-value",
    "token-value",
    "4000 0000 0000 0002",
  ]) {
    expect(code()).toContain(secret);
    expect(hidden).not.toContain(secret);
  }
}, 120_000);

// A build may load the file of a handler where the variables are not set.
test("the program with a handler loads without the variables", async () => {
  const found = programs().find((block) =>
    block.code.includes("export async function handler"),
  );
  app.write("handler.mjs", found?.code ?? "");
  app.write("load.mjs", 'await import("./handler.mjs");\n');
  const ran = await app.node(["load.mjs"]);
  expect(ran).toEqual({ code: 0, stdout: "", stderr: "" });
}, 60_000);

test("the block with require runs", async () => {
  app.write("required.cjs", required()[0]?.code ?? "");
  const ran = await app.node(["required.cjs"]);
  expect(ran).toEqual({
    code: 0,
    stdout: "recordlark client (off)\n",
    stderr: "",
  });
}, 60_000);

test("the code covers what the SDK offers", () => {
  for (const part of [
    "process.env.RECORDLARK_URL",
    "process.env.RECORDLARK_API_KEY",
    ".record(",
    ".recordAndWait(",
    ".flush(",
    ".close(",
    "onError",
    "redact",
  ]) {
    expect(code()).toContain(part);
  }
  expect(code()).not.toContain("Object.fromEntries");
});

test("the text has the install command, the version and the warning", () => {
  const manifest = JSON.parse(read("package.json")) as {
    name: string;
    engines: { node: string };
  };
  expect(code()).toContain(`npm install ${manifest.name}\n`);
  const lowest = manifest.engines.node.replace(">=", "");
  expect(readme()).toContain(`Node.js ${lowest} or later`);
  expect(readme()).toMatch(/\*\*[^*]*never[^*]*browser[^*]*\*\*/i);
  const links = Array.from(
    readme().matchAll(/\]\(([^)]*)\)/g),
    (match) => match[1] ?? "",
  );
  expect(links.length).toBeGreaterThan(0);
  expect(links.filter((link) => !link.startsWith("https://"))).toEqual([]);
});
