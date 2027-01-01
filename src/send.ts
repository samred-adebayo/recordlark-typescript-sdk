// The requests to the service and what its answers mean. Nothing of an error of
// fetch is kept, because it can hold the address, the key or the event.

import type { Fetch, Settings } from "./config.js";
import { RefusedError } from "./encode.js";
import { redactedValue } from "./redact.js";

/** The version of this package, as in package.json. */
export const version = "0.1.0";

// How long one request may take, with the reading of its body.
const requestLimit = 60_000;

/** Why a refusal without fields says that the event is not valid. */
export const notValid = "the service says the event is not valid";
export const otherContent =
  "the dedupe key was used for an event with other content";
export const limitReached = "a usage limit is reached";
export const redirected =
  "the service answered with a redirect, which is not followed; check URL";

/** The status, and the body if it was wanted and could be read. */
export interface Answer {
  status: number;
  text?: string;
}

/** An event as it waits: its JSON text exactly as it was checked. */
export interface Item {
  key: string;
  json: string;
}

/** For each event of a batch why it is lost, or "again" to send it all again. */
export type BatchResult = "again" | (Error | undefined)[];

/**
 * Posts body and never rejects. It gives undefined when there was no answer. The
 * body of the answer is read only for the wanted statuses. stop aborts the
 * request.
 */
export async function request(
  custom: Fetch | undefined,
  url: string,
  headers: Record<string, string>,
  body: string,
  wanted: readonly number[],
  stop: AbortSignal,
): Promise<Answer | undefined> {
  if (stop.aborted) return undefined;
  const controller = new AbortController();
  const abort = () => controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let status: number | undefined;
  let text: string | undefined;
  try {
    stop.addEventListener("abort", abort);
    timer = setTimeout(abort, requestLimit);
    timer.unref();
    const aborted = new Promise<void>((resolve) => {
      controller.signal.addEventListener("abort", () => resolve());
    });
    const exchange = async () => {
      // Looked up at each request, and called without a this, which would
      // otherwise hand the settings and so the key to the app's function.
      const send: Fetch = custom ?? globalThis.fetch;
      const response = await send(url, {
        method: "POST",
        headers,
        body,
        redirect: "manual",
        signal: controller.signal,
      });
      status = statusOf(response);
      if (status === undefined) return;
      if (!wanted.includes(status) || controller.signal.aborted) {
        discard(response);
        return;
      }
      const read: unknown = await response.text();
      if (typeof read === "string") text = read;
    };
    // A fetch that ignores the signal must not block the sending for good.
    await Promise.race([exchange(), aborted]);
  } catch {
    // No answer, or an answer whose body could not be read.
  } finally {
    clearTimeout(timer);
    stop.removeEventListener("abort", abort);
  }
  if (status === undefined) return undefined;
  return text === undefined ? { status } : { status, text };
}

type FetchResponse = Awaited<ReturnType<Fetch>>;

// Gives undefined for what is not an answer of a server.
function statusOf(response: FetchResponse): number | undefined {
  // What a fetch that follows the standard of browsers gives for a redirect.
  if (response.type === "opaqueredirect") return 302;
  const { status } = response;
  return Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}

// An unread body can keep the connection open.
function discard(response: FetchResponse): void {
  try {
    Promise.resolve(response.body?.cancel()).catch(() => {});
  } catch {
    // Nothing depends on it.
  }
}

/** The address of an endpoint, below the path of the service's address. */
export function endpoint(address: string, path: string): string {
  const url = new URL(address);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${path}`;
  url.hash = "";
  return url.href;
}

/** The headers every request has. */
export function headersFor(apiKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
    "Recordlark-SDK": `node/${version}`,
  };
}

/** Reports whether a request with this status is worth sending again. */
export function isRetried(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export function isRedirect(status: number): boolean {
  return status >= 300 && status <= 399;
}

// The body is built from the stored texts, so no event is written a second time.
const bodyStart = '{"events":[';
const bodyEnd = "]}";

/** One event as it is written in the body of a batch. */
export function batchPart({ key, json }: Item): string {
  return `{"dedupeKey":${JSON.stringify(key)},"event":${json}}`;
}

/** How many bytes the body of a batch has besides its parts and their commas. */
export const bodyOverhead = Buffer.byteLength(bodyStart + bodyEnd);

/** Sends one batch. */
export async function sendBatch(
  settings: Settings,
  batch: readonly Item[],
  stop: AbortSignal,
): Promise<BatchResult> {
  const answer = await request(
    settings.fetch,
    endpoint(settings.url, "v1/events/batch"),
    headersFor(settings.apiKey),
    bodyStart + batch.map(batchPart).join(",") + bodyEnd,
    [200],
    stop,
  );
  if (answer === undefined || isRetried(answer.status)) return "again";
  const { status, text } = answer;
  if (status === 200) return readResults(text, batch.length, settings.apiKey);
  let problem = `the service answered with status ${status}`;
  if (status === 400) problem = "the service could not read the batch";
  if (status === 401) problem = "API key refused";
  if (isRedirect(status)) problem = redirected;
  return batch.map(() => new Error(`recordlark: ${problem}`));
}

/** Gives the value as an object with properties, or undefined. */
export function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Parses JSON, and gives undefined for what is not JSON. */
export function parse(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

// The answer to a batch. Unless it can be read as a whole, the batch is sent
// again, which the dedupe keys make safe.
function readResults(
  text: string | undefined,
  count: number,
  apiKey: string,
): BatchResult {
  const results = asObject(asObject(parse(text))?.["data"])?.["results"];
  if (!Array.isArray(results) || results.length !== count) return "again";
  const lost: (Error | undefined)[] = [];
  for (const item of results as unknown[]) {
    const result = asObject(item);
    const status = result?.["status"];
    if (status === "saved" || status === "duplicate") lost.push(undefined);
    else if (status === "refused") {
      const { reason, errors } = result ?? {};
      lost.push(refusal(reason, errors, apiKey));
    } else return "again";
  }
  return lost;
}

/** The service's field names and reasons, without the API key. */
export function fieldsOf(
  errors: unknown,
  apiKey: string,
): Record<string, string> {
  const hide = (text: string) => text.replaceAll(apiKey, redactedValue);
  return Object.fromEntries(
    Object.entries(asObject(errors) ?? {}).flatMap(([name, reason]) =>
      typeof reason === "string" ? [[hide(name), hide(reason)]] : [],
    ),
  );
}

// One refused event of a batch. The service's message is never used.
function refusal(
  reason: unknown,
  errors: unknown,
  apiKey: string,
): RefusedError {
  switch (reason) {
    case "invalid": {
      const fields = fieldsOf(errors, apiKey);
      return Object.keys(fields).length > 0
        ? new RefusedError(fields)
        : new RefusedError({}, notValid);
    }
    case "conflict":
      return new RefusedError({}, otherContent);
    case "limit":
      return new RefusedError({}, limitReached);
    case "too_large":
      return new RefusedError({}, "is larger than 65,536 bytes of JSON");
    default:
      return new RefusedError(
        {},
        "the service refused it for a reason this SDK does not know",
      );
  }
}
