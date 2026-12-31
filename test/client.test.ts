import { Console } from "node:console";
import { Writable } from "node:stream";
import { format, inspect } from "node:util";

import { expect, test } from "vite-plus/test";

import { Client } from "../src/client.js";

const url = "https://audit.example.com:8443/base";
const apiKey = "rk_SECRET-KEY";

// Everything Node.js prints for value.
function printed(value: unknown): string[] {
  let logged = "";
  const stream = new Writable({
    write(chunk, _encoding, done) {
      logged += String(chunk);
      done();
    },
  });
  const console = new Console({ stdout: stream, stderr: stream });
  console.log(value);
  console.log("%s %o %O", value, value, value);
  console.dir(value, { showHidden: true, depth: Infinity });
  console.table(value);
  console.table([value]);
  return [
    logged,
    JSON.stringify(value),
    inspect(value, { showHidden: true, depth: Infinity }),
    inspect(value, {
      customInspect: false,
      showHidden: true,
      depth: Infinity,
      getters: true,
    }),
    ...["%s", "%d", "%i", "%j", "%o", "%O"].map((verb) => format(verb, value)),
    JSON.stringify(structuredClone(value instanceof Client ? value : {})),
    inspect(structuredClone(value instanceof Client ? value : {}), {
      showHidden: true,
    }),
  ];
}

test.each([
  ["on", { url, apiKey }, "recordlark client for audit.example.com:8443"],
  ["off with a key", { url, apiKey, off: true }, "recordlark client (off)"],
])("the printed forms of a client that is %s", (_name, config, want) => {
  const client = new Client(config);

  expect(String(client)).toBe(want);
  // Template text, which the lint rule would not let an app write.
  // oxlint-disable-next-line typescript/restrict-template-expressions
  expect(`${client}`).toBe(want);
  expect(client.toString()).toBe(want);
  expect(JSON.stringify(client)).toBe(JSON.stringify(want));
  expect(inspect(client)).toBe(want);

  const holder = { client, list: [client], map: new Map([["c", client]]) };
  for (const text of [...printed(client), ...printed(holder)]) {
    expect(text).not.toContain("SECR");
    expect(text).not.toContain("/base");
  }
});

test("the printed forms of a client that holds waiting events", () => {
  const client = new Client({
    url,
    apiKey,
    fetch: () => new Promise(() => {}),
    onError: () => {},
  });
  client.record(
    { action: "EVENT-VALUE", actor: { id: "u" } },
    { dedupeKey: "DEDUPE-VALUE" },
  );

  expect(inspect(client)).toBe("recordlark client for audit.example.com:8443");
  const holder = { client, list: [client] };
  for (const text of [...printed(client), ...printed(holder)]) {
    for (const part of ["SECR", "/base", "EVENT-VALUE", "DEDUPE-VALUE"]) {
      expect(text).not.toContain(part);
    }
  }
  client.close({ timeout: 0 }).catch(() => {});
});

test("refuses wrong settings", () => {
  expect(() => new Client({ url })).toThrow("apiKey");
});
