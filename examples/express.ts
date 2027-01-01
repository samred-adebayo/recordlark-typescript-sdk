// Express. To run it, save it as app.mts in a project that has recordlark,
// express and @types/express installed, set RECORDLARK_URL and
// RECORDLARK_API_KEY, and run `node app.mts` with Node.js 24 or later. Then send
// a POST request to http://localhost:3000/login.
import express from "express";
import { Client } from "recordlark";

const client = new Client({
  url: process.env.RECORDLARK_URL ?? "",
  apiKey: process.env.RECORDLARK_API_KEY ?? "",
});
const app = express();

app.post("/login", (request, response) => {
  try {
    client.record({
      action: "user.login",
      occurredAt: new Date(),
      actor: { id: "user-42" },
      // Send single headers by name, never all of them: they hold cookies and
      // the authorization header, which are not hidden.
      context: {
        ip: request.ip ?? "",
        userAgent: request.get("user-agent") ?? "",
      },
    });
  } catch (error) {
    // The event was not taken. The request goes on.
    console.error(error);
  }
  response.sendStatus(204);
});

const port = Number(process.env.PORT ?? 3000);
const server = app.listen(port, (error) => {
  if (error) throw error;
  console.log(`listening on port ${port}`);
});

// A signal ends the program without a report, so send what waits first.
process.once("SIGTERM", () => {
  server.close(async () => {
    try {
      await client.close();
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  });
});
