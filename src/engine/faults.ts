/**
 * Fault injection, for tests only.
 *
 * The Engine must be provable under failures that occur *after* authoritative
 * application has begun - the case where no rollback exists and the only
 * correct response is to stop. Demonstrating that needs a way to make a commit
 * throw on demand.
 *
 * This module is the entire capability, and it is deliberately tiny: it can
 * make the engine throw at one named phase, and it can do nothing else. It
 * cannot write a balance, move an order, or alter a counter. The Engine's own
 * public API exposes none of it - a caller has to import this module by name,
 * which no production path does.
 */

/**
 * Where a fault can be made to fire.
 *
 * The first two are BEFORE any authoritative mutation, so they exercise the
 * tier-2 path: an internal failure is reported and the engine stays usable.
 * The last three are after the corresponding commit, so they exercise
 * poisoning - including "afterBook", which fires once every component has
 * committed but before the counters advance.
 */
export type ApplyPhase =
  | "planning"
  | "preparation"
  | "afterAccounts"
  | "afterStore"
  | "afterBook";

const armed = new WeakMap<object, ApplyPhase>();

/** Arm `target` to throw once, at `phase`. Tests only. */
export function armApplyFault(target: object, phase: ApplyPhase): void {
  armed.set(target, phase);
}

/** Disarm `target`. */
export function disarmApplyFault(target: object): void {
  armed.delete(target);
}

/**
 * Consulted by the Engine between commits. Throws and disarms if this phase is
 * the armed one; otherwise does nothing at all.
 */
export function checkApplyFault(target: object, phase: ApplyPhase): void {
  if (armed.get(target) !== phase) return;
  armed.delete(target);
  throw new Error(`injected fault at ${phase}`);
}
