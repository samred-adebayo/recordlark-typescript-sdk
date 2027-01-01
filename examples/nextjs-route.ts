// A Next.js route handler. To run it, save it as app/api/login/route.ts in a
// Next.js app that has recordlark installed, set RECORDLARK_URL and
// RECORDLARK_API_KEY, and send a POST request to /api/login. It is for the
// server only: never import the client in a component that runs in a browser.
import { Client } from "recordlark";

const client = new Client({
  url: process.env.RECORDLARK_URL ?? "",
  apiKey: process.env.RECORDLARK_API_KEY ?? "",
});

export async function POST(request: Request): Promise<Response> {
  try {
    client.record({
      action: "user.login",
      occurredAt: new Date(),
      actor: { id: "user-42" },
      // Send single headers by name, never all of them: they hold cookies and
      // the authorization header, which are not hidden.
      context: { userAgent: request.headers.get("user-agent") ?? "" },
    });
    // A platform may stop the program after the response, so send now. The
    // timeout keeps the request from waiting as long as the service is down.
    await client.flush({ timeout: 2000 });
  } catch (error) {
    console.error(error);
  }
  return new Response(null, { status: 204 });
}
