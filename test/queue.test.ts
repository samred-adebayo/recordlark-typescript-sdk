import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vite-plus/test";

import { encodeEvent } from "../src/encode.js";
import { Queue } from "../src/queue.js";
import {
  advance,
  collect,
  event,
  keys,
  make,
  rejection,
  results,
  saved,
  scripted,
  settle,
  thrown,
  useClock,
  type Reply,
} from "./fakes.js";

// No test here may leave a rejection that nobody handles.
const unhandled: unknown[] = [];
const note = (reason: unknown) => unhandled.push(reason);
beforeEach(() => {
  process.on("unhandledRejection", note);
  useClock();
});
afterEach(async () => {
  await settle();
  process.off("unhandledRejection", note);
  expect(unhandled.splice(0)).toEqual([]);
});

const limit = 6_553_600;
const refused = { status: "refused", reason: "too_large" };

function record(client: ReturnType<typeof make>, count: number, from = 0) {
  for (let i = from; i < from + count; i++) {
    client.record(event, { dedupeKey: `k${i}` });
  }
}

describe("batches", () => {
  test("99 events wait 1 s, and the 100th sends them at once", async () => {
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    record(client, 99);
    await advance(999);
    expect(calls).toHaveLength(0);
    client.record(event);
    await advance(0);
    expect(calls).toHaveLength(1);
    expect(keys(calls[0]!)).toHaveLength(100);

    record(client, 99);
    await advance(999);
    expect(calls).toHaveLength(1);
    await advance(1);
    expect(keys(calls[1]!)).toHaveLength(99);
  });

  test("1,050 events go as 500, 500 and, after 1 s, 50", async () => {
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    record(client, 1050);
    await advance(0);
    expect(calls.map((call) => keys(call).length)).toEqual([500, 500]);
    await advance(1000);
    expect(calls.map((call) => keys(call).length)).toEqual([500, 500, 50]);
    expect(keys(calls[0]!)[0]).toBe("k0");
    expect(keys(calls[2]!)[49]).toBe("k1049");
  });

  test("an event recorded during a request is timed from its arrival", async () => {
    let answer = () => {};
    const slow: Reply = () =>
      new Promise((resolve) => {
        answer = () =>
          resolve(new Response(JSON.stringify({ data: { results: [saved] } })));
      });
    const { fetch, calls } = scripted([slow]);
    const client = make({ fetch });
    record(client, 1);
    await advance(1000);
    record(client, 1, 1);
    await advance(400);
    answer();
    await advance(599);
    expect(calls).toHaveLength(1);
    await advance(1);
    expect(calls).toHaveLength(2);
  });

  const bytes = (text: string) => Buffer.byteLength(text);
  const share = (key: string, json: string) =>
    bytes(`{"dedupeKey":${JSON.stringify(key)},"event":${json}}`);

  test("large events are split so that no body is too large", async () => {
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    const large = { ...event, metadata: { blob: "x".repeat(65_430) } };
    for (let i = 0; i < 100; i++) client.record(large);
    await client.flush();
    expect(calls.map((call) => keys(call).length)).toEqual([99, 1]);
    for (const call of calls)
      expect(bytes(call.body)).toBeLessThanOrEqual(limit);
  });

  test.each([
    [0, [2]],
    [1, [1, 1]],
  ])("a body of the limit plus %i bytes", async (extra, sizes) => {
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    const json = encodeEvent(event);
    // 13 bytes are around the events, and a comma is between them.
    const rest = limit - 13 - 1 - share("b", json) - share("", json);
    client.record(event, { dedupeKey: "a".repeat(rest + extra) });
    client.record(event, { dedupeKey: "b" });
    await client.flush();
    expect(calls.map((call) => keys(call).length)).toEqual(sizes);
    if (extra === 0) expect(bytes(calls[0]!.body)).toBe(limit);
  });

  test.each([
    ["a quote", '"', 1_700_000],
    ["U+0001", "\u0001", 600_000],
    ["a character of three bytes", "東", 1_200_000],
  ])("counts a key with %s as it is sent", async (_name, char, count) => {
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    client.record(event, { dedupeKey: char.repeat(count) });
    client.record(event, { dedupeKey: char.repeat(count) });
    await client.flush();
    expect(calls).toHaveLength(2);
    for (const call of calls)
      expect(bytes(call.body)).toBeLessThanOrEqual(limit);
  });

  test("a very long key goes alone, and a 413 loses only its event", async () => {
    const reports = collect();
    const long = "k".repeat(7_000_000);
    const { fetch, calls } = scripted([], (call) =>
      Promise.resolve(
        call.body.length > limit
          ? new Response(null, { status: 413 })
          : new Response(
              JSON.stringify({
                data: { results: keys(call).map(() => saved) },
              }),
            ),
      ),
    );
    const client = make({ fetch, onError: reports.onError });
    client.record(event, { dedupeKey: "a" });
    client.record(event, { dedupeKey: long });
    client.record(event, { dedupeKey: "b" });
    await expect(client.flush()).rejects.toThrow(": 1");
    expect(calls.map((call) => keys(call).length)).toEqual([1, 1, 1]);
    expect(reports.failures).toHaveLength(1);
    expect(reports.failures[0]?.dedupeKey).toBe(long);
    expect(client.notSaved()).toBe(1);
  });
});

describe("try again", () => {
  test("waits 1, 2, 4, 8, 16 and then 30 s with the same bytes", async () => {
    const { fetch, calls, state } = scripted(Array(7).fill(503));
    const client = make({ fetch });
    record(client, 100);
    await advance(91_000);
    expect(calls.map((call) => call.at - calls[0]!.at)).toEqual([
      0, 1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000,
    ]);
    expect(new Set(calls.map((call) => call.body)).size).toBe(1);

    // A success starts the waits again.
    state.replies.push(503);
    record(client, 100, 100);
    await advance(1000);
    expect(calls).toHaveLength(10);
    expect(calls[9]!.at - calls[8]!.at).toBe(1000);
  });

  test("new events do not cut a wait short", async () => {
    const { fetch, calls } = scripted([503]);
    const client = make({ fetch });
    record(client, 1);
    await advance(1000);
    record(client, 200, 1);
    await advance(999);
    expect(calls).toHaveLength(1);
    await advance(1);
    expect(calls[1]?.body).toBe(calls[0]?.body);
  });

  test("an hour of failures loses nothing", async () => {
    const { fetch, calls, state } = scripted([], 503);
    const reports = collect();
    const client = make({ fetch, onError: reports.onError });
    record(client, 3);
    await advance(3_600_000);
    state.always = undefined;
    await advance(30_000);
    expect(keys(calls.at(-1)!)).toEqual(["k0", "k1", "k2"]);
    await client.flush();
    expect(reports.failures).toEqual([]);
    expect(client.notSaved()).toBe(0);
  });
});

describe("flush", () => {
  test("ends at once when nothing waits, and sends a part-filled batch", async () => {
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    await client.flush();
    record(client, 2);
    await client.flush();
    expect(calls).toHaveLength(1);
    record(client, 1, 2);
    await client.flush();
    expect(calls).toHaveLength(2);
  });

  test("cuts a wait of 30 s short", async () => {
    const { fetch, calls, state } = scripted([], 503);
    const client = make({ fetch });
    record(client, 1);
    await advance(62_000);
    const before = calls.length;
    state.always = undefined;
    await client.flush();
    expect(calls).toHaveLength(before + 1);
  });

  test("many flushes cut a wait only once", async () => {
    const { fetch, calls } = scripted([], 503);
    const client = make({ fetch });
    record(client, 1);
    await advance(1000);
    const flushes = [client.flush(), client.flush(), client.flush()];
    for (const flush of flushes) flush.catch(() => {});
    await advance(0);
    expect(calls).toHaveLength(2);
  });

  test("during a request, the next try after it is at once", async () => {
    let answer = () => {};
    const slow: Reply = () =>
      new Promise((resolve) => {
        answer = () => resolve(new Response(null, { status: 503 }));
      });
    const { fetch, calls } = scripted([slow]);
    const client = make({ fetch });
    record(client, 1);
    await advance(1000);
    const flushed = client.flush();
    answer();
    await advance(0);
    await flushed;
    expect(calls).toHaveLength(2);
  });

  test("does not wait for events recorded after the call", async () => {
    const { fetch } = scripted([results(saved)], "hang");
    const client = make({ fetch });
    record(client, 1);
    const flushed = client.flush();
    await advance(0);
    record(client, 1, 1);
    await flushed;
  });

  test("two that overlap both tell of a loss, and the next does not", async () => {
    const { fetch } = scripted([results(refused)]);
    const client = make({ fetch });
    record(client, 1);
    const both = [client.flush(), client.flush()].map(rejection);
    for (const error of await Promise.all(both)) {
      expect(error.message).toBe(
        "recordlark: events lost after they were accepted: 1",
      );
    }
    await client.flush();
    // It still works.
    record(client, 1, 1);
    await client.flush();
  });

  test("tells of losses before the call", async () => {
    const { fetch } = scripted([results(refused)]);
    const client = make({ fetch });
    record(client, 1);
    await advance(1000);
    await expect(client.flush()).rejects.toThrow("accepted: 1");
  });

  test("keeps the events at its limit", async () => {
    const { fetch, state } = scripted([results(refused)], 503);
    const reports = collect();
    const client = make({ fetch, onError: reports.onError });
    record(client, 1);
    await advance(1000);
    record(client, 2, 1);
    const error = rejection(client.flush({ timeout: 50 }));
    await advance(50);
    expect((await error).message).toBe(
      "recordlark: events not yet answered when flush ended: 2",
    );
    await expect(client.flush({ timeout: 0 })).rejects.toThrow(
      "flush ended: 2",
    );
    state.always = undefined;
    await expect(client.flush()).rejects.toThrow("accepted: 1");
    expect(reports.failures).toHaveLength(1);
  });

  test("a flush that waits tells of it when close gives up", async () => {
    const { fetch } = scripted([], "hang");
    const client = make({ fetch });
    record(client, 2);
    const flushed = rejection(client.flush());
    const closed = rejection(client.close({ timeout: 100 }));
    await advance(100);
    expect((await flushed).message).toContain("accepted: 2");
    expect((await closed).message).toContain("close ended: 2");
  });

  test.each([
    [{ timeout: -1 }, "timeout"],
    [{ timeout: "1" }, "timeout"],
    [{ timeout: 2_147_483_648 }, "timeout"],
    [{ timeout: Number.NaN }, "timeout"],
    [{ limit: 1 }, "limit"],
    [null, "options"],
  ])(
    "flush and close reject %j before anything happens",
    async (options, name) => {
      const { fetch, calls } = scripted();
      const client = make({ fetch });
      record(client, 1);
      for (const call of [
        client.flush(options as never),
        client.close(options as never),
      ]) {
        const error = await rejection(call);
        expect(error.name).toBe("Error");
        expect(error.message).toContain(`recordlark: ${name} `);
      }
      await advance(0);
      expect(calls).toHaveLength(0);
      expect(client.notSaved()).toBe(0);
      record(client, 1, 1);
    },
  );
});

describe("close", () => {
  test("with nothing recorded, and a second call", async () => {
    const client = make({ fetch: scripted().fetch });
    const first = client.close();
    expect(client.close()).toBe(first);
    await first;
    await client.flush();
  });

  test("sends what waits, and tells of earlier losses", async () => {
    const { fetch, calls } = scripted([results(refused)]);
    const client = make({ fetch });
    record(client, 1);
    await advance(1000);
    record(client, 1, 1);
    await expect(client.close()).rejects.toThrow(
      "recordlark: events refused or dropped after they were accepted: 1",
    );
    expect(calls).toHaveLength(2);
  });

  test("tells of losses that an ended flush told of", async () => {
    const { fetch } = scripted([results(refused)]);
    const client = make({ fetch });
    record(client, 1);
    await expect(client.flush()).rejects.toThrow("accepted: 1");
    await expect(client.close()).rejects.toThrow(
      "recordlark: events refused or dropped after they were accepted: 1",
    );
  });

  test("counts the losses before and after an ended flush", async () => {
    const { fetch } = scripted([results(refused), results(refused)]);
    const client = make({ fetch });
    record(client, 1);
    await expect(client.flush()).rejects.toThrow("accepted: 1");
    record(client, 1, 1);
    await expect(client.close()).rejects.toThrow(
      "recordlark: events refused or dropped after they were accepted: 2",
    );
  });

  test.each([
    ["a blocked", "hang"],
    ["an always failing", 503],
  ] as const)("ends after 10 s with %s service", async (_name, reply) => {
    const { fetch, calls } = scripted([], reply);
    const reports = collect();
    const client = make({ fetch, onError: reports.onError });
    record(client, 3);
    const first = client.close();
    let done = false;
    const error = rejection(first).finally(() => {
      done = true;
    });
    await advance(9999);
    expect(done).toBe(false);
    await advance(1);
    expect((await error).message).toBe(
      "recordlark: events not confirmed as saved when close ended: 3",
    );
    expect(reports.failures).toEqual([{ error: await error }]);
    expect(reports.failures[0]?.error).toBe(await error);
    expect(client.notSaved()).toBe(3);
    expect(client.close()).toBe(first);
    if (reply === "hang") expect(calls[0]?.init.signal.aborted).toBe(true);
    const sent = calls.length;
    await advance(100_000);
    expect(calls).toHaveLength(sent);
  });

  test("with a timeout of 0 sends nothing", async () => {
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    record(client, 200);
    await expect(client.close({ timeout: 0 })).rejects.toThrow("ended: 200");
    await advance(100_000);
    expect(calls).toHaveLength(0);
  });

  test("ignores an answer that comes after it gave up", async () => {
    let answer = () => {};
    const slow: Reply = () =>
      new Promise((resolve) => {
        answer = () =>
          resolve(
            new Response(JSON.stringify({ data: { results: [refused] } })),
          );
      });
    const { fetch } = scripted([slow]);
    const reports = collect();
    const client = make({ fetch, onError: reports.onError });
    record(client, 1);
    const closed = rejection(client.close({ timeout: 10 }));
    await advance(10);
    await closed;
    answer();
    await advance(0);
    expect(reports.failures).toHaveLength(1);
    expect(client.notSaved()).toBe(1);
  });

  test("during a request that says try again, the next try is at once", async () => {
    let answer = () => {};
    const slow: Reply = () =>
      new Promise((resolve) => {
        answer = () => resolve(new Response(null, { status: 503 }));
      });
    const { fetch, calls } = scripted([slow]);
    const client = make({ fetch });
    record(client, 1);
    await advance(1000);
    const closed = client.close();
    answer();
    await advance(0);
    await closed;
    expect(calls).toHaveLength(2);
  });
});

describe("reports", () => {
  const two = results(refused, refused);

  test.each([
    [
      "throws",
      () => {
        throw new Error("MARKER");
      },
    ],
    ["rejects", () => Promise.reject(new Error("MARKER"))],
  ])("an onError that %s stops nothing", async (_name, onError) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { fetch, calls } = scripted([two]);
    const client = make({ fetch, onError });
    record(client, 2);
    await expect(client.flush()).rejects.toThrow("accepted: 2");
    await settle();
    expect(log.mock.calls).toEqual([
      ["event refused: is larger than 65,536 bytes of JSON"],
      ["event refused: is larger than 65,536 bytes of JSON"],
    ]);
    record(client, 1, 2);
    await client.flush();
    expect(calls).toHaveLength(2);
  });

  test("without onError, one line goes to console.error", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { fetch } = scripted([401]);
    const client = make({ fetch, onError: undefined as never });
    record(client, 1);
    await client.flush().catch(() => {});
    expect(log.mock.calls).toEqual([["recordlark: API key refused"]]);
  });

  test("onError is called without a this", async () => {
    const seen: unknown[] = [];
    const { fetch } = scripted([401]);
    const client = make({
      fetch,
      onError: function (this: unknown) {
        seen.push(this);
      },
    });
    record(client, 1);
    await client.flush().catch(() => {});
    expect(seen).toEqual([undefined]);
  });

  test("onError can record again when the memory was full", async () => {
    const { fetch, calls } = scripted([401]);
    const client = make({
      fetch,
      maxWaiting: 1,
      onError: () => client.record(event, { dedupeKey: "again" }),
    });
    record(client, 1);
    await client.flush().catch(() => {});
    await client.flush();
    expect(keys(calls[1]!)).toEqual(["again"]);
  });

  test("onError can call close", async () => {
    const { fetch } = scripted([two]);
    let closed: Promise<void> | undefined;
    const client = make({
      fetch,
      onError: () => {
        closed ??= client.close();
        closed.catch(() => {});
      },
    });
    record(client, 2);
    await expect(client.flush()).rejects.toThrow("accepted: 2");
    await expect(closed).rejects.toThrow("accepted: 2");
  });

  const logs: [string, unknown][] = [
    [
      "throws",
      () => {
        throw new Error("MARKER");
      },
    ],
    ["rejects", () => Promise.reject(new Error("MARKER"))],
    ["is missing", undefined],
  ];
  const handlers: [string, (() => void) | undefined][] = [
    ["no onError", undefined],
    [
      "an onError that throws",
      () => {
        throw new Error("MARKER");
      },
    ],
  ];
  for (const [how, log] of logs) {
    for (const [which, handler] of handlers) {
      test(`console.error that ${how}, with ${which}`, async () => {
        const real = console.error;
        let lines = 0;
        console.error = (
          typeof log === "function"
            ? () => {
                lines++;
                return (log as () => unknown)();
              }
            : log
        ) as typeof console.error;
        try {
          const { fetch, calls } = scripted([two]);
          const client = make({ fetch, onError: handler as never });
          record(client, 2);
          await expect(client.flush()).rejects.toThrow("accepted: 2");
          if (log !== undefined) expect(lines).toBe(2);
          record(client, 1, 2);
          await client.flush();
          expect(calls).toHaveLength(2);
          expect(client.notSaved()).toBe(2);
          await settle();
        } finally {
          console.error = real;
        }
      });
    }
  }
});

describe("an unexpected error", () => {
  const json = encodeEvent(event);
  const boom = new Error("MARKER");

  test.each([
    [
      "throws",
      () => {
        throw boom;
      },
    ],
    ["rejects", () => Promise.reject(boom)],
    ["gives undefined", () => Promise.resolve(undefined as never)],
  ])("in a send function that %s", async (_name, fail) => {
    const reports = collect();
    let calls = 0;
    const queue = new Queue(
      { off: false, maxWaiting: 2000, onError: reports.onError },
      (batch) => {
        calls++;
        return calls === 1
          ? fail()
          : Promise.resolve(batch.map(() => undefined));
      },
    );
    for (let i = 0; i < 501; i++) queue.add(`k${i}`, json);
    await expect(queue.flush(undefined)).rejects.toThrow("accepted: 500");
    await advance(1000);
    expect(calls).toBe(2);
    expect(reports.failures).toHaveLength(500);
    expect(reports.failures[0]).toMatchObject({
      dedupeKey: "k0",
      action: "user.login",
    });
    expect(new Set(reports.messages())).toEqual(
      new Set([
        "recordlark: an unexpected error in the SDK; the event may not have been saved",
      ]),
    );
    expect(queue.notSaved).toBe(500);
    await expect(queue.close(1000)).rejects.toThrow("accepted: 500");
  });

  // Makes the next setTimeout of 1 s throw, which is how the loop waits.
  function breakTimer() {
    const real = globalThis.setTimeout;
    let broken = false;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      run: () => void,
      ms: number,
    ) => {
      if (ms === 1000 && !broken) {
        broken = true;
        throw boom;
      }
      return real(run, ms);
    }) as typeof setTimeout);
    return () => broken;
  }

  test("when the loop waits for a batch", async () => {
    const broken = breakTimer();
    const { fetch, calls } = scripted();
    const reports = collect();
    const client = make({ fetch, onError: reports.onError });
    record(client, 1);
    await advance(0);
    expect(broken()).toBe(true);
    expect(calls).toHaveLength(0);
    await advance(2000);
    expect(keys(calls[0]!)).toEqual(["k0"]);
    expect(reports.failures).toEqual([]);
  });

  test("when the timer of the loop keeps failing, the next record starts it", async () => {
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation((() => {
      throw boom;
    }) as never);
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    record(client, 1);
    await advance(0);
    spy.mockImplementation(real as never);
    await advance(5000);
    expect(calls).toHaveLength(0);
    record(client, 1, 1);
    await advance(1000);
    expect(keys(calls[0]!)).toEqual(["k0", "k1"]);
  });

  test("when the loop waits to try again, a pending close still settles", async () => {
    const { fetch, calls } = scripted([503]);
    const client = make({ fetch });
    record(client, 100);
    const broken = breakTimer();
    await advance(0);
    expect(broken()).toBe(true);
    expect(calls).toHaveLength(1);
    const closed = client.close();
    await advance(0);
    await closed;
    expect(calls[1]?.body).toBe(calls[0]?.body);
    expect(client.notSaved()).toBe(0);
  });
});

describe("the exit listener", () => {
  test("is one for all clients that hold events", async () => {
    const before = process.listenerCount("exit");
    const clients = Array.from({ length: 20 }, () =>
      make({ fetch: scripted().fetch }),
    );
    expect(process.listenerCount("exit")).toBe(before);
    for (const client of clients) record(client, 1);
    expect(process.listenerCount("exit")).toBe(before + 1);
    await advance(1000);
    expect(process.listenerCount("exit")).toBe(before);
  });

  test("is gone after close, and never there when off", async () => {
    const before = process.listenerCount("exit");
    const client = make({ fetch: scripted([], "hang").fetch });
    record(client, 1);
    await client.close({ timeout: 0 }).catch(() => {});
    expect(process.listenerCount("exit")).toBe(before);
    record(make({ off: true }), 1);
    expect(process.listenerCount("exit")).toBe(before);
  });

  test("is not there while only recordAndWait runs", async () => {
    const before = process.listenerCount("exit");
    const client = make({ fetch: scripted([], "hang").fetch });
    const waiting = rejection(client.recordAndWait(event, { timeout: 10 }));
    expect(process.listenerCount("exit")).toBe(before);
    await advance(10);
    await waiting;
  });
});

// The app's own listeners for the listeners of process. These run at once, when
// the client adds or removes its exit listener.
describe("the app's listeners for listeners", () => {
  const added: [string, (name: string | symbol) => void][] = [];
  function onExitListener(
    on: "newListener" | "removeListener",
    run: () => void,
  ): void {
    const listener = (name: string | symbol) => {
      if (name === "exit") run();
    };
    process.on(on, listener);
    added.push([on, listener]);
  }
  function stopListening(): void {
    for (const [on, listener] of added.splice(0)) process.off(on, listener);
  }
  afterEach(stopListening);
  const fail = () => {
    throw new Error("from the app");
  };

  test("a removeListener that throws leaves flush to settle", async () => {
    const before = process.listenerCount("exit");
    const client = make({ fetch: scripted([results(refused)]).fetch });
    onExitListener("removeListener", fail);
    record(client, 1);
    let outcome = "pending";
    client.flush().then(
      () => (outcome = "resolved"),
      (error: Error) => (outcome = error.message),
    );
    await advance(0);
    await settle();
    expect(outcome).toBe("recordlark: events lost after they were accepted: 1");
    expect(process.listenerCount("exit")).toBe(before);
  });

  test("a removeListener that throws leaves close to settle", async () => {
    const before = process.listenerCount("exit");
    const client = make({ fetch: scripted([], "hang").fetch });
    onExitListener("removeListener", fail);
    record(client, 2);
    let outcome = "pending";
    client.close({ timeout: 10 }).catch((error: Error) => {
      outcome = error.message;
    });
    await advance(10);
    await settle();
    expect(outcome).toBe(
      "recordlark: events not confirmed as saved when close ended: 2",
    );
    expect(process.listenerCount("exit")).toBe(before);
  });

  test("a newListener that throws once does not fail record", async () => {
    const before = process.listenerCount("exit");
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    let thrownOnce = false;
    onExitListener("newListener", () => {
      if (thrownOnce) return;
      thrownOnce = true;
      fail();
    });
    record(client, 1);
    expect(thrownOnce).toBe(true);
    expect(client.notSaved()).toBe(0);
    expect(process.listenerCount("exit")).toBe(before + 1);
    await advance(1000);
    expect(keys(calls[0]!)).toEqual(["k0"]);
    expect(process.listenerCount("exit")).toBe(before);
  });

  test("a newListener that always throws stops no sending", async () => {
    const before = process.listenerCount("exit");
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    onExitListener("newListener", fail);
    record(client, 2);
    expect(client.notSaved()).toBe(0);
    await client.flush();
    expect(calls.map(keys)).toEqual([["k0", "k1"]]);
    stopListening();
    record(client, 1, 2);
    expect(process.listenerCount("exit")).toBe(before + 1);
  });

  test.each([
    ["once", 1, ["k0", "inner1"]],
    ["each time", Infinity, ["k0", "inner1", "inner2"]],
  ])(
    "a newListener that records %s leaves one exit listener",
    async (_name, most, sent) => {
      const before = process.listenerCount("exit");
      const { fetch, calls } = scripted();
      const client = make({ fetch });
      let recorded = 0;
      onExitListener("newListener", () => {
        if (recorded >= most) return;
        recorded++;
        client.record(event, { dedupeKey: `inner${recorded}` });
      });
      record(client, 1);
      expect(process.listenerCount("exit")).toBe(before + 1);
      await advance(1000);
      expect(calls.map(keys)).toEqual([sent]);
      expect(process.listenerCount("exit")).toBe(before);
    },
  );

  test("a newListener that closes leaves no exit listener", async () => {
    const before = process.listenerCount("exit");
    const client = make({ fetch: scripted([], "hang").fetch });
    onExitListener("newListener", () => {
      client.close({ timeout: 0 }).catch(() => {});
    });
    record(client, 1);
    expect(client.notSaved()).toBe(1);
    expect(process.listenerCount("exit")).toBe(before);
  });

  test("a removeListener that records is listened for again", async () => {
    const before = process.listenerCount("exit");
    const { fetch, calls } = scripted();
    const client = make({ fetch });
    let recorded = false;
    onExitListener("removeListener", () => {
      if (recorded) return;
      recorded = true;
      record(client, 1, 1);
    });
    record(client, 1);
    await advance(1000);
    expect(process.listenerCount("exit")).toBe(before + 1);
    await advance(1000);
    expect(calls.map(keys)).toEqual([["k0"], ["k1"]]);
    expect(process.listenerCount("exit")).toBe(before);
  });
});

describe("timers", () => {
  // The timers that are set and not yet run or cleared.
  function watch() {
    const pending = new Set<{ hasRef(): boolean }>();
    for (const [set, clear] of [
      ["setTimeout", "clearTimeout"],
      ["setInterval", "clearInterval"],
    ] as const) {
      const realSet = globalThis[set] as (
        run: () => void,
        ms: number,
      ) => NodeJS.Timeout;
      const realClear = globalThis[clear];
      vi.spyOn(globalThis, set).mockImplementation(((
        run: () => void,
        ms: number,
      ) => {
        const timer = realSet(() => {
          if (set === "setTimeout") pending.delete(timer);
          run();
        }, ms);
        pending.add(timer);
        return timer;
      }) as never);
      vi.spyOn(globalThis, clear).mockImplementation(((
        timer: NodeJS.Timeout,
      ) => {
        pending.delete(timer);
        realClear(timer);
      }) as never);
    }
    return () => [...pending].map((timer) => timer.hasRef());
  }

  test("are unref'd while no promise is pending", async () => {
    const refs = watch();
    const { fetch } = scripted([503, "hang"]);
    const client = make({ fetch });
    record(client, 1);
    await advance(0);
    expect(refs()).toEqual([false]); // the oldest event waits
    await advance(1000);
    expect(refs()).toEqual([false]); // the wait to try again
    await advance(1000);
    expect(refs()).toEqual([false]); // the request
  });

  test.each([
    ["flush", (client: ReturnType<typeof make>) => client.flush()],
    [
      "flush with a limit",
      (client: ReturnType<typeof make>) => client.flush({ timeout: 5000 }),
    ],
    ["close", (client: ReturnType<typeof make>) => client.close()],
  ])("one is ref'd while %s is pending", async (_name, call) => {
    const refs = watch();
    const { fetch, state } = scripted([], 503);
    const client = make({ fetch });
    record(client, 1);
    const pending = call(client);
    await advance(0);
    expect(refs()).toContain(true);
    state.always = undefined;
    await advance(1000);
    await pending;
    expect(refs()).not.toContain(true);
  });
});

test("flush and close work when off", async () => {
  const client = make({ off: true });
  client.record(event);
  await client.flush();
  await client.flush({ timeout: 0 });
  await client.close({ timeout: 0 });
  expect(thrown(() => client.record(event)).name).toBe("ClosedError");
});
