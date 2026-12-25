/**
 * The HTTP boundary.
 *
 * ── What this layer is ───────────────────────────────────────────
 *
 * An ADAPTER. It parses, validates, converts decimals to integer units,
 * resolves a demo identity, and hands a command to the existing CommandBus. It
 * contains no matching, no accounting, no business rules, no second
 * idempotency registry and no persistence of its own. Where a rule exists
 * below, this layer calls it rather than restating it.
 *
 * ── Resource bounds, without a rate limiter ──────────────────────
 *
 * Per-client throttling is deliberately out of scope, and its absence is
 * documented rather than disguised. What remains bounded:
 *
 *   - the CommandBus queue, which refuses admission when full;
 *   - request bodies, capped well below anything a valid order needs;
 *   - query responses, capped by page size;
 *   - concurrent in-flight mutations, capped so one client cannot occupy
 *     every slot the queue has.
 *
 * There is NO fairness guarantee between clients. A single client may consume
 * the whole queue, and nothing here prevents it.
 */

import express, { type Express, type Request, type Response, type NextFunction } from "express";
import type { Server } from "node:http";

import type { Market } from "../domain/units.js";
import type { DurableExchange } from "../wal/DurableExchange.js";
import type { Database } from "../postgres/db.js";
import { ReadModelQueries } from "../readmodel/queries.js";
import {
  ValidationError, asObject, parseBoundedString, parseDecimalToUnits, parseEnum,
  parseIdentifier,
} from "./decimal.js";
import { DEMO_USERS, DEMO_USER_HEADER, resolveDemoIdentity, rejectBodyIdentity } from "./identity.js";
import { categoriseOutcome, sendError } from "./errors.js";
import { publicBalance, publicMarket, publicTransaction } from "./serialize.js";

export interface ServerOptions {
  readonly exchange: DurableExchange;
  readonly market: Market;
  /** Absent when no read model is configured; projected endpoints then 503. */
  readonly database?: Database | undefined;
  readonly walDirectory: string;
  /** Maximum simultaneous in-flight mutations. */
  readonly maxInFlight?: number;
  /** Enable administrative endpoints. Local demo use only. */
  readonly enableAdmin?: boolean;
}

/** Bodies are tiny; this is far above any valid order and far below abuse. */
const MAX_BODY_BYTES = 4 * 1024;
const DEFAULT_MAX_IN_FLIGHT = 512;
const MAX_IDEMPOTENCY_KEY = 128;

export class ExchangeServer {
  readonly #options: ServerOptions;
  readonly #app: Express;
  readonly #queries: ReadModelQueries | null;
  #server: Server | null = null;
  #inFlight = 0;
  #accepting = true;

  public constructor(options: ServerOptions) {
    this.#options = options;
    this.#queries = options.database === undefined ? null : new ReadModelQueries(options.database);
    this.#app = this.#build();
  }

  public get app(): Express { return this.#app; }
  public get inFlight(): number { return this.#inFlight; }

  /** Listen on loopback. The host is not configurable to anything public. */
  public async listen(port = 0): Promise<number> {
    return new Promise<number>((resolve, reject) => {
      const server = this.#app.listen(port, "127.0.0.1", () => {
        const address = server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("the server did not bind to a TCP port"));
          return;
        }
        this.#server = server;
        resolve(address.port);
      });
      server.on("error", reject);
    });
  }

  /**
   * Stop accepting, let in-flight work finish, then close.
   *
   * Closing the listener first and draining afterwards would abort requests
   * whose commands have already been admitted - and an admitted command is not
   * cancelled by its client going away.
   */
  public async close(): Promise<void> {
    this.#accepting = false;
    const until = Date.now() + 10_000;
    while (this.#inFlight > 0 && Date.now() < until) {
      await new Promise<void>((r) => { setTimeout(r, 10); });
    }
    const server = this.#server;
    this.#server = null;
    if (server === null) return;
    await new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
  }

  #build(): Express {
    const app = express();
    app.disable("x-powered-by");
    app.set("etag", false);

    app.use(express.json({ limit: MAX_BODY_BYTES, strict: true }));

    // A browser-facing guard. Not authentication: it only refuses requests a
    // page on another origin could make without the user intending it.
    app.use((req: Request, res: Response, next: NextFunction) => {
      const origin = req.headers.origin;
      if (typeof origin === "string" && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
        sendError(res, "invalid-input", "ORIGIN_NOT_ALLOWED",
          "requests from non-local origins are refused; this server is for local use only");
        return;
      }
      const host = req.headers.host;
      if (typeof host === "string" && !/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) {
        sendError(res, "invalid-input", "HOST_NOT_ALLOWED",
          "this server answers only on localhost");
        return;
      }
      next();
    });

    this.#routes(app);

    // A malformed JSON body arrives here as an error from the parser.
    app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
      if (res.headersSent) { next(error); return; }
      const asError = error as { type?: string; status?: number; message?: string };
      if (asError.type === "entity.too.large") {
        sendError(res, "invalid-input", "BODY_TOO_LARGE",
          `the request body exceeds ${MAX_BODY_BYTES} bytes`);
        return;
      }
      if (asError.type === "entity.parse.failed" || asError.status === 400) {
        sendError(res, "invalid-input", "MALFORMED_JSON", "the request body is not valid JSON");
        return;
      }
      // Nothing internal reaches the client: no stack, no message from an
      // unexpected fault, only that one occurred.
      sendError(res, "internal", "INTERNAL", "an internal error occurred");
    });

    return app;
  }

  /** Wrap a handler so validation and unexpected faults become clean errors. */
  #handle(fn: (req: Request, res: Response) => Promise<void>): (req: Request, res: Response) => void {
    return (req: Request, res: Response): void => {
      void fn(req, res).catch((error: unknown) => {
        if (res.headersSent) return;
        if (error instanceof ValidationError) {
          sendError(res, "invalid-input", error.code, error.message, { field: error.field });
          return;
        }
        sendError(res, "internal", "INTERNAL", "an internal error occurred");
      });
    };
  }

  /** Admit a mutation, respecting the in-flight bound. */
  async #admit<T>(res: Response, body: () => Promise<T>): Promise<T | null> {
    if (!this.#accepting) {
      sendError(res, "queue-saturated", "SHUTTING_DOWN", "the server is shutting down");
      return null;
    }
    const limit = this.#options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    if (this.#inFlight >= limit) {
      sendError(res, "queue-saturated", "TOO_MANY_IN_FLIGHT",
        `at most ${limit} mutations may be in flight; retry shortly`);
      return null;
    }
    this.#inFlight += 1;
    try {
      return await body();
    } finally {
      this.#inFlight -= 1;
    }
  }

  #routes(app: Express): void {
    const { exchange, market } = this.#options;

    app.get("/health", (_req, res) => {
      res.json({
        status: exchange.closed ? "closed" : "ok",
        acceptingCommands: this.#accepting && !exchange.closed,
      });
    });

    app.get("/api/market", (_req, res) => {
      res.json({ market: publicMarket(market) });
    });

    app.get("/api/demo-users", (_req, res) => {
      res.json({
        users: DEMO_USERS.map((u) => ({ userId: u.userId, name: u.name })),
        identityHeader: DEMO_USER_HEADER,
        warning: "Demo identities are NOT authenticated. Anyone who can reach this server can act "
          + "as any demo user. This server is for local demonstration only.",
      });
    });

    // ── trading ──
    app.post("/api/orders", this.#handle(async (req, res) => {
      const identity = resolveDemoIdentity(req);
      const body = asObject(req.body as unknown);
      rejectBodyIdentity(body);
      const allowed = ["side", "price", "quantity", "idempotencyKey"];
      const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
      if (unknown.length > 0) {
        throw new ValidationError("body", "UNKNOWN_FIELDS",
          `unrecognised field(s): ${unknown.join(", ")}. Allowed: ${allowed.join(", ")}`);
      }

      const side = parseEnum(body["side"], "side", ["buy", "sell"] as const);
      const price = parseDecimalToUnits(body["price"], market.quoteDecimals, "price");
      const quantity = parseDecimalToUnits(body["quantity"], market.baseDecimals, "quantity");
      const idempotencyKey = body["idempotencyKey"] === undefined
        ? undefined
        : parseBoundedString(body["idempotencyKey"], "idempotencyKey", MAX_IDEMPOTENCY_KEY);

      // Alignment and domain bounds are the engine's rules; the boundary
      // checks only what it can check cheaply and lets the engine decide the
      // rest, rather than restating financial validation here.
      if (price <= 0n) throw new ValidationError("price", "NOT_POSITIVE", "price must be positive");
      if (quantity <= 0n) {
        throw new ValidationError("quantity", "NOT_POSITIVE", "quantity must be positive");
      }

      const outcome = await this.#admit(res, async () => exchange.submit({
        command: {
          kind: "place", userId: identity.userId, side,
          price: price.toString(), quantity: quantity.toString(),
        },
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }));
      if (outcome === null) return;

      if (outcome.status === "accepted") {
        res.status(outcome.duplicate ? 200 : 201).json({
          outcome: "accepted",
          duplicate: outcome.duplicate,
          result: publicTransaction(market, outcome.transaction),
        });
        return;
      }
      this.#sendOutcomeError(res, outcome);
    }));

    app.post("/api/orders/:orderId/cancel", this.#handle(async (req, res) => {
      const identity = resolveDemoIdentity(req);
      const orderId = parseIdentifier(req.params["orderId"], "orderId");
      const body = asObject((req.body as unknown) ?? {});
      rejectBodyIdentity(body);
      const idempotencyKey = body["idempotencyKey"] === undefined
        ? undefined
        : parseBoundedString(body["idempotencyKey"], "idempotencyKey", MAX_IDEMPOTENCY_KEY);

      // Ownership is enforced by the engine, which knows who owns the order.
      // Checking it here would be a second copy of a financial rule.
      const outcome = await this.#admit(res, async () => exchange.submit({
        command: { kind: "cancel", userId: identity.userId, orderId },
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      }));
      if (outcome === null) return;

      if (outcome.status === "accepted") {
        res.status(200).json({
          outcome: "accepted",
          duplicate: outcome.duplicate,
          result: publicTransaction(market, outcome.transaction),
        });
        return;
      }
      this.#sendOutcomeError(res, outcome);
    }));

    // ── authoritative reads ──
    app.get("/api/balances", this.#handle(async (req, res) => {
      const identity = resolveDemoIdentity(req);
      try {
        const balances = [market.base, market.quote].map((asset) => {
          const b = exchange.balanceOf(identity.userId, asset);
          return publicBalance(market, asset, b.available, b.locked);
        });
        res.json({
          consistency: "authoritative",
          userId: identity.userId,
          balances,
        });
      } catch {
        // A mid-barrier or poisoned read: the exchange is the authority on
        // whether it can answer, and a stale guess is not an answer.
        sendError(res, "read-unavailable", "AUTHORITATIVE_READ_UNAVAILABLE",
          "the authoritative read is briefly unavailable; retry shortly");
      }
      await Promise.resolve();
    }));

    if (this.#options.enableAdmin === true) {
      // Local demo only: funds demo accounts. Separated from trading commands
      // and off unless explicitly enabled.
      app.post("/api/admin/credit", this.#handle(async (req, res) => {
        const body = asObject(req.body as unknown);
        const userId = parseIdentifier(body["userId"], "userId");
        const asset = parseBoundedString(body["asset"], "asset", 16);
        const decimals = asset === market.base ? market.baseDecimals : market.quoteDecimals;
        const amount = parseDecimalToUnits(body["amount"], decimals, "amount");
        const idempotencyKey = body["idempotencyKey"] === undefined
          ? undefined
          : parseBoundedString(body["idempotencyKey"], "idempotencyKey", MAX_IDEMPOTENCY_KEY);

        const outcome = await this.#admit(res, async () => exchange.submitAdmin({
          command: { kind: "credit", userId, asset, amount: amount.toString() },
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
        }));
        if (outcome === null) return;
        if (outcome.status === "accepted") {
          res.status(200).json({
            outcome: "accepted", duplicate: outcome.duplicate,
            result: publicTransaction(market, outcome.transaction),
          });
          return;
        }
        this.#sendOutcomeError(res, outcome);
      }));
    }

    app.use((_req, res) => {
      sendError(res, "invalid-input", "NOT_FOUND", "no such endpoint");
    });
  }

  /** Translate a non-accepted submission outcome into an error response. */
  #sendOutcomeError(res: Response, outcome: { status: string; code?: string; message?: string }): void {
    const category = categoriseOutcome(outcome.status, outcome.code);
    const code = outcome.code ?? outcome.status.toUpperCase().replace(/-/g, "_");
    const message = outcome.message ?? `the command was not accepted: ${outcome.status}`;
    sendError(res, category, code, message);
  }

  public get queries(): ReadModelQueries | null { return this.#queries; }
}
