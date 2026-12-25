/**
 * The WAL writer: append, then fsync.
 *
 * Keeps the four durability states of `docs/WAL_FORMAT.md` §6 distinct.
 * `append` returns once the bytes are with the kernel; `sync` returns once
 * fsync has. Nothing here applies anything to the engine - that boundary is the
 * consumer's, in Stage D2.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import { encodeFrame, FRAME_OVERHEAD, MAX_PAYLOAD_BYTES } from "./format.js";
import { takeWalFault } from "./faults.js";
import { syncDirectory } from "./lock.js";

export const LOG_FILENAME = "wal.log";

/**
 * The writer's own state after a failure.
 *
 * Once a write or fsync has failed, the tail may hold a partial frame and no
 * further append may be attempted: appending past an uncertain tail would bury
 * the damage under valid-looking records. The writer latches this and refuses
 * everything afterwards.
 */
export class WalWriteError extends Error {
  public constructor(
    message: string,
    public readonly phase: "append" | "sync",
    /** Bytes known to have reached the kernel before the failure, if known. */
    public readonly bytesWritten: number | null,
    public override readonly cause?: unknown,
  ) {
    super(message);
    this.name = "WalWriteError";
  }
}

export class WalWriter {
  #fd: number | null;
  #offset: number;
  #failure: WalWriteError | null = null;
  #appendedSinceSync = 0;
  #closed = false;

  private constructor(fd: number, offset: number, public readonly filePath: string) {
    this.#fd = fd;
    this.#offset = offset;
  }

  /**
   * Open for appending at `offset`.
   *
   * The offset is explicit rather than taken from the file size, because after
   * a permitted tail repair the correct append point is where the last VALID
   * frame ended, which is not necessarily the end of the file.
   */
  public static open(directory: string, offset: number): WalWriter {
    const filePath = path.join(directory, LOG_FILENAME);
    const existed = fs.existsSync(filePath);
    const fd = fs.openSync(filePath, "r+");
    try {
      const size = fs.fstatSync(fd).size;
      if (offset > size) {
        throw new RangeError(`append offset ${offset} is beyond the log's ${size} bytes`);
      }
      // Truncate a repaired tail, then make the truncation itself durable
      // before anything is appended over it.
      if (offset < size) fs.ftruncateSync(fd, offset);

      // ── Synchronise the RETAINED prefix, clean scan or not ──
      //
      // Previously this fsync happened only when a tail was truncated. A
      // complete frame can survive process termination without ever having
      // been fsynced - its bytes sit in the page cache, which does not die
      // with the process - so a clean scan proved only that the record was
      // READABLE, not that it was durable. Recovery then applied it and
      // served a retry as a successful duplicate, acknowledging a decision
      // whose record had never been made durable at all.
      //
      // Reading a complete valid frame does not establish durability. This
      // does, and it must happen before any recovered state or completed
      // idempotency outcome is exposed.
      //
      // Routed through the same fault hook as every other barrier, so the
      // boundary can actually be tested rather than assumed: a bare
      // fs.fsyncSync here would have been untestable and indistinguishable
      // from not syncing at all.
      try {
        const fault = takeWalFault(["fsync-error"]);
        if (fault?.kind === "fsync-error") throw new Error("injected fsync failure");
        fs.fsyncSync(fd);
      } catch (error) {
        throw new WalWriteError(
          "synchronising the retained write-ahead log failed during recovery; its durability cannot be "
          + "established, so startup is refused rather than exposing state that may not survive",
          "sync", null, error,
        );
      }
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
    if (!existed) syncDirectory(directory);
    return new WalWriter(fd, offset, filePath);
  }

  /** Create the log, failing if it already exists. The name is made durable. */
  public static create(directory: string): WalWriter {
    const filePath = path.join(directory, LOG_FILENAME);
    const fd = fs.openSync(filePath, "wx", 0o644);   // O_CREAT | O_EXCL
    fs.fsyncSync(fd);
    syncDirectory(directory);                        // the NAME must survive
    return new WalWriter(fd, 0, filePath);
  }

  public get offset(): number { return this.#offset; }
  public get failed(): WalWriteError | null { return this.#failure; }
  public get closed(): boolean { return this.#closed; }
  public get appendedSinceSync(): number { return this.#appendedSinceSync; }

  #assertUsable(): number {
    if (this.#failure !== null) {
      throw new WalWriteError(
        `the writer is stopped after an earlier ${this.#failure.phase} failure; `
        + "the log tail is uncertain and must not be appended to",
        this.#failure.phase, this.#failure.bytesWritten, this.#failure,
      );
    }
    if (this.#closed || this.#fd === null) throw new WalWriteError("the writer is closed", "append", null);
    return this.#fd;
  }

  /**
   * Append one frame. Returns the byte offset it now occupies.
   *
   * **Appended, not durable.** `sync()` must follow before any caller is told
   * the decision survived.
   *
   * A single `write` may transfer fewer bytes than requested, so this loops
   * until the whole frame is gone or the kernel refuses. Assuming one call
   * transfers everything is the classic way to write a silently truncated
   * frame - which would then be indistinguishable from a crash-torn tail.
   */
  public append(payload: Buffer): number {
    const fd = this.#assertUsable();
    if (payload.length > MAX_PAYLOAD_BYTES) {
      throw new RangeError(`payload of ${payload.length} bytes exceeds the ${MAX_PAYLOAD_BYTES}-byte maximum`);
    }
    const frame = encodeFrame(payload);
    const startedAt = this.#offset;
    let written = 0;
    while (written < frame.length) {
      let n: number;
      try {
        n = this.#write(fd, frame, written, startedAt);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EINTR") continue;   // interrupted: retry
        this.#failure = new WalWriteError(
          `appending a ${frame.length}-byte frame failed after ${written} bytes; the tail is uncertain`,
          "append", written, error,
        );
        throw this.#failure;
      }
      if (n <= 0) {
        this.#failure = new WalWriteError(
          `the filesystem accepted ${n} bytes of a ${frame.length}-byte frame after ${written}; the tail is uncertain`,
          "append", written, null,
        );
        throw this.#failure;
      }
      written += n;
    }
    this.#offset += frame.length;
    this.#appendedSinceSync += 1;
    return startedAt;
  }

  /**
   * One write syscall, with the test fault hook in front of it.
   *
   * Unarmed this is a direct `fs.writeSync`; the hook costs one WeakMap lookup
   * per write and nothing else.
   */
  #write(fd: number, frame: Buffer, written: number, startedAt: number): number {
    const remaining = frame.length - written;
    const fault = takeWalFault(["short-write", "write-error", "write-zero"]);
    switch (fault?.kind) {
      case "short-write": {
        const n = Math.max(0, Math.min(fault.bytes, remaining));
        return fs.writeSync(fd, frame, written, n, startedAt + written);
      }
      case "write-error": {
        const n = Math.max(0, Math.min(fault.bytes, remaining));
        if (n > 0) fs.writeSync(fd, frame, written, n, startedAt + written);
        throw new Error(`injected write failure after ${n} bytes`);
      }
      case "write-zero":
        return 0;
      default:
        return fs.writeSync(fd, frame, written, remaining, startedAt + written);
    }
  }

  /**
   * Make every appended frame durable.
   *
   * A failed fsync does NOT mean no bytes survived - some, all or none may
   * have reached the device, and on Linux a failed fsync may also have
   * discarded the dirty pages so that a retry reports success while the data
   * is gone. The writer therefore latches and refuses further appends rather
   * than retrying.
   */
  public sync(): void {
    const fd = this.#assertUsable();
    if (this.#appendedSinceSync === 0) return;
    try {
      const fault = takeWalFault(["fsync-error"]);
      if (fault?.kind === "fsync-error") throw new Error("injected fsync failure");
      fs.fsyncSync(fd);
    } catch (error) {
      this.#failure = new WalWriteError(
        "fsync failed; whether the appended frames reached the device is unknown and a retry cannot establish it",
        "sync", null, error,
      );
      throw this.#failure;
    }
    this.#appendedSinceSync = 0;
  }

  /**
   * Make every appended frame durable, without blocking the event loop.
   *
   * `fsyncSync` holds the loop for the whole barrier - measured at 121 us on
   * this container and commonly milliseconds on real hardware with a true
   * device barrier - which is exactly the starvation Stage C's scheduling work
   * removed. The asynchronous form hands the wait to the threadpool so timers
   * and I/O still run. The consumer keeps exclusive writer ownership across
   * the await because it is the only drain, so further submissions queue
   * rather than executing.
   */
  public async syncAsync(): Promise<void> {
    const fd = this.#assertUsable();
    if (this.#appendedSinceSync === 0) return;
    try {
      const fault = takeWalFault(["fsync-error", "fsync-delay"]);
      if (fault?.kind === "fsync-error") throw new Error("injected fsync failure");
      if (fault?.kind === "fsync-delay") {
        fault.onEnter?.();
        await new Promise<void>((resolve) => { setTimeout(resolve, fault.ms); });
      }
      await new Promise<void>((resolve, reject) => {
        fs.fsync(fd, (error) => { if (error) reject(error); else resolve(); });
      });
    } catch (error) {
      this.#failure = new WalWriteError(
        "fsync failed; whether the appended frames reached the device is unknown and a retry cannot establish it",
        "sync", null, error,
      );
      throw this.#failure;
    }
    this.#appendedSinceSync = 0;
  }

  /** Append then sync, as one durability boundary. */
  public appendDurable(payload: Buffer): number {
    const at = this.append(payload);
    this.sync();
    return at;
  }

  public close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const fd = this.#fd;
    this.#fd = null;
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* already gone; nothing to salvage */ }
    }
  }
}

export { FRAME_OVERHEAD };
