# recordlark

Send audit events from a Node.js server to a Recordlark service: who did what,
to what, and when. The package has no dependencies.

**It is for servers only: never put the API key in code that runs in a browser,
because anyone can read it there.**

## Install

```sh
npm install recordlark
```

It needs Node.js 22 or later. Load it with `import`:

```js
import { Client } from "recordlark";

console.log(String(new Client({ off: true })));
```

or with `require`:

```js
const { Client } = require("recordlark");

console.log(String(new Client({ off: true })));
```

The programs below are ES modules that are both JavaScript and TypeScript: save
one as `app.mjs` or `app.mts`.

For TypeScript:

- install `@types/node`, and put `"node"` in `types` in `tsconfig.json`;
- set `moduleResolution` to `nodenext` or `bundler`;
- give a value that may be `undefined`, such as an environment variable, as it
  is: it counts as left out. After one that may be `null`, such as
  `request.headers.get("user-agent")`, write `?? undefined`.

## Record an event

Set `RECORDLARK_URL` to the address of your service and `RECORDLARK_API_KEY` to
the project's API key.

```js
import { Client } from "recordlark";

const client = new Client({
  url: process.env.RECORDLARK_URL,
  apiKey: process.env.RECORDLARK_API_KEY,
});

try {
  client.record({
    action: "user.login",
    occurredAt: new Date(),
    actor: { id: "user-42" },
  });
} catch (error) {
  console.error(error);
}

try {
  await client.close();
} catch (error) {
  console.error(error);
}
```

Make one client and use it for the whole app. The constructor throws for a wrong
or missing setting. It makes no request.

`record` checks the event, keeps it in memory and returns nothing. The event is
sent in the background. `record` throws when the event is not taken: a
`RefusedError`, a `ClosedError` after `close`, or a `FullError` when too many
events wait. Put it in a `try` if that should not stop your request.

`occurredAt` says when it happened. Set it, because the event is sent later.

## Wait until an event is saved

Use `record` for most events: it does not slow your request down. Use
`recordAndWait` when the app must know that the event is saved before it goes
on, such as before it pays money out.

```js
import { Client, NotConfirmedError } from "recordlark";

const client = new Client({
  url: process.env.RECORDLARK_URL,
  apiKey: process.env.RECORDLARK_API_KEY,
});

const event = {
  action: "invoice.approved",
  occurredAt: new Date(),
  actor: { id: "user-42" },
  targets: [{ type: "invoice", id: "inv-7" }],
};
const options = { dedupeKey: "invoice.approved:inv-7" };

for (let attempt = 1; attempt <= 2; attempt++) {
  try {
    const saved = await client.recordAndWait(event, options);
    console.log(`saved as ${saved.id}`);
    break;
  } catch (error) {
    console.error(error);
    // Only this error is worth another try at once.
    if (!(error instanceof NotConfirmedError)) break;
  }
}
```

It sends the event at once and gives `{ id, sequence, hash }`. It tries for 5
seconds, unless the `waitTimeout` setting or the `timeout` option says
otherwise. It rejects with:

- a `RefusedError`: the event was not saved and is not sent again. It is not
  valid, or the service did not take it. With the `reason`
  `a usage limit is reached` nothing is wrong with the event, and the app can
  send it again once there is room. A wrong API key is reported this way too;
- a `ClosedError`: the client is closed;
- a `NotConfirmedError`: the event may or may not be saved.

After a rejection nothing more is sent. For a second try, send the same event,
with the same `occurredAt` and the same `dedupeKey`: the service then saves it
only once. A key that is used again with other content is refused.

## Before the app ends

```js
import { Client } from "recordlark";

const client = new Client({
  url: process.env.RECORDLARK_URL,
  apiKey: process.env.RECORDLARK_API_KEY,
});

async function shutDown() {
  try {
    await client.close();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}

// A signal ends a program without a report, so close the client first.
process.once("SIGTERM", () => {
  shutDown().finally(() => process.exit());
});

client.record({
  action: "job.started",
  occurredAt: new Date(),
  actor: { type: "system", id: "nightly" },
});

// The work of the app goes here.

await shutDown();
```

`close` sends what waits and takes no new events. It ends after 10 seconds
unless given another `timeout`, and what is left then is lost. When events were
lost, it rejects with an `Error` that says how many: those left when the time is
over, or else all that were refused or dropped, also before the call. A second
call gives the same promise.

`close` does not wait for a `recordAndWait` that is under way, so await every
`recordAndWait` first.

A signal such as `SIGTERM` ends a program without a report, so handle it and
call `close` there. A server stops taking requests first.

Some platforms stop a program between requests. Call `flush` there, at the end
of each request.

Make the client there on the first request, not when the file is loaded. A build
can load your files where the two variables are not set, and the constructor
then throws and stops the build. `next build` of Next.js, for one, loads every
route file. Keep the client for the requests that follow, and await nothing
between looking for it and making it, so that two requests at the same moment
don't make two. If a variable is still missing at a request, the program below
logs the error and goes on without the event.

```js
import { Client } from "recordlark";

let client;

export async function handler() {
  try {
    client ??= new Client({
      url: process.env.RECORDLARK_URL,
      apiKey: process.env.RECORDLARK_API_KEY,
    });
    client.record({
      action: "file.downloaded",
      occurredAt: new Date(),
      actor: { id: "user-42" },
    });
    await client.flush({ timeout: 2000 });
  } catch (error) {
    console.error(error);
  }
}
```

`flush` waits for the events recorded before the call. It rejects when events
were lost, or when the `timeout` is over before all were answered. After a
timeout those events are still in memory, and are sent while the program runs.
The number in the error can include events of other requests. **Without a
`timeout`, `flush` can wait for as long as the service is down.**

Handle the rejection of `flush` and of `close`: a rejection that nobody handles
ends the program.

## Lost events

Events wait in memory only. **An event still in memory is lost if the app
crashes, or exits without `close`.**

Events are sent in batches of up to 500, when 100 wait or the oldest has waited
1 second. A batch that gets no answer, status 408, 429 or 5xx, or a 200 that
cannot be read, is sent again after 1 second, then after twice as long each
time, up to 30 seconds. Any other status, such as 401, loses the events of the
batch. The service can also refuse single events, such as when
`a usage limit is reached`. Such an event is not sent again. An app that kept it
can record it again once there is room. At most 10,000 events may wait
(`maxWaiting`).

A wrong API key shows only when sending: the constructor and `record` don't
notice it.

`onError` is called for an event that is lost after `record` took it:

```js
import { Client } from "recordlark";

const client = new Client({
  url: process.env.RECORDLARK_URL,
  apiKey: process.env.RECORDLARK_API_KEY,
  onError: ({ dedupeKey, action, error }) => {
    // Without dedupeKey and action, it is about all that was left at close or
    // at the end of the program.
    console.error("audit event lost", action, dedupeKey, error.message);
  },
});

client.record({
  action: "user.logout",
  occurredAt: new Date(),
  actor: { id: "user-42" },
});

try {
  await client.close();
} catch (error) {
  console.error(error);
}
console.log(`events not saved: ${client.notSaved()}`);
```

Without `onError`, one line with the error goes to `console.error`.

`notSaved()` counts every `record` or `recordAndWait` that gave an error, every
event refused or dropped later, and those lost at `close` or at the end of the
program.

When the program ends while events wait, at a normal end, by `process.exit()` or
by an uncaught error, the client makes one report with their number. It sends
nothing then, and only what runs at once works there: an `onError` that writes
to a network reports nothing. A program killed by a signal, or a crash of
Node.js itself, reports nothing. What an app does with the events of `process`
can also stop the report: see the
[differences from the Go SDK](https://github.com/samred-adebayo/recordlark-typescript-sdk/blob/main/docs/differences-from-go.md#the-end-of-a-program).

## Refused events

An event is wrong, and so refused, among other reasons, when:

- `action` is missing, or `actor.id` is and the actor is not anonymous;
- it has a field that is not known, or a value of the wrong type;
- a text holds the character U+0000;
- it holds a number further from zero than 2^53 - 1, a `bigint`, a `Map`, a
  `Set`, an error or a function;
- it is larger than 65,536 bytes of JSON.

The service can also refuse a correct event, when a usage limit is reached.

The `fields` of a `RefusedError` map a field name to what is wrong with it, and
its `reason` is about what does not belong to one field, such as the size of the
event or a usage limit.

```js
import { Client, RefusedError } from "recordlark";

const client = new Client({
  url: process.env.RECORDLARK_URL,
  apiKey: process.env.RECORDLARK_API_KEY,
});

try {
  client.record({
    action: "user.login",
    occurredAt: new Date(),
    actor: { id: "user-42" },
    context: { ip: "198.51.100.42", userAgent: "ExampleBrowser/1.0" },
  });
} catch (error) {
  if (error instanceof RefusedError) console.error(error.fields, error.reason);
  else console.error(error);
}

try {
  await client.close();
} catch (error) {
  console.error(error);
}
```

**Pass single headers by name, never all of them.** A `Headers` object is
refused, because it would be written as an empty `{}`.
`Object.fromEntries(headers)`, and the plain object `request.headers` of Node.js,
are accepted, but they hold cookies and the authorization header, which are not
hidden.

## Hide secret fields

Inside `changes` and each `metadata`, the value of a key is sent as
`[redacted]` when the key, or one of its words, is `password`, `token`,
`secret`, `pin`, `bvn` or `nin`, ignoring capitals. The `redact` setting adds
names. A name of two words, such as `cardNumber`, matches only a whole key, so
list each spelling.

```js
import { Client } from "recordlark";

const client = new Client({
  url: process.env.RECORDLARK_URL,
  apiKey: process.env.RECORDLARK_API_KEY,
  redact: ["cardNumber", "card_number"],
});

client.record({
  action: "user.updated",
  occurredAt: new Date(),
  actor: { id: "user-42" },
  changes: {
    password: { from: "old-password-value", to: "new-password-value" },
  },
  metadata: { apiToken: "token-value", cardNumber: "4000 0000 0000 0002" },
});

try {
  await client.close();
} catch (error) {
  console.error(error);
}
```

**Everything else is sent as it is: a secret in `reason`, inside a text, in
another field such as `actor.name`, or under a key such as `passwd`, `cookie`
or `authorization`.**

## Switch it off

With `off: true` the client checks and redacts events but sends nothing, such as
in tests. It needs no `url` and no `apiKey`. `recordAndWait` then gives
`{ id: "", sequence: 0, hash: "" }`.

```js
import { Client } from "recordlark";

const client = new Client({ off: true });

client.record({ action: "user.login", actor: { id: "user-42" } });
await client.close();
```

## Examples

- [Plain Node.js](https://github.com/samred-adebayo/recordlark-typescript-sdk/blob/main/examples/node.ts)
- [Express](https://github.com/samred-adebayo/recordlark-typescript-sdk/blob/main/examples/express.ts)
- [NestJS](https://github.com/samred-adebayo/recordlark-typescript-sdk/blob/main/examples/nestjs.ts)
- [A Next.js route handler](https://github.com/samred-adebayo/recordlark-typescript-sdk/blob/main/examples/nextjs-route.ts)

## Licence and changes

The licence is MIT. To change the package, these must pass in its repository:

```sh
pnpm run check
pnpm run test
pnpm run build
```

Where this package does not do what the Go SDK does is written down in the
[differences from the Go SDK](https://github.com/samred-adebayo/recordlark-typescript-sdk/blob/main/docs/differences-from-go.md).
