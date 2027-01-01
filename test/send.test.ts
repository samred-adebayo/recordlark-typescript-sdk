import { readFileSync } from "node:fs";
import { inspect } from "node:util";

import { describe, expect, test, vi } from "vite-plus/test";

import type { Config, Fetch } from "../src/config.js";
import { version } from "../src/send.js";
import {
  advance,
  apiKey,
  collect,
  event,
  keys,
  make,
  rejection,
  results,
  saved,
  scripted,
  service,
  until,
  useClock,
  type Reply,
} from "./fakes.js";

const unknown = "the service refused it for a reason this SDK does not know";
const notValid = "the service says the event is not valid";

// Records one event and gives what is reported and what was sent.
async function one(replies: Reply[], config: Config = {}) {
  const reports = collect();
  const { fetch, calls } = scripted(replies);
  const client = make({ fetch, onError: reports.onError, ...config });
  client.record(event, { dedupeKey: "k" });
  await client.flush().catch(() => {});
  return { reports, calls, client };
}

test("the version is the one of the package", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { version: string };
  expect(version).toBe(manifest.version);
});

test("reports only the refused one of three results", async () => {
  const reports = collect();
  const { fetch, calls } = scripted([
    results(saved, { status: "duplicate" }, { status: "refused" }),
  ]);
  const client = make({ fetch, onError: reports.onError });
  for (const key of ["a", "b", "c"]) client.record(event, { dedupeKey: key });
  await expect(client.flush()).rejects.toThrow("accepted: 1");
  expect(calls).toHaveLength(1);
  expect(reports.failures).toMatchObject([
    { dedupeKey: "c", action: "user.login" },
  ]);
});

test.each([
  [
    { reason: "invalid", errors: { "actor.id": "is bad", action: "is bad" } },
    "action is bad; actor.id is bad",
    { "actor.id": "is bad", action: "is bad" },
  ],
  [{ reason: "invalid" }, notValid, {}],
  [{ reason: "invalid", errors: [] }, notValid, {}],
  [{ reason: "invalid", errors: ["is bad"] }, notValid, {}],
  [{ reason: "invalid", errors: { action: 1, reason: null } }, notValid, {}],
  [
    { reason: "conflict" },
    "the dedupe key was used for an event with other content",
    {},
  ],
  [{ reason: "too_large" }, "is larger than 65,536 bytes of JSON", {}],
  [{ reason: "new_reason" }, unknown, {}],
  [{ reason: 5 }, unknown, {}],
  [{}, unknown, {}],
  [
    { reason: "limit", message: "MARKER", errors: { action: "MARKER" } },
    "a usage limit is reached",
    {},
  ],
  [{ reason: "limits" }, unknown, {}],
])("the refusal %j", async (answer, text, fields) => {
  const { reports, calls } = await one([
    results({ status: "refused", ...answer }),
  ]);
  expect(reports.messages()).toEqual([`event refused: ${text}`]);
  expect(reports.failures[0]?.error).toMatchObject({
    name: "RefusedError",
    fields,
  });
  expect(calls).toHaveLength(1);
});

test("a usage limit loses only its event, which is not sent again", async () => {
  useClock();
  const reports = collect();
  const { fetch, calls } = scripted([
    results(
      saved,
      { status: "refused", reason: "limit" },
      { status: "refused", reason: "limits" },
      saved,
    ),
  ]);
  const client = make({ fetch, onError: reports.onError });
  for (const key of ["a", "b", "c", "d"]) {
    client.record(event, { dedupeKey: key });
  }
  const flushed = rejection(client.flush());
  await advance(0);
  await flushed;
  expect(reports.failures.map((failure) => failure.dedupeKey)).toEqual([
    "b",
    "c",
  ]);
  expect(reports.messages()).toEqual([
    "event refused: a usage limit is reached",
    `event refused: ${unknown}`,
  ]);
  expect(reports.failures[0]?.error).toMatchObject({
    name: "RefusedError",
    reason: "a usage limit is reached",
    fields: {},
  });
  expect(calls).toHaveLength(1);
  await advance(60_000);
  expect(calls).toHaveLength(1);
  expect(client.notSaved()).toBe(2);
});

test.each([
  ["no body", undefined],
  ["the body of a usage limit", '{"message":"MARKER","reason":"limit"}'],
])("drops the whole batch after status 402 with %s", async (_name, body) => {
  const reports = collect();
  const { fetch, calls } = scripted([
    body === undefined ? 402 : { status: 402, body },
  ]);
  const client = make({ fetch, onError: reports.onError });
  for (const key of ["a", "b"]) client.record(event, { dedupeKey: key });
  await client.flush().catch(() => {});
  const message = "recordlark: the service answered with status 402";
  expect(reports.messages()).toEqual([message, message]);
  expect(calls).toHaveLength(1);
  expect(client.notSaved()).toBe(2);
});

test.each([
  ["a wrong count", results(saved, saved)],
  ["no results", results()],
  ["an unknown status", results({ status: "lost" })],
  ["a result that is null", results(null)],
  ["HTML", { status: 200, body: "<html></html>" }],
  ["an empty body", { status: 200 }],
  ["null", { status: 200, body: "null" }],
  [
    "text after the JSON",
    { status: 200, body: '{"data":{"results":[{"status":"saved"}]}} x' },
  ],
  ["a cut-off body", { status: 200, body: '{"data":{"results":[{"sta' }],
])("sends the batch again after %s", async (_name, reply) => {
  const { reports, calls } = await oneAgain(reply);
  expect(calls).toHaveLength(2);
  expect(calls[1]?.body).toBe(calls[0]?.body);
  expect(reports.failures).toEqual([]);
});

// As one, with a fake clock that passes the wait to try again.
async function oneAgain(reply: Reply, config: Config = {}) {
  useClock();
  const reports = collect();
  const { fetch, calls } = scripted([reply]);
  const client = make({ fetch, onError: reports.onError, ...config });
  client.record(event, { dedupeKey: "k" });
  const flushed = client.flush();
  await advance(1000);
  await flushed;
  return { reports, calls, client };
}

test.each([408, 429, 500, 503, 599])(
  "sends again after status %i",
  async (status) => {
    const { reports, calls } = await oneAgain(status);
    expect(calls).toHaveLength(2);
    expect(reports.failures).toEqual([]);
  },
);

test.each([
  [201, "recordlark: the service answered with status 201"],
  [204, "recordlark: the service answered with status 204"],
  [400, "recordlark: the service could not read the batch"],
  [401, "recordlark: API key refused"],
  [403, "recordlark: the service answered with status 403"],
  [404, "recordlark: the service answered with status 404"],
  [413, "recordlark: the service answered with status 413"],
  [422, "recordlark: the service answered with status 422"],
])("drops the batch after status %i", async (status, message) => {
  const { reports, calls, client } = await one([status]);
  expect(reports.messages()).toEqual([message]);
  expect(calls).toHaveLength(1);
  expect(client.notSaved()).toBe(1);
});

const redirect =
  "recordlark: the service answered with a redirect, which is not followed; check URL";

test.each([301, 302, 303, 307, 308])(
  "does not follow a redirect of status %i",
  async (status) => {
    const second = await service();
    for (const location of [`${second.url}/v1/events/batch`, "/elsewhere"]) {
      const first = await service([{ status, headers: { location } }]);
      const reports = collect();
      const client = make({ url: first.url, onError: reports.onError });
      client.record(event);
      await client.flush().catch(() => {});
      expect(reports.messages()).toEqual([redirect]);
      expect(first.requests).toHaveLength(1);
    }
    expect(second.requests).toHaveLength(0);
  },
);

test("takes an opaqueredirect of the app's fetch as a redirect", async () => {
  const opaque: Reply = () =>
    Promise.resolve({
      status: 0,
      type: "opaqueredirect",
      text: () => Promise.resolve(""),
    });
  const { reports } = await one([opaque]);
  expect(reports.messages()).toEqual([redirect]);
});

test("cancels a body it does not read", async () => {
  const cancel = vi.fn(() => Promise.reject(new Error("MARKER")));
  const answer: Reply = () =>
    Promise.resolve({
      status: 404,
      body: { cancel },
      text: () => Promise.reject(new Error("read")),
    });
  await one([answer]);
  expect(cancel).toHaveBeenCalledOnce();
});

const noAnswers: [string, Reply][] = [
  ["throws", "throw"],
  ["rejects", () => Promise.reject(new Error("MARKER"))],
  ["gives undefined", () => Promise.resolve(undefined as never)],
  ["gives null", () => Promise.resolve(null as never)],
  ["gives {}", () => Promise.resolve({} as never)],
  ["gives Response.error()", () => Promise.resolve(Response.error())],
];
test.each(noAnswers)(
  "sends again after a fetch that %s",
  async (_name, reply) => {
    const { reports, calls } = await oneAgain(reply);
    expect(calls).toHaveLength(2);
    expect(reports.failures).toEqual([]);
  },
);

test("gives a request 60 s, also when fetch ignores the signal", async () => {
  useClock();
  const { fetch, calls } = scripted(["hang"]);
  const client = make({ fetch });
  client.record(event);
  const flushed = client.flush();
  await advance(59_999);
  expect(calls[0]?.init.signal.aborted).toBe(false);
  await advance(1);
  expect(calls[0]?.init.signal.aborted).toBe(true);
  await advance(1000);
  await flushed;
  expect(calls).toHaveLength(2);
});

test("sends again when no server answers", async () => {
  const gone = await service();
  await new Promise((resolve) => gone.server.close(resolve));
  useClock();
  const send = vi.spyOn(globalThis, "fetch");
  const reports = collect();
  const client = make({ url: gone.url, onError: reports.onError });
  client.record(event);
  const flushed = rejection(client.flush({ timeout: 5000 }));
  await until(() => send.mock.settledResults[0]?.type === "rejected");
  await advance(1000);
  expect(send).toHaveBeenCalledTimes(2);
  await advance(4000);
  expect((await flushed).message).toContain("not yet answered");
  expect(reports.failures).toEqual([]);
});

test("looks up globalThis.fetch at each request, and calls fetch without a this", async () => {
  const seen: unknown[] = [];
  const spy = function (this: unknown, ...args: Parameters<Fetch>) {
    seen.push(this);
    return scripted().fetch(...args);
  };
  const reports = collect();
  const client = make({ onError: reports.onError });
  const own = make({ fetch: spy });
  vi.spyOn(globalThis, "fetch").mockImplementation(spy as never);
  client.record(event);
  own.record(event);
  await client.flush();
  await own.flush();
  expect(seen).toHaveLength(2);
  expect(seen[1]).toBeUndefined();
});

describe("over HTTP", () => {
  test.each([
    ["", "/v1/events/batch"],
    ["/", "/v1/events/batch"],
    ["/base/path/", "/base/path/v1/events/batch"],
    ["/base?x=1#part", "/base/v1/events/batch?x=1"],
  ])("the request for the address path %j", async (suffix, path) => {
    const server = await service();
    const client = make({ url: server.url + suffix });
    client.record(
      {
        action: "<a&b>",
        actor: { id: "u" },
        metadata: { raw: JSON.rawJSON('"1.50"') },
      },
      { dedupeKey: 'say "hi" to Zoë' },
    );
    await client.flush();
    expect(server.requests).toHaveLength(1);
    const [request] = server.requests;
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe(path);
    const names = request!.rawHeaders
      .filter((_value, i) => i % 2 === 0)
      .map((name) => name.toLowerCase());
    for (const name of ["authorization", "content-type", "recordlark-sdk"]) {
      expect(names.filter((other) => other === name)).toHaveLength(1);
    }
    expect(request?.headers["authorization"]).toBe(`Bearer ${apiKey}`);
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.headers["recordlark-sdk"]).toBe(`node/${version}`);
    expect(request?.body).toBe(
      '{"events":[{"dedupeKey":"say \\"hi\\" to Zoë","event":' +
        '{"action":"<a&b>","actor":{"id":"u"},"metadata":{"raw":"1.50"}}}]}',
    );
    expect(keys(request!)).toEqual(['say "hi" to Zoë']);
  });
});

describe("secrets", () => {
  const forms = (error: Error) =>
    [
      String(error),
      error.stack,
      JSON.stringify(error),
      inspect(error, { showHidden: true, depth: Infinity }),
    ].join("\n");

  const secret = { action: "a", actor: { id: "EVENT-VALUE" } };
  const answers: [string, Reply][] = [
    [
      "a refusal",
      results({
        status: "refused",
        reason: "invalid",
        message: "MARKER",
        errors: { [`field ${apiKey}`]: `is ${apiKey} ${apiKey}` },
      }),
    ],
    ["a status", { status: 400, body: `{"message":"MARKER ${apiKey}"}` }],
    [
      "a usage limit",
      results({
        status: "refused",
        reason: "limit",
        message: `MARKER ${apiKey}`,
      }),
    ],
    [
      "a 402 for the batch",
      { status: 402, body: `{"message":"MARKER ${apiKey}","reason":"limit"}` },
    ],
    [
      "an error of fetch",
      () => Promise.reject(new Error(`MARKER ${apiKey} EVENT-VALUE`)),
    ],
  ];

  test.each(answers)("are not in the report of %s", async (_name, reply) => {
    useClock();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const reports = collect();
    const { fetch } = scripted([], reply);
    const clients = [
      make({ fetch, onError: reports.onError }),
      make({ fetch, onError: undefined as never }),
    ];
    const errors: Error[] = [];
    for (const client of clients) {
      client.record(secret, { dedupeKey: "DEDUPE-VALUE" });
      client.close({ timeout: 5000 }).catch((error: Error) => {
        errors.push(error);
      });
    }
    await advance(5000);
    const text = [
      ...errors.map(forms),
      ...reports.failures.map((failure) => forms(failure.error)),
      ...log.mock.calls.map((call) => call.join(" ")),
    ].join("\n");
    expect(errors).toHaveLength(2);
    for (const part of [
      "SECRET",
      "MARKER",
      "DEDUPE-VALUE",
      "EVENT-VALUE",
      "audit.example",
    ]) {
      // The stack of an error names this file and no value of it.
      expect(text).not.toContain(part);
    }
  });
});
