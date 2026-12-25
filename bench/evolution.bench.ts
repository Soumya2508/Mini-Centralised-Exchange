/**
 * The architectural evolution, measured in ONE session under ONE workload.
 *
 * Every earlier benchmark measured a single stage, often months and several
 * rebuilds apart, with different workloads and different measurement
 * boundaries. Those numbers are each valid for what they measured and are NOT
 * comparable with one another, so quoting a ratio across them would be
 * arithmetic on unrelated quantities.
 *
 * This runs every configuration back to back, in one process invocation, on
 * one machine, against the same market, the same funded accounts, the same
 * pre-built resting book and the same deterministic command stream. Setup is
 * excluded from every timed window. That makes the ratios between these rows
 * meaningful, and they are the only ratios this project claims.
 *
 * Outcomes are separated rather than totalled, because "throughput" means
 * different things for each: a cached duplicate did no work, a business
 * rejection did some, an admission refusal did almost none, and an unexpected
 * failure invalidates the run.
 */
import { spawn, type ChildProcessByStdio } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hrtime } from "node:process";
import type { Readable } from "node:stream";

import { ExchangeEngine } from "../src/engine/ExchangeEngine.js";
import { DurableExchange } from "../src/wal/DurableExchange.js";
import { PostgresExchange } from "../src/postgres/PostgresExchange.js";
import { Database } from "../src/postgres/db.js";
import { installExactTypeParsers } from "../src/postgres/numeric.js";
import { migrate, initialiseMarket } from "../src/postgres/migrate.js";
import { startApp } from "../src/http/app.js";
import { makeRandom } from "./harness.js";

export const MARKET_INPUT = {
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
};

/** Identical for every configuration. */
export interface Workload {
  readonly users: number;
  readonly restingOrders: number;
  readonly commands: number;
  readonly seed: number;
  /** Share of commands that deliberately cross and trade. */
  readonly crossShare: number;
  /** Share that is a deliberate duplicate of an earlier keyed command. */
  readonly duplicateShare: number;
  /** Share that is deliberately unfundable, to exercise rejection. */
  readonly rejectShare: number;
}

export const DEFAULT_WORKLOAD: Workload = {
  users: 8, restingOrders: 400, commands: 4_000, seed: 20_261_226,
  crossShare: 0.25, duplicateShare: 0.05, rejectShare: 0.05,
};

/** One command in the stream, generated once and replayed identically. */
export interface Command {
  readonly userId: number;
  readonly side: "buy" | "sell";
  readonly price: bigint;
  readonly quantity: bigint;
  readonly key: string;
  /** What this command is MEANT to be, so a surprise is visible. */
  readonly intent: "rest" | "cross" | "duplicate" | "reject";
}

const SCALE = 10n ** 6n;          // quote units per USDT
const LOT = 10n ** 4n;            // base units in one lot

/**
 * Build the command stream.
 *
 * Deterministic from the seed, so every configuration executes the same
 * commands in the same order. Generated ONCE and shared, rather than
 * regenerated per configuration, so there is no chance of drift.
 */
export function buildCommands(w: Workload): readonly Command[] {
  const random = makeRandom(w.seed);
  const commands: Command[] = [];
  const keys: string[] = [];
  for (let i = 0; i < w.commands; i++) {
    const roll = random();
    const userId = 1 + Math.floor(random() * w.users);

    if (roll < w.duplicateShare && keys.length > 0) {
      // Replay an earlier command verbatim, key included.
      const earlier = commands[Math.floor(random() * commands.length)];
      if (earlier !== undefined) {
        commands.push({ ...earlier, intent: "duplicate" });
        continue;
      }
    }
    if (roll < w.duplicateShare + w.rejectShare) {
      // Far beyond any funded balance: a deterministic business rejection.
      commands.push({
        userId, side: "buy", price: 900_000n * SCALE, quantity: 50_000n * LOT,
        key: `k${String(i)}`, intent: "reject",
      });
      keys.push(`k${String(i)}`);
      continue;
    }
    const cross = roll < w.duplicateShare + w.rejectShare + w.crossShare;
    const buy = random() < 0.5;
    // Resting orders sit at 99xx/101xx; a crossing order reaches across.
    const price = cross
      ? (buy ? 10_200n : 9_800n) * SCALE
      : (buy ? 9_900n - BigInt(Math.floor(random() * 50)) : 10_100n + BigInt(Math.floor(random() * 50))) * SCALE;
    commands.push({
      userId, side: buy ? "buy" : "sell", price,
      quantity: LOT * BigInt(1 + Math.floor(random() * 4)),
      key: `k${String(i)}`, intent: cross ? "cross" : "rest",
    });
    keys.push(`k${String(i)}`);
  }
  return commands;
}

/**
 * Outcome counts, kept apart.
 *
 * `newlyAccepted` is the only figure that represents work the exchange did
 * for the first time; it is what a throughput comparison should use.
 */
export interface Outcomes {
  newlyAccepted: number;
  cachedDuplicates: number;
  businessRejections: number;
  admissionRefusals: number;
  unexpectedFailures: number;
  trades: number;
  /** Decisions the writer reports as synchronised, where it reports any. */
  durableDecisions: number | null;
}

export function emptyOutcomes(): Outcomes {
  return {
    newlyAccepted: 0, cachedDuplicates: 0, businessRejections: 0,
    admissionRefusals: 0, unexpectedFailures: 0, trades: 0, durableDecisions: null,
  };
}

export interface Measurement {
  readonly configuration: string;
  readonly durability: string;
  readonly wallSeconds: number;
  readonly newlyAcceptedPerSecond: number;
  readonly outcomes: Outcomes;
  readonly latencyP50Ms: number;
  readonly latencyP99Ms: number;
  readonly meanBatchSize: number | null;
  readonly note: string;
}

function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.floor(q * sorted.length));
  return (sorted[index] ?? 0) / 1e6;
}

function measure(
  configuration: string, durability: string, note: string,
  wallNs: bigint, outcomes: Outcomes, samplesNs: number[],
  meanBatchSize: number | null,
): Measurement {
  const sorted = [...samplesNs].sort((a, b) => a - b);
  const wallSeconds = Number(wallNs) / 1e9;
  return {
    configuration, durability, note, wallSeconds, outcomes, meanBatchSize,
    newlyAcceptedPerSecond: outcomes.newlyAccepted / wallSeconds,
    latencyP50Ms: percentile(sorted, 0.5),
    latencyP99Ms: percentile(sorted, 0.99),
  };
}

/**
 * The achieved mean batch size.
 *
 * Computed, not read: `BatchStats` has no `meanBatchSize` field. Reading one
 * produced `undefined`, which fell back to 1.0 and reported group commit as
 * batching nothing - hiding the exact mechanism the comparison exists to
 * show, while the throughput figure beside it said otherwise.
 */
function meanBatch(stats: Record<string, unknown>): number {
  const synchronised = Number(stats["decisionsSynchronised"] ?? 0);
  const flushes = Number(stats["flushes"] ?? 0);
  return flushes === 0 ? 0 : synchronised / flushes;
}

const raw = (c: { userId: number; side: string; price: bigint; quantity: bigint }) => ({
  kind: "place", userId: c.userId, side: c.side,
  price: c.price.toString(), quantity: c.quantity.toString(),
});

// ── 1. in-memory, no durability ──

export function runMemory(w: Workload, commands: readonly Command[]): Measurement {
  const engine = new ExchangeEngine(MARKET_INPUT);
  // Setup, outside the timed window.
  for (let u = 1; u <= w.users; u++) {
    for (const [asset, amount] of [["BTC", "50000000000000"], ["USDT", "5000000000000000"]] as const) {
      const r = engine.executeAdmin({ kind: "credit", userId: u, asset, amount });
      if (!r.ok) throw new Error(`funding ${u}/${asset}: ${r.code}`);
    }
  }
  for (let i = 0; i < w.restingOrders; i++) {
    const buy = i % 2 === 0;
    const r = engine.execute({
      kind: "place", userId: 1 + (i % w.users), side: buy ? "buy" : "sell",
      price: (((buy ? 9_900n : 10_100n) + BigInt(i % 50) * (buy ? -1n : 1n)) * SCALE).toString(),
      quantity: (5n * LOT).toString(),
    });
    if (!r.ok) throw new Error(`pre-populate ${i}: ${r.code}`);
  }

  const outcomes = emptyOutcomes();
  const samples: number[] = [];
  const started = hrtime.bigint();
  for (const c of commands) {
    const at = hrtime.bigint();
    const r = engine.execute(raw(c));
    samples.push(Number(hrtime.bigint() - at));
    if (r.ok) {
      // No idempotency registry at this layer, so every command executes.
      outcomes.newlyAccepted += 1;
      outcomes.trades += r.transaction.trades.length;
    } else if (c.intent === "reject" || typeof r.code === "string") {
      outcomes.businessRejections += 1;
    } else {
      outcomes.unexpectedFailures += 1;
    }
  }
  const wall = hrtime.bigint() - started;
  return measure(
    "in-memory, no durability", "none",
    "The engine alone. Nothing is written anywhere; a crash loses everything. "
    + "This is the ceiling the durable configurations are measured against, not a "
    + "deployable mode. It also has no idempotency registry, so the duplicate "
    + "commands execute here rather than being served from cache.",
    wall, outcomes, samples, null);
}

// ── 2 and 3. durable WAL ──

export async function runDurable(
  w: Workload, commands: readonly Command[],
  durability: "per-decision" | "group-commit",
): Promise<Measurement> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `evo-${durability}-`));
  const exchange = DurableExchange.open(directory, MARKET_INPUT, {
    durability, maxBatchSize: 64, queueCapacity: 65_536, idempotencyCapacity: 200_000,
  });
  try {
    for (let u = 1; u <= w.users; u++) {
      for (const [asset, amount] of [["BTC", "50000000000000"], ["USDT", "5000000000000000"]] as const) {
        const r = await exchange.submitAdmin({
          command: { kind: "credit", userId: u, asset, amount },
          idempotencyKey: `fund:${String(u)}:${asset}`,
        });
        if (r.status !== "accepted") throw new Error(`funding ${u}/${asset}: ${r.status}`);
      }
    }
    for (let i = 0; i < w.restingOrders; i++) {
      const buy = i % 2 === 0;
      const r = await exchange.submit({
        command: {
          kind: "place", userId: 1 + (i % w.users), side: buy ? "buy" : "sell",
          price: (((buy ? 9_900n : 10_100n) + BigInt(i % 50) * (buy ? -1n : 1n)) * SCALE).toString(),
          quantity: (5n * LOT).toString(),
        },
        idempotencyKey: `pre:${String(i)}`,
      });
      if (r.status !== "accepted") throw new Error(`pre-populate ${i}: ${r.status}`);
    }

    const outcomes = emptyOutcomes();
    const samples: number[] = [];
    const started = hrtime.bigint();
    // Submitted with real concurrency, because group commit has nothing to
    // amortise a flush across otherwise - and a serial caller would measure
    // it as strictly worse than per-decision, which is a measurement
    // artefact rather than a property of the design.
    const inFlight = durability === "group-commit" ? 32 : 1;
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        const c = commands[index];
        if (c === undefined) return;
        const at = hrtime.bigint();
        const r = await exchange.submit({ command: raw(c), idempotencyKey: c.key });
        samples.push(Number(hrtime.bigint() - at));
        if (r.status === "accepted") {
          if (r.duplicate) outcomes.cachedDuplicates += 1;
          else {
            outcomes.newlyAccepted += 1;
            outcomes.trades += r.transaction.trades.length;
          }
        } else if (r.status === "rejected") outcomes.businessRejections += 1;
        else if (r.status === "queue-full" || r.status === "registry-full") {
          outcomes.admissionRefusals += 1;
        } else outcomes.unexpectedFailures += 1;
      }
    };
    await Promise.all(Array.from({ length: inFlight }, worker));
    const wall = hrtime.bigint() - started;

    const batches = exchange.batchStats() as unknown as Record<string, unknown>;
    outcomes.durableDecisions = Number(batches["decisionsSynchronised"] ?? 0);
    const achieved = meanBatch(batches);

    return measure(
      durability === "per-decision"
        ? "WAL, one fsync per decision"
        : "WAL, group commit",
      durability,
      durability === "per-decision"
        ? "Every decision is appended and fsynced before it is acknowledged. "
          + "Submitted serially, which is this mode's natural shape: there is "
          + "nothing to amortise."
        : `Decisions are batched behind one fsync. Submitted with ${String(inFlight)} `
          + "concurrent callers, because a batch needs concurrent arrivals to form; "
          + "measured serially it would look strictly worse than per-decision, which "
          + "would be an artefact of the driver rather than a property of the design.",
      wall, outcomes, samples, achieved);
  } finally {
    await exchange.shutdown();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── 4. PostgreSQL, fully transactional ──

export async function runPostgres(
  w: Workload, commands: readonly Command[], database: string,
): Promise<Measurement> {
  installExactTypeParsers();
  const db = new Database({
    host: process.env["PGHOST"] ?? "/tmp/pgrun",
    port: Number(process.env["PGPORT"] ?? 5433),
    database, user: process.env["PGUSER"] ?? "postgres", max: 8,
  });
  try {
    // Stage B's own schema and market, installed before the exchange opens.
    // Setup, so outside every timed window.
    await migrate(db);
    await initialiseMarket(db, MARKET_INPUT);
    const exchange = await PostgresExchange.open(db);
    for (let u = 1; u <= w.users; u++) {
      for (const [asset, amount] of [["BTC", "50000000000000"], ["USDT", "5000000000000000"]] as const) {
        const r = await exchange.executeAdmin({ kind: "credit", userId: u, asset, amount });
        if (!r.ok) throw new Error(`funding ${u}/${asset}: ${r.code}`);
      }
    }
    for (let i = 0; i < w.restingOrders; i++) {
      const buy = i % 2 === 0;
      const r = await exchange.execute({
        kind: "place", userId: 1 + (i % w.users), side: buy ? "buy" : "sell",
        price: (((buy ? 9_900n : 10_100n) + BigInt(i % 50) * (buy ? -1n : 1n)) * SCALE).toString(),
        quantity: (5n * LOT).toString(),
      });
      if (!r.ok) throw new Error(`pre-populate ${i}: ${r.code}`);
    }

    const outcomes = emptyOutcomes();
    const samples: number[] = [];
    const started = hrtime.bigint();
    for (const c of commands) {
      const at = hrtime.bigint();
      const r = await exchange.execute(raw(c));
      samples.push(Number(hrtime.bigint() - at));
      if (r.ok) {
        outcomes.newlyAccepted += 1;
        outcomes.trades += r.transaction.trades.length;
      } else if (typeof r.code === "string") outcomes.businessRejections += 1;
      else outcomes.unexpectedFailures += 1;
    }
    const wall = hrtime.bigint() - started;
    return measure(
      "PostgreSQL, fully transactional", "ACID, synchronous_commit=on",
      "Every command is one serialisable transaction: the system of record is the "
      + "database. This is the architecture the project started from and the baseline "
      + "the rest is measured against. It has no idempotency registry either, so the "
      + "duplicate commands execute.",
      wall, outcomes, samples, null);
  } finally {
    await db.close();
  }
}

// ── 5. group commit with an independent projector ──

export async function runWithProjector(
  w: Workload, commands: readonly Command[], database: string,
): Promise<{ measurement: Measurement; catchUpMs: number; projectorFailures: number }> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "evo-proj-"));
  let projector: ChildProcessByStdio<null, Readable, Readable> | null = null;
  const exchange = DurableExchange.open(directory, MARKET_INPUT, {
    durability: "group-commit", maxBatchSize: 64, queueCapacity: 65_536,
    idempotencyCapacity: 200_000,
  });
  try {
    for (let u = 1; u <= w.users; u++) {
      for (const [asset, amount] of [["BTC", "50000000000000"], ["USDT", "5000000000000000"]] as const) {
        await exchange.submitAdmin({
          command: { kind: "credit", userId: u, asset, amount },
          idempotencyKey: `fund:${String(u)}:${asset}`,
        });
      }
    }
    for (let i = 0; i < w.restingOrders; i++) {
      const buy = i % 2 === 0;
      await exchange.submit({
        command: {
          kind: "place", userId: 1 + (i % w.users), side: buy ? "buy" : "sell",
          price: (((buy ? 9_900n : 10_100n) + BigInt(i % 50) * (buy ? -1n : 1n)) * SCALE).toString(),
          quantity: (5n * LOT).toString(),
        },
        idempotencyKey: `pre:${String(i)}`,
      });
    }
    exchange.announceBoundaryTo(25);

    // Start the projector and wait for it to be genuinely ready - lease held
    // and cursor verified - before the timed window opens.
    projector = spawn(process.execPath, [
      path.resolve("build/src/readmodel/main.js"), "--wal", directory,
    ], {
      env: {
        ...process.env,
        PGHOST: process.env["PGHOST"] ?? "/tmp/pgrun",
        PGPORT: process.env["PGPORT"] ?? "5433",
        PGDATABASE: database,
        PGUSER: process.env["PGUSER"] ?? "postgres",
      },
      stdio: ["ignore", "pipe", "pipe"],
    }) as ChildProcessByStdio<null, Readable, Readable>;

    let failures = 0;
    let lastSeq = 0;
    projector.stderr.setEncoding("utf8");
    projector.stderr.on("data", (chunk: string) => {
      failures += (chunk.match(/"error"/g) ?? []).length;
    });
    let buffer = "";
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { reject(new Error("the projector never reported ready")); }, 60_000);
      projector?.stdout.setEncoding("utf8");
      projector?.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim().startsWith("{")) continue;
          let parsed: Record<string, unknown>;
          try { parsed = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
          if (parsed["ready"] === true) {
            if (parsed["maintenanceLeaseHeld"] !== true || parsed["cursorInitialised"] !== true) {
              clearTimeout(timer);
              reject(new Error("the projector reported ready without lease or cursor"));
              return;
            }
            clearTimeout(timer);
            resolve();
          }
          const batch = parsed["batch"] as Record<string, unknown> | undefined;
          if (batch !== undefined) lastSeq = Number(batch["toDecisionSeq"] ?? lastSeq);
        }
      });
      projector?.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`the projector exited with code ${String(code)}`));
      });
    });
    await ready;

    const outcomes = emptyOutcomes();
    const samples: number[] = [];
    const started = hrtime.bigint();
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        const c = commands[index];
        if (c === undefined) return;
        const at = hrtime.bigint();
        const r = await exchange.submit({ command: raw(c), idempotencyKey: c.key });
        samples.push(Number(hrtime.bigint() - at));
        if (r.status === "accepted") {
          if (r.duplicate) outcomes.cachedDuplicates += 1;
          else {
            outcomes.newlyAccepted += 1;
            outcomes.trades += r.transaction.trades.length;
          }
        } else if (r.status === "rejected") outcomes.businessRejections += 1;
        else if (r.status === "queue-full" || r.status === "registry-full") {
          outcomes.admissionRefusals += 1;
        } else outcomes.unexpectedFailures += 1;
      }
    };
    await Promise.all(Array.from({ length: 32 }, worker));
    const wall = hrtime.bigint() - started;

    // Catch-up, measured SEPARATELY from the write window.
    const target = exchange.publishedBoundary().decisionSeq;
    const catchStart = Date.now();
    while (lastSeq < target && Date.now() - catchStart < 120_000) {
      await new Promise<void>((r) => { setTimeout(r, 25); });
    }
    const catchUpMs = Date.now() - catchStart;

    const batches = exchange.batchStats() as unknown as Record<string, unknown>;
    outcomes.durableDecisions = Number(batches["decisionsSynchronised"] ?? 0);

    return {
      measurement: measure(
        "WAL, group commit + independent projector", "group-commit",
        "The deployable configuration: the writer plus a separate process projecting "
        + "into PostgreSQL. Catch-up is measured after the write window, not inside it.",
        wall, outcomes, samples, meanBatch(batches)),
      catchUpMs,
      projectorFailures: failures,
    };
  } finally {
    if (projector !== null) {
      projector.kill("SIGTERM");
      await new Promise<void>((r) => { setTimeout(r, 1_500); });
      if (projector.exitCode === null) projector.kill("SIGKILL");
    }
    await exchange.shutdown();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── 6. end to end over HTTP ──

export async function runHttp(
  w: Workload, commands: readonly Command[],
): Promise<Measurement> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "evo-http-"));
  const app = await startApp({
    walDirectory: directory, port: 0, database: undefined,
    provisionDemoBalances: false, enableAdmin: true,
  });
  try {
    const base = `http://127.0.0.1:${String(app.port)}`;
    for (let u = 1; u <= w.users; u++) {
      for (const [asset, amount] of [["BTC", "500000.00000000"], ["USDT", "5000000000.000000"]] as const) {
        const response = await fetch(`${base}/api/admin/credit`, {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ userId: u, asset, amount }),
        });
        if (!response.ok) throw new Error(`funding ${u}/${asset}: HTTP ${String(response.status)}`);
      }
    }
    const decimal = (units: bigint, places: number): string => {
      const digits = units.toString().padStart(places + 1, "0");
      return `${digits.slice(0, digits.length - places)}.${digits.slice(digits.length - places)}`;
    };
    for (let i = 0; i < w.restingOrders; i++) {
      const buy = i % 2 === 0;
      const price = ((buy ? 9_900n : 10_100n) + BigInt(i % 50) * (buy ? -1n : 1n)) * SCALE;
      const response = await fetch(`${base}/api/orders`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-demo-user": "alice" },
        body: JSON.stringify({
          side: buy ? "buy" : "sell", price: decimal(price, 6),
          quantity: decimal(5n * LOT, 8), idempotencyKey: `pre:${String(i)}`,
        }),
      });
      if (!response.ok) throw new Error(`pre-populate ${i}: HTTP ${String(response.status)}`);
    }

    const outcomes = emptyOutcomes();
    const samples: number[] = [];
    const started = hrtime.bigint();
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next++;
        const c = commands[index];
        if (c === undefined) return;
        const at = hrtime.bigint();
        const response = await fetch(`${base}/api/orders`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-demo-user": "alice" },
          body: JSON.stringify({
            side: c.side, price: decimal(c.price, 6),
            quantity: decimal(c.quantity, 8), idempotencyKey: c.key,
          }),
        });
        const body = await response.json() as Record<string, unknown>;
        samples.push(Number(hrtime.bigint() - at));
        if (response.status === 201) {
          outcomes.newlyAccepted += 1;
          const result = body["result"] as Record<string, unknown>;
          outcomes.trades += (result["trades"] as unknown[]).length;
        } else if (response.status === 200) outcomes.cachedDuplicates += 1;
        else if (response.status === 422) outcomes.businessRejections += 1;
        else if (response.status === 503) outcomes.admissionRefusals += 1;
        else outcomes.unexpectedFailures += 1;
      }
    };
    // One identity, because the demo header is the only identity there is;
    // the per-command user is dropped here and the workload is otherwise
    // identical. Noted rather than hidden.
    await Promise.all(Array.from({ length: 32 }, worker));
    const wall = hrtime.bigint() - started;

    const batches = app.exchange.batchStats() as unknown as Record<string, unknown>;
    outcomes.durableDecisions = Number(batches["decisionsSynchronised"] ?? 0);

    return measure(
      "end to end over HTTP", "group-commit",
      "The same commands as JSON over real HTTP, 32 concurrent clients. All of them "
      + "are submitted as ONE demo identity, because the demo header is the only "
      + "identity this server has - so this row's workload differs from the others "
      + "in that one respect, and its ratio to them includes that difference.",
      wall, outcomes, samples, meanBatch(batches));
  } finally {
    await app.shutdown();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
