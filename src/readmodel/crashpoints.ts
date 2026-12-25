/**
 * Process-level crash points inside the projector.
 *
 * Module-level and armed by the test child itself, for the same reason the WAL
 * crash points are: keying them to an object would force the projector to
 * expose internals purely so a test could reach inside it.
 */

export type ProjectionCrashPoint =
  /** A batch has been read from the WAL, nothing written yet. */
  | "afterRead"
  /** Projection rows written, cursor not yet advanced. */
  | "afterApplyBeforeCursor"
  /** Cursor advanced inside the transaction, COMMIT not yet issued. */
  | "beforeCommit"
  /** COMMIT returned, before this process recorded it locally. */
  | "afterCommit";

let armed: { point: ProjectionCrashPoint; fire: () => void } | null = null;

export function armProjectionCrash(point: ProjectionCrashPoint, fire: () => void): void {
  armed = { point, fire };
}

export function clearProjectionCrash(): void { armed = null; }

/** Fire if this point is armed. Single-use. */
export function reachProjectionCrash(point: ProjectionCrashPoint): void {
  if (armed !== null && armed.point === point) {
    const fire = armed.fire;
    armed = null;
    fire();
  }
}
