// Sends one event at once and waits until the service says what was saved.

import type { Settings } from "./config.js";
import { RefusedError } from "./encode.js";
import {
  type Answer,
  asObject,
  endpoint,
  fieldsOf,
  headersFor,
  isRedirect,
  isRetried,
  limitReached,
  notValid,
  otherContent,
  parse,
  redirected,
  request,
} from "./send.js";

// The waits between two tries. Each is twice the one before.
const firstDelay = 100;
const longestDelay = 1000;

const notConfirmed = "recordlark: the event was not confirmed as saved: ";

/** What the service saved. All empty or 0 when the client is off. */
export interface Saved {
  id: string;
  sequence: number;
  hash: string;
}

/** The event may or may not have been saved. */
export class NotConfirmedError extends Error {
  override name = "NotConfirmedError";
}

/**
 * Tries until the service saves or refuses the event, or timeout milliseconds
 * are over. After that nothing more is sent.
 */
export async function sendAndWait(
  settings: Settings,
  key: string,
  json: string,
  timeout: number,
): Promise<Saved> {
  try {
    return await tries(settings, key, json, timeout);
  } catch (error) {
    if (error instanceof RefusedError || error instanceof NotConfirmedError) {
      throw error;
    }
    // What was thrown can hold anything, so it is dropped.
    throw new NotConfirmedError(
      `${notConfirmed}an unexpected error in the SDK`,
    );
  }
}

async function tries(
  settings: Settings,
  key: string,
  json: string,
  timeout: number,
): Promise<Saved> {
  const url = endpoint(settings.url, "v1/events");
  const headers = {
    ...headersFor(settings.apiKey),
    // The bytes of UTF-8, each as one character: fetch takes no character above
    // U+00FF, and so the same bytes go out as from the Go SDK.
    "Idempotency-Key": Buffer.from(key, "utf8").toString("latin1"),
  };
  const deadline = performance.now() + timeout;
  const over = new AbortController();
  // Ref'd: it keeps the program alive while the app waits.
  const limit = setTimeout(() => over.abort(), timeout);
  let last = "";
  let delay = firstDelay;
  try {
    while (!over.signal.aborted && performance.now() < deadline) {
      last = "; the last try got no answer";
      const answer = await request(
        settings.fetch,
        url,
        headers,
        json,
        [200, 201, 402, 422],
        over.signal,
      );
      if (answer !== undefined) {
        const saved = read(answer, settings.apiKey);
        if (saved !== undefined) return saved;
        last = `; the last try got status ${answer.status}`;
      }
      await pause(delay, over.signal);
      delay = Math.min(delay * 2, longestDelay);
    }
  } finally {
    clearTimeout(limit);
  }
  throw new NotConfirmedError(`${notConfirmed}the time is over${last}`);
}

// Gives what was saved, or undefined to try again. It throws for an answer that
// ends the tries.
function read(answer: Answer, apiKey: string): Saved | undefined {
  const { status, text } = answer;
  if (isRetried(status)) return undefined;
  if (status === 200 || status === 201) return savedIn(text);
  if (status === 422) {
    const fields = fieldsOf(asObject(parse(text))?.["errors"], apiKey);
    const { "Idempotency-Key": keyReason, ...others } = fields;
    if (keyReason !== undefined) others["dedupeKey"] = keyReason;
    throw new RefusedError(
      others,
      Object.keys(others).length > 0 ? "" : notValid,
    );
  }
  // Only a body that says so is a usage limit. Nothing else of it is used.
  if (status === 402 && asObject(parse(text))?.["reason"] === "limit") {
    throw new RefusedError({}, limitReached);
  }
  if (status === 409) throw new RefusedError({}, otherContent);
  if (status === 401) {
    throw new RefusedError({}, "the service refused the API key");
  }
  if (status === 400) {
    throw new RefusedError({}, "the service could not read the event");
  }
  throw new NotConfirmedError(
    notConfirmed +
      (isRedirect(status) ? redirected : `the last try got status ${status}`),
  );
}

function savedIn(text: string | undefined): Saved | undefined {
  const data = asObject(asObject(parse(text))?.["data"]);
  const id = data?.["id"];
  const sequence = data?.["sequence"];
  const hash = asObject(data?.["integrity"])?.["hash"];
  return typeof id === "string" &&
    id !== "" &&
    typeof sequence === "number" &&
    Number.isInteger(sequence) &&
    sequence >= 1 &&
    typeof hash === "string" &&
    hash !== ""
    ? { id, sequence, hash }
    : undefined;
}

// Waits, or less long if the time is over. The timer is unref'd, because the one
// of the limit is not.
function pause(ms: number, over: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (over.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      over.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref();
    over.addEventListener("abort", done);
  });
}
