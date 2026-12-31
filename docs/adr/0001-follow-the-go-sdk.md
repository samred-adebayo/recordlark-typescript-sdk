# 0001. Follow the Go SDK's names and results

- Status: accepted
- Date: 2026-12-31

## Context

This package and the Go SDK send events to the same service. Apps will depend on the names chosen here, so changing them later breaks those apps. Go's compiler refuses a misspelled field or a text where a number belongs. JavaScript does not, and TypeScript's checks are gone when the program runs.

## Decision

The public names, rules, refusal texts and JSON follow the Go SDK, written the JavaScript way: `Client`, `Config`, `Event`, `RefusedError`, and the settings `url`, `apiKey`, `onError`, `redact`, `maxWaiting`, `waitTimeout` (in milliseconds) and `off`. What Go's compiler refuses, this package refuses when the program runs: an unknown field or setting, and a value of the wrong type. It also refuses an event that holds the character U+0000, because the service does. The Go SDK's test data is copied into `testdata/` and must pass.

## Alternatives considered

- **An API of our own, shaped only by JavaScript habits:** two SDKs for one service would drift apart, and each rule would need its own documentation.
- **Ignore unknown fields and settings:** a misspelled `redact` would send secrets, and a misspelled field would be missing from the audit record, both without a word.
- **A schema library for the checks:** it would be a runtime dependency, which this package must not have.

## Consequences

One set of rules and test data covers both SDKs. A change to a rule in the Go SDK has to be made here too, and the test data copied again. An app that passes a whole database row as an actor is refused until it picks the fields. The places where the two SDKs differ are listed in `docs/differences-from-go.md`, with the reason for each.

## Revisit when

The service accepts an event that this package refuses, or a third SDK needs the same rules.
