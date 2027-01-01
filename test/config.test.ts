import { Console } from "node:console";
import { readFileSync } from "node:fs";
import { Writable } from "node:stream";
import { format, inspect } from "node:util";

import { expect, test } from "vite-plus/test";

import { type Fetch, readConfig } from "../src/config.js";

const url = "https://audit.example.com:8443/base";
const apiKey = "rk_SECRET-KEY";
const on = { url, apiKey };

function refusal(config: unknown): Error {
  try {
    readConfig(config);
  } catch (error) {
    return error as Error;
  }
  throw new Error("the settings were accepted");
}

function printed(error: Error): string {
  return [
    String(error),
    error.stack,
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

test.each([
  ["empty address", { ...on, url: "" }, "url"],
  ["blank address", { ...on, url: "  \t" }, "url"],
  ["no address", { apiKey }, "url"],
  ["empty key", { ...on, apiKey: "" }, "apiKey"],
  ["blank key", { ...on, apiKey: " \n" }, "apiKey"],
  ["no key", { url }, "apiKey"],
  ["key with a newline", { ...on, apiKey: `${apiKey}\n` }, "apiKey"],
  ["key with a space", { ...on, apiKey: "rk_SECRET KEY" }, "apiKey"],
  ["key that is not ASCII", { ...on, apiKey: "rk_SECRÉT-KEY" }, "apiKey"],
  ["relative address", { ...on, url: "audit-host/path" }, "url"],
  ["not http", { ...on, url: "ftp://audit-host" }, "url"],
  ["no host", { ...on, url: "https:///path-of-audit-host" }, "url"],
  ["no slashes", { ...on, url: "https:audit-host" }, "url"],
  ["only a port", { ...on, url: "http://:8080" }, "url"],
  ["a port that is no number", { ...on, url: "http://audit-host:x" }, "url"],
  [
    "user and password",
    { ...on, url: "https://audit-user:audit-pass@audit-host" },
    "url",
  ],
  ["an empty user", { ...on, url: "https://@audit-host" }, "url"],
  ["cannot be parsed", { ...on, url: "https://audit-host/%zz" }, "url"],
  ["a space before", { ...on, url: " https://audit-host" }, "url"],
  ["a space inside", { ...on, url: "https://audit-host/a b" }, "url"],
  ["a control character", { ...on, url: "https://audit-host/\u0001" }, "url"],
  ["a backslash", { ...on, url: "https://audit-host\\path" }, "url"],
  ["negative maxWaiting", { ...on, maxWaiting: -1 }, "maxWaiting"],
  ["a part of a waiting event", { ...on, maxWaiting: 1.5 }, "maxWaiting"],
  ["negative waitTimeout", { ...on, waitTimeout: -1 }, "waitTimeout"],
  [
    "waitTimeout too long",
    { ...on, waitTimeout: 2_147_483_648 },
    "waitTimeout",
  ],
  ["waitTimeout NaN", { ...on, waitTimeout: Number.NaN }, "waitTimeout"],
  ["off with negative maxWaiting", { off: true, maxWaiting: -1 }, "maxWaiting"],
  [
    "off with negative waitTimeout",
    { off: true, waitTimeout: -1 },
    "waitTimeout",
  ],
  ["url of the wrong type", { ...on, url: new URL(url) }, "url"],
  ["apiKey of the wrong type", { ...on, apiKey: 12345 }, "apiKey"],
  ["onError of the wrong type", { ...on, onError: "audit-log" }, "onError"],
  ["redact as a single text", { ...on, redact: "audit-name" }, "redact"],
  ["redact with a number", { ...on, redact: [12345] }, "redact"],
  ["maxWaiting as text", { ...on, maxWaiting: "12345" }, "maxWaiting"],
  ["waitTimeout as text", { ...on, waitTimeout: "12345" }, "waitTimeout"],
  ["off as the text false", { ...on, off: "false" }, "off"],
  ["off as null", { ...on, off: null }, "off"],
  ["an unknown setting", { ...on, redcat: ["audit-name"] }, "redcat"],
  ["fetch of the wrong type", { ...on, fetch: "audit-fetch" }, "fetch"],
  ["off with fetch as null", { off: true, fetch: null }, "fetch"],
])("refuses %s", (_name, config, setting) => {
  const error = refusal(config);
  expect(error.message).toContain(`recordlark: ${setting} `);
  expect(error.cause).toBeUndefined();
  for (const secret of ["audit-", "audit.example", "SECR", "12345"]) {
    expect(error.message).not.toContain(secret);
    expect(String(error)).not.toContain(secret);
    expect(JSON.stringify(error)).not.toContain(secret);
  }
});

test("no printed form of an error holds a value", () => {
  for (const config of [
    { ...on, url: "https://MARKER@audit-host" },
    { ...on, url: "https://audit-host:MARKER" },
    { ...on, apiKey: "MARKER with a space" },
  ]) {
    // The stack names this file, so only the marker is looked for.
    expect(printed(refusal(config))).not.toContain("MARKER");
  }
});

test.each([undefined, null, "audit", []])(
  "refuses %j as settings",
  (config) => {
    expect(refusal(config).message).toContain("the settings must be an object");
  },
);

test("fills the defaults", () => {
  const settings = readConfig(on);
  expect(settings).toMatchObject({
    off: false,
    host: "audit.example.com:8443",
    redact: [],
    maxWaiting: 10_000,
    waitTimeout: 5000,
  });
});

test("takes 0 as the default", () => {
  const settings = readConfig({ ...on, maxWaiting: 0, waitTimeout: 0 });
  expect(settings).toMatchObject({ maxWaiting: 10_000, waitTimeout: 5000 });
});

test("keeps the app's own settings", () => {
  const onError = () => {};
  const settings = readConfig({
    url: "HTTP://Localhost:80/x?y=1",
    apiKey,
    onError,
    maxWaiting: 3,
    waitTimeout: 2_147_483_647,
  });
  expect(settings).toMatchObject({
    host: "Localhost:80",
    onError,
    maxWaiting: 3,
    waitTimeout: 2_147_483_647,
  });
});

test("off needs no address or key, and checks neither", () => {
  expect(readConfig({ off: true }).off).toBe(true);
  expect(
    readConfig({ off: true, url: "not an address", apiKey: " " }).off,
  ).toBe(true);
  expect(readConfig({ off: true, url: 1, apiKey: 2 }).off).toBe(true);
});

test("keeps the app's own fetch, and takes the one of Node.js", () => {
  // The type check fails here if globalThis.fetch is not a Fetch.
  const fetch: Fetch = globalThis.fetch;
  expect(readConfig({ ...on, fetch }).fetch).toBe(fetch);
  expect(readConfig(on).fetch).toBeUndefined();
});

test("copies the list of names", () => {
  const redact = ["apiKey"];
  const settings = readConfig({ off: true, redact });
  redact[0] = "changed";
  expect(settings.redact).toEqual(["apiKey"]);
});

// Each address with the answers of the Go SDK and of this package.
const addresses: [string, string, string][] = [
  ["https://a:99999", "accepts", "refuses"],
  ["http://256.1.1.1", "accepts", "refuses"],
  ["http://4294967296", "accepts", "refuses"],
  ["https://h.example/a b", "accepts", "refuses"],
  ["https://h.example/a\\b", "accepts", "refuses"],
  ["https://h.example?q=%zz", "accepts", "refuses"],
  ["https://[::1%25en0]", "accepts", "refuses"],
  ["https://a<b", "accepts", "refuses"],
  ["https://a%41", "refuses", "accepts"],
  ["https://a{b}", "refuses", "accepts"],
];

test.each(addresses)("judges %s as documented", (address, _go, answer) => {
  const config = { url: address, apiKey };
  if (answer === "accepts") expect(() => readConfig(config)).not.toThrow();
  else {
    expect(refusal(config).message).toBe(
      "recordlark: url must be an http or https address with a host and no user name or password",
    );
  }
});

test("the document lists the same addresses and answers", () => {
  const document = readFileSync(
    new URL("../docs/differences-from-go.md", import.meta.url),
    "utf8",
  );
  const section = document
    .split(/^## /m)
    .find((part) => part.startsWith("Service addresses\n"));
  expect(section).toBeDefined();
  const row =
    /^\|\s*`([^`]+)`\s*\|\s*(accepts|refuses)\s*\|\s*(accepts|refuses)\s*\|/gm;
  const rows = [...(section ?? "").matchAll(row)].map((match) =>
    match.slice(1),
  );
  expect(rows).toEqual(addresses);
  // No example outside the table.
  expect(section?.match(/https?:\/\//g)).toHaveLength(addresses.length);
});
