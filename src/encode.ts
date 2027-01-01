// Turns an app's event into the JSON to send. One pass over the event builds a
// clean copy of it: it hides the secrets, checks what is left and reads each
// property of the app's objects once, so what was checked is what is sent.
//
// In every place that takes a value of the app, its toJSON is called at most
// once, and what it returns is then treated as if the app had given that.

import { types } from "node:util";

import type {
  Actor,
  Change,
  Context,
  Event,
  Party,
  Target,
  Tenant,
} from "./event.js";
import { inexactNumber, isExactNumber, isExactNumberText } from "./numbers.js";
import { redactedValue, secretKeyMatcher } from "./redact.js";

// The service has the same limits.
const maxEventSize = 65_536;
const maxTenantID = 255; // in characters

// How deep metadata and changes can be nested. It keeps the pass, and
// JSON.stringify after it, well clear of a stack overflow.
const maxDepth = 1000;

// The service's reasons, word for word.
const required = "is required";
const noActorID = "is required unless actor.type is anonymous";
const actorTypes = ["user", "system", "api_key", "ai_agent", "anonymous"];
const outcomes = ["success", "failure", "denied"];
const noTenantID = "is required when there is a tenant";
const longTenantID = "must be at most 255 characters";
const notJSON = "cannot be written as JSON";
const tooBig = "is larger than 65,536 bytes of JSON";

// For a key, the Go SDK has another text: "must not have a key with the
// character U+0000".
const hasNul = "must be text without the character U+0000";

// The reasons the Go SDK does not have.
const notKnown = "is not a known field";
const notString = "must be a string";
const notObject = "must be an object";
const notList = "must be a list";
const badTime = "must be a Date or a time such as 2026-12-24T22:10:03Z";

/**
 * An event that was not saved and is not sent again: it is not valid as it is,
 * or the service did not take it, for example because a usage limit is reached.
 * It never holds the value of a field.
 */
export class RefusedError extends Error {
  override name = "RefusedError";
  /** Maps a dotted field name, such as actor.id, to the reason. */
  readonly fields: Record<string, string>;
  /**
   * About what does not belong to one field, such as the size of the event or a
   * usage limit. Empty if there is none.
   */
  readonly reason: string;

  constructor(fields: Record<string, string>, reason = "") {
    const parts = Object.keys(fields)
      .sort(byBytes)
      .map((name) => `${name} ${fields[name]}`);
    if (reason !== "") parts.push(reason);
    super(`event refused: ${parts.join("; ")}`);
    this.fields = fields;
    this.reason = reason;
  }
}

/**
 * Hides the secrets in event, checks it and returns the JSON to send. names is
 * what to hide besides the built-in names. Every check sees only what is left
 * after hiding. An event that would not be saved throws a RefusedError.
 */
export function encodeEvent(
  event: unknown,
  names: readonly string[] = [],
): string {
  const encoder = new Encoder(secretKeyMatcher(names));
  let json: string;
  try {
    json = encoder.encode(event);
  } catch {
    // What was thrown can repeat the app's data, so it is dropped.
    throw new RefusedError({}, notJSON);
  }
  if (encoder.fields.size > 0 || encoder.reason !== "") {
    throw new RefusedError(Object.fromEntries(encoder.fields), encoder.reason);
  }
  return json;
}

// The dotted name of a field, in its parts.
type Path = readonly string[];
// Returns what to send for a field, or undefined to send nothing.
type Field = (value: unknown, path: Path) => unknown;
type Copy = Record<string, unknown>;

// What reading a property or calling toJSON gives when the app's code throws.
const threw = Symbol("threw");

class Encoder {
  readonly fields = new Map<string, string>();
  reason = "";
  readonly #isSecret: (key: string) => boolean;
  readonly #hidden = new Set<string>();
  // The objects and lists that hold the value being copied.
  readonly #ancestors = new Set<object>();

  constructor(isSecret: (key: string) => boolean) {
    this.#isSecret = isSecret;
  }

  encode(event: unknown): string {
    const copy = this.#event(event);
    if (copy === undefined) return "";
    if (this.#hidden.size > 0) {
      copy["redacted"] = bare([...this.#hidden].sort(byBytes));
    }
    // Refused values are not in the copy, so they do not count.
    const json = JSON.stringify(copy);
    if (this.reason === "" && Buffer.byteLength(json) > maxEventSize) {
      this.reason = tooBig;
    }
    return json;
  }

  // Records why a field, or with an empty path the whole event, is refused. The
  // reason for U+0000 stays over any other.
  #fail(path: Path, reason: string): undefined {
    if (path.length === 0) {
      if (this.reason !== hasNul) this.reason = reason;
      return;
    }
    const name = path.join(".");
    if (this.fields.get(name) !== hasNul) this.fields.set(name, reason);
  }

  // The fields of each type, in the order they are written.

  readonly #text: Field = (input, path) => {
    const value = this.#resolve(input, path);
    if (value === threw || isUnset(value)) return;
    if (typeof value !== "string") return this.#fail(path, notString);
    return this.#checkText(value, path);
  };

  #oneOf(allowed: readonly string[]): Field {
    return (value, path) => {
      const text = this.#text(value, path) as string | undefined;
      if (text === undefined || allowed.includes(text)) return text;
      return this.#fail(path, `must be one of ${allowed.join(", ")}`);
    };
  }

  readonly #time: Field = (input, path) => {
    const value = this.#resolve(input, path);
    if (value === threw || isUnset(value)) return;
    if (types.isDate(value)) return this.#date(value, path, badTime);
    if (typeof value !== "string") return this.#fail(path, badTime);
    const text = this.#checkText(value, path);
    if (text === undefined || isTime(text)) return text;
    return this.#fail(path, badTime);
  };

  #event(event: unknown): Copy | undefined {
    const value = this.#resolve(event, []);
    if (value === threw) return;
    if (!isObject(value)) return this.#fail([], notObject);
    const table: Record<keyof Event, Field> = {
      action: this.#text,
      occurredAt: this.#time,
      outcome: this.#oneOf(outcomes),
      reason: this.#text,
      tenant: (tenant, path) => this.#tenant(tenant, path),
      actor: (actor, path) => this.#actor(actor, path),
      targets: (targets, path) => this.#targets(targets, path),
      changes: (changes, path) => this.#changes(changes, path),
      context: (context, path) => this.#context(context, path),
      metadata: (metadata, path) => this.#metadata(metadata, path),
    };
    const { copy } = this.#record(value, [], table);
    if (copy["action"] === undefined && !this.fields.has("action")) {
      this.#fail(["action"], required);
    }
    return copy;
  }

  #tenant(value: unknown, path: Path): Copy | undefined {
    const table: Record<keyof Tenant, Field> = {
      id: this.#text,
      name: this.#text,
    };
    const tenant = this.#object(this.#resolve(value, path), path, table);
    if (tenant === undefined) return;
    const id = tenant["id"] as string | undefined;
    const idPath = [...path, "id"];
    if (id !== undefined) {
      // Characters are Unicode code points.
      if (Array.from(id).length > maxTenantID) {
        this.#fail(idPath, longTenantID);
        delete tenant["id"];
      }
    } else if (
      !this.fields.has("tenant.id") &&
      (tenant["name"] !== undefined || this.fields.has("tenant.name"))
    ) {
      this.#fail(idPath, noTenantID);
    }
    return unlessEmpty(tenant);
  }

  // The actor is always sent, and a missing one is checked like an empty one.
  #actor(input: unknown, path: Path): Copy | undefined {
    const table: Record<keyof Actor, Field> = {
      type: this.#oneOf(actorTypes),
      id: this.#text,
      name: this.#text,
      email: this.#text,
      onBehalfOf: (party, partyPath) => this.#party(party, partyPath),
      metadata: (metadata, metadataPath) =>
        this.#metadata(metadata, metadataPath),
    };
    const value = this.#resolve(input, path);
    const actor = this.#object(isUnset(value) ? {} : value, path, table);
    // The actor is refused as a whole.
    if (actor === undefined) return;
    if (
      actor["id"] === undefined &&
      actor["type"] !== "anonymous" &&
      !this.fields.has("actor.id")
    ) {
      this.#fail([...path, "id"], noActorID);
    }
    return actor;
  }

  #party(value: unknown, path: Path): Copy | undefined {
    const table: Record<keyof Party, Field> = {
      type: this.#text,
      id: this.#text,
      name: this.#text,
    };
    return unlessEmpty(this.#object(this.#resolve(value, path), path, table));
  }

  #context(value: unknown, path: Path): Copy | undefined {
    const table: Record<keyof Context, Field> = {
      ip: this.#text,
      userAgent: this.#text,
      service: this.#text,
      sessionId: this.#text,
      requestId: this.#text,
      causedBy: this.#text,
    };
    return unlessEmpty(this.#object(this.#resolve(value, path), path, table));
  }

  #targets(value: unknown, path: Path): unknown[] | undefined {
    const list = this.#resolve(value, path);
    if (list === threw || isUnset(list)) return;
    if (!Array.isArray(list)) return this.#fail(path, notList);
    const table: Record<keyof Target, Field> = {
      type: this.#text,
      id: this.#text,
      name: this.#text,
      metadata: (metadata, metadataPath) =>
        this.#metadata(metadata, metadataPath),
    };
    const targets: unknown[] = [];
    const { length } = list;
    for (let i = 0; i < length; i++) {
      const itemPath = [...path, String(i)];
      const read = this.#read(list, i);
      if (read === threw) {
        this.#fail(itemPath, notJSON);
        continue;
      }
      const item = this.#resolve(read, itemPath);
      // A target cannot be left out: without a reason it would be lost.
      if (isUnset(item)) this.#fail(itemPath, notObject);
      else {
        const target = this.#object(item, itemPath, table);
        if (target !== undefined) targets.push(target);
      }
    }
    // An empty target keeps its place.
    return targets.length === 0 ? undefined : bare(targets);
  }

  #changes(value: unknown, path: Path): Copy | undefined {
    const side: Field = (input, sidePath) => {
      if (input === undefined || input === null) return;
      // toJSON is never called on a hidden value.
      if (this.#isSecret(sidePath.at(-1) ?? "")) return this.#hide(sidePath);
      const value = this.#resolve(input, sidePath);
      if (value === threw || value === undefined || value === null) return;
      return this.#convert(value, sidePath);
    };
    const table: Record<keyof Change, Field> = { from: side, to: side };
    return this.#map(value, path, (change, changePath) => {
      // Unlike an undefined one, these are not left out.
      if (change === null || change === "") {
        return this.#fail(changePath, notObject);
      }
      return this.#object(change, changePath, table);
    });
  }

  #metadata(value: unknown, path: Path): Copy | undefined {
    return this.#map(value, path, (entry, entryPath) =>
      this.#convert(entry, entryPath),
    );
  }

  // Copies changes or a metadata, whose keys are the app's own.
  #map(value: unknown, path: Path, entry: Field): Copy | undefined {
    const object = this.#resolve(value, path);
    if (object === threw || isUnset(object)) return;
    if (isDropped(object)) return this.#fail(path, notJSON);
    if (!isObject(object)) return this.#fail(path, notObject);
    return unlessEmpty(this.#entries(object, path, entry));
  }

  // Copies an object whose fields are those of table, and no others. value is
  // what #resolve gave. An object of a class that has no property and none of
  // those fields is refused.
  #object(
    value: unknown,
    path: Path,
    table: Record<string, Field>,
  ): Copy | undefined {
    if (value === threw || isUnset(value)) return;
    if (!isObject(value)) return this.#fail(path, notObject);
    const { copy, nothingRead } = this.#record(value, path, table);
    // The names are looked for with in, which reads no value.
    if (
      nothingRead &&
      isOfClass(value) &&
      !Object.keys(table).some((name) => name in value)
    ) {
      return this.#fail(path, notJSON);
    }
    return copy;
  }

  // nothingRead tells that every field of table read as undefined and that the
  // object has no key.
  #record(
    object: object,
    path: Path,
    table: Record<string, Field>,
  ): { copy: Copy; nothingRead: boolean } {
    const copy = Object.create(null) as Copy;
    let nothingRead = true;
    for (const [key, field] of Object.entries(table)) {
      const value = this.#read(object, key);
      if (value !== undefined) nothingRead = false;
      if (value === threw) {
        this.#fail([...path, key], notJSON);
        continue;
      }
      const sent = field(value, [...path, key]);
      if (sent !== undefined) copy[key] = sent;
    }
    const keys = Object.keys(object);
    for (const key of keys) {
      if (Object.hasOwn(table, key)) continue;
      if (this.#read(object, key) === undefined) continue;
      if (this.#checkKey(key, path)) this.#fail([...path, key], notKnown);
    }
    return { copy, nothingRead: nothingRead && keys.length === 0 };
  }

  // Copies each property of an object in metadata or changes, hiding those with
  // a secret key. entry gets what #call gave, which is never undefined. An
  // object of a class with no value in any property is refused.
  #entries(object: object, path: Path, entry: Field): Copy | undefined {
    const copy = Object.create(null) as Copy;
    let found = false;
    this.#ancestors.add(object);
    for (const key of Object.keys(object)) {
      const read = this.#read(object, key);
      // A secret key is judged before anything looks at its value.
      const secret = this.#isSecret(key);
      const value = secret || read === threw ? read : this.#call(read, key);
      // Nothing is sent for undefined, so its key is not checked.
      if (value === undefined) continue;
      found = true;
      if (!this.#checkKey(key, path)) continue;
      const entryPath = [...path, key];
      let sent: unknown;
      if (secret) sent = this.#hide(entryPath);
      else if (value === threw) this.#fail(entryPath, notJSON);
      else sent = entry(value, entryPath);
      if (sent !== undefined) copy[key] = sent;
    }
    this.#ancestors.delete(object);
    if (!found && isOfClass(object)) return this.#fail(path, notJSON);
    return copy;
  }

  // Copies any value inside metadata or changes, as JSON.stringify would write
  // it, but refuses what JSON.stringify would drop or change without a word.
  // value is what #resolve gave, and not undefined. Only a refused value gives
  // undefined.
  #convert(value: unknown, path: Path): unknown {
    switch (typeof value) {
      case "boolean":
        return value;
      case "string":
        return this.#checkText(value, path);
      case "number":
        return isExactNumber(value) ? value : this.#fail(path, inexactNumber);
      case "bigint":
        return this.#fail(path, inexactNumber);
      case "object":
        break;
      default:
        return this.#fail(path, notJSON);
    }
    if (value === null) return null;
    if (isRawJSON(value)) return this.#raw(value, path);
    if (types.isDate(value)) return this.#date(value, path, notJSON);
    if (types.isBoxedPrimitive(value)) {
      if (types.isSymbolObject(value)) return this.#fail(path, notJSON);
      if (types.isBigIntObject(value)) return this.#fail(path, inexactNumber);
      if (types.isStringObject(value)) {
        return this.#checkText(String(value), path);
      }
      if (types.isNumberObject(value)) {
        return this.#convert(Number(value), path);
      }
      return Boolean.prototype.valueOf.call(value);
    }
    if (isDropped(value) || this.#ancestors.has(value)) {
      return this.#fail(path, notJSON);
    }
    // The name of a field this deep would be of no use to anyone.
    if (path.length >= maxDepth) return this.#fail([], notJSON);
    if (Array.isArray(value)) return this.#list(value, path);
    return this.#entries(value, path, (entry, entryPath) =>
      this.#convert(entry, entryPath),
    );
  }

  #list(list: unknown[], path: Path): unknown[] {
    const copy: unknown[] = [];
    this.#ancestors.add(list);
    const { length } = list;
    for (let i = 0; i < length; i++) {
      const itemPath = [...path, String(i)];
      const read = this.#read(list, i);
      if (read === threw) {
        this.#fail(itemPath, notJSON);
        continue;
      }
      const item = this.#resolve(read, itemPath);
      if (item === threw) continue;
      // An undefined item becomes null, as JSON.stringify writes it.
      const sent = item === undefined ? null : this.#convert(item, itemPath);
      // A refused item adds nothing, so that it does not count towards the size.
      if (sent !== undefined) copy.push(sent);
    }
    this.#ancestors.delete(list);
    return bare(copy);
  }

  // Checks the value of JSON.rawJSON, which is sent as its text.
  #raw(value: { rawJSON: string }, path: Path): unknown {
    const text = value.rawJSON;
    if (text.startsWith('"')) {
      const inside = JSON.parse(text) as string;
      return this.#checkText(inside, path) === undefined ? undefined : value;
    }
    if (["true", "false", "null"].includes(text) || isExactNumberText(text)) {
      return value;
    }
    return this.#fail(path, inexactNumber);
  }

  // Writes a Date as Go writes a time: with no zero at the end of the fraction.
  #date(value: Date, path: Path, invalid: string): string | undefined {
    const time = Date.prototype.getTime.call(value);
    if (Number.isNaN(time)) return this.#fail(path, invalid);
    const date = new Date(time);
    const year = date.getUTCFullYear();
    if (year < 0 || year > 9999) return this.#fail(path, notJSON);
    return date.toISOString().replace(/\.?0+Z$/, "Z");
  }

  // The one check of every text that goes into the copy.
  #checkText(text: string, path: Path): string | undefined {
    if (text.includes("\u0000")) return this.#fail(path, hasNul);
    if (!text.isWellFormed()) return this.#fail(path, notJSON);
    return text;
  }

  // Reports whether key can go into the copy. A key that cannot is never put in
  // an error: the object that holds it is named.
  #checkKey(key: string, path: Path): boolean {
    return this.#checkText(key, path) !== undefined;
  }

  #hide(path: Path): string {
    this.#hidden.add(path.join("."));
    return redactedValue;
  }

  #read(object: object, key: string | number): unknown {
    try {
      return (object as Record<string | number, unknown>)[key];
    } catch {
      return threw;
    }
  }

  // Calls the value's toJSON, and refuses the field if that throws.
  #resolve(value: unknown, path: Path): unknown {
    const result = this.#call(value, path.at(-1) ?? "");
    if (result === threw) this.#fail(path, notJSON);
    return result;
  }

  // Calls the value's toJSON, as JSON.stringify does. A Date is left as it is,
  // to be written the way Go writes it.
  #call(value: unknown, key: string): unknown {
    if (
      (typeof value !== "object" && typeof value !== "function") ||
      value === null ||
      types.isDate(value)
    ) {
      return value;
    }
    try {
      const { toJSON } = value as { toJSON?: unknown };
      return typeof toJSON === "function" ? toJSON.call(value, key) : value;
    } catch {
      // What was thrown can repeat the app's data, so it is dropped.
      return threw;
    }
  }
}

function isUnset(value: unknown): value is undefined | null | "" {
  return value === undefined || value === null || value === "";
}

// Reports whether value can be read as an object with properties.
function isObject(value: unknown): value is object {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !types.isDate(value) &&
    !types.isBoxedPrimitive(value) &&
    !isRawJSON(value) &&
    !isDropped(value)
  );
}

// Reports whether object is of a class: its prototype has a prototype too. A
// plain object, also one of another realm, has at most one.
function isOfClass(object: object): boolean {
  const prototype = Object.getPrototypeOf(object) as object | null;
  return prototype !== null && Object.getPrototypeOf(prototype) !== null;
}

// Reports whether value is of a kind, told by its type, whose content
// JSON.stringify would lose.
function isDropped(value: unknown): boolean {
  return (
    typeof value === "function" ||
    typeof value === "symbol" ||
    value instanceof Error ||
    // An error of another realm, such as one from node:vm.
    types.isNativeError(value) ||
    types.isMap(value) ||
    types.isSet(value) ||
    types.isWeakMap(value) ||
    types.isWeakSet(value) ||
    types.isMapIterator(value) ||
    types.isSetIterator(value) ||
    types.isGeneratorObject(value) ||
    types.isPromise(value) ||
    types.isRegExp(value) ||
    types.isAnyArrayBuffer(value) ||
    types.isArrayBufferView(value)
  );
}

// An early Node.js 22 may not have JSON.isRawJSON. Then no value is raw JSON.
function isRawJSON(value: unknown): value is { rawJSON: string } {
  return typeof JSON.isRawJSON === "function" && JSON.isRawJSON(value);
}

// Reports whether text is a full time, as in RFC 3339, on a day that exists.
function isTime(text: string): boolean {
  const parts =
    /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d{1,9})?(?:Z|[+-](\d\d):(\d\d))$/.exec(
      text,
    );
  if (parts === null) return false;
  const [year, month, day, hour, minute, second, offsetHour, offsetMinute] =
    parts.slice(1).map((part) => Number(part ?? 0)) as [
      number,
      number,
      number,
      number,
      number,
      number,
      number,
      number,
    ];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return (
    day >= 1 &&
    day <= (days[month - 1] ?? 0) &&
    hour < 24 &&
    minute < 60 &&
    second < 60 &&
    offsetHour < 24 &&
    offsetMinute < 60
  );
}

function unlessEmpty(object: Copy | undefined): Copy | undefined {
  return object && Object.keys(object).length > 0 ? object : undefined;
}

// Takes the prototype from a list, so that no toJSON an app has added to it
// changes what is written.
function bare<T extends unknown[]>(list: T): T {
  return Object.setPrototypeOf(list, null) as T;
}

// Orders texts by their UTF-8 bytes, as Go does.
function byBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}
