/**
 * The REST client.
 *
 * Every mutation carries an idempotency key, and the key is owned by the
 * CALLER rather than generated here, because an uncertain outcome must be
 * retried under the SAME key. A client that minted a fresh key per attempt
 * would turn one uncertain order into two real ones.
 */
import type {
  AuthoritativeState, MutationState, ProjectionState,
} from "../lib/freshness.js";
import { mutationFromError } from "../lib/freshness.js";

export interface MarketInfo {
  base: string; quote: string;
  baseDecimals: number; quoteDecimals: number;
  tickSize: string; tickSizeUnits: string;
  lotSize: string; lotSizeUnits: string;
}

/**
 * An order as the server renders it.
 *
 * Field names taken from the running server, not guessed: it emits
 * `executedQuantity`, `openQuantity` and `cancelledQuantity`, and supplies
 * integer units only for price and the original quantity. Reading
 * `executedQty` here would have produced `undefined` on every row.
 */
export interface OrderView {
  orderId: number; userId: number; side: "buy" | "sell";
  price: string; priceUnits: string;
  quantity: string; quantityUnits: string;
  executedQuantity: string;
  openQuantity: string;
  cancelledQuantity: string;
  status: string;
}

export interface TradeView {
  tradeId: number; price: string; quantity: string;
  quoteAmount: string; buyerUserId: number; sellerUserId: number;
  makerOrderId: number; takerOrderId: number;
}

export interface BalanceView {
  asset: string; available: string; availableUnits: string;
  locked: string; lockedUnits: string;
}

export interface DepthLevel {
  price: string; priceUnits: string;
  quantity: string; quantityUnits: string;
  orders: number;
}

/**
 * Operational status.
 *
 * Not a projected endpoint: it reports the writer's own watermarks plus, when
 * a read model is attached, the projection's position relative to them. The
 * projection block is `null` when no read model is configured at all, and
 * `{available: false}` when one is configured but cannot be read - two
 * different situations that the panel shows differently.
 */
export interface StatusView {
  writer: {
    appendedSeq: number; appliedSeq: number; durableSeq: number;
    publishedSeq: number; publishedOffset: number;
    speculativeDecisions: number; queueDepth: number;
  };
  groupCommit: { flushes: number; decisionsSynchronised: number; meanBatchSize: number };
  http: { inFlight: number; acceptingCommands: boolean };
  projection:
    | null
    | { available: true; asOfDecisionSeq: number; walOffset: number;
        latestTradeId: number | null; lagDecisions: number; caughtUp: boolean }
    | { available: false; reason: string };
  limitations: Record<string, boolean>;
}

export interface Acknowledgement {
  refreshAfterDecisionSeq: number;
  refreshTargetIs: string;
  note: string;
}

export interface MutationResult {
  state: MutationState;
  order: OrderView | null;
  trades: readonly TradeView[];
  transactionSeq: number | null;
}

/** A request timeout, so a hung connection surfaces rather than spinning. */
const TIMEOUT_MS = 15_000;

class HttpFailure extends Error {
  public readonly category: string;
  public constructor(category: string, message: string) {
    super(message);
    this.name = "HttpFailure";
    this.category = category;
  }
}

async function request(
  path: string, init: RequestInit & { user?: string } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => { controller.abort(); }, TIMEOUT_MS);
  try {
    const response = await fetch(path, {
      ...init,
      signal: controller.signal,
      headers: {
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        ...(init.user === undefined ? {} : { "x-demo-user": init.user }),
        ...init.headers,
      },
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new HttpFailure("internal", `the server returned a non-JSON response (${response.status})`);
      }
    }
    return { status: response.status, body };
  } catch (error) {
    if (error instanceof HttpFailure) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new HttpFailure("read-unavailable", `the request timed out after ${TIMEOUT_MS} ms`);
    }
    throw new HttpFailure("read-unavailable",
      `the exchange could not be reached: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

function errorOf(body: Record<string, unknown>): {
  category: string; code: string; message: string;
  field: string | null; retryWithSameIdempotencyKey?: boolean; recovery?: string;
} {
  const error = (body["error"] ?? {}) as Record<string, unknown>;
  return {
    category: String(error["category"] ?? "internal"),
    code: String(error["code"] ?? "INTERNAL"),
    message: String(error["message"] ?? "an unexpected error occurred"),
    field: error["field"] === undefined ? null : String(error["field"]),
    ...(error["retryWithSameIdempotencyKey"] === undefined
      ? {} : { retryWithSameIdempotencyKey: error["retryWithSameIdempotencyKey"] === true }),
    ...(error["recovery"] === undefined ? {} : { recovery: String(error["recovery"]) }),
  };
}

/** A fresh idempotency key. Held by the caller and REUSED on retry. */
export function newIdempotencyKey(prefix: string): string {
  const random = crypto.getRandomValues(new Uint8Array(12));
  const hex = Array.from(random, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${prefix}-${hex}`;
}

export async function getMarket(): Promise<MarketInfo> {
  const { body } = await request("/api/market");
  // The server wraps it: {"market": {...}}. Returning the wrapper would have
  // left every decimal place undefined.
  return body["market"] as unknown as MarketInfo;
}

export async function getDemoUsers(): Promise<Array<{ name: string; userId: number }>> {
  const { body } = await request("/api/demo-users");
  return (body["users"] ?? []) as Array<{ name: string; userId: number }>;
}

/**
 * Authoritative balances, read from the writer rather than the projection.
 *
 * These are never stale, which is why the terminal uses them for anything the
 * user is about to act on. Their availability is reported separately from the
 * projection's, because the two fail independently - the writer can be serving
 * while the projector is down, and the user should be told which.
 */
export async function getBalances(
  user: string,
): Promise<{ balances: readonly BalanceView[]; state: AuthoritativeState }> {
  try {
    const { status, body } = await request("/api/balances", { user });
    // An error STATUS is not a thrown error. Reading `balances ?? []` from a
    // 503 body produced an empty list reported as an available authoritative
    // read, so a poisoned writer showed "No balances" under a green
    // "authoritative" badge - and the order form then told the user they had
    // nothing, when in fact nothing could be read.
    if (status >= 400) {
      return { balances: [], state: { kind: "unavailable", message: errorOf(body).message } };
    }
    return {
      balances: (body["balances"] ?? []) as BalanceView[],
      state: { kind: "available" },
    };
  } catch (error) {
    return {
      balances: [],
      state: {
        kind: "unavailable",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

async function projected<T>(
  path: string, pick: (body: Record<string, unknown>) => T, user?: string,
): Promise<{ data: T | null; asOf: number | null; state: ProjectionState }> {
  try {
    const { status, body } = await request(path, user === undefined ? {} : { user });
    if (status >= 400) {
      const error = errorOf(body);
      return {
        data: null, asOf: null,
        state: { kind: "unavailable", message: error.message },
      };
    }
    const asOf = body["asOfDecisionSeq"] === undefined
      ? null : Number(body["asOfDecisionSeq"]);
    return {
      data: pick(body), asOf,
      state: { kind: "fresh", asOfDecisionSeq: asOf ?? 0 },
    };
  } catch (error) {
    return {
      data: null, asOf: null,
      state: {
        kind: "unavailable",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

export const getOpenOrders = async (user: string) =>
  projected("/api/orders/open", (b) => (b["orders"] ?? []) as OrderView[], user);

export const getOrderHistory = async (user: string, limit = 50) =>
  projected(`/api/orders/history?limit=${String(limit)}`,
    (b) => (b["orders"] ?? []) as OrderView[], user);

export const getTrades = async (limit = 50) =>
  projected(`/api/trades?limit=${String(limit)}`, (b) => (b["trades"] ?? []) as TradeView[]);

/** The query parameter is `levels`, not `depth`. */
export const getOrderBook = async (levels = 10) =>
  projected(`/api/orderbook?levels=${String(levels)}`, (b) => ({
    bids: (b["bids"] ?? []) as DepthLevel[],
    asks: (b["asks"] ?? []) as DepthLevel[],
  }));

/**
 * Operational status, which is authoritative rather than projected.
 *
 * It is reached through its own path because the projected wrapper would
 * report the writer's watermarks as projected data and attach a freshness
 * state to them, which they do not have.
 */
export async function getStatus(): Promise<{
  status: StatusView | null; state: AuthoritativeState;
}> {
  try {
    const { status, body } = await request("/api/status");
    if (status >= 400) {
      return {
        status: null,
        state: { kind: "unavailable", message: errorOf(body).message },
      };
    }
    return { status: body as unknown as StatusView, state: { kind: "available" } };
  } catch (error) {
    return {
      status: null,
      state: {
        kind: "unavailable",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function mutationResult(
  status: number, body: Record<string, unknown>,
): MutationResult {
  if (status === 200 || status === 201) {
    const result = (body["result"] ?? {}) as Record<string, unknown>;
    const ack = (body["acknowledgement"] ?? {}) as Record<string, unknown>;
    return {
      state: {
        kind: "acknowledged",
        refreshAfterDecisionSeq: Number(ack["refreshAfterDecisionSeq"] ?? 0),
        duplicate: body["duplicate"] === true,
      },
      order: (result["order"] ?? null) as OrderView | null,
      trades: (result["trades"] ?? []) as TradeView[],
      transactionSeq: result["transactionSeq"] === undefined
        ? null : Number(result["transactionSeq"]),
    };
  }
  const error = errorOf(body);
  return {
    state: mutationFromError(error.category, error.code, error.message, {
      field: error.field,
      ...(error.retryWithSameIdempotencyKey === undefined
        ? {} : { retryWithSameIdempotencyKey: error.retryWithSameIdempotencyKey }),
      ...(error.recovery === undefined ? {} : { recovery: error.recovery }),
    }),
    order: null, trades: [], transactionSeq: null,
  };
}

/**
 * Place an order.
 *
 * `idempotencyKey` is supplied by the caller precisely so that an uncertain
 * outcome can be retried with the same one.
 */
export async function placeOrder(
  user: string,
  order: { side: "buy" | "sell"; price: string; quantity: string; idempotencyKey: string },
): Promise<MutationResult> {
  try {
    const { status, body } = await request("/api/orders", {
      method: "POST", user, body: JSON.stringify(order),
    });
    return mutationResult(status, body);
  } catch (error) {
    const failure = error instanceof HttpFailure ? error : null;
    return {
      state: {
        kind: "uncertain",
        message: failure?.message ?? "the request failed before an answer arrived",
        // A transport failure is genuinely uncertain: the command may have
        // been admitted and executed with the answer lost on the way back.
        // The key was sent, so a keyed retry recovers it.
        retryWithSameKey: true,
        recovery: "The answer did not arrive, so whether this order was placed is unknown. "
          + "Retry with the same idempotency key: if it was placed, the original outcome "
          + "comes back unchanged.",
      },
      order: null, trades: [], transactionSeq: null,
    };
  }
}

export async function cancelOrder(
  user: string, orderId: number, idempotencyKey: string,
): Promise<MutationResult> {
  try {
    const { status, body } = await request(
      `/api/orders/${String(orderId)}/cancel`,
      { method: "POST", user, body: JSON.stringify({ idempotencyKey }) },
    );
    return mutationResult(status, body);
  } catch (error) {
    const failure = error instanceof HttpFailure ? error : null;
    return {
      state: {
        kind: "uncertain",
        message: failure?.message ?? "the request failed before an answer arrived",
        retryWithSameKey: true,
        recovery: "The answer did not arrive, so whether this cancellation was recorded is "
          + "unknown. Retry with the same idempotency key.",
      },
      order: null, trades: [], transactionSeq: null,
    };
  }
}
