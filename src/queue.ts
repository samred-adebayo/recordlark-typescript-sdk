// The events that wait in memory, and the one loop that sends them: one request
// at a time, the oldest events first. An event leaves the memory only with a
// result of the service or with a report.

import type { Failure, Settings } from "./config.js";
import { hold, type Holder, release, report } from "./report.js";
import {
  type BatchResult,
  batchPart,
  bodyOverhead,
  type Item,
} from "./send.js";

// A batch is due when this many events wait, or when the oldest has waited this
// long.
const dueCount = 100;
const dueAge = 1000;
// The most the service takes, in events and in bytes of the whole body.
const maxBatch = 500;
const maxBody = 6_553_600;
// The waits before a batch is sent again. Each is twice the one before.
const firstDelay = 1000;
const longestDelay = 30_000;
// How long the loop waits after an unexpected error before it goes on.
const restartDelay = 1000;
const defaultCloseTimeout = 10_000;
const longestTimeout = 2_147_483_647;

const unexpected =
  "recordlark: an unexpected error in the SDK; the event may not have been saved";

export class ClosedError extends Error {
  override name = "ClosedError";
  constructor() {
    super("recordlark: the client is closed");
  }
}

export class FullError extends Error {
  override name = "FullError";
  constructor() {
    super("recordlark: too many events are waiting");
  }
}

export type Send = (
  batch: readonly Item[],
  stop: AbortSignal,
) => Promise<BatchResult>;

interface Waiting extends Item {
  /** The bytes of its part of a batch. */
  bytes: number;
  since: number;
}

// A flush or close that is not settled.
interface Waiter {
  closing: boolean;
  /** It ends when this many events have left the memory. */
  mark: number;
  /** For a flush: the losses that an ended flush had told of at the call. */
  told: number;
  /** Clears the ref'd timer, which keeps the program alive until it ends. */
  stop: () => void;
  resolve: () => void;
  reject: (error: Error) => void;
}

export class Queue implements Holder {
  /** How many events were not saved. */
  notSaved = 0;

  readonly #off: boolean;
  readonly #maxWaiting: number;
  readonly #onError: ((failure: Failure) => void) | undefined;
  readonly #send: Send;

  #items: Waiting[] = [];
  // How many events were ever taken and how many have left, so that a flush
  // knows when those before it are gone.
  #accepted = 0;
  #removed = 0;
  // How many events were lost after they were accepted, and how many of those
  // an ended flush has told of.
  #lost = 0;
  #told = 0;
  // The reports not made yet, each with the number of lost events it is for.
  #unreported: { failure: Failure; events: number }[] = [];
  readonly #waiters = new Set<Waiter>();
  #closing: Promise<void> | undefined;
  #closed = false;
  // Node.js is ending the program. No flush or close settles any more: a
  // rejection that an exit listener leaves unhandled changes the exit code.
  #ended = false;

  // The batch being sent, kept until it is answered, so that it is sent again
  // with the same bytes.
  #batch: Waiting[] | undefined;
  #sending: AbortController | undefined;
  #delay = firstDelay;
  // A flush or close came during the request: if it must be sent again, that
  // is done at once.
  #hurried = false;
  #dueTimer: ReturnType<typeof setTimeout> | undefined;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #restartTimer: ReturnType<typeof setTimeout> | undefined;
  #scheduled = false;
  // Set after an unexpected error, so that the loop can't spin.
  #broken = false;

  constructor(
    settings: Pick<Settings, "off" | "maxWaiting" | "onError">,
    send: Send,
  ) {
    this.#off = settings.off;
    this.#maxWaiting = settings.maxWaiting;
    this.#onError = settings.onError;
    this.#send = send;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Takes a checked event, or throws. Nothing is sent before it returns. */
  add(key: string, json: string): void {
    if (this.#closed) throw new ClosedError();
    if (this.#off) return;
    if (this.#items.length >= this.#maxWaiting) throw new FullError();
    const bytes = Buffer.byteLength(batchPart({ key, json }));
    this.#items.push({ key, json, bytes, since: performance.now() });
    this.#accepted++;
    this.#track();
    this.#kick();
  }

  /** Waits for the events taken before the call. No limit if left out. */
  flush(timeout: number | undefined): Promise<void> {
    const { promise, waiter } = this.#waiter(false);
    if (this.#removed >= waiter.mark) this.#end(waiter);
    else if (timeout === 0) this.#expire(waiter);
    else {
      const first = !Array.from(this.#waiters).some((other) => !other.closing);
      if (timeout === undefined) {
        const timer = setInterval(() => {}, longestTimeout);
        waiter.stop = () => clearInterval(timer);
      } else {
        const timer = setTimeout(() => this.#expire(waiter), timeout);
        waiter.stop = () => clearTimeout(timer);
      }
      this.#waiters.add(waiter);
      if (first) this.#hurry();
      this.#kick();
    }
    return promise;
  }

  /** Takes no more events, and sends what waits until the time is over. */
  close(timeout = defaultCloseTimeout): Promise<void> {
    if (this.#closing !== undefined) return this.#closing;
    this.#closed = true;
    const { promise, waiter } = this.#waiter(true);
    // Set before any report, so that an onError that closes gets the same.
    this.#closing = promise;
    if (this.#removed >= waiter.mark) this.#end(waiter);
    else if (timeout === 0) this.#giveUp(waiter);
    else {
      const timer = setTimeout(() => this.#giveUp(waiter), timeout);
      waiter.stop = () => clearTimeout(timer);
      this.#waiters.add(waiter);
      this.#hurry();
      this.#kick();
    }
    return promise;
  }

  /** Reports what waits, at the end of the program. Nothing is sent. */
  atExit(): void {
    this.#closed = true;
    this.#ended = true;
    // The reports not made yet are counted in notSaved already.
    const waiting = this.#items.length;
    const count = this.#unreported.reduce(
      (sum, { events }) => sum + events,
      waiting,
    );
    // What waits leaves the memory and is counted before the report, so that a
    // call from its onError finds nothing left.
    this.#items = [];
    this.#removed += waiting;
    this.#lost += waiting;
    this.notSaved += waiting;
    this.#unreported = [];
    this.#batch = undefined;
    this.#sending = undefined;
    // Not released: removing the exit listener runs the app's removeListener
    // listeners, which could end the program before this report or the next.
    this.#settle();
    if (count === 0) return;
    report(this.#onError, {
      error: new Error(
        `recordlark: events not confirmed as saved when the program ended: ${count}`,
      ),
    });
  }

  #waiter(closing: boolean): { promise: Promise<void>; waiter: Waiter } {
    const waiter: Waiter = {
      closing,
      mark: this.#accepted,
      told: this.#told,
      stop: () => {},
      resolve: () => {},
      reject: () => {},
    };
    const promise = new Promise<void>((resolve, reject) => {
      waiter.resolve = resolve;
      waiter.reject = reject;
    });
    return { promise, waiter };
  }

  // All the events of a waiter have left the memory.
  #end(waiter: Waiter): void {
    this.#waiters.delete(waiter);
    waiter.stop();
    if (this.#ended) return;
    // close tells of every loss, as in Go. A flush tells of those that no
    // ended flush had told of.
    const lost = waiter.closing ? this.#lost : this.#lost - waiter.told;
    if (!waiter.closing) this.#told = this.#lost;
    if (lost === 0) {
      waiter.resolve();
      return;
    }
    const what = waiter.closing ? "refused or dropped" : "lost";
    waiter.reject(
      new Error(`recordlark: events ${what} after they were accepted: ${lost}`),
    );
  }

  // The time of a flush is over. Its events stay.
  #expire(waiter: Waiter): void {
    this.#waiters.delete(waiter);
    waiter.stop();
    const left = waiter.mark - this.#removed;
    waiter.reject(
      new Error(
        `recordlark: events not yet answered when flush ended: ${left}`,
      ),
    );
  }

  // The time of close is over. Everything left is lost.
  #giveUp(waiter: Waiter): void {
    const sending = this.#sending;
    // An answer that still comes is ignored.
    this.#sending = undefined;
    this.#batch = undefined;
    clearTimeout(this.#dueTimer);
    clearTimeout(this.#retryTimer);
    clearTimeout(this.#restartTimer);
    this.#retryTimer = undefined;
    const count = this.#items.length;
    this.#items = [];
    this.#removed += count;
    this.#lost += count;
    this.notSaved += count;
    this.#waiters.delete(waiter);
    waiter.stop();
    const error = new Error(
      `recordlark: events not confirmed as saved when close ended: ${count}`,
    );
    this.#unreported.push({ failure: { error }, events: count });
    // This runs the abort listeners of the app's fetch at once, and one may end
    // the program. So it comes after the counts and the note of the report.
    sending?.abort();
    this.#report();
    this.#settle();
    waiter.reject(error);
  }

  // Makes the reports one at a time, so that atExit knows which are left if an
  // onError ends the program.
  #report(): void {
    let next;
    while ((next = this.#unreported.shift()) !== undefined) {
      report(this.#onError, next.failure);
    }
    this.#track();
  }

  #settle(): void {
    for (const waiter of Array.from(this.#waiters)) {
      if (this.#removed >= waiter.mark) this.#end(waiter);
    }
  }

  #track(): void {
    if (this.#items.length > 0 || this.#unreported.length > 0) hold(this);
    else release(this);
  }

  // A call of the app: the loop goes on, also after an unexpected error.
  #kick(): void {
    this.#broken = false;
    this.#schedule();
  }

  // Cuts a wait to send again short, and starts the waits again.
  #hurry(): void {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#delay = firstDelay;
    if (this.#sending !== undefined) this.#hurried = true;
  }

  // Events recorded in one go are in the queue before the loop looks at it.
  #schedule(): void {
    if (this.#scheduled) return;
    this.#scheduled = true;
    queueMicrotask(() => {
      this.#scheduled = false;
      this.#step();
    });
  }

  #step(): void {
    if (this.#broken) return;
    try {
      this.#advance();
    } catch {
      this.#recover();
    }
  }

  // Sends the next batch if it is due, or sets the timer for when it will be.
  #advance(): void {
    clearTimeout(this.#dueTimer);
    if (this.#sending !== undefined || this.#retryTimer !== undefined) return;
    const oldest = this.#items[0];
    if (oldest === undefined) return;
    if (this.#batch === undefined) {
      const due =
        this.#closed ||
        this.#items.length >= dueCount ||
        Array.from(this.#waiters).some((waiter) => waiter.mark > this.#removed);
      const wait = due ? 0 : oldest.since + dueAge - performance.now();
      if (wait > 0) {
        this.#dueTimer = setTimeout(() => this.#step(), Math.ceil(wait));
        this.#dueTimer.unref();
        return;
      }
      this.#batch = this.#take();
    }
    this.#deliver(this.#batch).catch(() => this.#recover());
  }

  // The oldest events that fit in one request, and at least one.
  #take(): Waiting[] {
    let size = bodyOverhead;
    let count = 0;
    for (const item of this.#items) {
      // With the comma before it.
      const next = size + item.bytes + (count > 0 ? 1 : 0);
      if (count > 0 && (next > maxBody || count >= maxBatch)) break;
      size = next;
      count++;
    }
    return this.#items.slice(0, count);
  }

  async #deliver(batch: Waiting[]): Promise<void> {
    const sending = new AbortController();
    this.#sending = sending;
    let result: BatchResult | undefined;
    try {
      result = await this.#send(batch, sending.signal);
    } catch {
      // What was thrown can hold anything, so it is dropped.
    }
    // close or the end of the program took the events.
    if (this.#sending !== sending) return;
    this.#sending = undefined;
    try {
      this.#answer(batch, result);
    } catch {
      this.#recover();
    }
    this.#schedule();
  }

  // result is undefined, or anything else, after an unexpected error.
  #answer(batch: Waiting[], result: BatchResult | undefined): void {
    if (
      result === "again" ||
      (Array.isArray(result) && result.length !== batch.length)
    ) {
      if (this.#hurried) {
        this.#hurried = false;
        return;
      }
      const timer = setTimeout(() => {
        this.#retryTimer = undefined;
        this.#step();
      }, this.#delay);
      timer.unref();
      this.#retryTimer = timer;
      this.#delay = Math.min(this.#delay * 2, longestDelay);
      return;
    }

    // The failures first, so that nothing is removed if this fails.
    const failures: Failure[] = [];
    for (const [i, item] of batch.entries()) {
      const error: unknown = Array.isArray(result)
        ? result[i]
        : new Error(unexpected);
      if (error === undefined) continue;
      failures.push(
        failureOf(item, error instanceof Error ? error : new Error(unexpected)),
      );
    }
    this.#hurried = false;
    this.#delay = firstDelay;
    this.#batch = undefined;
    this.#items.splice(0, batch.length);
    this.#removed += batch.length;
    this.#lost += failures.length;
    this.notSaved += failures.length;
    for (const failure of failures) {
      this.#unreported.push({ failure, events: 1 });
    }
    this.#report();
    this.#settle();
  }

  // After an unexpected error no event is removed. The loop goes on after a
  // while, or at the next call of the app.
  #recover(): void {
    this.#broken = true;
    try {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = setTimeout(() => {
        this.#broken = false;
        this.#step();
      }, restartDelay);
      this.#restartTimer.unref();
    } catch {
      // The next record, flush or close starts the loop.
    }
  }
}

// The action is the one in the stored JSON: the app's event is not read again.
function failureOf({ key, json }: Item, error: Error): Failure {
  const failure: Failure = { dedupeKey: key, error };
  try {
    const { action } = JSON.parse(json) as { action?: unknown };
    if (typeof action === "string") failure.action = action;
  } catch {
    // Only a test gives a text that is not JSON.
  }
  return failure;
}
