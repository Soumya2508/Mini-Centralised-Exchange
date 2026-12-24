/**
 * Balance fault injection, for tests only.
 *
 * The conservation assertion must be provably able to fire. Demonstrating
 * that needs a way to make one balance movement wrong on purpose.
 *
 * This module is the entire capability and it is deliberately tiny: it can add
 * a delta to the taker's available balance at one named point in one command,
 * and it can do nothing else. It cannot write to the database, move an order,
 * alter a counter or change a price. PostgresExchange's public API exposes
 * none of it - a caller has to import this module by name, which no
 * production path does.
 */

/** Throw AFTER every write statement has run, before COMMIT. */
export type WriteFault = "post-write";

const armedWrite = new WeakMap<object, WriteFault>();

export function armWriteFault(target: object, fault: WriteFault): void { armedWrite.set(target, fault); }
export function disarmWriteFault(target: object): void { armedWrite.delete(target); }

/** Consulted after the write statement. Throws and disarms if armed. */
export function checkWriteFault(target: object): void {
  if (!armedWrite.has(target)) return;
  armedWrite.delete(target);
  throw new Error("injected fault after the write statement, before COMMIT");
}

export type BalanceFault =
  /** Skip a debit: the taker keeps quote it should have paid. */
  | "missing-debit"
  /** Credit too much: the taker receives base it did not buy. */
  | "excessive-credit";

export interface ArmedFault { readonly fault: BalanceFault; readonly amount: bigint }

const armed = new WeakMap<object, ArmedFault>();

/** Arm `target` to corrupt one balance movement, once. Tests only. */
export function armBalanceFault(target: object, fault: BalanceFault, amount: bigint): void {
  armed.set(target, { fault, amount });
}

export function disarmBalanceFault(target: object): void {
  armed.delete(target);
}

/** Consulted once per placement. Returns and disarms, or returns null. */
export function takeBalanceFault(target: object): ArmedFault | null {
  const f = armed.get(target);
  if (f === undefined) return null;
  armed.delete(target);
  return f;
}
