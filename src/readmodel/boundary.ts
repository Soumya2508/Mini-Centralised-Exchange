/**
 * Communicating the authorised published boundary to the projector.
 *
 * ── Why a file, and why that is safe ─────────────────────────────
 *
 * The writer publishes its boundary as one small file, written atomically
 * (temp then rename) and NOT fsynced. The projector polls it.
 *
 * This is sound because of the direction the value can be wrong in. The
 * writer writes the file AFTER publishing, so a stale file names a boundary
 * the writer has already passed: the projector consumes less than it could,
 * never more. A lost or truncated file means the projector waits, which is a
 * delay rather than an error. The cost of being wrong is one-sided, so the
 * file does not need to be durable.
 *
 * What the projector must NOT do is infer the boundary from the log's own
 * length. A frame being present says it was written, not that its fsync
 * returned, and consuming an unpublished frame would project a decision the
 * exchange has not acknowledged and might never acknowledge.
 *
 * ── Coalescing ───────────────────────────────────────────────────
 *
 * The writer publishes at most once per interval. Writing a file per batch
 * would add a syscall to the commit path to save the projector a poll, which
 * is the wrong trade: the projector is allowed to lag.
 *
 * The boundary carries the log's genesis digest so a projector cannot act on
 * a boundary left behind by a different log in a reused directory.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export const BOUNDARY_FILENAME = "boundary.json";

export interface PublishedBoundaryFile {
  readonly decisionSeq: number;
  readonly walOffset: number;
  readonly genesisDigest: string;
  readonly updatedAt: string;
}

export function boundaryPath(directory: string): string {
  return path.join(directory, BOUNDARY_FILENAME);
}

/**
 * Writes the boundary, coalesced, with a TRAILING publication.
 *
 * Coalescing alone is not enough. The writer announces only after a completed
 * submission, so a boundary skipped inside the throttle window is never
 * announced if no further command arrives - and the projector stays
 * permanently behind. Reproduced: with a 60-second interval, five durable
 * decisions after the first announcement left the projector unable to advance
 * at all, because the only announcement named decision 0.
 *
 * A throttled or failed publication therefore arms a trailing timer that
 * publishes the LATEST boundary once trading goes quiet. The timer is unrefed,
 * so it never holds the process open, and there is exactly one of it - a
 * pending timer is re-armed rather than queued, so notifications cannot
 * accumulate.
 */
export class BoundaryPublisher {
  readonly #directory: string;
  readonly #genesisDigest: string;
  readonly #intervalMs: number;
  readonly #read: (() => { decisionSeq: number; walOffset: number }) | null;
  #lastWriteAt = 0;
  #lastSeq = -1;
  #writes = 0;
  #failures = 0;
  #trailing: NodeJS.Timeout | null = null;
  #closed = false;

  public constructor(
    directory: string, genesisDigest: string, intervalMs = 50,
    read?: () => { decisionSeq: number; walOffset: number },
  ) {
    this.#directory = directory;
    this.#genesisDigest = genesisDigest;
    this.#intervalMs = Math.max(0, intervalMs);
    this.#read = read ?? null;
  }

  public get writes(): number { return this.#writes; }
  public get failures(): number { return this.#failures; }
  public get trailingPending(): boolean { return this.#trailing !== null; }

  /**
   * Arm a single trailing publication.
   *
   * Re-arming an existing timer rather than adding one keeps this bounded at
   * one pending notification regardless of how many submissions were
   * throttled.
   */
  #armTrailing(delayMs: number): void {
    if (this.#closed || this.#read === null) return;
    if (this.#trailing !== null) return;
    const timer = setTimeout(() => {
      this.#trailing = null;
      if (this.#closed || this.#read === null) return;
      // Read the CURRENT boundary rather than the one that was throttled:
      // more decisions may have published since.
      this.publish(this.#read(), true);
    }, Math.max(1, delayMs));
    timer.unref();                 // never keeps the process alive
    this.#trailing = timer;
  }

  /** Publish the final boundary and release the timer. */
  public close(boundary?: { decisionSeq: number; walOffset: number }): void {
    if (this.#trailing !== null) {
      clearTimeout(this.#trailing);
      this.#trailing = null;
    }
    const final = boundary ?? (this.#read === null ? null : this.#read());
    if (final !== null) this.publish(final, true);
    this.#closed = true;
  }

  /**
   * Publish if the interval has elapsed and the boundary has moved.
   *
   * Never throws: failing to tell the projector where the boundary is must not
   * affect trading, which is the whole point of the projector being optional.
   */
  public publish(boundary: { decisionSeq: number; walOffset: number }, force = false): void {
    if (this.#closed && !force) return;
    const now = Date.now();
    if (!force) {
      if (boundary.decisionSeq === this.#lastSeq) return;
      if (now - this.#lastWriteAt < this.#intervalMs) {
        // Throttled: make sure it is eventually announced anyway.
        this.#armTrailing(this.#intervalMs - (now - this.#lastWriteAt));
        return;
      }
    }
    const body: PublishedBoundaryFile = {
      decisionSeq: boundary.decisionSeq,
      walOffset: boundary.walOffset,
      genesisDigest: this.#genesisDigest,
      updatedAt: new Date(now).toISOString(),
    };
    const final = boundaryPath(this.#directory);
    const temp = `${final}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(body)}\n`, { encoding: "utf8", mode: 0o644 });
      fs.renameSync(temp, final);          // atomic replacement
      this.#lastWriteAt = now;
      this.#lastSeq = boundary.decisionSeq;
      this.#writes += 1;
    } catch {
      // A failed notification is retried on the trailing timer, independently
      // of financial execution: the decision it describes has already
      // committed and nothing here may change that outcome.
      this.#failures += 1;
      try { fs.unlinkSync(temp); } catch { /* never created */ }
      this.#armTrailing(this.#intervalMs);
    }
  }
}

export class BoundaryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "BoundaryError";
  }
}

/**
 * Read the boundary the writer last published.
 *
 * Returns null when no boundary has been published yet, which is not an
 * error: a writer that has never published is a writer the projector has
 * nothing authorised to read from.
 */
export function readBoundary(directory: string, expectedGenesis: string): PublishedBoundaryFile | null {
  let text: string;
  try {
    text = fs.readFileSync(boundaryPath(directory), "utf8");
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    // A partially written file cannot occur through the publisher, which
    // renames; a corrupt one is treated as absent rather than fatal.
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const o = parsed as Record<string, unknown>;
  const decisionSeq = o["decisionSeq"];
  const walOffset = o["walOffset"];
  const genesisDigest = o["genesisDigest"];
  if (
    typeof decisionSeq !== "number" || !Number.isSafeInteger(decisionSeq) || decisionSeq < 0
    || typeof walOffset !== "number" || !Number.isSafeInteger(walOffset) || walOffset < 0
    || typeof genesisDigest !== "string" || !/^[0-9a-f]{64}$/.test(genesisDigest)
  ) {
    throw new BoundaryError(`the published boundary at ${boundaryPath(directory)} is malformed`);
  }
  if (genesisDigest !== expectedGenesis) {
    throw new BoundaryError(
      `the published boundary belongs to a different log (genesis ${genesisDigest.slice(0, 16)}...); `
      + "it was left behind by another exchange in this directory",
    );
  }
  return Object.freeze({
    decisionSeq, walOffset, genesisDigest,
    updatedAt: typeof o["updatedAt"] === "string" ? o["updatedAt"] : "",
  });
}
