import { randomUUID } from "node:crypto";

import { type Config, readConfig, type Settings } from "./config.js";
import { encodeEvent, RefusedError } from "./encode.js";
import type { Event } from "./event.js";
import { ClosedError, Queue } from "./queue.js";
import { sendBatch } from "./send.js";
import { type Saved, sendAndWait } from "./wait.js";

// util.inspect, and so console.log, prints what the method of this name returns.
// Symbol.for keeps the built types free of an import from Node.
const inspect: unique symbol = Symbol.for("nodejs.util.inspect.custom");

const longestTimeout = 2_147_483_647;
const badTimeout = "must be a number of milliseconds from 0 to 2,147,483,647";

/** The options of record and recordAndWait. */
export interface RecordOptions {
  /**
   * The service saves only one event with the same key. If empty or left out,
   * the client makes one.
   */
  dedupeKey?: string | undefined;
}

/** The option of flush, close and recordAndWait. */
export interface WaitOptions {
  /**
   * How long to wait, in milliseconds, from 0 to 2,147,483,647. 0 means not to
   * wait.
   */
  timeout?: number | undefined;
}

/**
 * Records events for one project. record keeps an event in memory and sends it
 * in the background, so call close before the program ends.
 *
 * This package is for servers only: never make a Client in code that runs in a
 * browser, because anyone can read the API key there.
 */
export class Client {
  // Private, so that no printed form of a Client holds the API key.
  readonly #settings: Settings;
  readonly #queue: Queue;

  /** Throws an error that names a wrong setting and never repeats it. */
  constructor(config: Config) {
    const settings = readConfig(config);
    this.#settings = settings;
    this.#queue = new Queue(settings, (batch, stop) =>
      sendBatch(settings, batch, stop),
    );
  }

  #check(event: unknown, options: unknown, known: readonly string[]) {
    return check(event, options, known, this.#settings.redact);
  }

  /**
   * Checks the event and keeps it to be sent. It throws a RefusedError, a
   * ClosedError or a FullError when the event is not taken. An event that is
   * lost later goes to onError.
   */
  record(event: Event, options?: RecordOptions): void {
    try {
      const { key, json } = this.#check(event, options, ["dedupeKey"]);
      this.#queue.add(key, json);
    } catch (error) {
      this.#queue.notSaved++;
      throw error;
    }
  }

  /**
   * Sends one event at once and gives what was saved. It tries until the timeout
   * option, or else the waitTimeout setting, is over. It rejects with a
   * RefusedError, a ClosedError or a NotConfirmedError, and then nothing is
   * sent later. Give a dedupeKey if the app may send the event again.
   */
  async recordAndWait(
    event: Event,
    options?: RecordOptions & WaitOptions,
  ): Promise<Saved> {
    try {
      // All that reads the event and the options is done before the first await.
      const { key, json, timeout } = this.#check(event, options, [
        "dedupeKey",
        "timeout",
      ]);
      // The key goes in a header, which cannot hold these.
      // oxlint-disable-next-line no-control-regex
      if (/^ | $|[\u0000-\u001F\u007F]/.test(key)) {
        throw new RefusedError({
          dedupeKey:
            "must not hold a control character, or begin or end with a space",
        });
      }
      if (this.#queue.closed) throw new ClosedError();
      const settings = this.#settings;
      if (settings.off) return { id: "", sequence: 0, hash: "" };
      return await sendAndWait(
        settings,
        key,
        json,
        timeout ?? settings.waitTimeout,
      );
    } catch (error) {
      this.#queue.notSaved++;
      throw error;
    }
  }

  /**
   * Sends what waits, and waits for the events recorded before this call. It has
   * no time limit unless given one. It rejects with an Error that says how many
   * events were lost, or were not yet answered when the time was over. Call it
   * at the end of each request on a platform that stops programs between
   * requests.
   */
  flush(options?: WaitOptions): Promise<void> {
    try {
      return this.#queue.flush(timeoutOf(options));
    } catch (error) {
      return Promise.reject(error as Error);
    }
  }

  /**
   * Does what flush does, takes no new events and ends after 10 seconds unless
   * told otherwise. What is left then is lost. Unlike flush, it also tells of
   * the losses that an earlier flush told of. A second call gives the promise of
   * the first.
   */
  close(options?: WaitOptions): Promise<void> {
    try {
      return this.#queue.close(timeoutOf(options));
    } catch (error) {
      return Promise.reject(error as Error);
    }
  }

  /**
   * How many events were not saved: each record or recordAndWait that gave an
   * error, each event refused or dropped later, and those lost at close or at
   * the end of the program.
   */
  notSaved(): number {
    return this.#queue.notSaved;
  }

  /** Gives the host the client sends to, or says that it is off. */
  toString(): string {
    return this.#settings.off
      ? "recordlark client (off)"
      : `recordlark client for ${this.#settings.host}`;
  }

  toJSON(): string {
    return this.toString();
  }

  [inspect](): string {
    return this.toString();
  }
}

// What is wrong with the options: the name of one, or of them all, and why.
interface Problem {
  name: string;
  problem: string;
}

// Reads each option once. Those not in known are refused.
function readOptions(
  options: unknown,
  known: readonly string[],
): { given: Record<string, unknown> } | Problem {
  const given: Record<string, unknown> = {};
  if (options === undefined) return { given };
  try {
    if (
      typeof options !== "object" ||
      options === null ||
      Array.isArray(options)
    ) {
      return { name: "options", problem: "must be an object" };
    }
    for (const name of new Set([...Object.keys(options), ...known])) {
      const value = (options as Record<string, unknown>)[name];
      if (value === undefined) continue;
      if (!known.includes(name)) {
        return { name, problem: "is not a known option" };
      }
      given[name] = value;
    }
  } catch {
    // What a getter of the app threw is dropped.
    return { name: "options", problem: "cannot be read" };
  }
  return { given };
}

function isTimeout(value: unknown): value is number {
  return typeof value === "number" && value >= 0 && value <= longestTimeout;
}

// The checks of record and recordAndWait: the options, the key and the event.
// names is what to hide besides the built-in names.
function check(
  event: unknown,
  options: unknown,
  known: readonly string[],
  names: readonly string[],
): { key: string; json: string; timeout: number | undefined } {
  const read = readOptions(options, known);
  if (!("given" in read)) {
    throw new RefusedError({ [read.name]: read.problem });
  }
  const { dedupeKey = "", timeout } = read.given;
  if (typeof dedupeKey !== "string") {
    throw new RefusedError({ dedupeKey: "must be a string" });
  }
  if (dedupeKey.includes("\u0000") || !dedupeKey.isWellFormed()) {
    throw new RefusedError({
      dedupeKey: "must be UTF-8 text without the character U+0000",
    });
  }
  if (timeout !== undefined && !isTimeout(timeout)) {
    throw new RefusedError({ timeout: badTimeout });
  }
  const json = encodeEvent(event, names);
  return { key: dedupeKey || randomUUID(), json, timeout };
}

// The options of flush and close.
function timeoutOf(options: unknown): number | undefined {
  const read = readOptions(options, ["timeout"]);
  if (!("given" in read)) {
    throw new Error(`recordlark: ${read.name} ${read.problem}`);
  }
  const { timeout } = read.given;
  if (timeout !== undefined && !isTimeout(timeout)) {
    throw new Error(`recordlark: timeout ${badTimeout}`);
  }
  return timeout;
}
