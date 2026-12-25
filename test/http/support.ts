/** Shared harness for the HTTP suites: a real server on a real port. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createMarket, type Market } from "../../src/domain/units.js";
import { DurableExchange } from "../../src/wal/DurableExchange.js";
import { ExchangeServer, type ServerOptions } from "../../src/http/server.js";

export const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};
export const MARKET: Market = createMarket(MARKET_INPUT);

export interface HttpRig {
  readonly exchange: DurableExchange;
  readonly server: ExchangeServer;
  readonly directory: string;
  readonly port: number;
  call(method: string, route: string, options?: {
    body?: unknown; user?: string; headers?: Record<string, string>;
  }): Promise<{ status: number; body: Record<string, unknown> }>;
  fund(userId: number, asset: string, amount: string): Promise<void>;
  close(): Promise<void>;
}

export async function httpRig(
  label: string, options: Partial<ServerOptions> = {},
): Promise<HttpRig> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `http-${label}-`));
  const exchange = DurableExchange.open(directory, MARKET_INPUT, {
    durability: "group-commit", queueCapacity: 4096, ...(options.exchange === undefined ? {} : {}),
  });
  const server = new ExchangeServer({
    exchange, market: MARKET, walDirectory: directory, enableAdmin: true, ...options,
  });
  const port = await server.listen(0);

  const call = async (method: string, route: string, opts: {
    body?: unknown; user?: string; headers?: Record<string, string>;
  } = {}): Promise<{ status: number; body: Record<string, unknown> }> => {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    if (opts.user !== undefined) headers["x-demo-user"] = opts.user;
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method, headers,
      ...(opts.body === undefined
        ? {}
        : { body: typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body) }),
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { raw: text }; }
    return { status: response.status, body };
  };

  return {
    exchange, server, directory, port, call,
    async fund(userId: number, asset: string, amount: string): Promise<void> {
      const r = await call("POST", "/api/admin/credit", { body: { userId, asset, amount } });
      if (r.status !== 200) throw new Error(`funding failed: ${JSON.stringify(r.body)}`);
    },
    async close(): Promise<void> {
      await server.close();
      try { await exchange.shutdown(); } catch { /* already closed */ }
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

/** The result shape of an accepted order, for convenience in tests. */
export interface AcceptedResult {
  readonly order?: { orderId: number; price: string; quantity: string; status: string } | null;
  readonly trades?: ReadonlyArray<Record<string, unknown>>;
  readonly balanceChanges?: ReadonlyArray<Record<string, unknown>>;
}
