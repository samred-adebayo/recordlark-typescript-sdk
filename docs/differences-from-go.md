# Differences from the Go SDK

This package follows the Go SDK's names, rules, refusal texts and JSON (see
[the decision](adr/0001-follow-the-go-sdk.md)). These are the places where it
does not, and why. It does not send events yet, so this page is about the event,
the settings and the checks.

## Names and milliseconds

Names are written the JavaScript way: `url`, `apiKey`, `onError`, `redact`,
`maxWaiting`, `waitTimeout`, `off`, and `fields` and `reason` on a
`RefusedError`. The error in a `Failure` is `error`, not `Err`. `waitTimeout` is
a number of milliseconds, because JavaScript has no duration type and its timers
count in milliseconds. It can be at most 2,147,483,647, because Node.js fires a
longer timer at once.

Reason: apps expect the names and units of their own language.

## Large numbers, NaN and JSON.rawJSON

A number further from zero than 2^53 - 1 is refused, also when it happens to be
exact, such as 2^53, or is written with an exponent, such as `1e21`. Every
`bigint` is refused. `NaN` and the infinities get the reason for a number, "is a
number that cannot be kept exactly; send it as a string", where the Go SDK says
"cannot be written as JSON". `-0` is sent as `0`.

To send a number as an exact text, pass `JSON.rawJSON("9007199254740992")`. It
is then judged by the same rule as in the Go SDK. Not every Node.js 22 release
may have `JSON.rawJSON`; everything else works without it.

Reason: a JavaScript number that large may have lost digits before the package
sees it, and nothing can tell afterwards.

## Unknown fields and wrong types

A field or setting that is not known is refused ("is not a known field"), and so
is a value of the wrong type ("must be a string", "must be an object", "must be
a list"). A field whose value is `undefined` is left out, whatever its name.

Reason: Go's compiler refuses these. JavaScript does not, and a misspelled
`redact` would send secrets.

## U+0000 is refused anywhere in an event

An event with the character U+0000 in any text or key that would be sent is
refused, with the reason "must be text without the character U+0000".
The Go SDK checks for it only in the dedupe key, and encodes an event that holds
it.

Hidden values are not checked, because they are not sent. A key that holds the
character is never repeated in an error: the error names the object that holds
the key, such as `metadata` or `changes`. An unknown field at the top of the
event has no such object, so the reason is then about the whole event.

Reason: the service refuses such an event, so it is better refused at once.

## null and unset fields

In the fields of an event, `undefined`, `null` and `""` are not sent, and neither
is an empty tenant, context, `onBehalfOf`, metadata, changes or list of targets.
In a change, a `null` or `undefined` `from` or `to` is not sent. Inside
metadata, `null` and `""` are data, a property that is `undefined` is left out,
and an `undefined` item of a list becomes `null`.

Reason: a database row gives `null` where Go has a zero value, and JavaScript
gives `undefined` for what was never set.

## Dates and times given as text

`occurredAt` takes a `Date` or a full time as text, such as
`2026-12-24T23:10:03+01:00`, which is sent as written. Anything else is refused:
"must be a Date or a time such as 2026-12-24T22:10:03Z". A `Date` is written as
Go writes a time, without zeros at the end of the fraction.

Reason: a `Date` cannot keep the offset from UTC, so an app that wants it sent
passes the text.

## Values JavaScript would drop silently

Functions, symbols, `Map`, `Set`, promises, errors, regular expressions, raw
buffers without `toJSON`, invalid dates and circular references are refused with
"cannot be written as JSON". An object with `toJSON` is sent as what that
returns.

Reason: `JSON.stringify` leaves these out or writes them as `{}`, so part of the
record would be missing without a word.

## A tenant ID that is too long

A `tenant.id` of more than 255 characters is refused and does not count towards
the size limit. The Go SDK counts it, so an ID long enough to take the event over
65,536 bytes also gets "is larger than 65,536 bytes of JSON" there.

Reason: the size is measured without the values that are refused.

## Very deep nesting

Metadata and changes can be nested about 1,000 levels deep. A deeper event is
refused with "cannot be written as JSON", about the whole event. The Go SDK
allows 10,000 levels.

Reason: a much deeper value would overflow the stack of Node.js.

## The order of keys

The fields of an event are written in the same order as by the Go SDK. Inside
metadata and changes the keys keep the app's order, as `JSON.stringify` writes
them, where the Go SDK sorts them.

Reason: the order of keys in a JSON object has no meaning.

## RefusedError when the package is loaded both ways

An app that loads the package with both `import` and `require` gets two
`RefusedError` classes, so `instanceof` can fail for an error made by the other
one. `error.name` is `"RefusedError"` in both: use that there.

Reason: the package is built both as an ES module and as CommonJS.

## Settings that are left out

A setting is left out when it is missing or `undefined`. `null` is a value of the
wrong type and is refused. For `maxWaiting` and `waitTimeout`, 0 also means the
default, as in Go. When `off` is true, `url` and `apiKey` are not checked at all.

Reason: Go has no missing setting, only a zero value.
