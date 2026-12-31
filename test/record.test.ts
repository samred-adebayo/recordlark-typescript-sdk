import { expect, test } from "vite-plus/test";

import type { Event } from "../src/event.js";
import {
  advance,
  collect,
  event,
  keys,
  make,
  results,
  saved,
  scripted,
  settle,
  thrown,
  useClock,
} from "./fakes.js";

const bad = { action: "", actor: { id: "u" } };

test("record returns nothing, before fetch is called", async () => {
  const { fetch, calls } = scripted();
  const client = make({ fetch });
  for (let i = 0; i < 100; i++) {
    expect((client.record as (e: Event) => unknown).call(client, event)).toBe(
      undefined,
    );
  }
  expect(calls).toHaveLength(0);
  await settle();
  expect(calls).toHaveLength(1);
});

test("throws refused, then closed, then full", async () => {
  const { fetch } = scripted([], "hang");
  const client = make({ fetch, maxWaiting: 1 });
  client.record(event);
  expect(thrown(() => client.record(bad)).name).toBe("RefusedError");
  expect(thrown(() => client.record(event))).toMatchObject({
    name: "FullError",
    message: "recordlark: too many events are waiting",
  });
  client.close({ timeout: 1000 }).catch(() => {});
  expect(thrown(() => client.record(bad)).name).toBe("RefusedError");
  expect(thrown(() => client.record(event))).toMatchObject({
    name: "ClosedError",
    message: "recordlark: the client is closed",
  });
});

test("takes 10,000 events and no more", () => {
  const { fetch } = scripted([], "hang");
  const client = make({ fetch });
  for (let i = 0; i < 10_000; i++) client.record(event);
  expect(thrown(() => client.record(event)).name).toBe("FullError");
  expect(client.notSaved()).toBe(1);
});

test("sends the event as it was at the call", async () => {
  const { fetch, calls } = scripted();
  const client = make({ fetch });
  const changing = { action: "before", actor: { id: "u" } };
  client.record(changing, { dedupeKey: "k" });
  changing.action = "after";
  changing.actor.id = "other";
  await client.flush();
  expect(calls[0]?.body).toBe(
    '{"events":[{"dedupeKey":"k","event":{"action":"before","actor":{"id":"u"}}}]}',
  );
});

test("off takes events past maxWaiting and sends nothing", async () => {
  const { fetch, calls } = scripted();
  const client = make({ fetch, off: true, maxWaiting: 1 });
  for (let i = 0; i < 3; i++) client.record(event);
  expect(thrown(() => client.record(bad)).name).toBe("RefusedError");
  expect(
    thrown(() => client.record(event, { dedupeKey: null as never })).name,
  ).toBe("RefusedError");
  await client.flush();
  await client.close();
  expect(thrown(() => client.record(event)).name).toBe("ClosedError");
  expect(calls).toHaveLength(0);
});

test("reports the action that was sent when toJSON replaces it", async () => {
  const reports = collect();
  const { fetch, calls } = scripted([results({ status: "refused" })]);
  const client = make({ fetch, onError: reports.onError });
  const replaced = {
    action: "own",
    actor: { id: "u" },
    toJSON: () => ({ action: "replaced", actor: { id: "u" } }),
  };
  client.record(replaced, { dedupeKey: "k" });
  await client.flush().catch(() => {});
  expect(calls[0]?.body).toContain('"action":"replaced"');
  expect(reports.failures).toMatchObject([
    { action: "replaced", dedupeKey: "k" },
  ]);
});

test.each([undefined, null])(
  "refuses an event whose toJSON gives %s",
  (value) => {
    const client = make({ fetch: scripted().fetch });
    const gone = { ...event, toJSON: () => value };
    expect(thrown(() => client.record(gone)).name).toBe("RefusedError");
    const actionGone = { ...event, action: { toJSON: () => value } };
    expect(thrown(() => client.record(actionGone as never)).message).toContain(
      "action is required",
    );
    expect(client.notSaved()).toBe(2);
  },
);

test.each([
  ["an unknown name", { dedupekey: "MARKER" }, "dedupekey"],
  ["not an object", "MARKER", "options"],
  ["null", null, "options"],
  ["a list", [], "options"],
  ["a key that is a number", { dedupeKey: 12 }, "dedupeKey"],
  ["a key that is null", { dedupeKey: null }, "dedupeKey"],
  ["a lone surrogate", { dedupeKey: "MARKER\uD800" }, "dedupeKey"],
  ["U+0000", { dedupeKey: "MARKER\u0000" }, "dedupeKey"],
  ["a timeout", { timeout: 1 }, "timeout"],
  [
    "a getter that throws",
    {
      get dedupeKey(): string {
        throw new Error("MARKER");
      },
    },
    "options",
  ],
])("refuses options with %s", (_name, options, field) => {
  const client = make({ fetch: scripted().fetch });
  const error = thrown(() => client.record(event, options as never));
  expect(error.name).toBe("RefusedError");
  expect(Object.keys((error as unknown as { fields: object }).fields)).toEqual([
    field,
  ]);
  expect(error.message).not.toContain("MARKER");
  expect(client.notSaved()).toBe(1);
});

test("makes a key when none is given", async () => {
  const { fetch, calls } = scripted();
  const client = make({ fetch });
  client.record(event);
  client.record(event, {});
  client.record(event, { dedupeKey: "" });
  client.record(event, { dedupeKey: undefined as never });
  await client.flush();
  const made = keys(calls[0] ?? { body: "" });
  expect(new Set(made).size).toBe(4);
  for (const key of made) expect(key).toMatch(/^[0-9a-f-]{36}$/);
});

test("counts what was not saved, as the Go SDK does", async () => {
  const reports = collect();
  const counts: number[] = [];
  const { fetch, state } = scripted([
    results(
      saved,
      { status: "refused", reason: "conflict" },
      { status: "refused" },
    ),
  ]);
  const client = make({
    fetch,
    maxWaiting: 3,
    onError: (failure) => {
      counts.push(client.notSaved());
      reports.onError(failure);
    },
  });
  expect(client.notSaved()).toBe(0);
  thrown(() => client.record(bad));
  expect(client.notSaved()).toBe(1);
  for (let i = 0; i < 3; i++) client.record(event);
  thrown(() => client.record(event));
  expect(client.notSaved()).toBe(2);
  await expect(client.flush()).rejects.toThrow(": 2");
  expect(client.notSaved()).toBe(4);
  expect(counts).toEqual([4, 4]);
  state.always = "hang";
  client.record(event);
  await expect(client.close({ timeout: 0 })).rejects.toThrow(": 1");
  expect(client.notSaved()).toBe(5);
  expect(counts).toEqual([4, 4, 5]);
  thrown(() => client.record(event));
  expect(client.notSaved()).toBe(6);
});

test("a duplicate adds nothing to notSaved", async () => {
  const { fetch } = scripted([results({ status: "duplicate" })]);
  const client = make({ fetch });
  client.record(event);
  await client.flush();
  expect(client.notSaved()).toBe(0);
});

test("counts a refused event and a closed client when off", async () => {
  const client = make({ off: true });
  client.record(event);
  expect(client.notSaved()).toBe(0);
  thrown(() => client.record(bad));
  expect(client.notSaved()).toBe(1);
  await client.close();
  thrown(() => client.record(event));
  expect(client.notSaved()).toBe(2);
});

test("sends nothing before its time", async () => {
  useClock();
  const { fetch, calls } = scripted();
  const client = make({ fetch });
  client.record(event);
  await advance(999);
  expect(calls).toHaveLength(0);
  await advance(1);
  expect(calls).toHaveLength(1);
});

test("hides the names of the redact setting in what is sent", async () => {
  const { fetch, calls } = scripted();
  const client = make({ fetch, redact: ["iban"] });
  const changed = { ...event, metadata: { iban: "HIDE-ME" } };
  client.record(changed);
  await client.recordAndWait(changed);
  await client.flush();
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(call.body).toContain("[redacted]");
    expect(call.body).not.toContain("HIDE-ME");
  }
});
