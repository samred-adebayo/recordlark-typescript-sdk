import { Console } from "node:console";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { format, inspect } from "node:util";

import { expect, test } from "vite-plus/test";

import { encodeEvent, RefusedError } from "../src/encode.js";
import { secretKeyMatcher } from "../src/redact.js";

// Stands for a secret that must not be sent or repeated.
const hidden = "HIDDEN-MARKER";
const nulReason = "must be text without the character U+0000";
const start = '{"action":"a","actor":{"id":"u"}';

function smallEvent(change: Record<string, unknown> = {}) {
  return { action: "a", actor: { id: "u" }, ...change };
}

function refusal(event: unknown, names: string[] = []): RefusedError {
  try {
    encodeEvent(event, names);
  } catch (error) {
    expect(error).toBeInstanceOf(RefusedError);
    return error as RefusedError;
  }
  throw new Error("the event was accepted");
}

function printed(error: Error): string {
  return [
    String(error),
    `${error}`,
    error.message,
    error.stack,
    String(error.cause),
    JSON.stringify(error),
    JSON.stringify(error, Object.getOwnPropertyNames(error)),
    inspect(error, { showHidden: true, depth: Infinity }),
    inspect(error, { customInspect: false, depth: Infinity }),
    otherForms(error),
  ].join("\n");
}

// What console, util.format and structuredClone make of an error, alone and
// inside another object.
function otherForms(error: Error): string {
  let logged = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logged += String(chunk);
      done();
    },
  });
  const console = new Console({ stdout: stream, stderr: stream });
  for (const value of [error, { error, list: [error] }]) {
    console.log(value);
    console.log("%s %o %O %j", value, value, value, value);
    console.dir(value, { showHidden: true, depth: Infinity });
    console.table(value);
    logged += format("%s %d %i %j %o %O", ...Array(6).fill(value));
    logged += inspect(structuredClone(value), {
      showHidden: true,
      depth: Infinity,
    });
  }
  return logged;
}

test.each<[string, string[], boolean]>([
  ["password", [], true],
  ["accessToken", [], true],
  ["user_password", [], true],
  ["reset-token", [], true],
  ["PIN", [], true],
  ["Bvn", [], true],
  ["nin", [], true],
  ["PASSWORD", [], true],
  ["clientSecret", [], true],
  ["pin_code", [], true],
  ["userPIN", [], true],
  ["APIToken", [], true],
  ["PINCode", [], true],
  ["pin2", [], true],
  ["token1", [], true],
  ["passWord", [], true],
  ["user.pin", [], true],
  ["new secret", [], true],
  ["tokenCount", [], true],
  ["shipping", [], false],
  ["running", [], false],
  ["opinion", [], false],
  ["spinner", [], false],
  ["isPinned", [], false],
  ["tokens", [], false],
  ["PINcode", [], false],
  ["", [], false],
  ["apiKey", [], false],
  ["apiKey", ["apiKey"], true],
  ["APIKEY", ["apiKey"], true],
  ["api_key", ["apiKey"], false],
  ["userApiKey", ["apiKey"], false],
  ["x_api_key", ["api_key"], false],
  ["api_key", ["api_key"], true],
  ["", ["", "  "], false],
])("the key %j with %j", (key, added, want) => {
  expect(secretKeyMatcher(added)(key)).toBe(want);
});

test("an added name is text, not a pattern", () => {
  const matches = secretKeyMatcher(["a.b(c)*/\\", " \tkey "]);
  expect(matches("a.b(c)*/\\")).toBe(true);
  expect(matches("aXb(c)*/\\")).toBe(false);
  expect(matches("KEY")).toBe(true);
});

const whole =
  ',"metadata":{"password":"[redacted]"},"redacted":["metadata.password"]}';

const throwingToJSON = {
  toJSON() {
    throw new Error(hidden);
  },
};
const circle: Record<string, unknown> = {};
circle["circle"] = circle;

test.each<[string, unknown]>([
  ["a string", hidden],
  ["a number", 12345],
  ["a boolean", true],
  ["null", null],
  ["an empty string", ""],
  ["an object", { a: hidden }],
  ["a list", [hidden, 2]],
  ["a function", () => hidden],
  ["a symbol", Symbol(hidden)],
  ["NaN", Number.NaN],
  ["a bigint", 5n],
  ["half of a pair", "\ud800"],
  ["a throwing toJSON", throwingToJSON],
  ["a circle", circle],
  ["a map", new Map([["a", hidden]])],
  ["an oversized text", "x".repeat(70_000)],
])("hides %s", (_name, value) => {
  const event = smallEvent({ metadata: { password: value } });
  expect(encodeEvent(event, [])).toBe(start + whole);
});

class Private {
  readonly #secret = hidden;
  peek(): string {
    return this.#secret;
  }
}

test.each<[string, unknown]>([
  ["a Headers", new Headers([["a", hidden]])],
  ["an object with only private fields", new Private()],
])("hides %s, which would be refused elsewhere", (_name, value) => {
  for (const key of ["password", "token", "apiKey"]) {
    const event = smallEvent({ metadata: { [key]: value } });
    expect(encodeEvent(event, ["apiKey"])).toBe(
      `${start},"metadata":{"${key}":"[redacted]"},"redacted":["metadata.${key}"]}`,
    );
  }
  const event = smallEvent({ changes: { token: value } });
  expect(encodeEvent(event, [])).toBe(
    `${start},"changes":{"token":"[redacted]"},"redacted":["changes.token"]}`,
  );
});

test("never reads or converts a hidden value", () => {
  let converted = false;
  const metadata = {
    password: {
      toJSON() {
        converted = true;
        return hidden;
      },
    },
  };
  expect(encodeEvent(smallEvent({ metadata }), [])).toBe(start + whole);
  expect(converted).toBe(false);

  const throwing = {
    get password(): string {
      throw new Error(hidden);
    },
  };
  expect(encodeEvent(smallEvent({ metadata: throwing }), [])).toBe(
    start + whole,
  );
});

test("an undefined secret is neither sent nor listed", () => {
  const event = smallEvent({ metadata: { password: undefined, a: 1 } });
  expect(encodeEvent(event, [])).toBe(`${start},"metadata":{"a":1}}`);
});

test.each<[string, Record<string, unknown>, string]>([
  [
    "a whole change",
    { changes: { password: { from: hidden, to: hidden } } },
    ',"changes":{"password":"[redacted]"},"redacted":["changes.password"]}',
  ],
  [
    "inside a change",
    { changes: { profile: { to: { pin: hidden } } } },
    ',"changes":{"profile":{"to":{"pin":"[redacted]"}}},"redacted":["changes.profile.to.pin"]}',
  ],
  [
    "nested metadata",
    { metadata: { auth: { token: hidden, by: "x" } } },
    ',"metadata":{"auth":{"token":"[redacted]","by":"x"}},"redacted":["metadata.auth.token"]}',
  ],
  [
    "a first target",
    { targets: [{ metadata: { token: hidden } }] },
    ',"targets":[{"metadata":{"token":"[redacted]"}}],"redacted":["targets.0.metadata.token"]}',
  ],
  [
    "a second target only",
    { targets: [{ id: "1" }, { metadata: { token: hidden } }] },
    ',"targets":[{"id":"1"},{"metadata":{"token":"[redacted]"}}],"redacted":["targets.1.metadata.token"]}',
  ],
  [
    "hidden inside hidden",
    { metadata: { secret: { token: hidden } } },
    ',"metadata":{"secret":"[redacted]"},"redacted":["metadata.secret"]}',
  ],
  [
    "three levels deep in a list",
    { metadata: { a: [{ b: [{ secret: hidden }] }] } },
    ',"metadata":{"a":[{"b":[{"secret":"[redacted]"}]}]},"redacted":["metadata.a.0.b.0.secret"]}',
  ],
  [
    "what toJSON returns",
    { metadata: { o: { toJSON: () => ({ token: hidden, keep: 1 }) } } },
    ',"metadata":{"o":{"token":"[redacted]","keep":1}},"redacted":["metadata.o.token"]}',
  ],
  [
    "a class instance",
    {
      metadata: {
        login: new (class {
          user = "x";
          password = hidden;
        })(),
      },
    },
    ',"metadata":{"login":{"user":"x","password":"[redacted]"}},"redacted":["metadata.login.password"]}',
  ],
  [
    "one dotted path twice",
    { metadata: { "a.b": { token: hidden }, a: { b: { token: hidden } } } },
    ',"metadata":{"a.b":{"token":"[redacted]"},"a":{"b":{"token":"[redacted]"}}},"redacted":["metadata.a.b.token"]}',
  ],
  [
    "every part, sorted",
    {
      metadata: { token: hidden },
      targets: [{ metadata: { token: hidden } }],
      changes: { pin: { to: hidden }, bvn: { to: hidden } },
    },
    ',"targets":[{"metadata":{"token":"[redacted]"}}],"changes":{"pin":"[redacted]","bvn":"[redacted]"},' +
      '"metadata":{"token":"[redacted]"},"redacted":["changes.bvn","changes.pin","metadata.token","targets.0.metadata.token"]}',
  ],
  [
    "nothing to hide",
    { metadata: { shipping: "x" } },
    ',"metadata":{"shipping":"x"}}',
  ],
])("hides %s", (_name, change, want) => {
  expect(encodeEvent(smallEvent(change), [])).toBe(start + want);
});

test("hides in the actor's metadata", () => {
  const event = { action: "a", actor: { id: "u", metadata: { pin: hidden } } };
  expect(encodeEvent(event, [])).toBe(
    '{"action":"a","actor":{"id":"u","metadata":{"pin":"[redacted]"}},"redacted":["actor.metadata.pin"]}',
  );
});

test("sorts the list by UTF-8 bytes", () => {
  const metadata = { "\u{1f600}": { pin: 1 }, "\uff21": { pin: 1 } };
  const sent = JSON.parse(encodeEvent(smallEvent({ metadata }), [])) as {
    redacted: string[];
  };
  expect(sent.redacted).toEqual([
    "metadata.\uff21.pin",
    "metadata.\u{1f600}.pin",
  ]);
});

test("keeps a key named __proto__ and hides a secret under it", () => {
  const metadata = JSON.parse(`{"__proto__":{"pin":"${hidden}"}}`) as unknown;
  expect(encodeEvent(smallEvent({ metadata }), [])).toBe(
    `${start},"metadata":{"__proto__":{"pin":"[redacted]"}},"redacted":["metadata.__proto__.pin"]}`,
  );
});

test("adds names and keeps the built-in ones", () => {
  const keys = ["password", "token", "secret", "pin", "bvn", "nin", "apiKey"];
  const metadata = Object.fromEntries(
    [...keys, "", "other"].map((key) => [key, "x"]),
  );
  const listed = (names: string[]) =>
    (
      JSON.parse(encodeEvent(smallEvent({ metadata }), names)) as {
        redacted: string[];
      }
    ).redacted;

  const builtIn = ["bvn", "nin", "password", "pin", "secret", "token"].map(
    (key) => `metadata.${key}`,
  );
  expect(listed([])).toEqual(builtIn);
  expect(listed(["", "  "])).toEqual(builtIn);
  expect(listed(["apiKey"])).toEqual(["metadata.apiKey", ...builtIn]);
  expect(listed([" \tapiKey "])).toEqual(["metadata.apiKey", ...builtIn]);
});

test("looks only at the keys of changes and metadata", () => {
  const event = {
    action: "a",
    reason: "reset the password",
    tenant: { id: "t", name: "Acme" },
    actor: {
      id: "u",
      name: "Ada",
      email: "ada@example.com",
      metadata: { email: hidden },
    },
    targets: [{ name: "Tunde", metadata: { name: hidden } }],
    metadata: { note: "the token" },
  };
  const names = [
    "name",
    "email",
    "metadata",
    "actor",
    "targets",
    "changes",
    "reason",
  ];
  expect(encodeEvent(event, names)).toBe(
    '{"action":"a","reason":"reset the password","tenant":{"id":"t","name":"Acme"},' +
      '"actor":{"id":"u","name":"Ada","email":"ada@example.com","metadata":{"email":"[redacted]"}},' +
      '"targets":[{"name":"Tunde","metadata":{"name":"[redacted]"}}],"metadata":{"note":"the token"},' +
      '"redacted":["actor.metadata.email","targets.0.metadata.name"]}',
  );
});

test("gives the Go SDK's redacted example", () => {
  const event = {
    action: "account.credentials_reset",
    actor: { id: "user_12", metadata: { pin: hidden } },
    targets: [{ type: "member", id: "member_48", metadata: { token: hidden } }],
    changes: {
      apiKey: { from: hidden, to: hidden },
      role: { from: "viewer", to: "admin" },
    },
    metadata: { attempts: [{ password: hidden }] },
  };
  expect(encodeEvent(event, ["apiKey"])).toBe(
    readFileSync(new URL("../testdata/redacted.json", import.meta.url), "utf8"),
  );
});

test.each<[string, Record<string, unknown>, string[]]>([
  ["a text", { password: "a\u0000b" }, ["metadata.password"]],
  ["a nested key", { secret: { "a\u0000": 1 } }, ["metadata.secret"]],
  ["a list item", { token: ["\u0000"] }, ["metadata.token"]],
  ["a text under an added name", { apiKey: "\u0000" }, ["metadata.apiKey"]],
])("does not check %s that is hidden for U+0000", (_name, metadata, listed) => {
  const sent = JSON.parse(
    encodeEvent(smallEvent({ metadata }), ["apiKey"]),
  ) as { metadata: Record<string, string>; redacted: string[] };
  expect(Object.values(sent.metadata)).toEqual(["[redacted]"]);
  expect(sent.redacted).toEqual(listed);
});

test("refuses a secret-looking key that holds U+0000", () => {
  const error = refusal(smallEvent({ metadata: { "password\u0000": hidden } }));
  expect(error.fields).toEqual({ metadata: nulReason });
  expect(printed(error)).not.toContain("MARKER");
  expect(printed(error)).not.toContain("\u0000");
});

test("does not change the app's event, also when it is frozen", () => {
  const build = () => ({
    action: "a",
    occurredAt: new Date(0),
    actor: { id: "u", metadata: { token: hidden } },
    targets: [{ metadata: { secret: [hidden] } }],
    changes: {
      password: { from: hidden, to: hidden },
      p: { to: { pin: hidden } },
    },
    metadata: { a: [{ nin: hidden }], raw: JSON.rawJSON("1.0") },
  });
  const freeze = <T>(value: T): T => {
    if (typeof value === "object" && value !== null) {
      // A Date keeps its time outside its properties.
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
    return value;
  };
  const event = build();
  const json = encodeEvent(event, []);
  expect(json).not.toContain(hidden);
  expect(event).toEqual(build());
  expect(encodeEvent(freeze(build()), [])).toBe(json);
});

test.each<[string, (metadata: Record<string, unknown>) => unknown]>([
  ["no action", () => ({ action: "" })],
  ["an inexact number", (m) => (m["n"] = 2 ** 53)],
  ["an oversized event", (m) => (m["n"] = "x".repeat(70_000))],
  ["a function", (m) => (m["x"] = () => hidden)],
  ["a throwing toJSON", (m) => (m["x"] = throwingToJSON)],
  [
    "a throwing getter",
    (m) =>
      Object.defineProperty(m, "x", {
        enumerable: true,
        get() {
          throw new Error(hidden);
        },
      }),
  ],
])("an error for %s holds no hidden value", (name, fault) => {
  const metadata: Record<string, unknown> = { password: hidden };
  const event = smallEvent({
    metadata,
    changes: { token: { from: hidden, to: hidden } },
  });
  const change = fault(metadata);
  if (name === "no action") Object.assign(event, change);

  const error = refusal(event);
  expect(printed(error)).not.toContain("HIDDEN");
  expect(error.cause).toBeUndefined();
});

test("counts the list in the size", () => {
  const empty = encodeEvent(smallEvent({ reason: "x" }), []).length - 1;
  const added = ',"metadata":{"pin":"[redacted]"},"redacted":["metadata.pin"]';
  const event = (length: number) =>
    smallEvent({ reason: "x".repeat(length), metadata: { pin: 1 } });
  const fits = 65_536 - empty - added.length;

  expect(encodeEvent(event(fits), [])).toHaveLength(65_536);
  expect(refusal(event(fits + 1)).reason).toBe(
    "is larger than 65,536 bytes of JSON",
  );
});
