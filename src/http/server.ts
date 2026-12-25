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
import type { ResolvedTransaction } from "../engine/Planner.js";
import type { SubmissionOutcome } from "../queue/CommandBus.js";
import type { DurableExchange } from "../wal/DurableExchange.js";
import type { Database } from "../postgres/db.js";
import { ReadModelQueries } from "../readmodel/queries.js";
import {
  ValidationError, asObject, formatUnitsToDecimal, parseBoundedString, parseDecimalToUnits,
  parseEnum, parseIdentifier,
} from "./decimal.js";
import { DEMO_USERS, DEMO_USER_HEADER, resolveDemoIdentity, rejectBodyIdentity } from "./identity.js";
import { categoriseSubmission, sendError } from "./errors.js";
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
  /**
   * Address to bind. Defaults to 127.0.0.1.
   *
   * Set to 0.0.0.0 ONLY inside a container, where the container's own network
   * is the boundary and the published host port is still loopback-bound.
   */
  readonly bindHost?: string;
  /** Extra Host header values to answer to, such as a Compose service name. */
  readonly allowedHosts?: readonly string[];
}

/** A bounded `limit` query parameter, or undefined. */
function parseOptionalLimit(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[1-9][0-9]{0,3}$/.test(value)) {
    throw new ValidationError(field, "MALFORMED", `${field} must be a positive integer`);
  }
  // The query layer clamps to its own maximum; this only refuses nonsense.
  return Number(value);
}

function parseOptionalIdentifier(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  return parseIdentifier(value, field);
}

function projectedOrder(market: Market, o: {
  orderId: number; userId: number; side: string; price: string;
  originalQty: string; executedQty: string; openQty: string; cancelledQty: string; status: string;
}): Record<string, unknown> {
  const base = (v: string): string => formatUnitsToDecimal(BigInt(v), market.baseDecimals);
  return {
    orderId: o.orderId, userId: o.userId, side: o.side,
    price: formatUnitsToDecimal(BigInt(o.price), market.quoteDecimals),
    priceUnits: o.price,
    quantity: base(o.originalQty), quantityUnits: o.originalQty,
    executedQuantity: base(o.executedQty),
    openQuantity: base(o.openQty),
    cancelledQuantity: base(o.cancelledQty),
    status: o.status,
  };
}

function projectedTrade(market: Market, t: {
  tradeId: number; price: string; quantity: string; quoteAmount: string;
  buyerUserId: number; sellerUserId: number; buyOrderId: number; sellOrderId: number;
}): Record<string, unknown> {
  return {
    tradeId: t.tradeId,
    price: formatUnitsToDecimal(BigInt(t.price), market.quoteDecimals),
    priceUnits: t.price,
    quantity: formatUnitsToDecimal(BigInt(t.quantity), market.baseDecimals),
    quantityUnits: t.quantity,
    quoteAmount: formatUnitsToDecimal(BigInt(t.quoteAmount), market.quoteDecimals),
    quoteAmountUnits: t.quoteAmount,
    buyerUserId: t.buyerUserId, sellerUserId: t.sellerUserId,
    buyOrderId: t.buyOrderId, sellOrderId: t.sellOrderId,
  };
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

  /**
   * Which Host headers this server answers to.
   *
   * Always localhost and 127.0.0.1; plus any names given in `allowedHosts`,
   * which the composed deployment uses for the service name. The names are
   * escaped, so a configured value cannot widen the pattern.
   */
  #hostPattern(): RegExp {
    const names = ["localhost", "127\\.0\\.0\\.1", "\\[::1\\]"];
    for (const extra of this.#options.allowedHosts ?? []) {
      names.push(extra.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    }
    return new RegExp(`^(${names.join("|")})(:\\d+)?$`);
  }

  public get app(): Express { return this.#app; }
  public get inFlight(): number { return this.#inFlight; }

  /**
   * Listen, on loopback by default.
   *
   * The bind address has to be configurable for one reason: inside a
   * container, binding to 127.0.0.1 binds to the CONTAINER's loopback, which
   * nothing outside that container can reach - not a sibling container such
   * as the reverse proxy, and not Docker's own port publishing. The server
   * was unreachable in the composed deployment for exactly this reason.
   *
   * The default stays loopback, so a native run is unchanged and nothing
   * becomes publicly reachable by accident. Opening it is a deliberate act:
   * `--host 0.0.0.0`, set only in the Compose file, where the published port
   * is still bound to 127.0.0.1 on the host and so is still not exposed to
   * the network.
   */
  public async listen(port = 0, host?: string): Promise<number> {
    const bind = host ?? this.#options.bindHost ?? "127.0.0.1";
    return new Promise<number>((resolve, reject) => {
      const server = this.#app.listen(port, bind, () => {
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
      // The Host allowlist has to cover the names this server is actually
      // reached by. Behind a reverse proxy in a container network that
      // includes the service name, because an nginx location without an
      // explicit `proxy_set_header Host` sends the UPSTREAM name - so a
      // health check that worked natively returned 400 in a container.
      const host = req.headers.host;
      const allowed = this.#hostPattern();
      if (typeof host === "string" && !allowed.test(host)) {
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

    /**
     * Health and readiness.
     *
     * A poisoned writer reported `{"status":"ok","acceptingCommands":true}`,
     * because neither flag it consulted covers fail-stop: the process is alive
     * and has not been asked to shut down, but it will refuse every command
     * that arrives. An orchestrator reading that would keep routing traffic to
     * a writer that cannot serve it.
     *
     * Three states now, and the status code distinguishes them so a check that
     * reads only the code is still right: 200 healthy, 503 otherwise.
     */
    app.get("/health", (_req, res) => {
      const poisoned = exchange.poisoned;
      const closed = exchange.closed;
      const accepting = this.#accepting && !closed && !poisoned;
      const status = closed ? "closed" : poisoned ? "poisoned" : "ok";
      res.status(accepting ? 200 : 503).json({
        status,
        acceptingCommands: accepting,
        ...(poisoned
          ? {
            detail: "the writer has fail-stopped and refuses every command. Its log is "
              + "intact; recovery replays it. This process must be restarted.",
          }
          : {}),
        ...(closed && !poisoned ? { detail: "the exchange is shutting down" } : {}),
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
        res.status(outcome.duplicate ? 200 : 201).json(
          this.#acceptedBody(outcome.duplicate, outcome.transaction));
        return;
      }
      this.#sendOutcomeError(res, outcome, idempotencyKey !== undefined);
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
        res.status(200).json(this.#acceptedBody(outcome.duplicate, outcome.transaction));
        return;
      }
      this.#sendOutcomeError(res, outcome, idempotencyKey !== undefined);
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
          res.status(200).json(this.#acceptedBody(outcome.duplicate, outcome.transaction));
          return;
        }
        this.#sendOutcomeError(res, outcome, idempotencyKey !== undefined);
      }));
    }

    // ── projected reads ──
    //
    // Every one of these is EVENTUALLY CONSISTENT and says so, carrying the
    // decision sequence it represents alongside the writer's acknowledged and
    // published sequences. A client that has just had a mutation acknowledged
    // can compare the two and tell "not caught up yet" from "did not happen" -
    // which it must, because an immediate fetch after an acknowledged command
    // may legitimately return an older state.
    const projected = (handler: (q: ReadModelQueries, req: Request) => Promise<Record<string, unknown>>) =>
      this.#handle(async (req, res) => {
        const queries = this.#queries;
        if (queries === null) {
          sendError(res, "read-unavailable", "NO_READ_MODEL",
            "no read model is configured; this endpoint serves projected data only");
          return;
        }
        let answer: Record<string, unknown>;
        try {
          answer = await handler(queries, req);
        } catch (error) {
          // A bad request is a bad request. Catching everything here reported
          // "limit=abc" as the read model being unavailable, which told the
          // client to retry an request that will never succeed.
          if (error instanceof ValidationError) throw error;
          // PostgreSQL being unavailable is independent of trading: the
          // exchange keeps accepting commands, and only projected reads fail.
          sendError(res, "read-unavailable", "PROJECTION_UNAVAILABLE",
            "the read model is unavailable; trading is unaffected");
          return;
        }
        const boundary = exchange.publishedBoundary();
        const asOf = Number(answer["asOfDecisionSeq"] ?? 0);
        res.json({
          consistency: "projected",
          // The sequence this answer represents, and where the writer is.
          asOfDecisionSeq: asOf,
          writerPublishedDecisionSeq: boundary.decisionSeq,
          caughtUp: asOf >= boundary.decisionSeq,
          lagDecisions: Math.max(0, boundary.decisionSeq - asOf),
          ...answer,
        });
      });

    app.get("/api/orders/open", projected(async (queries, req) => {
      const identity = resolveDemoIdentity(req);
      const limit = parseOptionalLimit(req.query["limit"], "limit");
      const result = await queries.openOrders(identity.userId, limit);
      return {
        userId: identity.userId,
        asOfDecisionSeq: result.asOfDecisionSeq,
        orders: result.orders.map((o) => projectedOrder(market, o)),
      };
    }));

    app.get("/api/orders/history", projected(async (queries, req) => {
      const identity = resolveDemoIdentity(req);
      const limit = parseOptionalLimit(req.query["limit"], "limit");
      const before = parseOptionalIdentifier(req.query["before"], "before");
      const result = await queries.orderHistory(identity.userId, {
        ...(limit === undefined ? {} : { limit }),
        ...(before === undefined ? {} : { before }),
      });
      return {
        userId: identity.userId,
        asOfDecisionSeq: result.asOfDecisionSeq,
        orders: result.orders.map((o) => projectedOrder(market, o)),
        nextBefore: result.nextBefore,
      };
    }));

    app.get("/api/trades", projected(async (queries, req) => {
      const limit = parseOptionalLimit(req.query["limit"], "limit");
      const before = parseOptionalIdentifier(req.query["before"], "before");
      const mine = req.query["mine"] === "true";
      const userId = mine ? resolveDemoIdentity(req).userId : undefined;
      const result = await queries.tradeHistory({
        ...(limit === undefined ? {} : { limit }),
        ...(before === undefined ? {} : { before }),
        ...(userId === undefined ? {} : { userId }),
      });
      return {
        asOfDecisionSeq: result.asOfDecisionSeq,
        trades: result.trades.map((t) => projectedTrade(market, t)),
        nextBefore: result.nextBefore,
      };
    }));

    app.get("/api/orderbook", projected(async (queries, req) => {
      const levels = parseOptionalLimit(req.query["levels"], "levels");
      const result = await queries.depth(levels);
      const level = (l: { price: string; quantity: string; orders: number }) => ({
        price: formatUnitsToDecimal(BigInt(l.price), market.quoteDecimals),
        priceUnits: l.price,
        quantity: formatUnitsToDecimal(BigInt(l.quantity), market.baseDecimals),
        quantityUnits: l.quantity,
        orders: l.orders,
      });
      return {
        asOfDecisionSeq: result.asOfDecisionSeq,
        bids: result.bids.map(level),
        asks: result.asks.map(level),
      };
    }));

    /**
     * Operational status.
     *
     * Deliberately cheap: the writer's own watermarks, plus a cursor read and
     * one indexed lookup in the read model. It never counts historical tables,
     * so polling it does not become more expensive as history grows.
     */
    app.get("/api/status", this.#handle(async (_req, res) => {
      const marks = exchange.watermarks();
      const boundary = exchange.publishedBoundary();
      const batches = exchange.batchStats();
      let projection: Record<string, unknown> | null = null;
      if (this.#queries !== null) {
        try {
          const status = await this.#queries.status();
          projection = {
            available: true,
            asOfDecisionSeq: status.asOfDecisionSeq,
            walOffset: status.walOffset,
            latestTradeId: status.latestTradeId,
            lagDecisions: Math.max(0, boundary.decisionSeq - status.asOfDecisionSeq),
            caughtUp: status.asOfDecisionSeq >= boundary.decisionSeq,
          };
        } catch {
          projection = { available: false, reason: "the read model is unavailable" };
        }
      }
      res.json({
        writer: {
          appendedSeq: marks.appendedSeq,
          appliedSeq: marks.appliedSeq,
          durableSeq: marks.durableSeq,
          publishedSeq: marks.publishedSeq,
          publishedOffset: marks.publishedOffset,
          speculativeDecisions: marks.speculativeDecisions,
          queueDepth: exchange.stats.queueDepth,
        },
        groupCommit: {
          flushes: batches.flushes,
          decisionsSynchronised: batches.decisionsSynchronised,
          meanBatchSize: batches.decisionsSynchronised / Math.max(1, batches.flushes),
        },
        http: { inFlight: this.#inFlight, acceptingCommands: this.#accepting },
        projection,
        limitations: {
          authenticatedIdentities: false,
          realTimeMarketData: false,
          perClientRateLimiting: false,
        },
      });
    }));

    app.use((_req, res) => {
      sendError(res, "invalid-input", "NOT_FOUND", "no such endpoint");
    });
  }

  /**
   * Translate a non-accepted submission outcome into an error response.
   *
   * `idempotencyKeySupplied` decides whether safe keyed recovery may be
   * claimed: without a key, retrying an uncertain mutation can execute it
   * twice, so the guidance must say reconcile rather than retry.
   */
  #sendOutcomeError(
    res: Response, outcome: SubmissionOutcome, idempotencyKeySupplied: boolean,
  ): void {
    if (outcome.status === "accepted") {
      // Not reachable: callers handle acceptance before calling this.
      sendError(res, "internal", "INTERNAL", "an internal error occurred");
      return;
    }
    // Every non-accepted variant carries a code and a message, so no fallback
    // is needed; the type system confirms it.
    sendError(res, categoriseSubmission(outcome), outcome.code, outcome.message,
      { idempotencyKeySupplied });
  }

  /**
   * The body of an accepted mutation, with refresh metadata.
   *
   * `transactionSeq` is a FINANCIAL counter and is not comparable with a
   * projected `asOfDecisionSeq`: rejected decisions advance the WAL decision
   * sequence without allocating a transaction identifier, so the two diverge
   * the first time anything is refused.
   *
   * `refreshAfterDecisionSeq` is the writer's published decision watermark,
   * sampled coherently just after acknowledgement. It is a CONSERVATIVE
   * refresh target - at or after this command's own decision, possibly after
   * other commands' too - and is labelled as such rather than presented as
   * this command's exact sequence, which the bus does not report.
   */
  #acceptedBody(duplicate: boolean, transaction: ResolvedTransaction): Record<string, unknown> {
    const boundary = this.#options.exchange.publishedBoundary();
    return {
      outcome: "accepted",
      duplicate,
      // Unchanged on an idempotent retry: this is the original recorded result.
      result: publicTransaction(this.#options.market, transaction),
      acknowledgement: {
        refreshAfterDecisionSeq: boundary.decisionSeq,
        refreshTargetIs: "writer-published-watermark-at-acknowledgement",
        note: "A projected read is fresh enough for this command once its asOfDecisionSeq reaches "
          + "refreshAfterDecisionSeq. This is a conservative target, not this command's own "
          + "decision sequence.",
      },
    };
  }

  public get queries(): ReadModelQueries | null { return this.#queries; }
}
