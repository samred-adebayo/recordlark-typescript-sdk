/** The settings of a Client. */
export interface Config {
  /** The service's address, http or https. Required unless off. */
  url?: string | undefined;
  /**
   * The project's API key, printable ASCII without spaces. Required unless off.
   *
   * This package is for servers only: never put the key in code that runs in a
   * browser, because anyone can read it there. A Client never prints the key,
   * but printing this object does.
   */
  apiKey?: string | undefined;
  /**
   * Called for an event that is lost after record accepted it. Without it, one
   * line goes to console.error. It is also called with the number of events that
   * wait when Node.js ends the program. Only what runs at once works then: an
   * onError that writes to a network or awaits something reports nothing. A
   * program killed by a signal, or a crash of Node.js itself, can't report.
   */
  onError?: ((failure: Failure) => void) | undefined;
  /**
   * Names what to hide, added to the built-in names: password, token, secret,
   * pin, bvn and nin. A name is matched against a whole key or one of its words,
   * ignoring capitals. A name of two words, such as apiKey, matches only a whole
   * key, so list each spelling, such as api_key too.
   *
   * Only the keys inside changes and each metadata are looked at. A secret in
   * reason, inside a text, or under a name such as passwd is sent as it is.
   */
  redact?: readonly string[] | undefined;
  /** How many events may wait in memory. If 0 or left out, 10,000. */
  maxWaiting?: number | undefined;
  /**
   * How long recordAndWait tries to save an event, in milliseconds, unless its
   * timeout option says otherwise. If 0 or left out, 5,000. At most
   * 2,147,483,647.
   */
  waitTimeout?: number | undefined;
  /** Checks and redacts events, but sends nothing. */
  off?: boolean | undefined;
  /**
   * Sends the requests, instead of the fetch of Node.js. It must obey
   * redirect: "manual": a fetch that follows a redirect can hand the API key to
   * another address.
   */
  fetch?: Fetch | undefined;
}

// AbortSignal where there is one, so that the built types need no Node or DOM
// types.
type Signal = typeof globalThis extends { AbortSignal: { prototype: infer S } }
  ? S
  : unknown;

/** The parts of fetch that the client uses. */
export type Fetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    redirect: "manual";
    signal: Signal;
  },
) => Promise<{
  status: number;
  type?: string;
  body?: { cancel(): Promise<unknown> } | null;
  text(): Promise<string>;
}>;

/**
 * What was lost: one event, or with neither dedupeKey nor action all that were
 * left at close or at the end of the program.
 */
export interface Failure {
  dedupeKey?: string;
  action?: string;
  error: Error;
}

/** The settings, checked and with the defaults filled in. */
export interface Settings {
  off: boolean;
  /** The host and port of the address, or empty when off. */
  host: string;
  url: string;
  apiKey: string;
  onError: ((failure: Failure) => void) | undefined;
  redact: string[];
  maxWaiting: number;
  waitTimeout: number;
  /** The app's own fetch, or undefined for the one of Node.js. */
  fetch: Fetch | undefined;
}

const defaultMaxWaiting = 10_000;
const defaultWaitTimeout = 5000;
// The longest delay of a Node.js timer. A longer one fires at once.
const longestTimeout = 2_147_483_647;

// Every setting, so that one missing here fails the type check.
const knownSettings: Record<keyof Config, true> = {
  url: true,
  apiKey: true,
  onError: true,
  redact: true,
  maxWaiting: true,
  waitTimeout: true,
  off: true,
  fetch: true,
};

// An error names the setting and never repeats its value.
function wrong(setting: string, problem: string): Error {
  return new Error(`recordlark: ${setting} ${problem}`);
}

/** Checks the settings and fills in the defaults. */
export function readConfig(config: unknown): Settings {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error("recordlark: the settings must be an object");
  }
  const given = config as Record<string, unknown>;
  for (const name of Object.keys(given)) {
    if (!Object.hasOwn(knownSettings, name) && given[name] !== undefined) {
      throw wrong(name, "is not a known setting");
    }
  }

  const { off = false, onError, redact = [] } = given;
  if (typeof off !== "boolean") throw wrong("off", "must be true or false");

  let url = "";
  let apiKey = "";
  let host = "";
  if (!off) {
    url = requiredText(given["url"], "url");
    apiKey = requiredText(given["apiKey"], "apiKey");
    // A key that cannot go in a header would fail every request.
    if (!/^[!-~]+$/.test(apiKey)) {
      throw wrong("apiKey", "must be printable ASCII without spaces");
    }
    host = hostOf(url);
  }

  if (onError !== undefined && typeof onError !== "function") {
    throw wrong("onError", "must be a function");
  }
  const { fetch } = given;
  if (fetch !== undefined && typeof fetch !== "function") {
    throw wrong("fetch", "must be a function");
  }
  if (!Array.isArray(redact)) throw wrong("redact", "must be a list of names");
  const names = Array.from(redact as unknown[], (name) => {
    if (typeof name !== "string") {
      throw wrong("redact", "must be a list of names");
    }
    return name;
  });

  // A default here replaces undefined only, so null is refused.
  const { maxWaiting = 0, waitTimeout = 0 } = given;
  if (
    typeof maxWaiting !== "number" ||
    !Number.isInteger(maxWaiting) ||
    maxWaiting < 0
  ) {
    throw wrong("maxWaiting", "must be a whole number, 0 or more");
  }
  if (
    typeof waitTimeout !== "number" ||
    !(waitTimeout >= 0 && waitTimeout <= longestTimeout)
  ) {
    throw wrong(
      "waitTimeout",
      "must be a number of milliseconds from 0 to 2,147,483,647",
    );
  }

  return {
    off,
    host,
    url,
    apiKey,
    onError: onError as Settings["onError"],
    redact: names,
    maxWaiting: maxWaiting || defaultMaxWaiting,
    waitTimeout: waitTimeout || defaultWaitTimeout,
    fetch: fetch as Settings["fetch"],
  };
}

function requiredText(value: unknown, setting: string): string {
  if (value !== undefined && typeof value !== "string") {
    throw wrong(setting, "must be a string");
  }
  if (value === undefined || value.trim() === "") {
    throw wrong(setting, "is required unless off is set");
  }
  return value;
}

// Returns the host and port of the address, as they are written in it. The text
// is checked before new URL reads it, because new URL repairs addresses that
// should be refused.
function hostOf(address: string): string {
  const problem =
    "must be an http or https address with a host and no user name or password";
  const host = /^https?:\/\/([^/?#:][^/?#]*)/i.exec(address)?.[1];
  if (
    host === undefined ||
    host.includes("@") ||
    /[\s\p{Cc}\\]|%(?![0-9a-f]{2})/iu.test(address)
  ) {
    throw wrong("url", problem);
  }
  try {
    // Only for its error, which holds the address and so is dropped.
    new URL(address);
  } catch {
    throw wrong("url", problem);
  }
  return host;
}
