/**
 * Filesystem fault injection for the WAL writer. Tests only.
 *
 * Durability claims rest on behaviour that a healthy filesystem never shows:
 * a `write` transferring fewer bytes than asked, a `write` failing partway
 * through a frame, an `fsync` reporting failure. These cannot be provoked by
 * writing files normally, and Node's ESM namespace objects are frozen, so the
 * usual trick of monkey-patching `fs` is unavailable.
 *
 * This module is the whole capability: it can make the next write short, make
 * it fail, or make the next fsync fail. It cannot change what is written. No
 * production path imports it.
 */

export type WalFault =
  /** Transfer only `bytes` of the frame, then report that count honestly. */
  | { readonly kind: "short-write"; readonly bytes: number }
  /** Throw from the write, after `bytes` have already been transferred. */
  | { readonly kind: "write-error"; readonly bytes: number }
  /** Return 0 from the write - no progress, which must not loop forever. */
  | { readonly kind: "write-zero" }
  /** Throw from fsync, so durability is unknown. */
  | { readonly kind: "fsync-error" };

const armed = new WeakMap<object, WalFault>();

/** Arm `target` to misbehave once. Tests only. */
export function armWalFault(target: object, fault: WalFault): void {
  armed.set(target, fault);
}

export function disarmWalFault(target: object): void {
  armed.delete(target);
}

/**
 * Take the armed fault IF it is one of `kinds`, and disarm it. Fires once.
 *
 * The kind filter matters: the write path and the fsync path both consult this
 * hook, and an unfiltered take let the write consume an armed `fsync-error`
 * and proceed normally, so the fsync never saw it and the test silently
 * exercised nothing.
 */
export function takeWalFault(target: object, kinds: readonly WalFault["kind"][]): WalFault | undefined {
  const fault = armed.get(target);
  if (fault === undefined || !kinds.includes(fault.kind)) return undefined;
  armed.delete(target);
  return fault;
}
