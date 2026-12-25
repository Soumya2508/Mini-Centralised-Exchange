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
import { snapshotPlainObject, type Market, type Side } from "../domain/units.js";
import { boundMessage, type Journal, type DecisionIdentity } from "../wal/journal.js";
import { reachCrash } from "../wal/crashpoints.js";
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
  /** Always false: a pre-admission refusal is not a retry of anything. */
  readonly duplicate: boolean;
}

/** Refused BEFORE admission: no room. Nothing was executed or allocated. */
export interface SubmissionQueueFull {
  readonly status: "queue-full";
  readonly code: "QUEUE_FULL";
  readonly message: string;
  /** Always false: a pre-admission refusal is not a retry of anything. */
  readonly duplicate: boolean;
}

/** Refused BEFORE admission: the registry cannot take a new key. */
export interface SubmissionRegistryFull {
  readonly status: "registry-full";
  readonly code: "IDEMPOTENCY_REGISTRY_FULL";
  readonly message: string;
  /** Always false: a pre-admission refusal is not a retry of anything. */
  readonly duplicate: boolean;
}

/** The key exists but names a different command. */
export interface SubmissionConflict {
  readonly status: "idempotency-conflict";
  readonly code: "IDEMPOTENCY_CONFLICT";
  readonly message: string;
  /** Always false: a pre-admission refusal is not a retry of anything. */
  readonly duplicate: boolean;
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

/**
 * The engine is poisoned, or became so.
 *
 * `ENGINE_POISONED` is the engine's own declared poisoning. `ENGINE_THREW` is
 * the bus fail-stopping because the engine threw instead of returning an
 * outcome: the throw may have come from anywhere in the mutation path, so
 * whether state changed is unknown and NO rollback is claimed.
 *
 * `DURABILITY_UNKNOWN` is narrower and more specific, and is the one a caller
 * most needs to distinguish: the decision WAS appended and applied, but the
 * synchronisation covering it failed, so whether its record survived cannot be
 * determined. It is not the same as "did not happen" - a retry under the same
 * key may find the decision already recorded, or may not.
 */
/**
 * One admitted command, in admission order.
 *
 * `admissionSeq` is monotonic and assigned at the queue boundary, so it covers
 * EVERY admitted command - accepted, rejected or duplicate - unlike an order
 * identifier, which exists only for commands that executed successfully.
 */
export interface AdmissionRecord {
  readonly admissionSeq: number;
  readonly userId: number;
  readonly kind: string;
  readonly key: string | null;
}

export interface SubmissionPoisoned {
  readonly status: "poisoned";
  readonly code: "ENGINE_POISONED" | "ENGINE_THREW" | "DURABILITY_UNKNOWN";
  readonly message: string;
  readonly duplicate: boolean;
}

/** Submitted after shutdown began. */
export interface SubmissionShuttingDown {
  readonly status: "shutting-down";
  readonly code: "BUS_SHUTTING_DOWN";
  readonly message: string;
  /** Always false: a pre-admission refusal is not a retry of anything. */
  readonly duplicate: boolean;
}

export type SubmissionOutcome =
  | SubmissionAccepted | SubmissionInvalid | SubmissionQueueFull | SubmissionRegistryFull
  | SubmissionConflict | SubmissionRejected | SubmissionInternal | SubmissionPoisoned
  | SubmissionShuttingDown;

/** Outcomes that are cached against an idempotency key. */
/** The four post-admission outcomes - the only ones worth replaying. */
export type CachedOutcome = SubmissionAccepted | SubmissionRejected | SubmissionInternal | SubmissionPoisoned;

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

/**
 * How durability is reached.
 *
 * `per-decision` is the Stage D baseline: one fsync per decision, synchronised
 * BEFORE the transaction is applied. Kept intact and selectable so the
 * comparison with group commit stays meaningful.
 *
 * `group-commit` appends and applies each decision privately, parks the
 * caller's outcome, and shares one fsync across the batch. Memory may be ahead
 * of durable storage; that memory is speculative and is not exposed as
 * committed.
 */
export type DurabilityMode = "per-decision" | "group-commit";

/**
 * Progress boundaries, each advanced only when its own condition is met.
 *
 * The ordering `published <= durable` and `published <= applied` is an
 * invariant, not an expectation: publishing past either would acknowledge
 * something that is not both durable and reflected in state.
 */
export interface Watermarks {
  /** Last decision whose frame is fully written to the kernel, and the offset after it. */
  readonly appendedSeq: number;
  readonly appendedOffset: number;
  /** Last decision applied to the private working state. */
  readonly appliedSeq: number;
  /** Last decision covered by a RETURNED fsync, and the offset that fsync covered. */
  readonly durableSeq: number;
  readonly durableOffset: number;
  /**
   * Last decision acknowledged to callers and visible to committed reads, and
   * the WAL offset just past it.
   *
   * These two are maintained TOGETHER and must be read together: a consumer
   * that samples a sequence and an offset separately can pair a sequence from
   * one batch with an offset from the next. `publishedBoundary()` returns them
   * as one coherent value for exactly that reason.
   */
  readonly publishedSeq: number;
  readonly publishedOffset: number;
  /** Decisions appended and applied but not yet covered by a successful fsync. */
  readonly speculativeDecisions: number;
}

export interface BatchStats {
  readonly flushes: number;
  readonly decisionsSynchronised: number;
  /** Observed batch sizes, so ACHIEVED sizes can be reported rather than the configured maximum. */
  readonly sizeHistogram: Readonly<Record<string, number>>;
  readonly flushesBySizeTrigger: number;
  readonly flushesByQueueEmpty: number;
  readonly flushesByAge: number;
  readonly flushesByShutdown: number;
  readonly readsRefusedWhileSpeculative: number;
}

export interface ExecutionLogEntry {
  readonly kind: string;
  readonly status: SubmissionOutcome["status"];
}

export interface BusOptions {
  /**
   * Make every decision durable before it is applied or acknowledged.
   *
   * With a journal the consumer follows the Stage D pipeline: decide, prepare
   * without mutating, append, fsync, apply, then acknowledge. Without one the
   * Stage C path is unchanged - no await is added per command, so the
   * non-durable benchmarks stay comparable.
   */
  readonly journal?: Journal;
  /** Defaults to per-decision, which is the Stage D behaviour. */
  readonly durability?: DurabilityMode;
  /** Maximum decisions sharing one barrier. Independent of `yieldEvery`. */
  readonly maxBatchSize?: number;
  /** Soft target, in milliseconds, measured from the batch's first append. */
  readonly maxBatchAgeMs?: number;
  /**
   * Keep the most recent N executions for diagnostic comparison. 0 (the
   * default) keeps none. Bounded and opt-in because an unbounded log grows by
   * one entry per command for the life of the process.
   */
  readonly executionLogCapacity?: number;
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
  /** The bus stopped because the engine threw; consistency is unproven. */
  readonly failStopped: boolean;
  /** Observer calls that threw. Telemetry failures never affect execution. */
  readonly observerFailures: number;
  readonly executionLogSize: number;
}

// ---------------------------------------------------------------------------

/**
 * What one grouped decision produced.
 *
 * `settle` means the caller may be acknowledged now - a refusal that touched
 * no log, or a fail-stop verdict. `parked` means the outcome exists but must
 * not be acknowledged until its covering barrier returns; it is carried here
 * so telemetry can report the decision's real status instead of assuming it
 * was accepted.
 */
interface GroupedResult {
  readonly settle?: SubmissionOutcome;
  readonly parked?: CachedOutcome;
}

interface QueueEntry {
  readonly raw: Record<string, unknown>;
  readonly domain: AuthorityDomain;
  /** The scoped key, when the submission carried one. */
  readonly scoped: string | null;
  readonly settle: (outcome: SubmissionOutcome) => void;
  /** Zero when the bus has no observer, in which case no clock was read. */
  readonly admittedAt: bigint;
  /** Monotonic admission order; 0 when the diagnostic is off. */
  readonly admissionSeq: number;
  /**
   * What the journal records alongside the decision. Computed at admission
   * from the VALIDATED command, so it describes what will actually execute.
   */
  readonly identity: string;
  readonly key: string | null;
  readonly userId: UserId;
}

/**
 * A registry entry. An in-flight entry carries ONE shared completion promise
 * that every duplicate awaits; a completed entry carries the immutable
 * outcome. Previously each duplicate pushed its own resolver onto a per-entry
 * array, so storage grew with the number of retries.
 *
 * These are RUNTIME structures and are deliberately separate from
 * ResolvedTransaction, which is the persistent record. Stage D will write the
 * transaction and its identity to the log; it will not write promises.
 */
interface RegistryEntry {
  readonly identity: string;
  outcome: CachedOutcome | null;
  /** Resolved once, by the consumer, with the shared outcome. */
  completion: Promise<CachedOutcome> | null;
  settleCompletion: ((outcome: CachedOutcome) => void) | null;
}

/**
 * Engines already owned by a bus.
 *
 * An engine may be adopted at most once. Two buses sharing one engine would
 * each believe itself the single writer while interleaving with the other, and
 * from Stage D onward a bypassing writer would produce financial mutations
 * that never reached the log.
 */
/** `command` and `idempotencyKey`; a couple spare for forward compatibility. */
const MAX_ENVELOPE_KEYS = 4;

/**
 * Default number of idempotency keys retained.
 *
 * Exported because durable recovery has to compare the number of decisions in
 * the log against this exact value. It was duplicated there, which would have
 * made the comparison wrong the moment either copy changed.
 */
export const DEFAULT_IDEMPOTENCY_CAPACITY = 10_000;

const OWNED = new WeakSet<ExchangeEngine>();

/**
 * Engine awaiting adoption by the next construction.
 *
 * Set only by `unsafeWithEngineForTests` and cleared by the constructor it
 * calls, synchronously, with no await between, so no other construction can
 * observe it. This keeps the public constructor's signature honest - it takes a
 * market, not an engine - rather than widening the production API to admit an
 * engine that only tests ever pass.
 */
let ADOPTING: ExchangeEngine | null = null;

/**
 * What is bounded, and what is not.
 *
 * Bounded: the number of commands awaiting execution (`queueCapacity`), the
 * number of distinct idempotency keys retained (`idempotencyCapacity`), the
 * length of any one key, the number of envelope and command properties read,
 * and the diagnostic execution log (`executionLogCapacity`, off by default).
 *
 * NOT bounded, and deliberately so:
 *
 * - **Total process memory.** Bounded admission and a bounded key count do not
 *   imply a bounded heap. Each retained key holds its completed outcome, and
 *   an accepted outcome holds a ResolvedTransaction whose size grows with the
 *   number of fills - a sweep across many makers carries a trade and an order
 *   update for each. A full registry of multi-maker sweeps is therefore far
 *   larger than a full registry of rejections, and no configuration here caps
 *   that product.
 * - **Exchange state.** Accounts, orders and the book grow with use. Nothing
 *   in this class limits them; the engine's own bounds do.
 * - **Concurrent duplicate submissions.** Each pending caller holds a promise
 *   continuation. These are per *caller*, not per key, so a client that
 *   retries without limit still costs memory per outstanding retry - though no
 *   longer per retry retained, since duplicates now share one completion.
 *
 * Sizing the queue and the registry is therefore necessary but not sufficient;
 * a deployment still needs a heap limit and a client that stops retrying.
 */
export class CommandBus {
  readonly #engine: ExchangeEngine;
  readonly #queue: RingQueue<QueueEntry>;
  readonly #registry = new Map<string, RegistryEntry>();
  readonly #registryCapacity: number;
  readonly #yieldEvery: number;
  readonly #observer: ((sample: ExecutionSample) => void) | null;
  readonly #journal: Journal | null;
  readonly #durability: DurabilityMode;
  readonly #maxBatchSize: number;
  readonly #maxBatchAgeMs: number;

  /**
   * Decisions appended and applied but not yet covered by a returned fsync.
   *
   * Each holds the caller's settle callback and the outcome it will receive,
   * which stay here - unsettled - until the covering synchronisation succeeds.
   * Nothing in this array has been acknowledged to anyone.
   */
  #parked: Array<{
    readonly entry: QueueEntry;
    readonly outcome: CachedOutcome;
    readonly decisionSeq: number;
    /** The WAL offset just past this decision's frame. */
    readonly endOffset: number;
  }> = [];
  /**
   * When this batch's first append happened, from the monotonic clock.
   *
   * `Date.now()` was used first, and its resolution IS one millisecond - the
   * default threshold - so a batch beginning late in a tick saw the clock turn
   * over microseconds later and flushed almost immediately. Measured batches
   * came out at three to five decisions with 38 of 41 flushes attributed to
   * age, which was an artefact of the clock rather than of the policy.
   */
  /**
   * Where the consumer is in the batch lifecycle.
   *
   * The read guard used to test `#parked.length > 0`, and `#flushBatch` moved
   * that array aside BEFORE awaiting the barrier - so throughout the
   * synchronisation the guard saw an empty array and permitted ordinary reads
   * of privately applied state. Reproduced: mid-barrier a balance read
   * returned 490,000,000 locked across five orders while the speculative
   * metric reported zero, because that metric was derived from the same
   * array.
   *
   * An empty acknowledgement array is not proof that working state is
   * committed. The phase is maintained explicitly instead, and ordinary reads
   * are unavailable in every phase but `idle`.
   */
  #phase: "idle" | "constructing" | "synchronising" | "publishing" = "idle";
  /** The decision currently in flight on the per-decision path. */
  #perDecisionSeq = 0;
  #batchStartedAt: bigint | null = null;
  #marks = {
    appendedSeq: 0, appendedOffset: 0, appliedSeq: 0,
    durableSeq: 0, durableOffset: 0, publishedSeq: 0, publishedOffset: 0,
  };
  #batchCounters = {
    flushes: 0, decisionsSynchronised: 0, bySize: 0, byQueueEmpty: 0, byAge: 0, byShutdown: 0,
    readsRefused: 0,
  };
  readonly #sizeHistogram = new Map<number, number>();

  /**
   * Set when the engine threw instead of returning an outcome.
   *
   * A tier-2 internal failure is a value the engine RETURNS, having proved
   * that nothing was applied. An escaped exception proves nothing: the throw
   * may have come from anywhere in the mutation path, so whether state changed
   * is unknown. The bus therefore fail-stops rather than continuing, and makes
   * no claim that anything was rolled back.
   */
  #failStop: { readonly code: string; readonly message: string } | null = null;
  #draining = false;
  #shuttingDown = false;
  #shutdownComplete: Promise<void> | null = null;
  #counters = { submitted: 0, admitted: 0, executed: 0, duplicates: 0, refused: 0, highWater: 0, observerFailures: 0 };
  /** Opt-in admission diagnostic; null unless a caller enabled it. */
  #admissionLog: AdmissionRecord[] | null = null;
  #admissionLogCapacity = 10_000;
  #admissionCounter = 0;

  /**
   * Begin recording admission order. Off by default.
   *
   * For demonstrations and tests that need to show what order commands were
   * admitted in. Bounded by `capacity`; older entries are discarded.
   */
  public recordAdmissions(capacity = 10_000): void {
    this.#admissionLog ??= [];
    this.#admissionLogCapacity = Math.max(1, Math.trunc(capacity));
  }

  /** The recorded admission order, oldest retained first. */
  public admissions(): readonly AdmissionRecord[] {
    return this.#admissionLog === null ? [] : [...this.#admissionLog];
  }

  /**
   * Execution order, for differential comparison. Opt-in and bounded: it grew
   * without limit before, so a long-running process accumulated one entry per
   * command for the life of the bus. Entries are frozen, because diagnostic
   * inspection previously handed out mutable records.
   */
  #executionLog: RingQueue<ExecutionLogEntry> | null = null;

  readonly #market: Market;

  /**
   * Build a bus and the engine it owns.
   *
   * The engine is constructed here and never handed out, so the ordinary API
   * offers no way to reach it. Previously the bus accepted an existing engine:
   * the caller kept its reference and could execute straight against it,
   * bypassing the queue entirely - reproduced as an unqueued order allocated
   * while `stats.executed` disagreed with the engine's own transaction count.
   * A second bus could be constructed over the same engine as well.
   *
   * Tests that must inject a fault-armed engine use
   * `CommandBus.unsafeWithEngineForTests`, which is deliberately verbose so it
   * cannot pass unnoticed in review.
   */
  public constructor(market: unknown, options: BusOptions = {}) {
    // `market` is unused on the adoption path, where ADOPTING already holds the
    // engine; it is read only to construct one.
    const engine = ADOPTING ?? new ExchangeEngine(market);
    ADOPTING = null;
    if (OWNED.has(engine)) {
      throw new Error("this engine is already owned by another CommandBus; an engine may have only one writer");
    }
    OWNED.add(engine);
    this.#engine = engine;
    // Read once, while the engine is certainly usable. The market is immutable
    // for the engine's lifetime, and a poisoned engine refuses ordinary reads -
    // including `market` - so validating a submission against `engine.market`
    // would THROW once poisoned instead of returning a poisoned outcome.
    this.#market = engine.market;
    this.#queue = new RingQueue<QueueEntry>(options.queueCapacity ?? 1024);
    const cap = options.idempotencyCapacity ?? DEFAULT_IDEMPOTENCY_CAPACITY;
    if (!Number.isSafeInteger(cap) || cap < 1) throw new RangeError("idempotencyCapacity must be a positive safe integer");
    this.#registryCapacity = cap;
    const y = options.yieldEvery ?? 32;
    if (!Number.isSafeInteger(y) || y < 1) throw new RangeError("yieldEvery must be a positive safe integer");
    this.#yieldEvery = y;
    this.#observer = options.observer ?? null;
    this.#journal = options.journal ?? null;
    this.#durability = options.durability ?? "per-decision";
    const mb = options.maxBatchSize ?? 32;
    if (!Number.isSafeInteger(mb) || mb < 1) throw new RangeError("maxBatchSize must be a positive safe integer");
    this.#maxBatchSize = mb;
    const age = options.maxBatchAgeMs ?? 1;
    if (!Number.isFinite(age) || age < 0) throw new RangeError("maxBatchAgeMs must be a non-negative number");
    this.#maxBatchAgeMs = age;
    const logCap = options.executionLogCapacity ?? 0;
    if (!Number.isSafeInteger(logCap) || logCap < 0) throw new RangeError("executionLogCapacity must be a non-negative safe integer");
    this.#executionLog = logCap > 0 ? new RingQueue<ExecutionLogEntry>(logCap) : null;
  }

  /**
   * Adopt an externally built engine. **Test facility only.**
   *
   * Required because fault injection arms the engine before any command runs,
   * and the production path gives out no engine reference. The ownership guard
   * still applies, so this cannot be used to point two buses at one engine.
   */
  /**
   * Adopt an engine rebuilt by durable recovery.
   *
   * The only production caller is `DurableExchange`, which replays the log into
   * a fresh engine and then hands it over. The ownership contract is intact:
   * `DurableExchange` never exposes the engine either, and the adoption guard
   * still refuses a second bus over the same instance.
   */
  public static adoptRecoveredEngine(engine: ExchangeEngine, options: BusOptions = {}): CommandBus {
    ADOPTING = engine;
    try {
      return new CommandBus(undefined, options);
    } finally {
      ADOPTING = null;
    }
  }

  /**
   * Seed the idempotency registry from recovered decisions.
   *
   * Called once, before any command is admitted, so a retry under a key the
   * log already decided returns that decision rather than executing again.
   */
  /**
   * Set every boundary to the recovered, validated and synchronised prefix.
   *
   * A recovered bus started all four at zero, which claimed a durable boundary
   * of nothing for a log that had just been validated and fsynced - and a CQRS
   * reader trusting that would have re-read history it had already consumed,
   * or refused to read anything at all.
   */
  public seedRecoveredWatermarks(decisionSeq: number, offset: number): void {
    if (this.#counters.submitted > 0) {
      throw new Error("recovered watermarks must be seeded before the bus accepts commands");
    }
    this.#marks = {
      appendedSeq: decisionSeq, appendedOffset: offset,
      publishedOffset: offset,
      appliedSeq: decisionSeq,
      durableSeq: decisionSeq, durableOffset: offset,
      publishedSeq: decisionSeq,
    };
  }

  public seedRecoveredDecision(scoped: string, identity: string, outcome: CachedOutcome): void {
    if (this.#counters.submitted > 0) {
      throw new Error("recovered decisions must be seeded before the bus accepts commands");
    }
    this.#registry.set(scoped, { identity, outcome, completion: null, settleCompletion: null });
  }

  public static unsafeWithEngineForTests(engine: ExchangeEngine, options: BusOptions = {}): CommandBus {
    ADOPTING = engine;
    try {
      return new CommandBus(undefined, options);
    } finally {
      ADOPTING = null;      // never left set, even if construction throws
    }
  }

  /**
   * Stamp a submission's own `duplicate` flag onto a shared outcome.
   *
   * `duplicate` was previously hardcoded false at every construction site, and
   * retries received the original frozen outcome unchanged - so the field was
   * false for every submission ever made and told a caller nothing.
   *
   * The financial result is NOT copied: `transaction` is the same frozen
   * object the original received, so the recorded outcome cannot drift between
   * a submission and its retries. Only the envelope around it differs.
   */
  static #envelope(outcome: CachedOutcome, duplicate: boolean): SubmissionOutcome {
    if (outcome.duplicate === duplicate) return outcome;
    return Object.freeze({ ...outcome, duplicate });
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

    // ── The ENVELOPE, by descriptor ──
    //
    // Accessors are rejected without being executed, and every value is read
    // exactly once into a snapshot. Previously the envelope's properties were
    // read directly: a getter on `command` ran, and a getter on
    // `idempotencyKey` ran TWICE - so a getter returning different values on
    // successive reads could have had one key validated and another
    // registered. The same descriptor rule already guards the command itself.
    const envelope = snapshotPlainObject(request, MAX_ENVELOPE_KEYS);
    if (envelope === null) {
      return this.#refuse({
        status: "invalid", code: "MALFORMED_REQUEST",
        message: "a submission must be a plain object with data properties only", duplicate: false,
      });
    }
    const submittedCommand = envelope["command"];
    const submittedKey = envelope["idempotencyKey"];

    // A poisoned engine accepts nothing, so there is no reason to validate.
    // Checked before the registry too: a poisoned engine's state is unknown,
    // and serving a cached outcome would imply knowledge of it.
    if (this.#failStop !== null) {
      return this.#refuse({
        status: "poisoned", code: "ENGINE_THREW",
        message: this.#failStop.message, duplicate: false,
      });
    }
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
      ? validateTradingCommand(this.#market, submittedCommand)
      : validateAdminCommand(this.#market, submittedCommand);
    if (!validated.ok) {
      return this.#refuse({ status: "invalid", code: validated.code, message: validated.message, duplicate: false });
    }
    const command = validated.value;
    const raw = rebuildRaw(command);
    const identity = canonicalIdentity(command);

    // ── Idempotency ──
    let scoped: string | null = null;
    if (submittedKey !== undefined) {
      if (typeof submittedKey !== "string") {
        return this.#refuse({
          status: "invalid", code: "INVALID_IDEMPOTENCY_KEY",
          message: "idempotencyKey must be a string", duplicate: false,
        });
      }
      try {
        scoped = scopeKey(domain, command.userId, submittedKey);
      } catch (error) {
        return this.#refuse({
          status: "invalid", code: "INVALID_IDEMPOTENCY_KEY",
          message: error instanceof IdempotencyKeyError ? error.message : String(error), duplicate: false,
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
            message: `the key has already been used for a different command`, duplicate: false,
          });
        }
        if (existing.outcome !== null) {
          this.#counters.duplicates++;
          return CommandBus.#envelope(existing.outcome, true);
        }
        // In flight, or queued: await the SAME completion. Previously each
        // duplicate pushed its own resolver onto a per-entry array; one shared
        // promise needs no per-duplicate storage.
        this.#counters.duplicates++;
        return (existing.completion as Promise<CachedOutcome>)
          .then((o) => CommandBus.#envelope(o, true));
      }
    }

    if (this.#shuttingDown) {
      return this.#refuse({
        status: "shutting-down", code: "BUS_SHUTTING_DOWN",
        message: "the bus is shutting down and is not accepting new commands", duplicate: false,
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
        duplicate: false,
      });
    }

    return new Promise<SubmissionOutcome>((resolve) => {
      let entry: RegistryEntry | null = null;
      if (scoped !== null) {
        let settleCompletion!: (outcome: CachedOutcome) => void;
        const completion = new Promise<CachedOutcome>((r) => { settleCompletion = r; });
        entry = { identity, outcome: null, completion, settleCompletion };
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
          // Resolve the shared completion exactly once, then drop it so a
          // completed entry holds only the immutable outcome.
          const settleShared = entry.settleCompletion;
          entry.settleCompletion = null;
          entry.completion = null;
          if (settleShared !== null) settleShared(outcome as CachedOutcome);
        }
        resolve(outcome);
      };

      // The admission sequence is assigned HERE, at the point the command
      // actually enters the queue - which is what "admitted in this order"
      // means. It is NOT the order identifier: order identifiers are
      // allocated later, during successful execution, so they skip every
      // rejection and every duplicate and cannot evidence admission order at
      // all. Off by default and bounded: nothing is retained unless a caller
      // asks, and then only the most recent entries.
      const admissionSeq = this.#admissionLog === null ? 0 : ++this.#admissionCounter;
      const admitted = this.#queue.push({
        raw, domain, scoped, settle,
        admittedAt: this.#observer ? hrtime.bigint() : 0n,
        identity, key: typeof submittedKey === "string" ? submittedKey : null,
        userId: command.userId, admissionSeq,
      });
      if (!admitted) {
        // Queue full. The registry entry is removed by settle, so the key is
        // reusable - nothing was executed and no identifier was allocated.
        settle(Object.freeze({
          status: "queue-full" as const, code: "QUEUE_FULL" as const,
          message: `the command queue holds its maximum of ${this.#queue.capacity} pending commands`, duplicate: false,
        }));
        this.#counters.refused++;
        return;
      }
      this.#counters.admitted++;
      if (this.#admissionLog !== null) {
        this.#admissionLog.push({
          admissionSeq, userId: command.userId, kind: command.kind,
          key: typeof submittedKey === "string" ? submittedKey : null,
        });
        // Bounded: the oldest entries are dropped rather than growing without
        // limit in a long run.
        if (this.#admissionLog.length > this.#admissionLogCapacity) this.#admissionLog.shift();
      }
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

        // After a fail-stop the queue is drained by REFUSING, not executing:
        // every waiting caller is settled rather than left hanging, and
        // nothing further touches authoritative state.
        if (this.#failStop !== null) {
          entry.settle(Object.freeze({
            status: "poisoned" as const, code: "ENGINE_THREW" as const,
            message: this.#failStop.message, duplicate: false,
          }));
          continue;
        }

        const startedAt = this.#observer ? hrtime.bigint() : 0n;

        // Three paths. Stage C adds no await at all, so its measured cost is
        // unchanged. Per-decision durability synchronises before applying.
        // Group commit appends, applies privately and PARKS the outcome,
        // returning null because nothing may be acknowledged yet.
        let outcome: SubmissionOutcome | null;
        let reported: SubmissionOutcome | null;
        if (this.#journal === null) {
          outcome = this.#executeOne(entry);
          reported = outcome;
        } else if (this.#durability === "per-decision") {
          outcome = await this.#executeOneDurable(entry, this.#journal);
          reported = outcome;
        } else {
          const result = await this.#executeOneGrouped(entry, this.#journal);
          outcome = result.settle ?? null;
          // Telemetry sees the decision's REAL status even when it is parked.
          // It previously received "accepted" for every parked decision, so a
          // batch of rejections was reported as a batch of accepted ones.
          reported = result.settle ?? result.parked ?? null;
        }
        const finishedAt = this.#observer ? hrtime.bigint() : 0n;
        this.#counters.executed++;
        this.#executionLog?.pushEvicting(Object.freeze({
          kind: String(entry.raw["kind"]), status: reported?.status ?? "accepted",
        }));

        if (outcome !== null) {
          // Settle FIRST. Telemetry must not sit between the authoritative
          // mutation and the caller learning its outcome: a throwing observer
          // previously stranded the promise and its in-flight registry entry
          // while the state change stood, killed the consumer permanently,
          // and surfaced as an unhandled rejection.
          entry.settle(outcome);
          reachCrash("afterResponse");
        }

        // Checked after EVERY command, not only parked ones. An internal
        // failure settles immediately and parks nothing, so when it was the
        // last command in the queue the loop fell straight through to its exit
        // and left an earlier batch parked - unflushed and unacknowledged
        // until some later submission happened to arrive.
        const reason = this.#flushReason();
        if (reason !== null) await this.#flushBatch(reason);

        if (this.#observer !== null) {
          try {
            // A parked decision has no outcome to report yet; it is recorded
            // as accepted-with-unknown-fills rather than omitted, so sample
            // counts still match execution counts.
            this.#observer({
              admittedAt: entry.admittedAt, startedAt, finishedAt,
              status: reported?.status ?? "accepted",
              trades: reported !== null && reported.status === "accepted" ? reported.transaction.trades.length : 0,
            });
          } catch {
            // Telemetry is not permitted to affect the exchange. Counted so a
            // silently broken observer is still visible.
            this.#counters.observerFailures++;
          }
        }

        if (++sinceYield >= this.#yieldEvery) {
          sinceYield = 0;
          // A macrotask yield. A resolved promise would run before I/O
          // callbacks and would not actually relieve the event loop.
          await new Promise<void>((r) => setImmediate(r));
        }
      }
      // ── Still the single consumer here ──
      //
      // Nothing may be left parked once the queue is drained: a parked
      // decision is applied but unacknowledged, and waiting for the next
      // submission to publish it would strand its caller. This used to run
      // AFTER the finally block released `#draining`, so another drain or a
      // shutdown could begin while this consumer was still synchronising -
      // two writers on one journal, which is the thing single-consumer
      // ownership exists to prevent.
      if (this.#parked.length > 0 && this.#failStop === null) {
        await this.#flushBatch("queue-empty");
      }
    } finally {
      // Ownership is released only once every drain and every required
      // synchronisation has finished.
      this.#draining = false;
      // A command admitted while the loop was exiting would otherwise wait for
      // the next submission to start a drain.
      if (!this.#queue.isEmpty) this.#scheduleDrain();
    }
  }

  /**
   * The Stage D pipeline for one admitted command.
   *
   *   decide and prepare (no mutation) -> encode -> append -> fsync
   *     -> apply -> complete idempotency -> resolve
   *
   * Nothing authoritative moves before the durability boundary, and no caller
   * is acknowledged before the decision is both durable and applied.
   *
   * Exclusive writer ownership is held across the await because this is the
   * only consumer: further submissions queue, and none of them executes
   * against authoritative state while this one is in flight.
   */
  async #executeOneDurable(entry: QueueEntry, journal: Journal): Promise<SubmissionOutcome> {
    const id: DecisionIdentity = {
      domain: entry.domain,
      identity: entry.identity,
      idempotencyKey: entry.key,
      userId: entry.userId,
    };

    // ── 1. Decide and prepare. Reversible; nothing has moved. ──
    let decision;
    try {
      decision = entry.domain === "admin"
        ? this.#engine.decideAdmin(entry.raw)
        : this.#engine.decide(entry.raw);
    } catch (error) {
      return this.#failStopOutcome(error, "the engine threw while planning");
    }

    if (!decision.ok) {
      if (decision.kind === "internal") {
        // Nothing was applied and nothing is recorded: an internal failure is
        // not a business decision and must not be written as though it were.
        //
        // RESTART SEMANTICS, stated because it is a real difference in
        // behaviour: this outcome is cached in the live registry but never
        // reaches the log, so after a restart the key is unknown and a retry
        // executes as a first attempt. That is safe precisely because an
        // internal failure proves nothing was applied - there is no financial
        // effect for the retry to duplicate. The guarantee a caller gets is
        // therefore narrower than for accepted and rejected decisions, and is
        // documented as such rather than implied to be the same.
        return Object.freeze({
          status: "internal" as const, code: decision.code, message: decision.message, duplicate: false,
        });
      }
      // ── A deterministic business rejection IS a decision. It must be
      // durable before it is returned, or a restart would lose it and a retry
      // under the same key could succeed against later state. ──
      // Bounded identically to what is persisted, so the same key cannot
      // return a long message now and a clipped one after a restart.
      const message = boundMessage(decision.message);
      try {
        const seq = await journal.recordRejected(id, decision.code, message);
        this.#marks.appendedSeq = seq;
        this.#marks.appendedOffset = journal.appendOffset;
        this.#marks.durableSeq = seq;
        this.#marks.durableOffset = journal.appendOffset;
        this.#marks.appliedSeq = seq;               // a decided no-op
        this.#marks.publishedSeq = seq;             // returned to the caller below
        this.#marks.publishedOffset = journal.appendOffset;
        this.#batchCounters.flushes += 1;
        this.#batchCounters.decisionsSynchronised += 1;
        this.#sizeHistogram.set(1, (this.#sizeHistogram.get(1) ?? 0) + 1);
      } catch (error) {
        return this.#failStopOutcome(error, "recording a rejection failed");
      }
      return Object.freeze({
        status: "rejected" as const, code: decision.code, message, duplicate: false,
      });
    }

    // ── 2. Durable BEFORE applied. ──
    //
    // The watermarks are maintained here too. They were group-commit-only,
    // which left per-decision mode reporting zeroes and made the two modes
    // incomparable for exactly the boundary a CQRS reader has to trust.
    try {
      const seq = await journal.recordAccepted(id, decision.decision.transaction);
      // This path appends and synchronises as one step, so both boundaries are
      // crossed together; they are recorded together rather than guessed at.
      this.#marks.appendedSeq = seq;
      this.#marks.appendedOffset = journal.appendOffset;
      this.#marks.durableSeq = seq;
      this.#marks.durableOffset = journal.appendOffset;
      this.#perDecisionSeq = seq;
      this.#batchCounters.flushes += 1;
      this.#batchCounters.decisionsSynchronised += 1;
      this.#sizeHistogram.set(1, (this.#sizeHistogram.get(1) ?? 0) + 1);
    } catch (error) {
      // Append or fsync failed: the tail is uncertain. Nothing has been
      // applied, and no rollback is claimed because none was needed - but the
      // log can no longer be appended to, so the bus stops.
      return this.#failStopOutcome(error, "recording an accepted transaction failed");
    }

    // ── 3. Apply. A durable record now exists. ──
    reachCrash("afterFsyncBeforeApply");
    let applied;
    try {
      applied = this.#engine.applyPrepared(decision.decision);
    } catch (error) {
      return this.#failStopOutcome(error, "applying a durably recorded transaction threw");
    }
    if (!applied.ok) {
      // The decision is durable but memory does not reflect it. Recovery must
      // rebuild from the log; this process must not continue on half-applied
      // state.
      this.#failStop = Object.freeze({
        code: "APPLY_AFTER_DURABLE_FAILED",
        message: `transaction ${decision.decision.transaction.transactionSeq} is durable in the log but could not be applied `
          + `(${applied.kind}/${"code" in applied ? applied.code : "poisoned"}). State must be rebuilt from the log; `
          + "no rollback is claimed.",
      });
      return Object.freeze({
        status: "poisoned" as const, code: "ENGINE_THREW" as const,
        message: this.#failStop.message, duplicate: false,
      });
    }
    this.#marks.appliedSeq = this.#perDecisionSeq;
    this.#marks.publishedSeq = this.#perDecisionSeq;
    this.#marks.publishedOffset = this.#marks.durableOffset;
    reachCrash("afterApplyBeforeResponse");
    return Object.freeze({ status: "accepted" as const, transaction: applied.transaction, duplicate: false });
  }

  /**
   * One decision under group commit: append, apply privately, park.
   *
   * Returns null when the outcome has been parked rather than produced, which
   * is the normal accepted and rejected case. A non-null return is a refusal
   * that was decided without touching the log at all.
   *
   * Ordering is what makes applying before the barrier safe. The log is a
   * single sequential file, so an fsync covering byte N covers every byte
   * before it: a decision that read state written by an earlier one cannot be
   * durable unless that earlier one is. Applying before fsync is safe because
   * a crash takes the memory with it and no caller was told; ACKNOWLEDGING
   * before fsync would not be, which is why nothing is settled here.
   */
  async #executeOneGrouped(entry: QueueEntry, journal: Journal): Promise<GroupedResult> {
    const id: DecisionIdentity = {
      domain: entry.domain, identity: entry.identity,
      idempotencyKey: entry.key, userId: entry.userId,
    };

    let decision;
    try {
      decision = entry.domain === "admin"
        ? this.#engine.decideAdmin(entry.raw)
        : this.#engine.decide(entry.raw);
    } catch (error) {
      return { settle: await this.#failBatch(error, "the engine threw while planning") };
    }

    if (!decision.ok) {
      if (decision.kind === "internal") {
        // Not a business decision; nothing is recorded and nothing was
        // applied, so it is settled immediately rather than parked. It does
        // not join the batch and cannot be lost with it.
        return { settle: Object.freeze({
          status: "internal" as const, code: decision.code, message: decision.message, duplicate: false,
        }) };
      }
      const message = boundMessage(decision.message);
      let seq: number;
      try {
        seq = await journal.appendRejected(id, decision.code, message);
      } catch (error) {
        return { settle: await this.#failBatch(error, "appending a rejection failed") };
      }
      this.#noteAppended(seq, journal.appendOffset);
      // A rejection's state effect IS established - it is a no-op, decided and
      // complete. Leaving appliedSeq behind made publication advance
      // publishedSeq past appliedSeq, breaking the ordering outright: a batch
      // ending in a rejection reported published 2 against applied 1.
      this.#marks.appliedSeq = seq;
      const rejected = Object.freeze({
        status: "rejected" as const, code: decision.code, message, duplicate: false,
      });
      this.#park(entry, rejected, seq, journal.appendOffset);
      return { parked: rejected };
    }

    // ── Append before any financial mutation ──
    let seq: number;
    try {
      seq = await journal.appendAccepted(id, decision.decision.transaction);
    } catch (error) {
      return { settle: await this.#failBatch(error, "appending an accepted transaction failed") };
    }
    this.#noteAppended(seq, journal.appendOffset);

    // ── Apply privately. Speculative until the covering barrier returns. ──
    reachCrash("afterFsyncBeforeApply");
    let applied;
    try {
      applied = this.#engine.applyPrepared(decision.decision);
    } catch (error) {
      return { settle: await this.#failBatch(error, "applying an appended transaction threw") };
    }
    if (!applied.ok) {
      return { settle: await this.#failBatch(
        new Error(`${applied.kind}/${"code" in applied ? applied.code : "poisoned"}`),
        `applying appended transaction ${decision.decision.transaction.transactionSeq} failed`,
      ) };
    }
    this.#marks.appliedSeq = seq;
    const accepted = Object.freeze({
      status: "accepted" as const, transaction: applied.transaction, duplicate: false,
    });
    this.#park(entry, accepted, seq, journal.appendOffset);
    return { parked: accepted };
  }

  #noteAppended(seq: number, offset: number): void {
    this.#marks.appendedSeq = seq;
    this.#marks.appendedOffset = offset;
    this.#batchStartedAt ??= hrtime.bigint();
  }

  #park(entry: QueueEntry, outcome: CachedOutcome, decisionSeq: number, endOffset: number): void {
    this.#phase = "constructing";
    this.#parked.push({ entry, outcome, decisionSeq, endOffset });
  }

  /** Why this batch should be flushed now, or null to keep accumulating. */
  #flushReason(): "size" | "queue-empty" | "age" | null {
    if (this.#parked.length === 0) return null;
    if (this.#parked.length >= this.#maxBatchSize) return "size";
    // A lone command is never held waiting for a batch to fill: an empty queue
    // means there is nothing else coming, so it syncs immediately.
    if (this.#queue.isEmpty) return "queue-empty";
    const startedAt = this.#batchStartedAt;
    if (startedAt !== null && Number(hrtime.bigint() - startedAt) / 1e6 >= this.#maxBatchAgeMs) return "age";
    return null;
  }

  /**
   * The batch boundary: synchronise, establish the durable boundary, publish.
   *
   * No append and no second batch can proceed while this is in progress,
   * because this is the only consumer and it awaits here - which is also how
   * exclusive writer ownership is retained across the I/O.
   */
  async #flushBatch(reason: "size" | "queue-empty" | "age" | "shutdown"): Promise<void> {
    const journal = this.#journal;
    if (journal === null || this.#parked.length === 0) return;
    // The array is NOT cleared here. It was, before the barrier, which left
    // the read guard believing nothing was speculative for the whole
    // synchronisation. It is cleared after publication instead.
    const covered = this.#parked;
    this.#batchStartedAt = null;
    this.#phase = "synchronising";

    try {
      await journal.sync();
    } catch (error) {
      // A failed fsync may have persisted some, all or none of these records.
      // The batch is NOT assumed to have disappeared. Every caller in it is
      // already settled by #failBatch; its return value describes a
      // triggering decision, of which there is none here.
      void await this.#failBatch(error, `synchronising a batch of ${covered.length} decision(s) failed`, covered);
      return;
    }

    // ── Durable, then published ──
    const last = covered[covered.length - 1];
    if (last !== undefined) {
      this.#marks.durableSeq = last.decisionSeq;
      this.#marks.durableOffset = journal.appendOffset;
    }
    reachCrash("afterSyncBeforePublish");

    this.#batchCounters.flushes += 1;
    this.#batchCounters.decisionsSynchronised += covered.length;
    this.#sizeHistogram.set(covered.length, (this.#sizeHistogram.get(covered.length) ?? 0) + 1);
    this.#batchCounters[
      reason === "size" ? "bySize" : reason === "queue-empty" ? "byQueueEmpty" : reason === "age" ? "byAge" : "byShutdown"
    ] += 1;

    this.#phase = "publishing";
    const settling = [...covered];
    covered.length = 0;                    // the batch is no longer speculative
    for (const parked of settling) {
      // The idempotency entry becomes COMPLETE only now. Until this point a
      // retry attached to the pending completion instead of receiving a
      // finished decision.
      this.#marks.publishedSeq = parked.decisionSeq;
      // Each parked decision records the offset just past its own frame, so
      // the pair stays coherent part-way through publishing a batch.
      this.#marks.publishedOffset = parked.endOffset;
      parked.entry.settle(parked.outcome);
      reachCrash("afterResponse");
    }
    this.#phase = "idle";                  // committed reads are available again
  }

  /**
   * Stop, and settle every parked and queued caller with an accurate verdict.
   *
   * `covered` is supplied when a synchronisation failed, in which case those
   * decisions were appended and applied but their durability is UNKNOWN -
   * some, all or none of their records may have reached the device. They are
   * told exactly that, and not that they failed.
   */
  async #failBatch(
    error: unknown, what: string,
    covered?: ReadonlyArray<{ entry: QueueEntry; decisionSeq: number }>,
  ): Promise<SubmissionOutcome> {
    const message = error instanceof Error ? error.message : String(error);
    this.#failStop ??= Object.freeze({
      code: "DURABILITY_FAILED",
      message: `${what}: ${message}. The consistency of the log tail and of in-memory state cannot be established `
        + "from here, so no further command is accepted. State must be rebuilt from the log; no rollback is claimed.",
    });

    // Uncertain state is not committed either, so the phase stays away from
    // idle - the fail-stop guard below takes over from here.
    this.#phase = "idle";
    const uncertain = covered ?? [];
    for (const parked of uncertain) {
      parked.entry.settle(Object.freeze({
        status: "poisoned" as const, code: "DURABILITY_UNKNOWN" as const,
        message: `this decision was appended and applied, but the synchronisation covering it failed, so whether its `
          + `record survived is unknown. Some, all or none of the batch may have persisted. ${this.#failStop?.message ?? ""}`,
        duplicate: false,
      }));
    }
    // Anything appended-and-applied but NOT part of the failing barrier is in
    // the same position, so it is settled the same way.
    const stranded = this.#parked;
    this.#parked = [];
    this.#batchStartedAt = null;
    for (const parked of stranded) {
      parked.entry.settle(Object.freeze({
        status: "poisoned" as const, code: "DURABILITY_UNKNOWN" as const,
        message: `this decision was appended and applied but never covered by a successful synchronisation. `
          + (this.#failStop?.message ?? ""),
        duplicate: false,
      }));
    }

    // The decision that TRIGGERED the failure is not in either list - it was
    // never parked, because the failure happened while it was being appended
    // or applied. Returning its verdict is what settles it: without this its
    // caller waited forever, which is how this was found.
    return Object.freeze({
      status: "poisoned" as const, code: "DURABILITY_UNKNOWN" as const,
      message: `${what}: ${error instanceof Error ? error.message : String(error)}. Whether this decision reached `
        + "durable storage cannot be determined. State must be rebuilt from the log; no rollback is claimed.",
      duplicate: false,
    });
  }

  /** Latch the bus shut and describe why, without claiming a rollback. */
  #failStopOutcome(error: unknown, what: string): SubmissionOutcome {
    const message = error instanceof Error ? error.message : String(error);
    this.#failStop = Object.freeze({
      code: "DURABILITY_FAILED",
      message: `${what}: ${message}. The consistency of the log tail and of in-memory state cannot be `
        + "established from here, so no further command is accepted. No rollback is claimed.",
    });
    return Object.freeze({
      status: "poisoned" as const, code: "ENGINE_THREW" as const,
      message: this.#failStop.message, duplicate: false,
    });
  }

  #executeOne(entry: QueueEntry): SubmissionOutcome {
    let result: ExecutionOutcome;
    try {
      result = entry.domain === "admin"
        ? this.#engine.executeAdmin(entry.raw)
        : this.#engine.execute(entry.raw);
    } catch (error) {
      // Unknown consistency: fail-stop. The bus previously returned
      // ENGINE_THREW and carried on executing further commands against state
      // whose consistency it could not establish, with ordinary reads still
      // permitted.
      const message = error instanceof Error ? error.message : String(error);
      this.#failStop = Object.freeze({
        code: "ENGINE_THREW",
        message: `the engine threw during execution and the consistency of its state is unknown: ${message}`,
      });
      return Object.freeze({
        status: "poisoned" as const, code: "ENGINE_THREW" as const,
        message: this.#failStop.message, duplicate: false,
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
      // The full lifecycle: nothing queued, no drain in progress, and no
      // batch left mid-flight. Waiting on the queue alone would return while
      // a consumer was still synchronising its final batch.
      while (!this.#queue.isEmpty || this.#draining || this.#phase !== "idle") {
        await new Promise<void>((r) => setImmediate(r));
      }
      // The final partial batch is synchronised before the journal closes, or
      // a clean shutdown would discard work that was appended and applied but
      // never acknowledged. After a fail-stop there is nothing to salvage:
      // retrying a barrier whose outcome is already unknown cannot establish
      // anything, so it is not attempted.
      if (this.#failStop === null && this.#parked.length > 0) {
        await this.#flushBatch("shutdown");
      }
    })();
    return this.#shutdownComplete;
  }

  public get shuttingDown(): boolean { return this.#shuttingDown; }
  public get durability(): DurabilityMode { return this.#durability; }

  /**
   * Progress boundaries. Diagnostic, and safe to read while speculative.
   *
   * A future CQRS reader consumes only records at or below `durableSeq`;
   * everything above it may not survive. After a restart that boundary is
   * re-established by recovery itself: the scan validates the retained prefix,
   * applies any permitted tail repair, and synchronises what remains - so the
   * durable boundary on startup is the end of the validated prefix, and a
   * reader may begin from there.
   */
  public watermarks(): Watermarks {
    return Object.freeze({
      appendedSeq: this.#marks.appendedSeq,
      appendedOffset: this.#marks.appendedOffset,
      appliedSeq: this.#marks.appliedSeq,
      durableSeq: this.#marks.durableSeq,
      durableOffset: this.#marks.durableOffset,
      publishedSeq: this.#marks.publishedSeq,
      publishedOffset: this.#marks.publishedOffset,
      speculativeDecisions: this.#parked.length,
    });
  }

  /**
   * The retained idempotency decisions, for a checkpoint.
   *
   * Only COMPLETED durable decisions: an in-flight entry has no outcome yet,
   * and an internal failure is cached live but never persisted, so neither
   * belongs in a snapshot. Runtime promises and staging tokens are not
   * exposed here at all - a checkpoint carries persistent data only.
   */
  public retainedDecisions(): ReadonlyArray<{
    readonly scoped: string; readonly identity: string;
    readonly status: "accepted" | "rejected";
    readonly transaction?: ResolvedTransaction; readonly code?: string; readonly message?: string;
  }> {
    const out: Array<{
      scoped: string; identity: string; status: "accepted" | "rejected";
      transaction?: ResolvedTransaction; code?: string; message?: string;
    }> = [];
    for (const [scoped, entry] of this.#registry) {
      const outcome = entry.outcome;
      if (outcome === null) continue;                       // still in flight
      if (outcome.status === "accepted") {
        // The COMPLETE original outcome. Keeping only the sequence here is
        // what turned accepted decisions into rejections across a restart.
        out.push({ scoped, identity: entry.identity, status: "accepted", transaction: outcome.transaction });
      } else if (outcome.status === "rejected") {
        out.push({ scoped, identity: entry.identity, status: "rejected", code: outcome.code, message: outcome.message });
      }
      // internal and poisoned outcomes are deliberately not persisted.
    }
    return Object.freeze(out);
  }

  public batchStats(): BatchStats {
    const histogram: Record<string, number> = {};
    for (const [size, count] of [...this.#sizeHistogram].sort((a, b) => a[0] - b[0])) {
      histogram[String(size)] = count;
    }
    return Object.freeze({
      flushes: this.#batchCounters.flushes,
      decisionsSynchronised: this.#batchCounters.decisionsSynchronised,
      sizeHistogram: Object.freeze(histogram),
      flushesBySizeTrigger: this.#batchCounters.bySize,
      flushesByQueueEmpty: this.#batchCounters.byQueueEmpty,
      flushesByAge: this.#batchCounters.byAge,
      flushesByShutdown: this.#batchCounters.byShutdown,
      readsRefusedWhileSpeculative: this.#batchCounters.readsRefused,
    });
  }

  // ── Read-only inspection, by delegation ──
  //
  // None of these mutates. The engine itself is never returned.

  /** Available even when poisoned: the market never changes. */
  public get market(): Market { return this.#market; }
  /** True when the engine declared itself poisoned OR the bus fail-stopped. */
  public get poisoned(): boolean { return this.#engine.poisoned || this.#failStop !== null; }

  /** Why the bus fail-stopped, if it did. Readable while poisoned. */
  public get failStop(): { readonly code: string; readonly message: string } | null { return this.#failStop; }

  /**
   * Refuse an ordinary authoritative read after a fail-stop.
   *
   * The engine guards its own reads when IT declares poisoning, but an escaped
   * exception leaves the engine believing it is healthy while the bus knows
   * the consistency of its state is unproven. Handing back a balance here
   * would present unverified state as authoritative.
   */
  #assertReadable(): void {
    // ── Speculative state is not committed state ──
    //
    // Memory can be ahead of durable storage from the first append of a batch
    // until the last caller it covers has been acknowledged. A balance read
    // from that window could be contradicted by a crash, so it is refused
    // rather than returned with a caveat nobody would see. The window is
    // bounded by the batch policy, and the alternative - a second full copy of
    // exchange state purely to serve reads - costs far more than it is worth.
    if (this.#phase !== "idle") {
      this.#batchCounters.readsRefused += 1;
      throw new Error(
        `a committed read is unavailable: the consumer is ${this.#phase} a batch of `
        + `${this.#parked.length} decision(s), so this state is speculative and not yet committed. `
        + "Retry once the batch has published.",
      );
    }
    if (this.#failStop !== null) {
      throw new Error(
        `authoritative reads are unavailable: ${this.#failStop.message}. `
        + "Use diagnosticSnapshot() or checkInvariants(). No rollback is claimed.",
      );
    }
  }

  public counters(): Counters { this.#assertReadable(); return this.#engine.counters; }
  public balanceOf(userId: UserId, asset: string): BalanceView { this.#assertReadable(); return this.#engine.balanceOf(userId, asset); }
  public supplyOf(asset: string): bigint { this.#assertReadable(); return this.#engine.supplyOf(asset); }
  public orderOf(orderId: number): OrderRecord | undefined { this.#assertReadable(); return this.#engine.orderOf(orderId); }
  public allOrders(): readonly OrderRecord[] { this.#assertReadable(); return this.#engine.allOrders(); }
  public knownAccounts(): readonly UserId[] { this.#assertReadable(); return this.#engine.knownAccounts(); }
  public bestBid(): bigint | null { this.#assertReadable(); return this.#engine.bestBid(); }
  public bestAsk(): bigint | null { this.#assertReadable(); return this.#engine.bestAsk(); }
  // Guarded like every other authoritative read. It was the one public read
  // that was not, so a caller could observe speculative depth mid-barrier, or
  // read from a poisoned engine, while every neighbouring method refused.
  public bookSnapshot(side: Side): readonly LevelView[] { this.#assertReadable(); return this.#engine.bookSnapshot(side); }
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
      poisoned: this.poisoned,
      failStopped: this.#failStop !== null,
      observerFailures: this.#counters.observerFailures,
      executionLogSize: this.#executionLog?.size ?? 0,
    });
  }

  /**
   * The most recent executions, oldest first, for differential comparison.
   * Empty unless `executionLogCapacity` was set. Entries are frozen, so this
   * cannot hand out a mutable internal record.
   */
  public executionOrder(): readonly ExecutionLogEntry[] {
    return Object.freeze(this.#executionLog?.snapshot() ?? []);
  }
}
