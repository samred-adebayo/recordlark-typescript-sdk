// How the app is told of lost events: through onError or the log, and at the end
// of the program. Nothing here throws, so no report or listener of the app can
// stop the sending.

import type { Failure } from "./config.js";

/** Calls onError, or logs the error if there is none or it fails. */
export function report(
  onError: ((failure: Failure) => void) | undefined,
  failure: Failure,
): void {
  // Read first, because onError may change what it is given.
  const { error } = failure;
  if (onError === undefined) {
    log(error);
    return;
  }
  try {
    // Without a this. What it returns may be a promise, such as of an async
    // function.
    const result: unknown = onError(failure);
    Promise.resolve(result).catch(() => log(error));
  } catch {
    // What was thrown is dropped, because it can hold anything of the app.
    log(error);
  }
}

// Writes one line with the error's text and nothing else.
function log(error: Error): void {
  try {
    const result: unknown = console.error(error.message);
    Promise.resolve(result).catch(() => {});
  } catch {
    // There is nowhere left to say it. notSaved() still counts the event.
  }
}

/** What has events to report if the program ends now. */
export interface Holder {
  atExit(): void;
}

// The holders with events waiting or reports still to make. No other is kept
// alive by this set.
const holding = new Set<Holder>();

// Node.js ends the program. Only code that runs at once works here.
function onExit(): void {
  // A holder added while this runs, by an onError, is visited too.
  for (const holder of holding) {
    try {
      holder.atExit();
    } catch {
      // The next one still makes its report, and the exit code stays.
    }
  }
}

// Adding or removing a listener of process runs the app's newListener or
// removeListener listeners at once. They may throw, end the program or call the
// client. So the set and the two counts below are right before each such call,
// and nothing thrown there gets out.

// Whether onExit listens: set once it was added, cleared before it is removed.
let listening = false;
// How many calls that add it are under way. The app's newListener listeners run
// before it is added.
let adding = 0;

/** Listens for the end of the program while there is something to report. */
export function hold(holder: Holder): void {
  holding.add(holder);
  listen();
}

export function release(holder: Holder): void {
  holding.delete(holder);
  listen();
}

// Adds or removes onExit, so that it listens only while holding has one.
function listen(): void {
  // A second try, for a newListener listener that throws once. One that always
  // throws leaves no listener: the next call tries again.
  for (let tries = 0; tries < 2; tries++) {
    // A call from a newListener listener adds too, because that listener may end
    // the program after its record returned. A call from within that one does
    // not, so that a listener that records every time comes to an end.
    if (listening || holding.size === 0 || adding === 2) break;
    add();
  }
  if (listening && holding.size === 0) {
    listening = false;
    remove();
  }
}

function add(): void {
  adding++;
  try {
    // Before the app's own listeners: one that calls process.exit() or throws
    // ends Node.js at once, and those after it are not called.
    process.prependListener("exit", onExit);
    // A call from within may have added it already.
    const twice = listening;
    listening = true;
    if (twice) remove();
  } catch {
    // What a newListener listener threw is dropped.
  } finally {
    adding--;
  }
}

function remove(): void {
  try {
    process.off("exit", onExit);
  } catch {
    // What a removeListener listener threw is dropped. onExit is removed.
  }
}
