// Compiles the examples against the installed package and runs them.

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";

import { type App, environment, eventsIn, makeApp, read } from "./app.js";
import { service } from "./fakes.js";

const names = ["node.ts", "express.ts", "nestjs.ts", "nextjs-route.ts"];
const decorators = {
  experimentalDecorators: true,
  emitDecoratorMetadata: true,
};

let app: App;
beforeAll(async () => {
  app = await makeApp();
  app.link(
    "@types/node",
    "@types/express",
    "express",
    "@nestjs/common",
    "@nestjs/core",
    "@nestjs/platform-express",
    "reflect-metadata",
    "rxjs",
  );
}, 120_000);
afterAll(() => {
  app?.remove();
});

const variables = (url: string) => ({
  RECORDLARK_URL: url,
  RECORDLARK_API_KEY: "rk_test",
});

// What a request of a browser holds that must not be recorded.
const marked = {
  cookie: "session=MARKED-COOKIE",
  authorization: "Bearer MARKED-AUTHORIZATION",
  "user-agent": "ExampleAgent/1.0",
};

interface Recorded {
  context?: { userAgent?: string };
}

function expectNoMarks(
  requests: Awaited<ReturnType<typeof service>>["requests"],
) {
  const events = eventsIn(requests) as Recorded[];
  expect(events).toHaveLength(1);
  expect(events[0]?.context?.userAgent).toBe("ExampleAgent/1.0");
  expect(JSON.stringify(requests)).not.toContain("MARKED");
}

describe("the examples", () => {
  beforeAll(async () => {
    for (const name of names) app.write(name, read(`examples/${name}`));
    const compiled = await app.compile("examples", names, decorators);
    // This is the type check of all four under the strict settings.
    expect(compiled.stdout).toBe("");
  }, 60_000);

  test("the Next.js one also type-checks as a Next.js app does", async () => {
    const compiled = await app.compile("next", ["nextjs-route.ts"], {
      module: "esnext",
      moduleResolution: "bundler",
      lib: ["esnext", "dom", "dom.iterable"],
      noEmit: true,
    });
    expect(compiled.stdout).toBe("");
  }, 60_000);

  test("node.ts sends two events and ends", async () => {
    const { url, requests } = await service();
    const ran = await app.node(["out/node.js"], variables(url));
    expect({ code: ran.code, stderr: ran.stderr }).toEqual({
      code: 0,
      stderr: "",
    });
    expect(requests.map((request) => request.path)).toEqual([
      "/v1/events",
      "/v1/events/batch",
    ]);
  }, 60_000);

  test("node.ts says what is missing without the variables", async () => {
    const ran = await app.node(["out/node.js"]);
    expect(ran.code).not.toBe(0);
    expect(ran.stderr).toContain("recordlark: url is required unless off");
  }, 60_000);

  test.each([
    ["express.js", { code: 0, signal: null }],
    ["nestjs.js", { code: null, signal: "SIGTERM" }],
  ])(
    "%s delivers its event when told to stop at once",
    async (program, end) => {
      const { url, requests } = await service();
      const port = await freePort();
      const child = spawn(process.execPath, [`out/${program}`], {
        cwd: app.dir,
        env: environment({ ...variables(url), PORT: String(port) }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      const ended = new Promise((resolve) => {
        child.on("close", (code, signal) => resolve({ code, signal }));
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const note = (chunk: Buffer) => {
            output += chunk.toString();
            if (output.includes("listening")) resolve();
          };
          child.stdout.on("data", note);
          child.stderr.on("data", note);
          child.on("close", () => reject(new Error(output)));
        });
        const response = await fetch(`http://127.0.0.1:${port}/login`, {
          method: "POST",
          headers: marked,
        });
        expect(response.status, output).toBe(204);
        // Nothing is sent yet: the event waits when the signal comes.
        expect(requests).toHaveLength(0);
        child.kill("SIGTERM");
        expect(await ended, output).toEqual(end);
      } finally {
        child.kill("SIGKILL");
      }
      expectNoMarks(requests);
    },
    60_000,
  );

  const request = `new Request("http://localhost/login", {
  method: "POST",
  headers: ${JSON.stringify(marked)},
})`;

  // Calls the handler, then ends at once, so that nothing is sent later.
  const call = `
import { POST } from "./out/nextjs-route.js";
const response = await POST(${request});
console.log(response.status);
process.exit(0);
`;

  // A build of a Next.js app loads the route, also without the variables.
  test("the Next.js route loads without the variables", async () => {
    app.write("load.mjs", 'await import("./out/nextjs-route.js");\n');
    const ran = await app.node(["load.mjs"]);
    expect(ran).toEqual({ code: 0, stdout: "", stderr: "" });
  }, 60_000);

  test("the Next.js requests share one client", async () => {
    // The compiled route, with a Client that counts how many are made.
    app.write(
      "out/counted.js",
      `import { Client as Real } from "recordlark";
export let made = 0;
export class Client extends Real {
  constructor(config) {
    super(config);
    made++;
  }
}
`,
    );
    const route = readFileSync(join(app.dir, "out/nextjs-route.js"), "utf8");
    app.write(
      "out/counted-route.js",
      route.replace('from "recordlark"', 'from "./counted.js"'),
    );
    app.write(
      "share.mjs",
      `
import * as counted from "./out/counted.js";
import { POST } from "./out/counted-route.js";
const send = () => POST(${request});
console.log(counted.made);
await Promise.all([send(), send(), send()]);
console.log(counted.made);
await send();
console.log(counted.made);
process.exit(0);
`,
    );
    const { url, requests } = await service();
    const ran = await app.node(["share.mjs"], variables(url));
    expect(ran).toEqual({ code: 0, stdout: "0\n1\n1\n", stderr: "" });
    expect(eventsIn(requests)).toHaveLength(4);
  }, 60_000);

  test("the Next.js handler answers without the variables", async () => {
    app.write("call.mjs", call);
    const ran = await app.node(["call.mjs"]);
    expect(ran.code).toBe(0);
    expect(ran.stdout).toBe("204\n");
    expect(ran.stderr).toContain("recordlark: url is required unless off");
  }, 60_000);

  test("the Next.js handler has sent its event when it returns", async () => {
    app.write("call.mjs", call);
    const { url, requests } = await service();
    const ran = await app.node(["call.mjs"], variables(url));
    expect(ran).toEqual({ code: 0, stdout: "204\n", stderr: "" });
    expectNoMarks(requests);
  }, 60_000);

  test("the Next.js handler returns when the service is down", async () => {
    app.write("call.mjs", call);
    const { url, requests } = await service(
      Array.from({ length: 10 }, () => ({ status: 503 })),
    );
    const ran = await app.node(["call.mjs"], variables(url));
    expect(ran.code).toBe(0);
    expect(ran.stdout).toBe("204\n");
    expect(ran.stderr).toContain("not yet answered when flush ended: 1");
    expect(requests.length).toBeGreaterThan(0);
  }, 60_000);
});

// A port that nothing listens on now.
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}
