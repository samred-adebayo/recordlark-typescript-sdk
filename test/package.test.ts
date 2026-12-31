import { execFile, execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";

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
import {
  Client, ClosedError, FullError, NotConfirmedError, RefusedError,
} from "recordlark";
import type {
  Actor, ActorType, Change, Changes, Config, Context, Event, Failure, Fetch,
  Outcome, Party, RecordOptions, Saved, Target, Tenant, WaitOptions,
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

export const fetch: Fetch = () =>
  Promise.resolve({ status: 200, text: () => Promise.resolve("") });
export const sending: Config = { fetch };
const recording: RecordOptions = { dedupeKey: "k" };
const waiting: WaitOptions = { timeout: 1 };
export async function use(): Promise<Saved> {
  client.record(event, recording);
  await client.flush(waiting);
  await client.close();
  const timeout: number = client.notSaved();
  return client.recordAndWait(event, { ...recording, timeout });
}
export const errors: Error[] = [
  new ClosedError(), new FullError(), new NotConfirmedError("x"),
];
`,
  "cjs.cts": `
import { Client, RefusedError, type Event } from "recordlark";

export const event: Event = { action: "a", actor: { id: "u" } };
export const client: Client = new Client({ off: true });
export const reason = (error: RefusedError): string => error.reason;
`,
};

// Makes an app that has the built package installed, with the files given.
function appWith(files: Record<string, string>): string {
  const app = mkdtempSync(join(tmpdir(), "recordlark-app-"));
  const installed = join(app, "node_modules", "recordlark");
  mkdirSync(installed, { recursive: true });
  const manifest = JSON.parse(read("package.json")) as { files: string[] };
  for (const path of ["package.json", ...manifest.files]) {
    cpSync(new URL(path, root), join(installed, path), { recursive: true });
  }
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(app, name), text);
  }
  return app;
}

test("the built package works in an app of its own", () => {
  const app = appWith(programs);
  try {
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

// What the programs that end share.
const common = `
import { writeSync } from "node:fs";
import { Client } from "recordlark";
export const say = (text) => writeSync(1, text + "\\n");
export const event = { action: "a", actor: { id: "u" } };
export const settings = {
  url: "http://127.0.0.1:9",
  apiKey: "rk_x",
  fetch: () => {
    say("fetch called");
    return new Promise(() => {});
  },
};
export { Client };
`;

const endings = {
  "common.mjs": common,
  "waiting.mjs": `
import { Client, event, say, settings } from "./common.mjs";
const [way, sink] = process.argv.slice(2);
const onError = ({ error }) => say(error.message + " | " + client.notSaved());
const client = new Client(
  sink === "onError" ? { ...settings, onError } : settings,
);
for (let i = 0; i < 3; i++) client.record(event);
if (way === "exit") process.exit(3);
if (way === "throw") throw new Error("app broke");
`,
  "two.mjs": `
import { Client, event, say, settings } from "./common.mjs";
const first = new Client({
  ...settings,
  onError: () => {
    say("first");
    throw new Error("in onError");
  },
});
const second = new Client({
  ...settings,
  onError: ({ error }) => say("second " + error.message),
});
first.record(event);
second.record(event);
`,
  "leaves.mjs": `
import { Client, event, say, settings } from "./common.mjs";
const refused = { data: { results: Array(3).fill({ status: "refused" }) } };
let reports = 0;
const client = new Client({
  ...settings,
  fetch: async () => new Response(JSON.stringify(refused)),
  onError: ({ error }) => {
    say(error.message + " | " + client.notSaved());
    if (++reports === 1) process.exit(5);
  },
});
for (let i = 0; i < 3; i++) client.record(event);
await client.flush();
`,
  "closes.mjs": `
import { Client, event, say, settings } from "./common.mjs";
const refused = { data: { results: Array(2).fill({ status: "refused" }) } };
let reports = 0;
const client = new Client({
  ...settings,
  fetch: async () => {
    // These wait while the first two are answered.
    for (let i = 0; i < 5; i++) client.record(event);
    return new Response(JSON.stringify(refused));
  },
  onError: ({ error }) => {
    say(error.message + " | " + client.notSaved());
    reports++;
    if (reports === 1) client.close({ timeout: 0 }).catch(() => {});
    if (reports === 2) process.exit(1);
  },
});
for (let i = 0; i < 2; i++) client.record(event);
await client.flush();
`,
  "again.mjs": `
import { Client, event, say, settings } from "./common.mjs";
const client = new Client({
  ...settings,
  onError: ({ error }) => {
    say(error.message);
    try {
      client.record(event);
      say("taken");
    } catch (refusal) {
      say(refusal.name);
    }
  },
});
client.record(event);
`,
  "broken-log.mjs": `
import { Client, event, say, settings } from "./common.mjs";
console.error = () => {
  say("log");
  throw new Error("no log");
};
const first = new Client(settings);
const second = new Client({
  ...settings,
  onError: ({ error }) => say(error.message),
});
first.record(event);
second.record(event);
`,
  "calls.mjs": `
import { Client, event, say, settings } from "./common.mjs";
const [place, call, when] = process.argv.slice(2);

let called = false;
function act() {
  if (called) return;
  called = true;
  // While the program ends, an app may leave the promise as it is: a rejection
  // would change the exit code.
  const atEnd = place === "exit-listener" || place === "end-report";
  const left = atEnd ? () => {} : (p) => p.catch(() => {});
  if (call === "record") {
    try {
      client.record(event);
      say("taken");
    } catch (error) {
      say(error.name + " | " + client.notSaved());
    }
  }
  if (call === "flush") left(client.flush());
  if (call === "close0") left(client.close({ timeout: 0 }));
  if (call === "close") left(client.close());
  if (call === "exit") process.exit(7);
}

let requests = 0;
async function refuseFirst(url, init) {
  const sent = JSON.parse(init.body).events.length;
  const status = ++requests === 1 ? "refused" : "saved";
  return new Response(
    JSON.stringify({ data: { results: Array(sent).fill({ status }) } }),
  );
}

const fetches = {
  "close-report": () => new Promise(() => {}),
  "batch-report": (url, init) => {
    // These two wait while the first three are answered.
    if (requests === 0) for (let i = 0; i < 2; i++) client.record(event);
    return refuseFirst(url, init);
  },
  "abort-listener": (url, init) => {
    init.signal.addEventListener("abort", act);
    return new Promise(() => {});
  },
  fetch: (url, init) => {
    act();
    return refuseFirst(url, init);
  },
};

const client = new Client({
  ...settings,
  fetch: fetches[place] ?? settings.fetch,
  onError: ({ error }) => {
    say(error.message + " | " + client.notSaved());
    if (place.endsWith("-report")) act();
  },
});
if (when === "before") process.on("exit", act);
for (let i = 0; i < 3; i++) client.record(event);
if (when === "after") process.on("exit", act);
if (place === "batch-report" || place === "fetch") {
  await client.flush().catch(() => {});
}
if (place === "close-report" || place === "abort-listener") {
  await client.close({ timeout: 50 }).catch(() => {});
}
`,
  "listeners.mjs": `
import { Client, event, say, settings } from "./common.mjs";
// The app's own listener for the listeners of process.
const [on, what] = process.argv.slice(2);
const client = new Client({
  ...settings,
  onError: ({ error }) => say(error.message + " | " + client.notSaved()),
});
let acted = false;
process.on(on, (name) => {
  if (name !== "exit") return;
  if (what === "exits") process.exit(4);
  const first = !acted;
  acted = true;
  if (what === "throws" || (what === "throws-once" && first)) {
    throw new Error("from the app");
  }
  if (what === "records-exits" && first) {
    client.record(event);
    say("taken");
    process.exit(4);
  }
});
client.record(event);
`,
  "removes-all.mjs": `
import { Client, event, say, settings } from "./common.mjs";
const client = new Client({
  ...settings,
  onError: ({ error }) => say(error.message),
});
client.record(event);
process.removeAllListeners("exit");
client.record(event);
`,
  "flushes.mjs": `
import { Client, event, say } from "./common.mjs";
const client = new Client({
  url: process.argv[2],
  apiKey: "rk_x",
  onError: ({ error }) => say(error.message),
});
client.record(event);
await client.flush();
say("flushed " + client.notSaved());
client.record(event);
await client.flush();
say("done");
`,
};

describe("a program that ends", () => {
  let app = "";
  beforeAll(() => {
    app = appWith(endings);
  });
  afterAll(() => {
    rmSync(app, { recursive: true, force: true });
  });

  // Not execFileSync, which would stop the server of this process.
  const run = (...args: string[]) =>
    new Promise<{ code: unknown; stdout: string; stderr: string }>((done) => {
      execFile(
        process.execPath,
        args,
        { cwd: app, timeout: 30_000 },
        (error, stdout, stderr) => {
          done({ code: error === null ? 0 : error.code, stdout, stderr });
        },
      );
    });
  const lost = (count: number) =>
    `recordlark: events not confirmed as saved when the program ended: ${count}`;

  test.each([
    ["normally", "end", 0],
    ["by process.exit()", "exit", 3],
    ["by an uncaught error", "throw", 1],
  ])("%s, with events waiting", async (_name, way, code) => {
    const handled = await run("waiting.mjs", way, "onError");
    expect(handled.code).toBe(code);
    expect(handled.stdout).toBe(`${lost(3)} | 3\n`);
    const logged = await run("waiting.mjs", way, "log");
    expect(logged.code).toBe(code);
    expect(logged.stdout).toBe("");
    expect(logged.stderr.split(lost(3))).toHaveLength(2);
    for (const { stderr } of [handled, logged]) {
      expect(stderr.includes("app broke")).toBe(way === "throw");
    }
  });

  test("reports for the next client when one onError throws", async () => {
    const { code, stdout, stderr } = await run("two.mjs");
    expect(code).toBe(0);
    expect(stdout).toBe(`first\nsecond ${lost(1)}\n`);
    expect(stderr).toBe(`${lost(1)}\n`);
  });

  test("reports what onError left when it ended the program", async () => {
    const { code, stdout } = await run("leaves.mjs");
    expect(code).toBe(5);
    expect(stdout).toBe(
      "event refused: the service refused it for a reason this SDK does not know | 3\n" +
        `${lost(2)} | 3\n`,
    );
  });

  test("counts all the events of a report of close not yet made", async () => {
    const { code, stdout } = await run("closes.mjs");
    expect(code).toBe(1);
    const refusal =
      "event refused: the service refused it for a reason this SDK does not know";
    expect(stdout).toBe(`${refusal} | 2\n${refusal} | 7\n${lost(5)} | 7\n`);
  });

  test("takes no event from an onError at the end", async () => {
    const { code, stdout } = await run("again.mjs");
    expect(code).toBe(0);
    expect(stdout).toBe(`${lost(1)}\nClosedError\n`);
  });

  test("goes on when console.error throws", async () => {
    const { code, stdout } = await run("broken-log.mjs");
    expect(code).toBe(0);
    expect(stdout).toBe(`log\n${lost(1)}\n`);
  });

  const refused =
    "event refused: the service refused it for a reason this SDK does not know";
  const closeEnded = (count: number) =>
    `recordlark: events not confirmed as saved when close ended: ${count}`;
  const three = [`${refused} | 3`, `${refused} | 3`, `${refused} | 3`];
  const atEnd = [`${lost(3)} | 3`];
  const atClose = [`${closeEnded(3)} | 3`];

  // Where in the program the app calls the client, what it calls, and every
  // line the program then writes: a report, or what a record did, each with
  // notSaved().
  test.each<[string, string, string[]]>([
    [
      "batch-report",
      "record",
      [
        `${refused} | 3`,
        "taken",
        `${refused} | 3`,
        `${refused} | 3`,
        `${lost(3)} | 6`,
      ],
    ],
    ["batch-report", "flush", three],
    [
      "batch-report",
      "close0",
      [
        `${refused} | 3`,
        `${refused} | 5`,
        `${refused} | 5`,
        `${closeEnded(2)} | 5`,
      ],
    ],
    ["batch-report", "close", three],
    ["batch-report", "exit", [`${refused} | 3`, `${lost(4)} | 5`]],
    ["close-report", "record", [...atClose, "ClosedError | 4"]],
    ["close-report", "flush", atClose],
    ["close-report", "close0", atClose],
    ["close-report", "close", atClose],
    ["close-report", "exit", atClose],
    ["end-report", "record", [...atEnd, "ClosedError | 4"]],
    ["end-report", "flush", atEnd],
    ["end-report", "close0", atEnd],
    ["end-report", "close", atEnd],
    ["end-report", "exit", atEnd],
    ["abort-listener", "record", ["ClosedError | 4", `${closeEnded(3)} | 4`]],
    ["abort-listener", "flush", atClose],
    ["abort-listener", "close0", atClose],
    ["abort-listener", "close", atClose],
    ["abort-listener", "exit", atEnd],
    ["fetch", "record", ["taken", ...three, `${lost(1)} | 4`]],
    ["fetch", "flush", three],
    ["fetch", "close0", atClose],
    ["fetch", "close", three],
    ["fetch", "exit", atEnd],
  ])("from %s, calling %s", async (place, call, lines) => {
    const { code, stdout, stderr } = await run("calls.mjs", place, call);
    expect(stdout).toBe(lines.map((line) => `${line}\n`).join(""));
    expect(stderr).toBe("");
    expect(code).toBe(call === "exit" ? 7 : 0);
  });

  test.each(
    ["before", "after"].flatMap((when) =>
      ["record", "flush", "close0", "close", "exit"].map(
        (call) => [when, call] as const,
      ),
    ),
  )(
    "from an exit listener added %s the first record, calling %s",
    async (when, call) => {
      const result = await run("calls.mjs", "exit-listener", call, when);
      expect(result).toEqual({
        code: call === "exit" ? 7 : 0,
        stdout:
          `${lost(3)} | 3\n` + (call === "record" ? "ClosedError | 4\n" : ""),
        stderr: "",
      });
    },
  );

  // A listener for newListener or removeListener runs when the client adds or
  // removes its own. None of these may cost the report.
  test.each([
    ["removeListener", "throws", 0, [`${lost(1)} | 1`]],
    ["removeListener", "exits", 0, [`${lost(1)} | 1`]],
    ["newListener", "throws-once", 0, [`${lost(1)} | 1`]],
    ["newListener", "records-exits", 4, ["taken", `${lost(2)} | 2`]],
  ])(
    "reports with an app's %s listener that %s",
    async (on, what, code, lines) => {
      const result = await run("listeners.mjs", on, what);
      const stdout = lines.map((line) => `${line}\n`).join("");
      expect(result).toEqual({ code, stdout, stderr: "" });
    },
  );

  // As docs/differences-from-go.md says.
  test("makes no report once the app has removed all exit listeners", async () => {
    const result = await run("removes-all.mjs");
    expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
  });

  test("makes no report when all was flushed", async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        // The first answer makes the program wait at its flush.
        response.statusCode = ++requests === 1 ? 503 : 200;
        response.end('{"data":{"results":[{"status":"saved"}]}}');
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const { port } = server.address() as { port: number };
      const result = await run("flushes.mjs", `http://127.0.0.1:${port}`);
      expect(result).toEqual({
        code: 0,
        stdout: "flushed 0\ndone\n",
        stderr: "",
      });
      expect(requests).toBe(3);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 30_000);
});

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
