// NestJS. To run it, save it in a NestJS project that has recordlark installed
// and has experimentalDecorators and emitDecoratorMetadata set, compile it, set
// RECORDLARK_URL and RECORDLARK_API_KEY, and run the compiled file with Node.js.
// Then send a POST request to http://localhost:3000/login.
import "reflect-metadata";
import {
  Controller,
  Headers,
  HttpCode,
  Injectable,
  Ip,
  Module,
  type OnApplicationShutdown,
  Post,
} from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { Client, type Event } from "recordlark";

/** Holds the one client of the app. */
@Injectable()
class Audit implements OnApplicationShutdown {
  readonly #client = new Client({
    url: process.env.RECORDLARK_URL ?? "",
    apiKey: process.env.RECORDLARK_API_KEY ?? "",
  });

  record(event: Event): void {
    try {
      this.#client.record(event);
    } catch (error) {
      // The event was not taken. The request goes on.
      console.error(error);
    }
  }

  // Sends what waits before the app ends.
  async onApplicationShutdown(): Promise<void> {
    try {
      await this.#client.close();
    } catch (error) {
      console.error(error);
    }
  }
}

@Controller()
class LoginController {
  constructor(private readonly audit: Audit) {}

  // Take single headers by name, never all of them: they hold cookies and the
  // authorization header, which are not hidden.
  @Post("login")
  @HttpCode(204)
  login(
    @Ip() ip: string,
    @Headers("user-agent") userAgent: string | undefined,
  ): void {
    this.audit.record({
      action: "user.login",
      occurredAt: new Date(),
      actor: { id: "user-42" },
      context: { ip: ip ?? "", userAgent: userAgent ?? "" },
    });
  }
}

@Module({ controllers: [LoginController], providers: [Audit] })
class AppModule {}

const app = await NestFactory.create(AppModule, { logger: ["error", "warn"] });
// Without this, a signal ends the app and onApplicationShutdown is not called.
app.enableShutdownHooks();
const port = Number(process.env.PORT ?? 3000);
await app.listen(port);
console.log(`listening on port ${port}`);
