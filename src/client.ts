import { type Config, readConfig, type Settings } from "./config.js";

// util.inspect, and so console.log, prints what the method of this name returns.
// Symbol.for keeps the built types free of an import from Node.
const inspect: unique symbol = Symbol.for("nodejs.util.inspect.custom");

/**
 * Records events for one project. It has no method to record one yet.
 *
 * This package is for servers only: never make a Client in code that runs in a
 * browser, because anyone can read the API key there.
 */
export class Client {
  // Private, so that no printed form of a Client holds the API key.
  readonly #settings: Settings;

  /** Throws an error that names a wrong setting and never repeats it. */
  constructor(config: Config) {
    this.#settings = readConfig(config);
  }

  /** Gives the host the client sends to, or says that it is off. */
  toString(): string {
    return this.#settings.off
      ? "recordlark client (off)"
      : `recordlark client for ${this.#settings.host}`;
  }

  toJSON(): string {
    return this.toString();
  }

  [inspect](): string {
    return this.toString();
  }
}
