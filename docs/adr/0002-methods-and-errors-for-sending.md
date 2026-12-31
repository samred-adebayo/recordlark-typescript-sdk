# 0002. Methods and errors for sending events

- Status: accepted
- Date: 2026-12-31

## Context

The client now sends events. ADR 0001 says that names and results follow the Go SDK, written the JavaScript way. Go returns an error from every call, takes a context with a deadline, and sends from a goroutine that dies with the program. JavaScript has none of these. A rejected promise that nobody handles ends the program, and a timer keeps the program alive. Some platforms also stop a program between requests, so waiting for a batch to fill can lose events there. Apps will depend on what is chosen here.

## Decision

`record(event, { dedupeKey })` returns nothing and throws when the event is not taken: `RefusedError`, `ClosedError` or `FullError`. `recordAndWait(event, { dedupeKey, timeout })` gives a promise of `{ id, sequence, hash }` that rejects with one of `RefusedError`, `ClosedError` or `NotConfirmedError`. `flush({ timeout })` and `close({ timeout })` give a promise that rejects with an `Error` holding the number of events, when some were lost or the time was over. Times are in milliseconds. `close` ends after 10 seconds unless told otherwise, and `flush` has no limit unless given one. `notSaved()` gives the number of events that were not saved, counted as in Go.

An event lost after `record` accepted it goes to `onError`, or to `console.error` without one, and never becomes an unhandled rejection. The client's timers keep a program alive only while the app waits for a promise of the client.

When Node.js ends the program (its `exit` event) and events still wait, the client makes one report with their number, the same way. It sends nothing then, and is closed from that moment. It listens for `exit` only while it holds events without a result or a report, with one listener for all clients.

Requests go through the `fetch` of Node.js, or the app's own in the setting `fetch`, which must obey `redirect: "manual"`.

## Alternatives considered

- **`record` returns an error or false instead of throwing:** closer to Go, but nothing in JavaScript makes an app look at a returned value, so a refused event would be lost without a word.
- **`flush` and `close` resolve with a count of lost events:** no risk of an unhandled rejection, but an app that ignores the count never learns of the loss.
- **Timers that keep the program alive until all is sent:** nothing would be lost at a normal end, but a script would hang for as long as the service is down.
- **Say nothing when the program ends with waiting events, as the Go SDK does:** no listener on `process`, but a forgotten `close` would lose events without a word.
- **Send what waits when the program is about to end (`beforeExit`):** it would save events at a normal end, but not after `process.exit()` or an uncaught error, and it would hold the program while the service is down.
- **An `AbortSignal` in place of `timeout`:** closest to Go's context, but every app would have to build one for the common case. It can be added later without breaking anything.
- **An HTTP library:** it would be a runtime dependency, which this package must not have.

## Consequences

An app must put `record` in a `try` if a refused event should not stop its request, and must handle a rejected `flush` or `close`. An app that ends without `flush` or `close` still loses what waits, but is told how many events that were. At that moment only code that runs at once works, so an `onError` that writes to a network or awaits something reports nothing then. A program that is killed by a signal, or a crash of Node.js itself, can't report. On a platform that stops programs between requests, the app calls `flush` at the end of each request. The SDK cannot stop an app's own `fetch` from following redirects. New option names and error classes can be added, but these cannot be renamed.

## Revisit when

Apps report losing events because they forgot `flush` or `close`, or ask to cancel a `recordAndWait` before its time is over.
