/**
 * Crash points. Tests only.
 *
 * Durability is a claim about what survives when the process stops without
 * warning. That cannot be demonstrated by throwing an exception: a throw runs
 * `finally` blocks, settles promises and lets the runtime flush buffers, all of
 * which a SIGKILL does not. The only honest test is a real process killed at a
 * chosen point, and choosing the point requires a hook at each boundary of the
 * durable pipeline.
 *
 * This module is the whole capability. It can invoke a callback at a named
 * boundary and nothing else; it cannot change what is written or applied. No
 * production path imports it, and with nothing armed each boundary costs one
 * WeakMap lookup.
 */

/**
 * The boundaries of one durable decision, in pipeline order.
 *
 * `applyAccounts`, `applyStore` and `applyBook` sit between the engine's
 * component commits, which is the only place "during authoritative
 * application" can actually be observed.
 */
export type CrashPoint =
  | "beforeAppend"
  | "afterAppendBeforeFsync"
  | "afterFsyncBeforeApply"
  | "applyAccounts"
  | "applyStore"
  | "applyBook"
  | "afterApplyBeforeResponse"
  | "afterResponse"
  /** Group commit: the barrier returned but nothing has been acknowledged yet. */
  | "afterSyncBeforePublish"
  /** Group commit: one batch published, the next not yet begun. */
  | "betweenBatches"
  /** Snapshot: state captured and serialized, nothing written yet. */
  | "snapshotCaptured"
  /** Snapshot: the temporary file is fsynced but not renamed. */
  | "snapshotSyncedBeforeRename"
  /** Snapshot: renamed, the directory not yet fsynced. */
  | "snapshotRenamedBeforeDirSync"
  /** Snapshot: fully published. */
  | "snapshotPublished";

/**
 * One armed point for the whole process, rather than one per object.
 *
 * An earlier version keyed this by target, which meant a test had to be handed
 * the bus, the journal AND the engine to arm a boundary - so `DurableExchange`
 * grew accessors that returned the engine, defeating the ownership contract
 * review 14 required. A crash test needs exactly one armed point and then the
 * process dies, so a module-level slot is sufficient and keeps every
 * collaborator private.
 */
let armedPoint: { point: CrashPoint; fire: () => void } | null = null;

/** Arm the process to invoke `fire` once, when `point` is reached. Tests only. */
export function armCrash(point: CrashPoint, fire: () => void): void {
  armedPoint = { point, fire };
}

export function disarmCrash(): void {
  armedPoint = null;
}

/** Invoke the armed callback if this is its boundary. Fires once. */
export function reachCrash(point: CrashPoint): void {
  const entry = armedPoint;
  if (entry === null || entry.point !== point) return;
  armedPoint = null;
  entry.fire();
}
