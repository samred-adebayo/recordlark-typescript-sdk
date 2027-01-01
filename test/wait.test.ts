import { inspect } from "node:util";

import { describe, expect, test, vi } from "vite-plus/test";

import { version } from "../src/send.js";
import {
  advance,
  apiKey,
  collect,
  event,
  make,
  receipt,
  rejection,
  scripted,
  service,
  settle,
  useClock,
  type Reply,
} from "./fakes.js";

const saved = { id: "evt_1", sequence: 7, hash: "h1" };
const notConfirmed = "recordlark: the event was not confirmed as saved: ";
const redirect = `${notConfirmed}the service answered with a redirect, which is not followed; check URL`;

const ok = (status: number, data: unknown): Reply => ({
  status,
  body: JSON.stringify({ data }),
});

test.each([200, 201])("gives what was saved on %i", async (status) => {
  const { fetch, calls } = scripted([ok(status, receipt)]);
  const client = make({ fetch });
  await expect(client.recordAndWait(event)).resolves.toStrictEqual(saved);
  expect(calls).toHaveLength(1);
  expect(client.notSaved()).toBe(0);
});

test.each<[string, Reply]>([
  ["no answer", "throw"],
  ["408", 408],
  ["429", 429],
  ["500", 500],
  ["599", 599],
  ["an empty 200", { status: 200 }],
  ["HTML", { status: 200, body: "<html>" }],
  ["no id", ok(200, { ...receipt, id: "" })],
  ["no hash", ok(200, { ...receipt, integrity: { hash: "" } })],
  ["a sequence of 0", ok(200, { ...receipt, sequence: 0 })],
  ["a sequence that is text", ok(200, { ...receipt, sequence: "7" })],
  ["a fetch that gives undefined", () => Promise.resolve(undefined as never)],
  ["a fetch that gives {}", () => Promise.resolve({} as never)],
])("tries again after %s, with the same request", async (_name, reply) => {
  useClock();
  const { fetch, calls } = scripted([reply]);
  const client = make({ fetch });
  const waiting = client.recordAndWait(event);
  await advance(100);
  await expect(waiting).resolves.toEqual(saved);
  expect(calls).toHaveLength(2);
  expect(calls[1]?.body).toBe(calls[0]?.body);
  expect(calls[1]?.headers).toEqual(calls[0]?.headers);
});

test("tries at 0, 100, 300, 700, 1500, 2500, 3500 and 4500 ms", async () => {
  useClock();
  const { fetch, calls } = scripted([], 503);
  const reports = collect();
  const client = make({ fetch, onError: reports.onError });
  const start = performance.now();
  let done = false;
  const error = rejection(client.recordAndWait(event)).finally(() => {
    done = true;
  });
  await advance(4999);
  expect(done).toBe(false);
  await advance(1);
  expect(await error).toMatchObject({
    name: "NotConfirmedError",
    message: `${notConfirmed}the time is over; the last try got status 503`,
  });
  expect(calls.map((call) => call.at - start)).toEqual([
    0, 100, 300, 700, 1500, 2500, 3500, 4500,
  ]);
  expect(client.notSaved()).toBe(1);
  await advance(60_000);
  expect(calls).toHaveLength(8);
  expect(reports.failures).toEqual([]);
});

test.each([
  ["waitTimeout", { waitTimeout: 200 }, {}, 200],
  ["a shorter timeout", { waitTimeout: 200 }, { timeout: 50 }, 50],
  ["a longer timeout", { waitTimeout: 200 }, { timeout: 7000 }, 7000],
])("ends after %s", async (_name, config, options, ms) => {
  useClock();
  const { fetch, calls } = scripted([], "hang");
  const client = make({ fetch, ...config });
  let done = false;
  const error = rejection(client.recordAndWait(event, options)).finally(() => {
    done = true;
  });
  await advance(ms - 1);
  expect(done).toBe(false);
  await advance(1);
  expect((await error).message).toBe(
    `${notConfirmed}the time is over; the last try got no answer`,
  );
  expect(calls[0]?.init.signal.aborted).toBe(true);
});

test("a timeout of 0 sends nothing", async () => {
  const { fetch, calls } = scripted();
  const client = make({ fetch });
  const error = await rejection(client.recordAndWait(event, { timeout: 0 }));
  expect(error.message).toBe(`${notConfirmed}the time is over`);
  expect(calls).toHaveLength(0);
});

test.each([
  [
    422,
    '{"errors":{"actor.id":"is bad","Idempotency-Key":"is too long"}}',
    "actor.id is bad; dedupeKey is too long",
  ],
  [422, "<html>", "the service says the event is not valid"],
  [422, '{"errors":[]}', "the service says the event is not valid"],
  [409, "", "the dedupe key was used for an event with other content"],
  [401, "", "the service refused the API key"],
  [400, "", "the service could not read the event"],
  [402, '{"message":"MARKER","reason":"limit"}', "a usage limit is reached"],
])("refuses on status %i with %j", async (status, body, text) => {
  const { fetch, calls } = scripted([{ status, body: body || undefined! }]);
  const reports = collect();
  const client = make({ fetch, onError: reports.onError });
  const error = await rejection(client.recordAndWait(event));
  expect(error).toMatchObject({
    name: "RefusedError",
    message: `event refused: ${text}`,
  });
  expect(client.notSaved()).toBe(1);
  expect(calls).toHaveLength(1);
  expect(reports.failures).toEqual([]);
});

test.each([
  [404, `${notConfirmed}the last try got status 404`],
  [204, `${notConfirmed}the last try got status 204`],
  [302, redirect],
])("is not confirmed at once on status %i", async (status, message) => {
  const { fetch, calls } = scripted([status]);
  const client = make({ fetch });
  const error = await rejection(client.recordAndWait(event));
  expect(error).toMatchObject({ name: "NotConfirmedError", message });
  expect(calls).toHaveLength(1);
});

const notALimit = `${notConfirmed}the last try got status 402`;

test.each([
  [402, ""],
  [402, '{"message":"elsewhere"}'],
  [402, '{"message":"limit","reason":"elsewhere"}'],
  [402, '{"reason":"Limit"}'],
  [402, '{"reason":["limit"]}'],
  [402, '{"data":{"reason":"limit"}}'],
  [402, '{"reason":"limit"'],
  [402, "<p>limit</p>"],
  [402, "null"],
  [402, "[]"],
  [402, '"limit"'],
  [403, '{"reason":"limit"}'],
])("status %i with %j is not a usage limit", async (status, body) => {
  const { fetch, calls } = scripted([{ status, body: body || undefined! }]);
  const client = make({ fetch });
  const error = await rejection(client.recordAndWait(event));
  expect(error).toMatchObject({
    name: "NotConfirmedError",
    message: `${notConfirmed}the last try got status ${status}`,
  });
  expect(calls).toHaveLength(1);
});

// An answer of 402 of an app's own fetch, with this text().
const limitAnswer =
  (text: () => Promise<string>): Reply =>
  () =>
    Promise.resolve({ status: 402, text });

test.each<[string, () => Promise<string>]>([
  [
    "throws",
    () => {
      throw new Error("MARKER");
    },
  ],
  ["rejects", () => Promise.reject(new Error("MARKER"))],
  ["gives no text", () => Promise.resolve({ reason: "limit" } as never)],
])("ends at once on a 402 whose text() %s", async (_name, text) => {
  const { fetch, calls } = scripted([limitAnswer(text)]);
  const client = make({ fetch });
  const error = await rejection(client.recordAndWait(event));
  expect(error).toMatchObject({
    name: "NotConfirmedError",
    message: notALimit,
  });
  expect(calls).toHaveLength(1);
});

test.each([
  ["the timeout", 200, 200],
  ["60 seconds of a longer timeout", 120_000, 60_000],
])("a 402 body that never ends ends at %s", async (_name, timeout, ms) => {
  useClock();
  const never = () => new Promise<string>(() => {});
  const { fetch, calls } = scripted([limitAnswer(never)]);
  const client = make({ fetch });
  let done = false;
  const error = rejection(client.recordAndWait(event, { timeout })).finally(
    () => {
      done = true;
    },
  );
  await advance(ms - 1);
  expect(done).toBe(false);
  await advance(1);
  expect(await error).toMatchObject({
    name: "NotConfirmedError",
    message: notALimit,
  });
  await advance(timeout);
  expect(calls).toHaveLength(1);
});

test("rejects a refused event, wrong options and a closed client", async () => {
  const { fetch, calls } = scripted();
  const client = make({ fetch });
  for (const [refused, options] of [
    [{ action: "", actor: { id: "u" } }, {}],
    [event, { dedupeKey: null }],
    [event, { timeout: -1 }],
    [event, { timeout: "5" }],
    [event, { other: 1 }],
  ]) {
    const error = await rejection(
      client.recordAndWait(refused as never, options as never),
    );
    expect(error.name).toBe("RefusedError");
  }
  expect(client.notSaved()).toBe(5);
  await client.close();
  const error = await rejection(client.recordAndWait(event));
  expect(error.name).toBe("ClosedError");
  expect(client.notSaved()).toBe(6);
  expect(calls).toHaveLength(0);
});

test("goes on when close is called", async () => {
  useClock();
  const { fetch } = scripted([503]);
  const client = make({ fetch });
  const waiting = client.recordAndWait(event);
  await client.close();
  await advance(100);
  await expect(waiting).resolves.toEqual(saved);
});

test("off gives an empty Saved and sends nothing", async () => {
  const { fetch, calls } = scripted();
  const client = make({ fetch, off: true });
  await expect(client.recordAndWait(event)).resolves.toEqual({
    id: "",
    sequence: 0,
    hash: "",
  });
  expect(client.notSaved()).toBe(0);
  for (const dedupeKey of ["a\tb", "a\nb", "a\u007f", " a", "a "]) {
    const error = await rejection(client.recordAndWait(event, { dedupeKey }));
    expect(error.message).toBe(
      "event refused: dedupeKey must not hold a control character, or begin or end with a space",
    );
  }
  expect(client.notSaved()).toBe(5);
  await client.close();
  await expect(client.recordAndWait(event)).rejects.toThrow("closed");
  expect(calls).toHaveLength(0);
});

describe("over HTTP", () => {
  test("sends one event, with the key as UTF-8", async () => {
    const server = await service();
    const client = make({ url: `${server.url}/base` });
    await client.recordAndWait(event, { dedupeKey: "Zoë 東京" });
    const [request] = server.requests;
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/base/v1/events");
    expect(request?.body).toBe('{"action":"user.login","actor":{"id":"u1"}}');
    expect(request?.headers["authorization"]).toBe(`Bearer ${apiKey}`);
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.headers["recordlark-sdk"]).toBe(`node/${version}`);
    const header = request?.headers["idempotency-key"] as string;
    expect(Buffer.from(header, "latin1").toString("utf8")).toBe("Zoë 東京");
  });

  test("rejects with a RefusedError when a usage limit is reached", async () => {
    const server = await service([
      { status: 402, body: '{"message":"MARKER","reason":"limit"}' },
    ]);
    const client = make({ url: server.url });
    const error = await rejection(client.recordAndWait(event));
    expect(error).toMatchObject({
      name: "RefusedError",
      message: "event refused: a usage limit is reached",
      reason: "a usage limit is reached",
      fields: {},
    });
    expect(server.requests).toHaveLength(1);
    expect(client.notSaved()).toBe(1);
  });

  test("gives up on a 402 body that never ends", async () => {
    const server = await service([
      { status: 402, body: '{"reason":"limit"}', unfinished: true },
    ]);
    const client = make({ url: server.url });
    const error = await rejection(
      client.recordAndWait(event, { timeout: 500 }),
    );
    expect(error).toMatchObject({
      name: "NotConfirmedError",
      message: notALimit,
    });
    expect(server.requests).toHaveLength(1);
  });

  test.each([301, 302, 303, 307, 308])(
    "does not follow a redirect of status %i",
    async (status) => {
      const second = await service();
      for (const location of [`${second.url}/v1/events`, "/elsewhere"]) {
        const first = await service([{ status, headers: { location } }]);
        const client = make({ url: first.url });
        const error = await rejection(client.recordAndWait(event));
        expect(error.message).toBe(redirect);
        expect(first.requests).toHaveLength(1);
      }
      expect(second.requests).toHaveLength(0);
    },
  );
});

test("no error holds a secret", async () => {
  useClock();
  const log = vi.spyOn(console, "error");
  const secret = { action: "a", actor: { id: "EVENT-VALUE" } };
  const errors: Error[] = [];
  const replies: Reply[] = [
    {
      status: 422,
      body: JSON.stringify({
        message: "MARKER",
        errors: { [`field ${apiKey}`]: `is ${apiKey}` },
      }),
    },
    { status: 404, body: `MARKER ${apiKey}` },
    { status: 402, body: `{"message":"MARKER ${apiKey}","reason":"limit"}` },
    { status: 402, body: `{"message":"MARKER ${apiKey}","reason":"other"}` },
    () => Promise.reject(new Error(`MARKER ${apiKey} EVENT-VALUE`)),
  ];
  for (const reply of replies) {
    const client = make({ fetch: scripted([], reply).fetch });
    client
      .recordAndWait(secret, { dedupeKey: "DEDUPE-VALUE" })
      .catch((error: Error) => errors.push(error));
  }
  await advance(5000);
  await settle();
  expect(errors).toHaveLength(5);
  for (const error of errors) {
    const text = [
      String(error),
      error.stack,
      JSON.stringify(error),
      inspect(error, { showHidden: true, depth: Infinity }),
    ].join("\n");
    for (const part of ["SECRET", "MARKER", "DEDUPE-VALUE", "EVENT-VALUE"]) {
      expect(text).not.toContain(part);
    }
  }
  expect(log).not.toHaveBeenCalled();
});

describe("timers", () => {
  test("one is ref'd while recordAndWait is pending, and none after", async () => {
    useClock();
    const timers: NodeJS.Timeout[] = [];
    const cleared = new Set<unknown>();
    const set = globalThis.setTimeout as (
      run: () => void,
      ms: number,
    ) => NodeJS.Timeout;
    const clear = globalThis.clearTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms: number,
    ) => {
      const timer = set(() => {
        cleared.add(timer);
        run();
      }, ms);
      timers.push(timer);
      return timer;
    }) as never);
    vi.spyOn(globalThis, "clearTimeout").mockImplementation(((
      timer: NodeJS.Timeout,
    ) => {
      cleared.add(timer);
      clear(timer);
    }) as never);
    const refs = () =>
      timers.filter((timer) => !cleared.has(timer)).map((t) => t.hasRef());

    const { fetch } = scripted([503, "hang"]);
    const client = make({ fetch });
    const waiting = rejection(client.recordAndWait(event));
    await advance(50);
    expect(refs()).toContain(true); // the wait between two tries
    await advance(100);
    expect(refs()).toContain(true); // the request
    await advance(5000);
    await waiting;
    expect(refs()).toEqual([]);
  });
});
