// Plain Node.js. To run it, save it as app.mts in a project that has recordlark
// installed, set RECORDLARK_URL and RECORDLARK_API_KEY, and run `node app.mts`
// with Node.js 24 or later.
import { Client } from "recordlark";

// A variable that is not set counts as left out, as an empty one does, and the
// client then says what is missing.
const client = new Client({
  url: process.env.RECORDLARK_URL,
  apiKey: process.env.RECORDLARK_API_KEY,
});

try {
  // record keeps the event and returns at once.
  client.record({
    action: "report.created",
    occurredAt: new Date(),
    actor: { type: "system", id: "reports" },
    targets: [{ type: "report", id: "monthly" }],
  });
  // recordAndWait sends one event and waits until it is saved.
  const saved = await client.recordAndWait({
    action: "report.sent",
    occurredAt: new Date(),
    actor: { type: "system", id: "reports" },
    targets: [{ type: "report", id: "monthly" }],
  });
  console.log(`saved as ${saved.id}`);
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}

// close sends what still waits. process.exit() here would lose it.
try {
  await client.close();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
