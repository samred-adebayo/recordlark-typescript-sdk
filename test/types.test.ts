// Type-checks programs against the types of the installed package: every
// optional field takes undefined, and what is wrong stays a type error.

import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";

import { type App, eventsIn, makeApp } from "./app.js";
import { service } from "./fakes.js";

// Each optional field of each type, with the code of a value of the wrong type,
// or null for a field that takes every value.
const optional: Record<string, Record<string, string | null>> = {
  Config: {
    url: "5",
    apiKey: "5",
    onError: "5",
    redact: "5",
    maxWaiting: '"5"',
    waitTimeout: '"5"',
    off: '"yes"',
    fetch: "5",
  },
  RecordOptions: { dedupeKey: "5" },
  WaitOptions: { timeout: '"5"' },
  Event: {
    occurredAt: "5",
    outcome: '"other"',
    reason: "5",
    tenant: "5",
    targets: "5",
    changes: "5",
    context: "5",
    metadata: "5",
  },
  Tenant: { id: "5", name: "5" },
  Actor: {
    type: '"other"',
    id: "5",
    name: "5",
    email: "5",
    onBehalfOf: "5",
    metadata: "5",
  },
  Party: { type: '"other"', id: "5", name: "5" },
  Target: { type: "5", id: "5", name: "5", metadata: "5" },
  Change: { from: null, to: null },
  Context: {
    ip: "5",
    userAgent: "5",
    service: "5",
    sessionId: "5",
    requestId: "5",
    causedBy: "5",
  },
};

const types = Object.keys(optional);
const imports = `import type { ${types.join(", ")} } from "recordlark";\n`;

// A statement that gives one field of a type, beside the fields it requires.
function statement(name: string, type: string, field: string): string {
  const required = type === "Event" ? 'action: "a", actor: { id: "u" }, ' : "";
  return `const ${name}: ${type} = { ${required}${field} };\n`;
}

function takesUndefined(): string {
  let code = imports;
  // The table must hold the optional fields of each type, no more and no less.
  code +=
    "type Optional<T> = { [K in keyof T]-?: " +
    "Record<never, never> extends Pick<T, K> ? K : never }[keyof T];\n";
  for (const [type, fields] of Object.entries(optional)) {
    const names = Object.keys(fields).map((field) => `${field}: true`);
    code += `const all${type}: Record<Optional<${type}>, true> = { ${names.join(", ")} };\n`;
    for (const field of Object.keys(fields)) {
      code += statement(`${type}_${field}`, type, `${field}: undefined`);
    }
  }
  return code;
}

function staysWrong(): { code: string; count: number } {
  const wrong: [type: string, field: string][] = [];
  for (const [type, fields] of Object.entries(optional)) {
    for (const [field, value] of Object.entries(fields)) {
      if (value === null) continue;
      wrong.push([type, `${field}: ${value}`], [type, `${field}: null`]);
    }
    wrong.push([type, "other: 1"]);
  }
  let code = imports;
  const expectError = (text: string) => {
    code += `// @ts-expect-error\n${text}`;
  };
  wrong.forEach(([type, field], i) => {
    expectError(statement(`wrong${i}`, type, field));
  });
  const others = [
    'const noAction: Event = { action: undefined, actor: { id: "u" } };\n',
    'const noActor: Event = { action: "a", actor: undefined };\n',
    statement("noChange", "Event", "changes: { c: undefined }"),
    statement("noTarget", "Event", "targets: [undefined]"),
  ];
  others.forEach(expectError);
  return { code, count: wrong.length + others.length };
}

// What an app may give: undefined for every optional field.
const runs = `
import { Client, type Event } from "recordlark";

const off = new Client({
  off: true,
  url: undefined,
  apiKey: undefined,
  onError: undefined,
  redact: undefined,
  maxWaiting: undefined,
  waitTimeout: undefined,
  fetch: undefined,
});
const on = new Client({
  url: process.env.RECORDLARK_URL,
  apiKey: process.env.RECORDLARK_API_KEY,
  onError: undefined,
  redact: undefined,
  maxWaiting: undefined,
  waitTimeout: undefined,
  off: undefined,
  fetch: undefined,
});

const bare: Event = {
  action: "user.login",
  actor: { id: "u1" },
  occurredAt: undefined,
  outcome: undefined,
  reason: undefined,
  tenant: undefined,
  targets: undefined,
  changes: undefined,
  context: undefined,
  metadata: undefined,
};
const nested: Event = {
  action: "user.login",
  tenant: { id: undefined, name: undefined },
  actor: {
    id: "u1",
    type: undefined,
    name: undefined,
    email: undefined,
    onBehalfOf: { type: undefined, id: undefined, name: undefined },
    metadata: undefined,
  },
  targets: [
    { type: undefined, id: undefined, name: undefined, metadata: undefined },
  ],
  changes: { c: { from: undefined, to: undefined } },
  context: {
    ip: undefined,
    userAgent: undefined,
    service: undefined,
    sessionId: undefined,
    requestId: undefined,
    causedBy: undefined,
  },
};
// An actor with no id must be anonymous.
const anonymous: Event = {
  action: "page.viewed",
  actor: { type: "anonymous", id: undefined },
};

for (const client of [off, on]) {
  for (const event of [bare, nested, anonymous]) {
    client.record(event, undefined);
    client.record(event, { dedupeKey: undefined });
    await client.recordAndWait(event, undefined);
    await client.recordAndWait(event, {
      dedupeKey: undefined,
      timeout: undefined,
    });
  }
  await client.flush(undefined);
  await client.flush({ timeout: undefined });
  await client.close({ timeout: undefined });
}
console.log(off.notSaved() + on.notSaved());
`;

let app: App;
beforeAll(async () => {
  app = await makeApp();
  app.link("@types/node");
}, 120_000);
afterAll(() => {
  app?.remove();
});

// The settings of tsc --init set exactOptionalPropertyTypes.
describe.each([
  ["exact", {}],
  ["loose", { exactOptionalPropertyTypes: false }],
])("with %s optional property types", (name, options) => {
  // As an ES module and as CommonJS, which read different type files.
  async function check(file: string, code: string) {
    const files = [`${file}-${name}.mts`, `${file}-${name}.cts`];
    for (const each of files) app.write(each, code);
    return app.compile(`${file}-${name}`, files, { ...options, noEmit: true });
  }

  test("every optional field takes undefined", async () => {
    const compiled = await check("takes", takesUndefined());
    expect(compiled.stdout).toBe("");
    expect(compiled.code).toBe(0);
  }, 60_000);

  test("a wrong type and an unknown field are still errors", async () => {
    const { code, count } = staysWrong();
    // 39 fields with a wrong type and null, 10 unknown fields and 4 others.
    expect(count).toBe(39 * 2 + 10 + 4);
    // An error that does not come makes @ts-expect-error one.
    const compiled = await check("wrong", code);
    expect(compiled.stdout).toBe("");
    expect(compiled.code).toBe(0);
  }, 60_000);
});

test("what the types take also runs", async () => {
  app.write("runs.mts", runs);
  const compiled = await app.compile("runs", ["runs.mts"]);
  expect(compiled.stdout).toBe("");
  const { url, requests } = await service();
  const ran = await app.node(["out/runs.mjs"], {
    RECORDLARK_URL: url,
    RECORDLARK_API_KEY: "rk_test",
  });
  expect(ran).toEqual({ code: 0, stdout: "0\n", stderr: "" });
  // The client that is on sends 6 events at once and 6 in batches.
  expect(eventsIn(requests)).toHaveLength(12);
}, 60_000);
