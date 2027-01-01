# Differences from the Go SDK

This package follows the Go SDK's names, rules, refusal texts and JSON (see
[the decision](adr/0001-follow-the-go-sdk.md)). These are the places where it
does not, compared with the Go SDK at v0.1.1, and why. How events are sent is decided in
[a second record](adr/0002-methods-and-errors-for-sending.md).

## Names and milliseconds

Names are written the JavaScript way: `url`, `apiKey`, `onError`, `redact`,
`maxWaiting`, `waitTimeout`, `off`, `fetch`, and `fields` and `reason` on a
`RefusedError`. The methods are `record`, `recordAndWait`, `flush`, `close` and
`notSaved`. Their options are `dedupeKey` and `timeout`, and the errors added for
them are `ClosedError`, `FullError` and `NotConfirmedError`. The error in a
`Failure` is `error`, not `Err`. `waitTimeout` and `timeout` are numbers of
milliseconds, because JavaScript has no duration type and its timers count in
milliseconds. They can be at most 2,147,483,647, because Node.js fires a longer
timer at once. A `timeout` of 0 means not to wait.

Reason: apps expect the names and units of their own language.

## Throwing and rejecting

`record` returns nothing. It throws a `RefusedError`, a `ClosedError` or a
`FullError` when the event is not taken, so put it in a `try` if a refused event
should not stop a request. `recordAndWait` gives a promise of
`{ id, sequence, hash }` and rejects instead of returning an error.

`flush` and `close` give a promise that rejects with an `Error` that says how
many events were lost, or were not answered in time. An app must handle it,
because a rejection that nobody handles ends the program. `close` ends after 10
seconds unless given another `timeout`. `flush` has no limit unless given one.
Call `flush` at the end of each request on a platform that stops programs
between requests.

Reason: JavaScript returns no errors beside a result, and has no context with a
deadline.

## Sending

Events wait in memory and are sent in batches of up to 500. The body of a batch,
with the dedupe keys, is at most 6,553,600 bytes, unless it holds a single event.

An event lost after `record` accepted it goes to `onError`. Without `onError`,
or when it throws or its promise rejects, one line with the error's text goes to
`console.error`, without the action or the dedupe key.

The setting `fetch` replaces the `fetch` of Node.js, such as to use a proxy. It
must obey `redirect: "manual"`: the package cannot stop an app's own `fetch` from
following a redirect and taking the API key with it.

Reason: JavaScript apps send requests and write logs this way.

## The end of a program

When Node.js ends the program while events wait, at a normal end, by
`process.exit()` or by an uncaught error, the client makes one report with their
number, through `onError` or the log. It sends nothing then, and a `flush` or
`close` that still waits, or is called after the report, never settles. The Go
SDK makes no such report.

Only what runs at once works at that moment: an `onError` that writes to a
network or awaits something reports nothing. A program killed by a signal, or a
crash of Node.js itself, can't report. An app that handles `SIGTERM` should call
`close` there. If the `onError` of one client calls `process.exit()` during the
report at the end, Node.js ends at once: other clients make no report, and the
app's `exit` listeners are not called.

While events wait, the client's `exit` listener is put before those of the app,
so an app's listener that calls `process.exit()` or throws cannot stop the
report. A listener that the app adds later with `prependListener` runs first and
can. Don't record events in an `exit` listener of the app: `record` throws a
`ClosedError` there after the client's report, and if no events were waiting,
such an event may get no report.

An app that calls `process.removeAllListeners("exit")` while events wait also
removes the client's listener, so nothing is reported. Nor can the client listen
if a `newListener` listener of the app on `process` throws each time the client
adds its `exit` listener. The events are still sent.
Nor is there a report if such a listener, each time,
records an event and then ends the program.

Reason: a timer that waits to send does not keep a Node.js program alive, so a
forgotten `close` would otherwise lose events without a word.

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

## The reason for a key with U+0000

Both SDKs refuse an event with the character U+0000 in any text or key that
would be sent. This package gives a key the reason for a text, "must be text
without the character U+0000", where the Go SDK says
"must not have a key with the character U+0000".

Hidden values are not checked, because they are not sent. A key that holds the
character is never repeated in an error: the error names the object that holds
the key, such as `metadata` or `changes`. An unknown field at the top of the
event has no such object, so the reason is then about the whole event.

Reason: both SDKs name the object that holds such a key, so the text differs only in its words.

## null and unset fields

In the fields of an event, `undefined`, `null` and `""` are not sent. A tenant,
context, `onBehalfOf`, metadata, changes or list of targets with nothing to send
is left out too, unless it is an object of a class that is refused (see
[below](#values-javascript-would-drop-silently)). In a change, a `null` or
`undefined` `from` or `to` is not sent. Inside metadata, `null` and `""` are
data, a property that is `undefined` is left out, and an `undefined` item of a
list becomes `null`.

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
buffers without `toJSON`, invalid dates and circular references get the reason
"cannot be written as JSON". An object with `toJSON` is sent as what that
returns.

An object of a class without `toJSON` is refused too, with the same reason, when
none of its properties has a value JSON can hold, such as a `Headers`, a
`URLSearchParams` or an object with only `#private` fields. So in metadata and
changes, an object of an app's own class with
nothing set in it is refused, where a plain `{}` is accepted.

Pass the values by name instead, such as
`{ userAgent: headers.get("user-agent") }`. Never pass a whole set of headers,
such as the entries of a `Headers` in a plain object: it holds cookies and the
authorization header, which are not hidden.

A tenant, actor, context, `onBehalfOf`, target or change is judged by its known
fields: an object of a class is refused there only when it has no property of its
own and none of those fields. With any of them, even an unset one, it is read as
usual. So a `Blob`, which has a `type`, is read as a target or as `onBehalfOf`
like an object with only a `type`, and its content is not sent.

Reason: `JSON.stringify` leaves these out or writes them as `{}`, so part of the
record would be missing without a word.

## A tenant ID that is too long

A `tenant.id` of more than 255 characters is refused and does not count towards
the size limit. The Go SDK counts it, so an ID long enough to take the event over
65,536 bytes also gets "is larger than 65,536 bytes of JSON" there. It also
counts a text that is refused for U+0000, which this package does not.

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

## Error classes when the package is loaded both ways

An app that loads the package with both `import` and `require` gets two of each
of `RefusedError`, `ClosedError`, `FullError` and `NotConfirmedError`, so
`instanceof` can fail for an error made by the other one. `error.name` is the
name of the class in both: use that there.

Reason: the package is built both as an ES module and as CommonJS.

## Settings that are left out

A setting is left out when it is missing or `undefined`. `null` is a value of the
wrong type and is refused. For `maxWaiting` and `waitTimeout`, 0 also means the
default, as in Go. When `off` is true, `url` and `apiKey` are not checked at all.

Reason: Go has no missing setting, only a zero value.

## Service addresses

Both SDKs want an http or https address with a host and no user name or password,
but they do not judge every address the same way. Go's answers were checked with
Go 1.27.5.

| Address                   | Go SDK  | This package | Why                                                                                                                                     |
| ------------------------- | ------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| `https://a:99999`         | accepts | refuses      | For `new URL` a port is at most 65535. Go does not check the range.                                                                     |
| `http://256.1.1.1`        | accepts | refuses      | `new URL` takes a host that ends in a number for an IPv4 address, and this is not a valid one. Go takes it as a name.                   |
| `http://4294967296`       | accepts | refuses      | `new URL` takes a host that ends in a number for an IPv4 address, and this is not a valid one. Go takes it as a name.                   |
| `https://h.example/a b`   | accepts | refuses      | This package refuses white space anywhere, because `new URL` would rewrite it, here to `%20`.                                           |
| `https://h.example/a\b`   | accepts | refuses      | This package refuses a backslash anywhere, because `new URL` would turn it into `/`.                                                    |
| `https://h.example?q=%zz` | accepts | refuses      | A `%` must be followed by two hex digits. This package checks that in the whole address. Go checks it in the path but not in the query. |
| `https://[::1%25en0]`     | accepts | refuses      | `new URL` knows no IPv6 zones.                                                                                                          |
| `https://a<b`             | accepts | refuses      | `new URL` does not allow `<` in a host.                                                                                                 |
| `https://a%41`            | refuses | accepts      | `new URL` decodes it to the host `aa`. Go refuses a `%` there.                                                                          |
| `https://a{b}`            | refuses | accepts      | `new URL` allows `{` and `}` in a host. Go does not.                                                                                    |

A host with an invalid `xn--` part is judged by Node.js, and not the same way in
every version.

Reason: each SDK uses the address parser of its own language, and the two follow
different rules. This package also checks the text first, so that an address is
not changed without a word.
