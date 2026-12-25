/**
 * Demo identity resolution.
 *
 * ── What this is not ─────────────────────────────────────────────
 *
 * DEMO IDENTITIES ARE NOT AUTHENTICATED IDENTITIES. Anyone who can reach this
 * server can present any demo user's header and act as them. There is no
 * password, no token, no session and no verification of any kind, so this
 * prevents nothing: it selects which demo account a request acts as, and that
 * is all it does.
 *
 * That is a deliberate scope decision, not an oversight, and it is why the
 * server binds to loopback by default and must not be exposed publicly.
 *
 * ── Why it is a separate step ────────────────────────────────────
 *
 * The engine receives a RESOLVED user id and knows nothing about how it was
 * established. Authentication can later replace this one function without
 * touching matching, accounting or persistence.
 *
 * ── One mechanism only ───────────────────────────────────────────
 *
 * Identity comes from the `X-Demo-User` header and NOWHERE else. A `userId` in
 * a request body is refused rather than ignored: two sources of identity means
 * a client can believe it acted as one user while the server acted as another.
 */

import type { Request } from "express";

import { ValidationError } from "./decimal.js";

export const DEMO_USER_HEADER = "x-demo-user";

export interface DemoUser {
  readonly userId: number;
  readonly name: string;
}

/** The fixed demo accounts. Ids are stable so fixtures and docs stay valid. */
export const DEMO_USERS: readonly DemoUser[] = Object.freeze([
  Object.freeze({ userId: 1, name: "alice" }),
  Object.freeze({ userId: 2, name: "bob" }),
  Object.freeze({ userId: 3, name: "carol" }),
  Object.freeze({ userId: 4, name: "dave" }),
]);

const BY_NAME = new Map(DEMO_USERS.map((u) => [u.name, u]));
const BY_ID = new Map(DEMO_USERS.map((u) => [u.userId, u]));

export function demoUserById(userId: number): DemoUser | undefined { return BY_ID.get(userId); }

/**
 * Resolve the demo identity for a request, or throw.
 *
 * Accepts the demo user's name or its numeric id, so curl examples can read
 * naturally, and refuses anything that is not one of the fixed accounts.
 */
export function resolveDemoIdentity(req: Request): DemoUser {
  const raw = req.headers[DEMO_USER_HEADER];
  if (raw === undefined) {
    throw new ValidationError(
      DEMO_USER_HEADER, "MISSING_IDENTITY",
      `${DEMO_USER_HEADER} is required: name it as one of ${DEMO_USERS.map((u) => u.name).join(", ")}`,
    );
  }
  if (Array.isArray(raw)) {
    throw new ValidationError(
      DEMO_USER_HEADER, "AMBIGUOUS_IDENTITY",
      `${DEMO_USER_HEADER} was given more than once; exactly one identity is required`,
    );
  }
  const value = raw.trim().toLowerCase();
  const byName = BY_NAME.get(value);
  if (byName !== undefined) return byName;
  if (/^[1-9][0-9]{0,6}$/.test(value)) {
    const byId = BY_ID.get(Number(value));
    if (byId !== undefined) return byId;
  }
  throw new ValidationError(
    DEMO_USER_HEADER, "UNKNOWN_IDENTITY",
    `unknown demo user ${JSON.stringify(raw)}; available: ${DEMO_USERS.map((u) => u.name).join(", ")}`,
  );
}

/** Refuse a body that tries to supply its own identity. */
export function rejectBodyIdentity(body: Record<string, unknown>): void {
  for (const key of ["userId", "user", "user_id", "account", "accountId"]) {
    if (key in body) {
      throw new ValidationError(
        key, "IDENTITY_IN_BODY",
        `identity comes from the ${DEMO_USER_HEADER} header only; remove ${key} from the body`,
      );
    }
  }
}
