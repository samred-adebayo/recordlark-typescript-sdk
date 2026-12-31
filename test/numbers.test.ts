import { readFileSync } from "node:fs";

import { expect, test } from "vite-plus/test";

import { encodeEvent, RefusedError } from "../src/encode.js";
import { isExactNumberText } from "../src/numbers.js";

const inexact = "is a number that cannot be kept exactly; send it as a string";

const rows = JSON.parse(
  readFileSync(
    new URL("../testdata/numbers/table.json", import.meta.url),
    "utf8",
  ),
) as { number: string; accepted: boolean }[];

function smallEvent(metadata: Record<string, unknown>) {
  return { action: "a", actor: { id: "u" }, metadata };
}

function sent(value: unknown): string {
  return encodeEvent(smallEvent({ n: value }), []);
}

function refusal(event: unknown): RefusedError {
  try {
    encodeEvent(event, []);
  } catch (error) {
    expect(error).toBeInstanceOf(RefusedError);
    return error as RefusedError;
  }
  throw new Error("the event was accepted");
}

test("the table has some accepted and some refused rows", () => {
  expect(rows).toHaveLength(24);
  expect(rows.some((row) => row.accepted)).toBe(true);
  expect(rows.some((row) => !row.accepted)).toBe(true);
});

test.each(rows)("the number $number", ({ number, accepted }) => {
  expect(isExactNumberText(number)).toBe(accepted);
  const value = JSON.rawJSON(number);
  if (accepted) {
    expect(sent(value)).toBe(
      `{"action":"a","actor":{"id":"u"},"metadata":{"n":${number}}}`,
    );
  } else {
    expect(refusal(smallEvent({ n: value })).fields).toEqual({
      "metadata.n": inexact,
    });
  }
});

test.each([
  [
    "the largest safe whole number",
    Number.MAX_SAFE_INTEGER,
    "9007199254740991",
  ],
  [
    "the smallest safe whole number",
    -Number.MAX_SAFE_INTEGER,
    "-9007199254740991",
  ],
  ["a fraction", 0.1, "0.1"],
  ["the smallest number", 5e-324, "5e-324"],
  ["negative zero", -0, "0"],
  ["a boxed number", Object(4.5), "4.5"],
  ["an exact text", JSON.rawJSON("1.0"), "1.0"],
  ["a large ID as a string", "9007199254740993", '"9007199254740993"'],
])("accepts %s", (_name, value, text) => {
  expect(sent(value)).toBe(
    `{"action":"a","actor":{"id":"u"},"metadata":{"n":${text}}}`,
  );
});

test.each([
  ["2^53", 2 ** 53],
  ["-(2^53)", -(2 ** 53)],
  ["1e21", 1e21],
  ["a bigint", 5n],
  ["a boxed bigint", Object(5n)],
  ["NaN", Number.NaN],
  ["infinity", Number.POSITIVE_INFINITY],
  ["negative infinity", Number.NEGATIVE_INFINITY],
  ["a boxed NaN", Object(Number.NaN)],
  ["a bigint from toJSON", { toJSON: () => 5n }],
])("refuses %s", (_name, value) => {
  expect(refusal(smallEvent({ n: value })).fields).toEqual({
    "metadata.n": inexact,
  });
});

test("refuses a bigint when the app gave bigint a toJSON", () => {
  const prototype = BigInt.prototype as unknown as { toJSON?: () => string };
  prototype.toJSON = () => "5";
  try {
    expect(refusal(smallEvent({ n: 5n })).fields).toEqual({
      "metadata.n": inexact,
    });
  } finally {
    delete prototype.toJSON;
  }
});

test.each([
  ["metadata", { metadata: { big: 2 ** 53 } }, ["metadata.big"]],
  [
    "change from",
    { changes: { n: { from: 2 ** 53, to: 1 } } },
    ["changes.n.from"],
  ],
  ["change to", { changes: { n: { from: 1, to: 2 ** 53 } } }, ["changes.n.to"]],
  [
    "actor metadata",
    { actor: { id: "u", metadata: { n: 2 ** 53 } } },
    ["actor.metadata.n"],
  ],
  [
    "target metadata",
    { targets: [{ metadata: { count: 2 ** 53 } }] },
    ["targets.0.metadata.count"],
  ],
  ["a list", { metadata: { list: [1, "two", 2 ** 53] } }, ["metadata.list.2"]],
  ["a key with a slash", { metadata: { "a/b~c": 5n } }, ["metadata.a/b~c"]],
])("names the number in %s", (_name, change, names) => {
  const error = refusal({ action: "a", actor: { id: "u" }, ...change });
  expect(error.fields).toEqual(
    Object.fromEntries(names.map((name) => [name, inexact])),
  );
  expect(error.reason).toBe("");
});

test("gives the number and the size together", () => {
  const error = refusal({
    ...smallEvent({ n: 2 ** 53 }),
    reason: "x".repeat(65_536),
  });
  expect(error.fields).toEqual({ "metadata.n": inexact });
  expect(error.reason).toBe("is larger than 65,536 bytes of JSON");
});

test("an ordinary event encodes without JSON.rawJSON", () => {
  const json = JSON as unknown as Record<string, unknown>;
  const { rawJSON, isRawJSON } = json;
  delete json["rawJSON"];
  delete json["isRawJSON"];
  try {
    expect(sent(1.5)).toBe(
      '{"action":"a","actor":{"id":"u"},"metadata":{"n":1.5}}',
    );
  } finally {
    json["rawJSON"] = rawJSON;
    json["isRawJSON"] = isRawJSON;
  }
});
