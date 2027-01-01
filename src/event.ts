// These types copy the ones of the service. testdata holds example events that
// keep them in step with the Go SDK.

/**
 * One thing that happened, as an app records it. action and actor.id are
 * required, but no id when the actor is anonymous, and a tenant with a name
 * needs its id. An optional field that is unset or empty is left out, but an
 * object of a class that holds nothing the package can read is refused. A field
 * that is not listed here is refused.
 *
 * Import this type: without the import, Event means the global type of that
 * name.
 */
export interface Event {
  action: string;
  /**
   * A Date, or a full time as text, such as 2026-12-24T23:10:03+01:00, which is
   * sent as written.
   */
  occurredAt?: Date | string | undefined;
  outcome?: Outcome | undefined;
  reason?: string | undefined;
  tenant?: Tenant | undefined;
  actor: Actor;
  targets?: Target[] | undefined;
  changes?: Changes | undefined;
  context?: Context | undefined;
  /** Anything else worth keeping. */
  metadata?: Record<string, unknown> | undefined;
}

/**
 * The app's customer that the event belongs to. id is required when name is set,
 * and can be at most 255 characters. A tenant with both unset is left out, but
 * an object of a class that has no property and neither field, such as a
 * Headers, is refused.
 */
export interface Tenant {
  id?: string | undefined;
  name?: string | undefined;
}

/** What kind of thing did an action. An actor with no type is a user. */
export type ActorType =
  | "user"
  | "system"
  | "api_key"
  | "ai_agent"
  | "anonymous";

/** How an action ended. An event with no outcome is a success. */
export type Outcome = "success" | "failure" | "denied";

/** Who did the action. */
export interface Actor {
  type?: ActorType | undefined;
  id?: string | undefined;
  name?: string | undefined;
  email?: string | undefined;
  onBehalfOf?: Party | undefined;
  metadata?: Record<string, unknown> | undefined;
}

/** The one an actor acts on behalf of. */
export interface Party {
  type?: ActorType | undefined;
  id?: string | undefined;
  name?: string | undefined;
}

/** One thing the action touched. */
export interface Target {
  type?: string | undefined;
  id?: string | undefined;
  name?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

/** What an action changed, by the name of each field. */
export type Changes = Record<string, Change>;

/**
 * The value of one field before and after. A null or undefined from or to is not
 * sent; any other value is, false and the empty text included.
 */
export interface Change {
  from?: unknown;
  to?: unknown;
}

/** Where the action came from. */
export interface Context {
  ip?: string | undefined;
  userAgent?: string | undefined;
  service?: string | undefined;
  sessionId?: string | undefined;
  requestId?: string | undefined;
  /** The dedupe key of the earlier event that led to this one. */
  causedBy?: string | undefined;
}
