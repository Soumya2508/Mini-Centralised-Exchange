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
  | { readonly kind: "fsync-error" }
  /**
   * Hold fsync open for `ms`, then let it succeed.
   *
   * Not a failure: it exists to make the in-flight synchronisation window
   * observable. The window is normally microseconds wide, which is long enough
   * for a defect to matter and far too short for a test to reach reliably.
   */
  | { readonly kind: "fsync-delay"; readonly ms: number; readonly onEnter?: () => void };

/**
 * One armed fault for the process.
 *
 * Keyed by target originally, which worked only for a writer the test
 * constructed itself. A `Journal` owns its writer privately - deliberately, so
 * nothing can append behind its back - so a journal-level test could not reach
 * it and the fault silently never fired. A module-level slot reaches every
 * writer without any of them having to be exposed.
 */
let armedFault: WalFault | null = null;

/** Arm the next matching operation to misbehave once. Tests only. */
export function armWalFault(fault: WalFault): void {
  armedFault = fault;
}

export function disarmWalFault(): void {
  armedFault = null;
}

/**
 * Take the armed fault IF it is one of `kinds`, and disarm it. Fires once.
 *
 * The kind filter matters: the write path and the fsync path both consult this
 * hook, and an unfiltered take let the write consume an armed `fsync-error`
 * and proceed normally, so the fsync never saw it and the test silently
 * exercised nothing.
 */
export function takeWalFault(kinds: readonly WalFault["kind"][]): WalFault | undefined {
  const fault = armedFault;
  if (fault === null || !kinds.includes(fault.kind)) return undefined;
  armedFault = null;
  return fault;
}
