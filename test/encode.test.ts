import { Console } from "node:console";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { format, inspect } from "node:util";
import { runInNewContext } from "node:vm";

import { expect, test } from "vite-plus/test";

import { encodeEvent, RefusedError } from "../src/encode.js";
import type { Event } from "../src/event.js";

const required = "is required";
const noID = "is required unless actor.type is anonymous";
const badType = "must be one of user, system, api_key, ai_agent, anonymous";
const badOutcome = "must be one of success, failure, denied";
const noTenantID = "is required when there is a tenant";
const notJSON = "cannot be written as JSON";
const nul = "must be text without the character U+0000";
const unknown = "is not a known field";
const notString = "must be a string";
const notObject = "must be an object";
const notList = "must be a list";
const badTime = "must be a Date or a time such as 2026-12-24T22:10:03Z";
const tooBig = "is larger than 65,536 bytes of JSON";
const small = '{"action":"a","actor":{"id":"u"}}';

type Change = Record<string, unknown>;

function smallEvent(change: Change = {}) {
  return { action: "a", actor: { id: "u" }, ...change };
}

function encode(event: unknown): string {
  return encodeEvent(event, []);
}

function refusal(event: unknown): RefusedError {
  try {
    encode(event);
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
    inspect(error),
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

function testdata(name: string): string {
  return readFileSync(new URL(`../testdata/${name}`, import.meta.url), "utf8");
}

test.each<[string, Change]>([
  [
    "empty but not undefined",
    {
      tenant: {},
      context: {},
      actor: { id: "u", onBehalfOf: {}, metadata: {} },
      metadata: {},
      changes: {},
      targets: [],
    },
  ],
  [
    "null",
    {
      occurredAt: null,
      outcome: null,
      reason: null,
      tenant: null,
      actor: {
        type: null,
        id: "u",
        name: null,
        email: null,
        onBehalfOf: null,
        metadata: null,
      },
      targets: null,
      changes: null,
      context: null,
      metadata: null,
    },
  ],
  [
    "undefined",
    {
      occurredAt: undefined,
      outcome: undefined,
      reason: undefined,
      tenant: undefined,
      targets: undefined,
      changes: undefined,
      context: undefined,
      metadata: undefined,
    },
  ],
  [
    "empty texts",
    {
      occurredAt: "",
      outcome: "",
      reason: "",
      tenant: { id: "", name: "" },
      actor: { type: "", id: "u", name: "", email: "" },
      context: { ip: "", causedBy: null, service: undefined },
    },
  ],
  ["only undefined values", { metadata: { a: undefined }, changes: {} }],
  ["an unknown field that is undefined", { extra: undefined }],
])("leaves out what is unset: %s", (_name, change) => {
  expect(encode(smallEvent(change))).toBe(small);
});

test.each<[string, Change, string]>([
  [
    "a change with only to",
    { changes: { role: { to: "admin" } } },
    ',"changes":{"role":{"to":"admin"}}}',
  ],
  [
    "a change from an empty text to false",
    { changes: { on: { from: "", to: false } } },
    ',"changes":{"on":{"from":"","to":false}}}',
  ],
  [
    "a change with null",
    { changes: { on: { from: null, to: 0 } } },
    ',"changes":{"on":{"to":0}}}',
  ],
  [
    "empty values in metadata",
    { metadata: { a: false, b: 0, c: "", d: null, e: [undefined] } },
    ',"metadata":{"a":false,"b":0,"c":"","d":null,"e":[null]}}',
  ],
  ["an empty target", { targets: [{}] }, ',"targets":[{}]}'],
  [
    "the app's order of keys",
    { metadata: { b: 1, a: 2 } },
    ',"metadata":{"b":1,"a":2}}',
  ],
  [
    "an object used twice",
    (() => {
      const shared = { a: 1 };
      return { metadata: { x: shared, y: [shared] } };
    })(),
    ',"metadata":{"x":{"a":1},"y":[{"a":1}]}}',
  ],
  [
    "boxed values and toJSON",
    {
      metadata: {
        s: Object("x"),
        b: Object(false),
        u: new URL("https://example.com"),
        t: { toJSON: () => undefined },
      },
    },
    ',"metadata":{"s":"x","b":false,"u":"https://example.com/"}}',
  ],
])("writes %s", (_name, change, want) => {
  expect(encode(smallEvent(change))).toBe(small.slice(0, -1) + want);
});

test("writes the fields in their own order", () => {
  const event = {
    actor: { id: "u", type: "user" },
    reason: "<a&b>",
    action: "a",
  };
  expect(encode(event)).toBe(
    '{"action":"a","reason":"<a&b>","actor":{"type":"user","id":"u"}}',
  );
});

test("accepts an anonymous actor without an id", () => {
  expect(encode({ action: "a", actor: { type: "anonymous" } })).toBe(
    '{"action":"a","actor":{"type":"anonymous"}}',
  );
});

test("reads each property of the app's event once", () => {
  const reads: Record<string, number> = {};
  const counted = (object: Change): Change => {
    const result = {};
    for (const [key, value] of Object.entries(object)) {
      Object.defineProperty(result, key, {
        enumerable: true,
        get() {
          reads[key] = (reads[key] ?? 0) + 1;
          return value;
        },
      });
    }
    return result;
  };
  encode(
    counted({
      action: "a",
      actor: counted({ id: "u" }),
      metadata: counted({ m: 1 }),
    }),
  );
  expect(reads).toEqual({ action: 1, actor: 1, id: 1, metadata: 1, m: 1 });
});

const circle: Change = {};
circle["self"] = circle;
const list: unknown[] = [];
list.push(list);

test.each<[string, unknown]>([
  ["a function", () => 1],
  ["a symbol", Symbol("s")],
  ["a boxed symbol", Object(Symbol("s"))],
  ["a map", new Map()],
  ["a set", new Set()],
  ["a weak map", new WeakMap()],
  ["a promise", Promise.resolve()],
  ["an error", new Error("e")],
  ["a regular expression", /a/],
  ["a raw buffer", new ArrayBuffer(1)],
  ["a typed array", new Uint8Array(1)],
  ["a view", new DataView(new ArrayBuffer(1))],
  ["an invalid date", new Date(Number.NaN)],
  ["a date after 9999", new Date(Date.UTC(10_000, 0, 1))],
  ["a circle", circle],
  ["a circular list", list],
  ["half of a pair", "\ud800"],
  ["a raw text with half of a pair", JSON.rawJSON('"\\ud800"')],
  ["a toJSON that returns a function", { toJSON: () => () => 1 }],
  [
    "a throwing toJSON",
    {
      toJSON() {
        throw new Error("MARKER");
      },
    },
  ],
])("refuses %s", (_name, value) => {
  const error = refusal(smallEvent({ metadata: { x: value } }));
  const names = Object.keys(error.fields);
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^metadata\.x(\.self|\.0)?$/);
  expect(error.fields[names[0] ?? ""]).toBe(notJSON);
  expect(printed(error)).not.toContain("MARKER");
});

test.each<[string, unknown, Record<string, string>]>([
  ["no action", smallEvent({ action: "" }), { action: required }],
  ["a missing actor", { action: "a" }, { "actor.id": noID }],
  ["no id, unset type", { action: "a", actor: {} }, { "actor.id": noID }],
  ...["user", "system", "api_key", "ai_agent"].map(
    (type): [string, unknown, Record<string, string>] => [
      `no id, ${type}`,
      { action: "a", actor: { type } },
      { "actor.id": noID },
    ],
  ),
  [
    "an unknown type",
    smallEvent({ actor: { id: "u", type: "robot" } }),
    { "actor.type": badType },
  ],
  [
    "a capitalised type",
    smallEvent({ actor: { id: "u", type: "User" } }),
    { "actor.type": badType },
  ],
  [
    "an unknown outcome",
    smallEvent({ outcome: "maybe" }),
    { outcome: badOutcome },
  ],
  [
    "a capitalised outcome",
    smallEvent({ outcome: "Success" }),
    { outcome: badOutcome },
  ],
  [
    "several faults",
    { outcome: "maybe", actor: { type: "robot" } },
    {
      action: required,
      "actor.id": noID,
      "actor.type": badType,
      outcome: badOutcome,
    },
  ],
  [
    "a number as actor.id",
    smallEvent({ actor: { id: 12 } }),
    { "actor.id": notString },
  ],
  ["a number as action", smallEvent({ action: 1 }), { action: notString }],
  ["a text as actor", smallEvent({ actor: "u" }), { actor: notObject }],
  ["a list as tenant", smallEvent({ tenant: [] }), { tenant: notObject }],
  [
    "a map as context",
    smallEvent({ context: new Map() }),
    { context: notObject },
  ],
  ["an object as targets", smallEvent({ targets: {} }), { targets: notList }],
  [
    "a null target",
    smallEvent({ targets: [null] }),
    { "targets.0": notObject },
  ],
  [
    "a text as one change",
    smallEvent({ changes: { role: "admin" } }),
    { "changes.role": notObject },
  ],
  ["a list as changes", smallEvent({ changes: [] }), { changes: notObject }],
  [
    "a text as metadata",
    smallEvent({ metadata: "x" }),
    { metadata: notObject },
  ],
  [
    "a map as metadata",
    smallEvent({ metadata: new Map() }),
    { metadata: notJSON },
  ],
  [
    "unknown fields at each level",
    {
      action: "a",
      extra: 1,
      redacted: ["x"],
      tenant: { id: "t", extra: 1 },
      actor: { id: "u", extra: 1, onBehalfOf: { extra: 1 } },
      targets: [{ extra: 1 }],
      changes: { role: { to: 1, by: "x" } },
      context: { extra: 1 },
    },
    {
      extra: unknown,
      redacted: unknown,
      "tenant.extra": unknown,
      "actor.extra": unknown,
      "actor.onBehalfOf.extra": unknown,
      "targets.0.extra": unknown,
      "changes.role.by": unknown,
      "context.extra": unknown,
    },
  ],
  [
    "a key with half of a pair",
    smallEvent({ metadata: { "\ud800": 1 } }),
    { metadata: notJSON },
  ],
  [
    "a long tenant id with half of a pair",
    smallEvent({ tenant: { id: "\ud800".repeat(256) } }),
    { "tenant.id": notJSON },
  ],
  [
    "no action and a tenant with only a name",
    smallEvent({ action: "", tenant: { name: "Acme" } }),
    { action: required, "tenant.id": noTenantID },
  ],
  [
    "a value fault and a missing field",
    smallEvent({
      action: "",
      targets: [{}, { metadata: { x: () => 1 } }],
    }),
    { action: required, "targets.1.metadata.x": notJSON },
  ],
  [
    "an actor whose toJSON returns undefined",
    { action: "a", actor: { toJSON: () => undefined } },
    { "actor.id": noID },
  ],
  [
    "an actor whose toJSON returns null",
    { action: "a", actor: { toJSON: () => null } },
    { "actor.id": noID },
  ],
  [
    "a change whose toJSON returns null",
    smallEvent({ changes: { role: { toJSON: () => null } } }),
    { "changes.role": notObject },
  ],
  [
    "a change whose toJSON returns an empty text",
    smallEvent({ changes: { role: { toJSON: () => "" } } }),
    { "changes.role": notObject },
  ],
  [
    "a change whose toJSON returns another toJSON",
    smallEvent({
      changes: {
        role: { toJSON: () => ({ to: 1, toJSON: () => ({ to: 2 }) }) },
      },
    }),
    { "changes.role.toJSON": unknown },
  ],
  [
    "a target whose toJSON returns undefined",
    smallEvent({ targets: [{}, { toJSON: () => undefined }] }),
    { "targets.1": notObject },
  ],
  [
    "a target whose toJSON returns null",
    smallEvent({ targets: [{ toJSON: () => null }] }),
    { "targets.0": notObject },
  ],
  [
    "a tenant id too long to fit in an event",
    smallEvent({ tenant: { id: "x".repeat(70_000) } }),
    { "tenant.id": "must be at most 255 characters" },
  ],
])("refuses %s", (_name, event, fields) => {
  const error = refusal(event);
  expect(error.fields).toEqual(fields);
  expect(error.reason).toBe("");
});

test.each([undefined, null, "a", 1, []])("refuses %j as an event", (event) => {
  const error = refusal(event);
  expect(error.fields).toEqual({});
  expect(error.reason).toBe(notObject);
});

test("lists the faults sorted by name, then the whole-event reason", () => {
  const error = refusal({ actor: {}, reason: "x".repeat(70_000) });
  expect(error.name).toBe("RefusedError");
  expect(error.message).toBe(
    `event refused: action ${required}; actor.id ${noID}; ${tooBig}`,
  );
});

test("gives a RefusedError for very deep nesting", () => {
  let deep: unknown = [];
  for (let i = 0; i < 100_000; i++) deep = [deep];
  const error = refusal(smallEvent({ metadata: { deep } }));
  expect(error.reason).toBe(notJSON);

  const endless = (): unknown => ({ toJSON: () => ({ next: endless() }) });
  expect(refusal(smallEvent({ metadata: { x: endless() } })).reason).toBe(
    notJSON,
  );
});

test("drops what a getter throws", () => {
  const event = {
    actor: { id: "u" },
    get action(): string {
      throw new Error("MARKER");
    },
  };
  const error = refusal(event);
  expect(error.fields).toEqual({ action: notJSON });
  expect(printed(error)).not.toContain("MARKER");

  const trap = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error("MARKER");
      },
    },
  );
  expect(printed(refusal(trap))).not.toContain("MARKER");
});

test.each<[string, Change, string]>([
  ["action", { action: "a\u0000" }, "action"],
  ["reason", { reason: "a\u0000" }, "reason"],
  ["tenant.id", { tenant: { id: "a\u0000" } }, "tenant.id"],
  ["tenant.name", { tenant: { id: "t", name: "a\u0000" } }, "tenant.name"],
  ["actor.id", { actor: { id: "a\u0000" } }, "actor.id"],
  ["actor.name", { actor: { id: "u", name: "a\u0000" } }, "actor.name"],
  ["actor.email", { actor: { id: "u", email: "a\u0000" } }, "actor.email"],
  ...["type", "id", "name"].map((key): [string, Change, string] => [
    `onBehalfOf.${key}`,
    { actor: { id: "u", onBehalfOf: { [key]: "a\u0000" } } },
    `actor.onBehalfOf.${key}`,
  ]),
  ...["type", "id", "name"].map((key): [string, Change, string] => [
    `a second target's ${key}`,
    { targets: [{}, { [key]: "a\u0000" }] },
    `targets.1.${key}`,
  ]),
  ...["ip", "userAgent", "service", "sessionId", "requestId", "causedBy"].map(
    (key): [string, Change, string] => [
      `context.${key}`,
      { context: { [key]: "a\u0000" } },
      `context.${key}`,
    ],
  ),
  ["occurredAt", { occurredAt: "2026-12-24T22:10:03Z\u0000" }, "occurredAt"],
  ["actor.type", { actor: { id: "u", type: "user\u0000" } }, "actor.type"],
  ["outcome", { outcome: "success\u0000" }, "outcome"],
  ["a text alone", { reason: "\u0000" }, "reason"],
  ["at the start", { reason: "\u0000ab" }, "reason"],
  ["in the middle", { reason: "a\u0000b" }, "reason"],
  ["at the end", { reason: "ab\u0000" }, "reason"],
  ["with half of a pair", { reason: "\ud800\u0000" }, "reason"],
  ["metadata", { metadata: { x: "\u0000" } }, "metadata.x"],
  [
    "actor.metadata",
    { actor: { id: "u", metadata: { x: "\u0000" } } },
    "actor.metadata.x",
  ],
  [
    "target metadata",
    { targets: [{ metadata: { x: "\u0000" } }] },
    "targets.0.metadata.x",
  ],
  ["from", { changes: { n: { from: "\u0000" } } }, "changes.n.from"],
  ["to", { changes: { n: { to: "\u0000" } } }, "changes.n.to"],
  ["a nested object", { metadata: { a: { b: "\u0000" } } }, "metadata.a.b"],
  ["a list in a list", { metadata: { a: [["\u0000"]] } }, "metadata.a.0.0"],
  ["toJSON", { metadata: { x: { toJSON: () => "\u0000" } } }, "metadata.x"],
  ["a boxed text", { metadata: { x: Object("\u0000") } }, "metadata.x"],
  ["a raw text", { metadata: { x: JSON.rawJSON('"\\u0000"') } }, "metadata.x"],
  [
    "a getter",
    {
      metadata: {
        get x() {
          return "\u0000";
        },
      },
    },
    "metadata.x",
  ],
])("refuses U+0000 in %s", (_name, change, field) => {
  const error = refusal(smallEvent(change));
  expect(error.fields).toEqual({ [field]: nul });
  expect(error.reason).toBe("");
});

test("names two U+0000 fields, and one with a missing action", () => {
  expect(
    refusal(smallEvent({ reason: "\u0000", outcome: "\u0000" })).fields,
  ).toEqual({ reason: nul, outcome: nul });
  expect(refusal(smallEvent({ action: "", reason: "\u0000" })).fields).toEqual({
    action: required,
    reason: nul,
  });
});

test("accepts the typed characters and other control characters", () => {
  const event = smallEvent({ reason: "\\^@", metadata: { x: "\u0001\n" } });
  expect(encode(event)).toContain('"reason":"\\\\^@"');
});

test.each<[string, Change, string]>([
  ["metadata", { metadata: { "a\u0000": 1 } }, "metadata"],
  [
    "actor metadata",
    { actor: { id: "u", metadata: { "a\u0000": 1 } } },
    "actor.metadata",
  ],
  [
    "target metadata",
    { targets: [{ metadata: { "a\u0000": 1 } }] },
    "targets.0.metadata",
  ],
  ["changes", { changes: { "a\u0000": { to: 1 } } }, "changes"],
  ["a nested object", { metadata: { a: { "b\u0000": 1 } } }, "metadata.a"],
  [
    "an object in a list",
    { metadata: { a: [{ "b\u0000": 1 }] } },
    "metadata.a.0",
  ],
  [
    "what toJSON returns",
    { metadata: { a: { toJSON: () => ({ "b\u0000": 1 }) } } },
    "metadata.a",
  ],
  [
    "an object with a second broken key",
    { metadata: { "a\u0000": 1, "\ud800": 1 } },
    "metadata",
  ],
  [
    "an unknown field of the tenant",
    { tenant: { id: "t", "a\u0000": 1 } },
    "tenant",
  ],
  [
    "an unknown field of a change",
    { changes: { role: { "a\u0000": 1 } } },
    "changes.role",
  ],
])("refuses a U+0000 key in %s", (_name, change, field) => {
  const error = refusal(smallEvent(change));
  expect(error.fields).toEqual({ [field]: nul });
  expect(printed(error)).not.toContain("\u0000");
});

test("speaks of the whole event for a U+0000 key at its top", () => {
  const error = refusal(
    smallEvent({ "a\u0000": "x".repeat(70_000), reason: "y".repeat(70_000) }),
  );
  expect(error.fields).toEqual({});
  expect(error.reason).toBe(nul);
  expect(error.message).toBe(`event refused: ${nul}`);
  expect(printed(error)).not.toContain("\u0000");
});

test("does not check a key that is not sent", () => {
  const event = smallEvent({ metadata: { "a\u0000": undefined } });
  expect(encode(event)).toBe(small);
});

test("the smallest example", () => {
  const event = { action: "user.signed_in", actor: { id: "user_12" } };
  expect(encode(event)).toBe(testdata("smallest.json"));
});

test("the full example", () => {
  const event: Event = {
    action: "member.role_changed",
    occurredAt: new Date("2026-12-24T22:10:03.412Z"),
    outcome: "success",
    reason: "Approved in ticket SUP-4921",
    tenant: { id: "org_99", name: "Acme Ltd" },
    actor: {
      type: "user",
      id: "user_12",
      name: "Ada Okafor",
      email: "ada@example.com",
      onBehalfOf: { type: "user", id: "user_30", name: "Bola Ade" },
      metadata: { role: "owner" },
    },
    targets: [
      { type: "member", id: "member_48", name: "Tunde Bello" },
      { type: "team", id: "team_7", name: "Support" },
    ],
    changes: { role: { from: "viewer", to: "admin" } },
    context: {
      ip: "198.51.100.42",
      userAgent: "Chrome/104.0.0.0",
      service: "accounts",
      sessionId: "sess_7731",
      requestId: "req_9f2",
      causedBy: "invite-accepted-5530",
    },
    metadata: { plan: "pro" },
  };
  expect(encode(event)).toBe(testdata("full.json"));
});

// Every field of T and of what it holds, so that leaving one out here fails the
// type check.
type Full<T> = T extends Date
  ? T
  : T extends object
    ? { [K in keyof T]-?: Full<T[K]> }
    : T;

test("the example with every field", () => {
  const event: Full<Event> = {
    action: "text",
    occurredAt: new Date("2026-12-24T22:10:03.412Z"),
    outcome: "success",
    reason: "text",
    tenant: { id: "text", name: "text" },
    actor: {
      type: "user",
      id: "text",
      name: "text",
      email: "text",
      onBehalfOf: { type: "user", id: "text", name: "text" },
      metadata: { key: "value" },
    },
    targets: [
      { type: "text", id: "text", name: "text", metadata: { key: "value" } },
    ],
    changes: { key: { from: "value", to: "value" } },
    context: {
      ip: "text",
      userAgent: "text",
      service: "text",
      sessionId: "text",
      requestId: "text",
      causedBy: "text",
    },
    metadata: { key: "value" },
  };
  expect(encode(event)).toBe(testdata("every-field.json"));
});

const tenants = JSON.parse(testdata("tenants/table.json")) as {
  case: string;
  id: string;
  times: number;
  name: string;
  reason: string;
}[];

test("the tenant table has some accepted and some refused rows", () => {
  expect(tenants).toHaveLength(10);
  expect(tenants.some((row) => row.reason === "")).toBe(true);
  expect(tenants.some((row) => row.reason !== "")).toBe(true);
});

test.each(tenants)("the tenant: $case", ({ id, times, name, reason }) => {
  const event = smallEvent({ tenant: { id: id.repeat(times), name } });
  if (reason === "") {
    expect(() => encode(event)).not.toThrow();
  } else {
    expect(refusal(event).fields).toEqual({ "tenant.id": reason });
  }
});

// An event whose JSON is size bytes long, the end of it made of char.
function sized(size: number, char: string): Change {
  const rest = size - (encode(smallEvent({ reason: "x" })).length - 1);
  const width = Buffer.byteLength(char);
  return smallEvent({
    reason: char.repeat(Math.floor(rest / width)) + "x".repeat(rest % width),
  });
}

test.each<[number, string]>([
  [65_536, "x"],
  [65_536, "é"],
  [65_536, "<"],
])("accepts %i bytes of %s", (size, char) => {
  expect(Buffer.byteLength(encode(sized(size, char)))).toBe(size);
});

test.each<[number, string]>([
  [65_537, "x"],
  [65_537, "é"],
])("refuses %i bytes of %s", (size, char) => {
  const error = refusal(sized(size, char));
  expect(error.fields).toEqual({});
  expect(error.reason).toBe(tooBig);
});

test("names a missing action of an event that is too big", () => {
  const error = refusal({ ...sized(70_000, "x"), action: "" });
  expect(error.fields).toEqual({ action: required });
  expect(error.reason).toBe(tooBig);
});

test.each<[string, unknown, string]>([
  ["a Date", new Date("2026-12-24T22:10:03.412Z"), "2026-12-24T22:10:03.412Z"],
  ["tenths", new Date("2026-12-24T22:10:03.400Z"), "2026-12-24T22:10:03.4Z"],
  ["a whole second", new Date("2026-12-24T22:10:03Z"), "2026-12-24T22:10:03Z"],
  ["an offset", "2026-12-24T23:10:03+01:00", "2026-12-24T23:10:03+01:00"],
  ["zeros", "2026-12-24T22:10:03.400Z", "2026-12-24T22:10:03.400Z"],
  ["a leap day", "2028-02-29T00:00:00Z", "2028-02-29T00:00:00Z"],
])("writes the time of %s", (_name, occurredAt, text) => {
  expect(encode(smallEvent({ occurredAt }))).toBe(
    `{"action":"a","occurredAt":"${text}","actor":{"id":"u"}}`,
  );
});

test("writes a Date in metadata the same way", () => {
  const metadata = { at: new Date("2026-12-24T22:10:03.400Z") };
  expect(encode(smallEvent({ metadata }))).toContain(
    '"at":"2026-12-24T22:10:03.4Z"',
  );
});

test.each<[string, unknown, string]>([
  ["an invalid Date", new Date(Number.NaN), badTime],
  ["the year 10000", new Date(Date.UTC(10_000, 0, 1)), notJSON],
  ["30 February", "2026-02-30T00:00:00Z", badTime],
  ["29 February 2026", "2026-02-29T00:00:00Z", badTime],
  ["no time zone", "2026-12-24T22:10:03", badTime],
  ["a date only", "2026-12-24", badTime],
  ["hour 24", "2026-12-24T24:00:00Z", badTime],
  ["no time", "yesterday", badTime],
  ["a number", 1_798_150_203, badTime],
])("refuses the time of %s", (_name, occurredAt, reason) => {
  expect(refusal(smallEvent({ occurredAt })).fields).toEqual({
    occurredAt: reason,
  });
});

const marker = "MARKER-ada@example.com";

test.each<[string, Change]>([
  ["type", { actor: { id: "u", type: marker } }],
  ["outcome", { outcome: marker }],
  ["an oversized event", { reason: marker.repeat(4000) }],
  [
    "its own toJSON",
    {
      metadata: {
        x: {
          toJSON() {
            throw new Error(marker);
          },
        },
      },
    },
  ],
  ["a tenant with no id", { tenant: { name: marker } }],
  ["a long tenant id", { tenant: { id: marker.repeat(20), name: marker } }],
  ["an unknown field", { extra: marker }],
  ["a wrong type", { actor: { id: [marker] } }],
  ["a time", { occurredAt: marker }],
  ["U+0000", { reason: `${marker}\u0000` }],
  ["a U+0000 key", { metadata: { [`${marker}\u0000`]: marker } }],
])("an error about %s holds no value", (_name, change) => {
  const error = refusal(smallEvent(change));
  expect(printed(error)).not.toContain("MARKER");
  expect(error.cause).toBeUndefined();
});

type Place = [string, (value: unknown) => unknown];

// Every place that takes a value of the app, each as an event with that value in
// it. A value under a secret key is not one: it is hidden without being looked
// at.
const places: Place[] = [
  ["the event", (value) => value],
  ...[
    "action",
    "occurredAt",
    "outcome",
    "reason",
    "tenant",
    "actor",
    "targets",
    "changes",
    "context",
    "metadata",
  ].map((key): Place => [key, (value) => smallEvent({ [key]: value })]),
  ...["id", "name"].map((key): Place => [
    `tenant.${key}`,
    (value) => smallEvent({ tenant: { id: "t", name: "n", [key]: value } }),
  ]),
  ...["type", "id", "name", "email", "onBehalfOf", "metadata"].map(
    (key): Place => [
      `actor.${key}`,
      (value) => smallEvent({ actor: { id: "u", [key]: value } }),
    ],
  ),
  ...["type", "id", "name"].map((key): Place => [
    `actor.onBehalfOf.${key}`,
    (value) => smallEvent({ actor: { id: "u", onBehalfOf: { [key]: value } } }),
  ]),
  ...["ip", "userAgent", "service", "sessionId", "requestId", "causedBy"].map(
    (key): Place => [
      `context.${key}`,
      (value) => smallEvent({ context: { [key]: value } }),
    ],
  ),
  ["a target", (value) => smallEvent({ targets: [{}, value] })],
  ...["type", "id", "name", "metadata"].map((key): Place => [
    `targets.0.${key}`,
    (value) => smallEvent({ targets: [{ [key]: value }] }),
  ]),
  ["a change", (value) => smallEvent({ changes: { n: value } })],
  ["from", (value) => smallEvent({ changes: { n: { from: value } } })],
  ["to", (value) => smallEvent({ changes: { n: { to: value } } })],
  ["in metadata", (value) => smallEvent({ metadata: { x: value } })],
  [
    "in actor.metadata",
    (value) => smallEvent({ actor: { id: "u", metadata: { x: value } } }),
  ],
  [
    "in target metadata",
    (value) => smallEvent({ targets: [{ metadata: { x: value } }] }),
  ],
  ["nested metadata", (value) => smallEvent({ metadata: { x: { y: value } } })],
  ["a list item", (value) => smallEvent({ metadata: { x: [1, value] } })],
  ["a bad key", (value) => smallEvent({ metadata: { "a\u0000": value } })],
  [
    "a bad key of changes",
    (value) => smallEvent({ changes: { "a\u0000": value } }),
  ],
];

function throwing() {
  return {
    toJSON() {
      throw new Error("MARKER");
    },
  };
}

// An object of a class that JSON writes as {}.
class Private {
  readonly #secret = "s";
  peek(): string {
    return this.#secret;
  }
}

const values: [string, unknown][] = [
  ["a Headers", new Headers([["a", "b"]])],
  ["an object with only private fields", new Private()],
  ["undefined", undefined],
  ["null", null],
  ["an empty text", ""],
  ["a text", "x"],
  ["an actor type", "user"],
  ["a time", "2026-12-24T22:10:03Z"],
  ["a text with U+0000", "a\u0000"],
  ["a long text", "x".repeat(70_000)],
  ["a long text with U+0000", `${"x".repeat(70_000)}\u0000`],
  ["half of a pair", "\ud800"],
  ["zero", 0],
  ["NaN", Number.NaN],
  ["false", false],
  ["a bigint", 5n],
  ["a symbol", Symbol("s")],
  ["a function", () => 1],
  ["an empty object", {}],
  ["an object with id", { id: "i" }],
  ["an object with to", { to: 1 }],
  ["an object with a bad key", { "a\u0000": 1 }],
  ["an empty list", []],
  ["a list of an empty object", [{}]],
  ["a list of null", [null]],
  ["a Date", new Date("2026-12-24T22:10:03Z")],
  ["an invalid Date", new Date(Number.NaN)],
  ["a boxed text", Object("x")],
  ["a map", new Map()],
  ["a raw number", JSON.rawJSON("1")],
  ["a raw text", JSON.rawJSON('"x"')],
];

function outcome(event: unknown): unknown {
  try {
    return encode(event);
  } catch (error) {
    expect(error).toBeInstanceOf(RefusedError);
    const { fields, reason } = error as RefusedError;
    return { fields, reason };
  }
}

test.each(places)(
  "treats what toJSON returns in %s as the value itself",
  (_place, event) => {
    for (const [name, value] of values) {
      let calls = 0;
      const wrapped = {
        toJSON() {
          calls++;
          return value;
        },
      };
      expect([name, outcome(event(wrapped))]).toEqual([
        name,
        outcome(event(value)),
      ]);
      expect([name, calls]).toEqual([name, 1]);
    }
  },
);

test.each(places)(
  "does not call the toJSON of what toJSON returns in %s",
  (_place, event) => {
    let calls = 0;
    const inner = () => {
      calls++;
      return "x";
    };
    for (const returned of [{ to: 1, toJSON: inner }, { toJSON: inner }]) {
      outcome(event({ toJSON: () => returned }));
    }
    expect(calls).toBe(0);
  },
);

test.each(places)("drops what a toJSON throws in %s", (_place, event) => {
  const error = refusal(event(throwing()));
  expect(printed(error)).not.toContain("MARKER");
  expect(printed(error)).not.toContain("\u0000");
});

const self: unknown[] = [];
self.push(self);

const refusedItems: [string, unknown][] = [
  ["NaN", Number.NaN],
  ["a bigint", 5n],
  ["a function", () => 1],
  ["a text with U+0000", "\u0000"],
  ["an invalid Date", new Date(Number.NaN)],
  ["a raw number", JSON.rawJSON("1e400")],
  ["a circle", self],
  ["a throwing toJSON", throwing()],
  ["NaN from toJSON", { toJSON: () => Number.NaN }],
];

test.each(refusedItems)(
  "does not count %s in a list towards the size",
  (_name, value) => {
    const items = Array(20_000).fill(value);
    for (const event of [
      smallEvent({ metadata: { x: items } }),
      smallEvent({ metadata: { x: { toJSON: () => items } } }),
      smallEvent({ changes: { n: { to: items } } }),
    ]) {
      const error = refusal(event);
      expect(Object.keys(error.fields)).toHaveLength(20_000);
      expect(error.reason).toBe("");
    }
  },
);

test.each(places.filter(([place]) => place !== "the event"))(
  "does not count a refused value in %s towards the size",
  (_place, event) => {
    const long = `${"x".repeat(70_000)}\u0000`;
    for (const value of [long, { toJSON: () => long }]) {
      expect(refusal(event(value)).reason).not.toBe(tooBig);
    }
  },
);

class PrivateWithGetter {
  readonly #secret = "s";
  get secret(): string {
    return this.#secret;
  }
}

class Empty {}

class OnlyUndefined {
  a = undefined;
}

function formData(): FormData {
  const form = new FormData();
  form.append("a", "b");
  return form;
}

const refusedObjects: [string, unknown][] = [
  ["a URLSearchParams", new URLSearchParams("a=b")],
  ["a Headers", new Headers([["a", "b"]])],
  ["a FormData", formData()],
  ["a Blob", new Blob(["a"])],
  ["a File", new File(["a"], "a.txt")],
  [
    "a Request",
    new Request("https://h.example", { method: "POST", body: "a" }),
  ],
  ["a Response", new Response("a")],
  ["a ReadableStream", new ReadableStream()],
  ["an AbortSignal", new AbortController().signal],
  ["a WeakRef", new WeakRef({ a: 1 })],
  ["a list iterator", [1, 2][Symbol.iterator]()],
  ["an Intl.NumberFormat", new Intl.NumberFormat("en")],
  ["only private fields", new Private()],
  ["private fields and a getter", new PrivateWithGetter()],
  ["an empty class", new Empty()],
  ["only an undefined property", new OnlyUndefined()],
  ["a Headers from toJSON", { toJSON: () => new Headers([["a", "b"]]) }],
];

const openPlaces: Place[] = [
  ["metadata", (value) => smallEvent({ metadata: value })],
  ["metadata.x", (value) => smallEvent({ metadata: { x: value } })],
  ["metadata.x.y", (value) => smallEvent({ metadata: { x: { y: value } } })],
  ["metadata.x.1", (value) => smallEvent({ metadata: { x: [1, value] } })],
  [
    "actor.metadata",
    (value) => smallEvent({ actor: { id: "u", metadata: value } }),
  ],
  [
    "actor.metadata.x",
    (value) => smallEvent({ actor: { id: "u", metadata: { x: value } } }),
  ],
  [
    "targets.0.metadata",
    (value) => smallEvent({ targets: [{ metadata: value }] }),
  ],
  [
    "targets.0.metadata.x",
    (value) => smallEvent({ targets: [{ metadata: { x: value } }] }),
  ],
  [
    "changes.n.from",
    (value) => smallEvent({ changes: { n: { from: value } } }),
  ],
  ["changes.n.to", (value) => smallEvent({ changes: { n: { to: value } } })],
  [
    "changes.n.to.a.0",
    (value) => smallEvent({ changes: { n: { to: { a: [value] } } } }),
  ],
];

test.each(refusedObjects)(
  "refuses an object with %s in every open place",
  (_name, value) => {
    for (const [name, event] of openPlaces) {
      const error = refusal(event(value));
      expect(error.fields).toEqual({ [name]: notJSON });
      expect(error.reason).toBe("");
    }
  },
);

const fixedPlaces: Place[] = [
  ["changes", (value) => smallEvent({ changes: value })],
  ["changes.n", (value) => smallEvent({ changes: { n: value } })],
  ["targets.1", (value) => smallEvent({ targets: [{}, value] })],
  ["context", (value) => smallEvent({ context: value })],
  ["tenant", (value) => smallEvent({ tenant: value })],
  ["actor", (value) => smallEvent({ actor: value })],
  [
    "actor.onBehalfOf",
    (value) => smallEvent({ actor: { id: "u", onBehalfOf: value } }),
  ],
];

test.each(fixedPlaces)("refuses an object of a class as %s", (name, event) => {
  for (const value of [new Headers([["a", "b"]]), new Private()]) {
    const error = refusal(event(value));
    expect(error.fields).toEqual({ [name]: notJSON });
    expect(error.reason).toBe("");
  }
});

test("refuses changes of a class with only an undefined property", () => {
  const error = refusal(smallEvent({ changes: new OnlyUndefined() }));
  expect(error.fields).toEqual({ changes: notJSON });
});

class Point {
  x = 1;
}

class OnlyNull {
  x = null;
}

test.each<[string, unknown, string]>([
  ["a plain object", {}, "{}"],
  ["an object without a prototype", Object.create(null), "{}"],
  ["an object from node:vm", runInNewContext("({})"), "{}"],
  ["a plain object with an undefined property", { a: undefined }, "{}"],
  ["an object of a class with a value", new Point(), '{"x":1}'],
  ["an object of a class with null", new OnlyNull(), '{"x":null}'],
  ["a URL", new URL("https://h.example/p"), '"https://h.example/p"'],
  ["a Buffer", Buffer.from("a"), '{"type":"Buffer","data":[97]}'],
])("accepts %s", (_name, value, json) => {
  const start = '{"action":"a","actor":{"id":"u"}';
  expect(encode(smallEvent({ metadata: { x: value } }))).toBe(
    `${start},"metadata":{"x":${json}}}`,
  );
  expect(encode(smallEvent({ changes: { n: { to: value } } }))).toBe(
    `${start},"changes":{"n":{"to":${json}}}}`,
  );
});

test("keeps an empty target", () => {
  expect(encode(smallEvent({ targets: [{}] }))).toBe(
    '{"action":"a","actor":{"id":"u"},"targets":[{}]}',
  );
});

class GetterTenant {
  readonly #id = "t";
  readonly #name = "n";
  get id(): string {
    return this.#id;
  }
  get name(): string {
    return this.#name;
  }
}

class GetterActor {
  readonly #id = "u";
  get type(): string {
    return "user";
  }
  get id(): string {
    return this.#id;
  }
  get name(): string {
    return "n";
  }
  get email(): string {
    return "e";
  }
  get onBehalfOf(): unknown {
    return { id: "b" };
  }
  get metadata(): unknown {
    return { m: 1 };
  }
}

class GetterChange {
  readonly #from = 1;
  get from(): number {
    return this.#from;
  }
  get to(): number {
    return 2;
  }
}

test("sends in full what getters of a class give", () => {
  const event = {
    action: "a",
    tenant: new GetterTenant(),
    actor: new GetterActor(),
    changes: { n: new GetterChange() },
  };
  expect(encode(event)).toBe(
    '{"action":"a","tenant":{"id":"t","name":"n"},"actor":{"type":"user","id":"u","name":"n","email":"e","onBehalfOf":{"id":"b"},"metadata":{"m":1}},"changes":{"n":{"from":1,"to":2}}}',
  );
});

class UnsetOwn {
  id = undefined;
  ip = undefined;
}

class UnsetGetters {
  readonly #value: string | undefined = undefined;
  get type(): string | undefined {
    return this.#value;
  }
  get id(): string | undefined {
    return this.#value;
  }
  get name(): string | undefined {
    return this.#value;
  }
  get ip(): string | undefined {
    return this.#value;
  }
}

test.each<[string, unknown]>([
  ["its own unset fields", new UnsetOwn()],
  ["getters that give undefined", new UnsetGetters()],
])("reads an object of a class with %s as unset", (_name, value) => {
  for (const change of [
    { context: value },
    { tenant: value },
    { actor: { id: "u", onBehalfOf: value } },
  ]) {
    expect(encode(smallEvent(change))).toBe(small);
  }
  expect(encode(smallEvent({ targets: [value] }))).toBe(
    '{"action":"a","actor":{"id":"u"},"targets":[{}]}',
  );
  expect(refusal(smallEvent({ actor: value })).fields).toEqual({
    "actor.id": noID,
  });
});

test("reads a Blob as a target or a party by its type only", () => {
  const blob = new Blob(["a"]);
  expect(encode(smallEvent({ targets: [blob] }))).toBe(
    '{"action":"a","actor":{"id":"u"},"targets":[{}]}',
  );
  expect(encode(smallEvent({ actor: { id: "u", onBehalfOf: blob } }))).toBe(
    small,
  );
});

test("refuses only the property at fault", () => {
  class WithFunction {
    f = () => 1;
  }
  class WithThrowingProperty {
    constructor() {
      Object.defineProperty(this, "a", {
        enumerable: true,
        get() {
          throw new Error("MARKER");
        },
      });
    }
  }
  class WithThrowingGetter {
    get id(): string {
      throw new Error("MARKER");
    }
  }
  for (const [value, name] of [
    [new WithFunction(), "metadata.x.f"],
    [new WithThrowingProperty(), "metadata.x.a"],
  ] as const) {
    const error = refusal(smallEvent({ metadata: { x: value } }));
    expect(error.fields).toEqual({ [name]: notJSON });
  }
  const error = refusal(smallEvent({ tenant: new WithThrowingGetter() }));
  expect(error.fields).toEqual({ "tenant.id": notJSON });
});

test("refuses the same object under each of its names", () => {
  const value = new Private();
  const error = refusal(smallEvent({ metadata: { a: value, b: value } }));
  expect(error.fields).toEqual({
    "metadata.a": notJSON,
    "metadata.b": notJSON,
  });
});

test("sends an object of a class that holds only a secret", () => {
  class Secret {
    password = "p";
  }
  expect(encode(smallEvent({ metadata: { x: new Secret() } }))).toBe(
    '{"action":"a","actor":{"id":"u"},"metadata":{"x":{"password":"[redacted]"}},"redacted":["metadata.x.password"]}',
  );
});

test("gives one reason for a class with only a U+0000 key", () => {
  class BadKey {
    "a\u0000" = 1;
  }
  const error = refusal(smallEvent({ metadata: { x: new BadKey() } }));
  expect(error.fields).toEqual({ "metadata.x": nul });
});

function fail(): never {
  throw new Error("MARKER");
}

// The first call is the check for an Error, so this one fails at a later one.
function failsLater(): object {
  let calls = 0;
  return new Proxy(new Empty(), {
    getPrototypeOf: (target) =>
      calls++ === 0 ? Reflect.getPrototypeOf(target) : fail(),
  });
}

test.each<[string, Change]>([
  [
    "its prototype",
    { metadata: { x: new Proxy({}, { getPrototypeOf: fail }) } },
  ],
  ["its prototype, later", { metadata: { x: failsLater() } }],
  ["a name", { context: new Proxy(new Headers(), { has: fail }) }],
])("drops what a Proxy throws when asked for %s", (_name, change) => {
  const error = refusal(smallEvent(change));
  expect(printed(error)).not.toContain("MARKER");
});
