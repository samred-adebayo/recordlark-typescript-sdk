// What the tests of sending share: a fake service over HTTP, a scripted fetch,
// and helpers for the fake clock. No helper waits for a time.

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";

import { afterEach, vi } from "vite-plus/test";

import { Client } from "../src/client.js";
import type { Config, Failure, Fetch } from "../src/config.js";

export const url = "https://audit.example.com/base";
export const apiKey = "rk_SECRET-KEY";
export const event = { action: "user.login", actor: { id: "u1" } };

const clients: Client[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.close({ timeout: 0 }).catch(() => {});
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** A client that is closed after the test. Its reports are dropped. */
export function make(config: Config = {}): Client {
  const client = new Client({ url, apiKey, onError: () => {}, ...config });
  clients.push(client);
  return client;
}

/** Collects the reports. */
export function collect() {
  const failures: Failure[] = [];
  const onError = (failure: Failure) => {
    failures.push(failure);
  };
  const messages = () => failures.map((failure) => failure.error.message);
  return { failures, onError, messages };
}

export interface Call {
  url: string;
  headers: Record<string, string>;
  body: string;
  /** The time of the call. */
  at: number;
  init: Parameters<Fetch>[1];
}

export type Reply =
  | number
  | { status: number; body?: string }
  | "throw"
  | "hang"
  | ((call: Call) => ReturnType<Fetch>);

/** The dedupe keys of a batch request. */
export function keys(call: { body: string }): string[] {
  const { events } = JSON.parse(call.body) as {
    events: { dedupeKey: string }[];
  };
  return events.map((item) => item.dedupeKey);
}

/** The answer to a batch with one result for each of its events. */
export function results(...list: unknown[]): Reply {
  return {
    status: 200,
    body: JSON.stringify({ data: { results: list } }),
  };
}

export const saved = { status: "saved" };

export const receipt = { id: "evt_1", sequence: 7, integrity: { hash: "h1" } };

// Saves everything that is sent.
function save(url: string, body: string): { status: number; body: string } {
  const data = url.includes("/v1/events/batch")
    ? { results: keys({ body }).map(() => saved) }
    : receipt;
  return { status: 200, body: JSON.stringify({ data }) };
}

/**
 * A fetch that gives the replies in order, and then saves every event. always,
 * if set, takes the place of saving.
 */
export function scripted(replies: Reply[] = [], always?: Reply) {
  const calls: Call[] = [];
  const state = { replies: [...replies], always };
  const fetch: Fetch = (address, init) => {
    const call = {
      url: address,
      headers: init.headers,
      body: init.body,
      at: performance.now(),
      init,
    };
    calls.push(call);
    const reply =
      state.replies.shift() ?? state.always ?? save(address, init.body);
    if (typeof reply === "function") return reply(call);
    if (reply === "throw") throw new Error(`no route to ${address} MARKER`);
    if (reply === "hang") return new Promise(() => {});
    const { status, body } =
      typeof reply === "number" ? { status: reply, body: undefined } : reply;
    return Promise.resolve(new Response(body ?? null, { status }));
  };
  return { fetch, calls, state };
}

/** Fakes the timers and the clock. setImmediate stays real. */
export function useClock(): void {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
      "performance",
    ],
  });
}

/** Moves the fake clock on. */
export async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
}

/** Turns the event loop, so that all that needs no time is done. */
export async function settle(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Turns the event loop until done says so. */
export async function until(done: () => boolean): Promise<void> {
  for (let turns = 0; !done(); turns++) {
    if (turns > 100_000) throw new Error("it did not happen");
    await settle(1);
  }
}

export interface Received {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  rawHeaders: string[];
  body: string;
}

export interface ServiceReply {
  status: number;
  body?: string;
  headers?: Record<string, string>;
  /** Sends the body and never ends the answer. */
  unfinished?: boolean;
}

/** A fake service on 127.0.0.1 that notes every request. */
export async function service(replies: ServiceReply[] = []) {
  const requests: Received[] = [];
  const queue = [...replies];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = request.url ?? "";
      const body = Buffer.concat(chunks).toString("utf8");
      requests.push({
        method: request.method ?? "",
        path,
        headers: request.headers,
        rawHeaders: request.rawHeaders,
        body,
      });
      const reply: ServiceReply = queue.shift() ?? save(path, body);
      response.writeHead(reply.status, reply.headers);
      if (reply.unfinished) response.write(reply.body ?? "");
      else response.end(reply.body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return { url: `http://127.0.0.1:${address.port}`, requests, server };
}

/** Gives what the promise rejects with. */
export async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("the promise did not reject");
}

/** Gives what the function throws. */
export function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("nothing was thrown");
}
