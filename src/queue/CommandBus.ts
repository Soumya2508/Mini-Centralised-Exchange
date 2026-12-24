/**
 * The single-writer command bus.
 *
 * ── What this is for ───────────────────────────────────────────
 *
 * Stage A's engine already executes correctly, sequentially and synchronously.
 * This layer adds nothing to matching and changes nothing about it. What it
 * adds is explicit command ORDERING, admission control, bounded queueing and
 * idempotent submission - the things a durable, networked exchange needs
 * around a correct matching core.
 *
 * Asynchronous submission is not parallel matching. Callers submit whenever
 * they like and receive a promise; exactly one command is executed at a time,
 * by one consumer, against one engine.
 *
 * ── Single-writer ownership ────────────────────────────────────
 *
 * The bus owns the engine privately. No method hands it out, so a caller
 * cannot reach past the queue to mutate state directly. Read-only inspection
 * is exposed by delegation, and those engine methods do not mutate.
 *
 * One Node process, one consumer. No worker threads, no distributed locks, no
 * external broker.
 *
 * ── Scheduling ─────────────────────────────────────────────────
 *
 * The consumer runs a synchronous engine call per command. It never has two in
 * flight, because it awaits nothing between reading a command and finishing
 * it - there is no suspension point inside the mutation path and none is
 * introduced.
 *
 * Between commands it yields every `yieldEvery` executions via setImmediate,
 * so a large backlog cannot starve timers and I/O for the whole drain. That is
 * a macrotask yield, not a microtask: a resolved promise would run before I/O
 * callbacks and would not actually relieve the loop.
 *
 * ── Durability ─────────────────────────────────────────────────
 *
 * None. The queue, the promises and the idempotency registry are process
 * memory. A restart loses them AND the entire exchange state with them, so
 * restart-safe idempotency is not offered and must not be inferred. Stage D's
 * write-ahead log is where that would come from.
 */

import { ExchangeEngine, type ExecutionOutcome, type DiagnosticSnapshot } from "../engine/ExchangeEngine.js";
import { hrtime } from "node:process";

import { validateTradingCommand, validateAdminCommand } from "../domain/validate.js";
import type { ResolvedTransaction, Counters } from "../engine/Planner.js";
import type { BalanceView, UserId } from "../state/Accounts.js";
import type { OrderRecord } from "../state/OrderStore.js";
import type { LevelView } from "../state/OrderBook.js";
import type { Market, Side } from "../domain/units.js";
import { RingQueue } from "./RingQueue.js";
import {
  canonicalIdentity, rebuildRaw, scopeKey, IdempotencyKeyError,
  type AuthorityDomain,
} from "./identity.js";

// ---------------------------------------------------------------------------
// Outcomes - seven distinguishable results
// ---------------------------------------------------------------------------

export interface SubmissionAccepted {
  readonly status: "accepted";
  readonly transaction: ResolvedTransaction;
  /** True when this is a replay of a previously completed submission. */
  readonly duplicate: boolean;
}

/** Refused BEFORE admission: the command never entered the queue. */
export interface SubmissionInvalid {
  readonly status: "invalid";
  readonly code: string;
  readonly message: string;
}

/** Refused BEFORE admission: no room. Nothing was executed or allocated. */
export interface SubmissionQueueFull {
  readonly status: "queue-full";
  readonly code: "QUEUE_FULL";
  readonly message: string;
}

/** Refused BEFORE admission: the registry cannot take a new key. */
export interface SubmissionRegistryFull {
  readonly status: "registry-full";
  readonly code: "IDEMPOTENCY_REGISTRY_FULL";
  readonly message: string;
}

/** The key exists but names a different command. */
export interface SubmissionConflict {
  readonly status: "idempotency-conflict";
  readonly code: "IDEMPOTENCY_CONFLICT";
  readonly message: string;
}

/** Admitted, executed, and legitimately refused by the exchange. */
export interface SubmissionRejected {
  readonly status: "rejected";
  readonly code: string;
  readonly message: string;
  readonly duplicate: boolean;
}

/** Admitted, and something went wrong that is not the caller's fault. */
export interface SubmissionInternal {
  readonly status: "internal";
  readonly code: string;
  readonly message: string;
  readonly duplicate: boolean;
}

/** The engine is poisoned, or became so. */
export interface SubmissionPoisoned {
  readonly status: "poisoned";
  readonly code: "ENGINE_POISONED";
  readonly message: string;
  readonly duplicate: boolean;
}

/** Submitted after shutdown began. */
export interface SubmissionShuttingDown {
  readonly status: "shutting-down";
  readonly code: "BUS_SHUTTING_DOWN";
  readonly message: string;
}

export type SubmissionOutcome =
  | SubmissionAccepted | SubmissionInvalid | SubmissionQueueFull | SubmissionRegistryFull
  | SubmissionConflict | SubmissionRejected | SubmissionInternal | SubmissionPoisoned
  | SubmissionShuttingDown;

/** Outcomes that are cached against an idempotency key. */
type CachedOutcome = SubmissionAccepted | SubmissionRejected | SubmissionInternal | SubmissionPoisoned;

export interface SubmitRequest {
  readonly command: unknown;
  /** Optional. Without one, every submission is a new operation. */
  readonly idempotencyKey?: string;
}

/**
 * One execution, timed. Supplied to an observer if the bus was given one.
 *
 * `admittedAt` is taken when the command enters the queue and `startedAt`
 * immediately before the engine call, so their difference is the real queue
 * wait - the time the command spent behind others, including the macrotask
 * yields of the consumer. `finishedAt` is taken after the engine returns, so
 * the service time excludes everything the bus does around it.
 */
export interface ExecutionSample {
  readonly admittedAt: bigint;
  readonly startedAt: bigint;
  readonly finishedAt: bigint;
  readonly status: SubmissionOutcome["status"];
  readonly trades: number;
}

export interface BusOptions {
  /**
   * Opt-in timing. Three `hrtime.bigint()` reads per command are not free, so
   * they are taken ONLY when an observer is present - without one the hot path
   * pays a single branch. The benchmark measures the instrumentation's own
   * cost by running the same workload with and without it rather than assuming
   * it is negligible.
   */
  readonly observer?: (sample: ExecutionSample) => void;
  /** Maximum commands awaiting execution. Default 1024. */
  readonly queueCapacity?: number;
  /** Maximum distinct idempotency keys retained. Default 10000. */
  readonly idempotencyCapacity?: number;
  /** Commands executed between event-loop yields. Default 32. */
  readonly yieldEvery?: number;
}

export interface BusStats {
  readonly queueDepth: number;
  readonly queueCapacity: number;
  readonly highWaterQueueDepth: number;
  readonly registrySize: number;
  readonly registryCapacity: number;
  readonly submitted: number;
  readonly admitted: number;
  readonly executed: number;
  readonly duplicatesServed: number;
  readonly refusedBeforeAdmission: number;
  readonly shuttingDown: boolean;
  readonly poisoned: boolean;
}

// ---------------------------------------------------------------------------

interface QueueEntry {
  readonly raw: Record<string, unknown>;
  readonly domain: AuthorityDomain;
  /** The scoped key, when the submission carried one. */
  readonly scoped: string | null;
  readonly settle: (outcome: SubmissionOutcome) => void;
  /** Zero when the bus has no observer, in which case no clock was read. */
  readonly admittedAt: bigint;
}

/**
 * A registry entry. In-flight entries carry the waiters that attached to them;
 * completed entries carry the immutable outcome.
 *
 * These are RUNTIME structures and are deliberately separate from
 * ResolvedTransaction, which is the persistent record. Stage D will write the
 * transaction and its identity to the log; it will not write promises.
 */
interface RegistryEntry {
  readonly identity: string;
  outcome: CachedOutcome | null;
  waiters: Array<(outcome: SubmissionOutcome) => void> | null;
}

export class CommandBus {
  readonly #engine: ExchangeEngine;
  readonly #queue: RingQueue<QueueEntry>;
  readonly #registry = new Map<string, RegistryEntry>();
  readonly #registryCapacity: number;
  readonly #yieldEvery: number;
  readonly #observer: ((sample: ExecutionSample) => void) | null;

  #draining = false;
  #shuttingDown = false;
  #shutdownComplete: Promise<void> | null = null;
  #counters = { submitted: 0, admitted: 0, executed: 0, duplicates: 0, refused: 0, highWater: 0 };
  /** Execution order, for differential comparison. */
  readonly #executionLog: Array<{ identity: string; status: SubmissionOutcome["status"] }> = [];

  readonly #market: Market;

  public constructor(engine: ExchangeEngine, options: BusOptions = {}) {
    this.#engine = engine;
    // Read once, while the engine is certainly usable. The market is immutable
    // for the engine's lifetime, and a poisoned engine refuses ordinary reads -
    // including `market` - so validating a submission against `engine.market`
    // would THROW once poisoned instead of returning a poisoned outcome.
    this.#market = engine.market;
    this.#queue = new RingQueue<QueueEntry>(options.queueCapacity ?? 1024);
    const cap = options.idempotencyCapacity ?? 10_000;
    if (!Number.isSafeInteger(cap) || cap < 1) throw new RangeError("idempotencyCapacity must be a positive safe integer");
    this.#registryCapacity = cap;
    const y = options.yieldEvery ?? 32;
    if (!Number.isSafeInteger(y) || y < 1) throw new RangeError("yieldEvery must be a positive safe integer");
    this.#yieldEvery = y;
    this.#observer = options.observer ?? null;
  }

  // ── Submission ──

  public async submit(request: SubmitRequest): Promise<SubmissionOutcome> {
    return this.#submit(request, "trading");
  }

  public async submitAdmin(request: SubmitRequest): Promise<SubmissionOutcome> {
    return this.#submit(request, "admin");
  }

  async #submit(request: SubmitRequest, domain: AuthorityDomain): Promise<SubmissionOutcome> {
    this.#counters.submitted++;

    if (typeof request !== "object" || request === null) {
      return this.#refuse({ status: "invalid", code: "MALFORMED_REQUEST", message: "a submission must be an object" });
    }

    // A poisoned engine accepts nothing, so there is no reason to validate.
    // Checked before the registry too: a poisoned engine's state is unknown,
    // and serving a cached outcome would imply knowledge of it.
    if (this.#engine.poisoned) {
      return this.#refuse({
        status: "poisoned", code: "ENGINE_POISONED",
        message: "the engine is poisoned; no further commands are accepted", duplicate: false,
      });
    }

    // ── Validate at ADMISSION, not at execution ──
    //
    // The validated command is the snapshot: everything queued is rebuilt from
    // it, so mutating the caller's object afterwards changes nothing.
    const validated = domain === "trading"
      ? validateTradingCommand(this.#market, request.command)
      : validateAdminCommand(this.#market, request.command);
    if (!validated.ok) {
      return this.#refuse({ status: "invalid", code: validated.code, message: validated.message });
    }
    const command = validated.value;
    const raw = rebuildRaw(command);
    const identity = canonicalIdentity(command);

    // ── Idempotency ──
    let scoped: string | null = null;
    if (request.idempotencyKey !== undefined) {
      try {
        scoped = scopeKey(domain, command.userId, request.idempotencyKey);
      } catch (error) {
        return this.#refuse({
          status: "invalid", code: "INVALID_IDEMPOTENCY_KEY",
          message: error instanceof IdempotencyKeyError ? error.message : String(error),
        });
      }

      const existing = this.#registry.get(scoped);
      if (existing !== undefined) {
        // A duplicate lookup is served even when the queue is full and even
        // during shutdown: it admits no new operation, so there is nothing to
        // refuse. That is the point of having the registry.
        if (existing.identity !== identity) {
          this.#counters.refused++;
          return Object.freeze({
            status: "idempotency-conflict" as const, code: "IDEMPOTENCY_CONFLICT" as const,
            message: `the key has already been used for a different command`,
          });
        }
        if (existing.outcome !== null) {
          this.#counters.duplicates++;
          return existing.outcome;                       // already immutable
        }
        // In flight, or queued: attach to the same completion.
        this.#counters.duplicates++;
        return new Promise<SubmissionOutcome>((resolve) => {
          (existing.waiters as Array<(o: SubmissionOutcome) => void>).push(resolve);
        });
      }
    }

    if (this.#shuttingDown) {
      return this.#refuse({
        status: "shutting-down", code: "BUS_SHUTTING_DOWN",
        message: "the bus is shutting down and is not accepting new commands",
      });
    }

    // A NEW key needs registry room. Existing keys stay resolvable regardless;
    // only admission of a new one is refused when capacity is exhausted. Keys
    // are never evicted, because evicting while claiming deduplication would
    // be a lie the caller cannot detect.
    if (scoped !== null && this.#registry.size >= this.#registryCapacity) {
      return this.#refuse({
        status: "registry-full", code: "IDEMPOTENCY_REGISTRY_FULL",
        message: `the idempotency registry holds its maximum of ${this.#registryCapacity} keys; existing keys remain resolvable`,
      });
    }

    return new Promise<SubmissionOutcome>((resolve) => {
      let entry: RegistryEntry | null = null;
      if (scoped !== null) {
        entry = { identity, outcome: null, waiters: [] };
        this.#registry.set(scoped, entry);
      }

      const settle = (outcome: SubmissionOutcome): void => {
        if (entry !== null) {
          // Only post-admission outcomes are cached. A pre-admission refusal
          // allocated nothing and is not a decision worth replaying.
          if (outcome.status === "accepted" || outcome.status === "rejected"
            || outcome.status === "internal" || outcome.status === "poisoned") {
            entry.outcome = outcome;
          } else if (scoped !== null) {
            this.#registry.delete(scoped);
          }
          const waiting = entry.waiters ?? [];
          entry.waiters = null;
          for (const w of waiting) w(outcome);
        }
        resolve(outcome);
      };

      const admitted = this.#queue.push({
        raw, domain, scoped, settle,
        admittedAt: this.#observer ? hrtime.bigint() : 0n,
      });
      if (!admitted) {
        // Queue full. The registry entry is removed by settle, so the key is
        // reusable - nothing was executed and no identifier was allocated.
        settle(Object.freeze({
          status: "queue-full" as const, code: "QUEUE_FULL" as const,
          message: `the command queue holds its maximum of ${this.#queue.capacity} pending commands`,
        }));
        this.#counters.refused++;
        return;
      }
      this.#counters.admitted++;
      this.#counters.highWater = Math.max(this.#counters.highWater, this.#queue.size);
      this.#scheduleDrain();
    });
  }

  #refuse<T extends SubmissionOutcome>(outcome: T): T {
    this.#counters.refused++;
    return Object.freeze(outcome);
  }

  // ── The single consumer ──

  /**
   * Hand the consumer its own turn of the event loop.
   *
   * An earlier version called the drain inline from admission, which ran it
   * synchronously to empty inside the submitting call. A burst submitted in
   * one tick was therefore executed entirely synchronously: the queue never
   * held more than one entry, the yield counter reset on every re-entry, and
   * 2,000 commands blocked the loop for 97 ms without yielding once - exactly
   * the starvation the yield policy exists to prevent.
   *
   * Scheduling it instead means submissions made in one tick accumulate, and
   * the consumer then drains them with yields. The cost is that a single
   * command now waits one macrotask before executing; that is the price of an
   * asynchronous submission layer and is measured rather than hidden.
   */
  #scheduleDrain(): void {
    if (this.#draining) return;
    this.#draining = true;
    setImmediate(() => { void this.#drain(); });
  }

  async #drain(): Promise<void> {
    try {
      let sinceYield = 0;
      for (;;) {
        const entry = this.#queue.shift();
        if (entry === undefined) break;

        // ── One synchronous engine call. Nothing is awaited inside it. ──
        const startedAt = this.#observer ? hrtime.bigint() : 0n;
        const outcome = this.#executeOne(entry);
        if (this.#observer !== null) {
          this.#observer({
            admittedAt: entry.admittedAt, startedAt, finishedAt: hrtime.bigint(),
            status: outcome.status,
            trades: outcome.status === "accepted" ? outcome.transaction.trades.length : 0,
          });
        }
        this.#counters.executed++;
        this.#executionLog.push({ identity: String(entry.raw["kind"]), status: outcome.status });
        entry.settle(outcome);

        if (++sinceYield >= this.#yieldEvery) {
          sinceYield = 0;
          // A macrotask yield. A resolved promise would run before I/O
          // callbacks and would not actually relieve the event loop.
          await new Promise<void>((r) => setImmediate(r));
        }
      }
    } finally {
      this.#draining = false;
      // A command admitted while the loop was exiting would otherwise wait for
      // the next submission to start a drain.
      if (!this.#queue.isEmpty) this.#scheduleDrain();
    }
  }

  #executeOne(entry: QueueEntry): SubmissionOutcome {
    let result: ExecutionOutcome;
    try {
      result = entry.domain === "admin"
        ? this.#engine.executeAdmin(entry.raw)
        : this.#engine.execute(entry.raw);
    } catch (error) {
      // The Engine does not normally throw; if it does, the state may have
      // been mutated and this is not retried under the same key.
      return Object.freeze({
        status: "internal" as const, code: "ENGINE_THREW",
        message: error instanceof Error ? error.message : String(error),
        duplicate: false,
      });
    }
    if (result.ok) {
      return Object.freeze({ status: "accepted" as const, transaction: result.transaction, duplicate: false });
    }
    switch (result.kind) {
      case "rejected":
        return Object.freeze({ status: "rejected" as const, code: result.code, message: result.message, duplicate: false });
      case "internal":
        return Object.freeze({ status: "internal" as const, code: result.code, message: result.message, duplicate: false });
      case "poisoned":
        return Object.freeze({ status: "poisoned" as const, code: "ENGINE_POISONED" as const, message: result.message, duplicate: false });
    }
  }

  // ── Shutdown ──

  /**
   * Stop admitting, finish what is queued, then resolve.
   *
   * Pending commands are NOT discarded: a caller holding a promise for an
   * admitted command gets its real outcome. Anything submitted after this
   * point is refused with `shutting-down`, except a duplicate lookup, which
   * admits nothing.
   */
  public async shutdown(): Promise<void> {
    if (this.#shutdownComplete !== null) return this.#shutdownComplete;
    this.#shuttingDown = true;
    this.#shutdownComplete = (async () => {
      while (!this.#queue.isEmpty || this.#draining) {
        await new Promise<void>((r) => setImmediate(r));
      }
    })();
    return this.#shutdownComplete;
  }

  public get shuttingDown(): boolean { return this.#shuttingDown; }

  // ── Read-only inspection, by delegation ──
  //
  // None of these mutates. The engine itself is never returned.

  /** Available even when poisoned: the market never changes. */
  public get market(): Market { return this.#market; }
  public get poisoned(): boolean { return this.#engine.poisoned; }
  public counters(): Counters { return this.#engine.counters; }
  public balanceOf(userId: UserId, asset: string): BalanceView { return this.#engine.balanceOf(userId, asset); }
  public supplyOf(asset: string): bigint { return this.#engine.supplyOf(asset); }
  public orderOf(orderId: number): OrderRecord | undefined { return this.#engine.orderOf(orderId); }
  public allOrders(): readonly OrderRecord[] { return this.#engine.allOrders(); }
  public knownAccounts(): readonly UserId[] { return this.#engine.knownAccounts(); }
  public bestBid(): bigint | null { return this.#engine.bestBid(); }
  public bestAsk(): bigint | null { return this.#engine.bestAsk(); }
  public bookSnapshot(side: Side): readonly LevelView[] { return this.#engine.bookSnapshot(side); }
  public checkInvariants(): readonly string[] { return this.#engine.checkInvariants(); }
  public diagnosticSnapshot(): DiagnosticSnapshot { return this.#engine.diagnosticSnapshot(); }

  public get stats(): BusStats {
    return Object.freeze({
      queueDepth: this.#queue.size,
      queueCapacity: this.#queue.capacity,
      highWaterQueueDepth: this.#counters.highWater,
      registrySize: this.#registry.size,
      registryCapacity: this.#registryCapacity,
      submitted: this.#counters.submitted,
      admitted: this.#counters.admitted,
      executed: this.#counters.executed,
      duplicatesServed: this.#counters.duplicates,
      refusedBeforeAdmission: this.#counters.refused,
      shuttingDown: this.#shuttingDown,
      poisoned: this.#engine.poisoned,
    });
  }

  /** Execution order, for differential comparison. Read-only. */
  public executionOrder(): ReadonlyArray<{ identity: string; status: SubmissionOutcome["status"] }> {
    return Object.freeze([...this.#executionLog]);
  }
}
