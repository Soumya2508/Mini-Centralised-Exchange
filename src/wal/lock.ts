/**
 * Exclusive ownership of the WAL directory.
 *
 * Two processes appending to one authoritative log would interleave frames and
 * destroy the decision sequence, so ownership is established before the log is
 * opened, repaired or appended to.
 *
 * **Mechanism.** A lockfile created with `O_CREAT | O_EXCL` (Node's `wx`). The
 * create either succeeds or fails atomically in the kernel, so this is *not* a
 * check-then-create protocol: there is no window in which two processes both
 * observe the file absent. No advisory `flock` is used, because Node exposes
 * none and a single-machine, single-process exchange does not need one.
 *
 * **Supported platforms.** Linux and macOS, where `O_EXCL` on a local
 * filesystem is atomic. NFS and SMB are NOT supported: `O_EXCL` is
 * historically unreliable there, and nothing in this design compensates for
 * it. Windows is untested.
 *
 * **Abnormal termination.** A killed process leaves its lockfile behind.
 * Startup then FAILS CLOSED and requires a human, rather than inspecting the
 * recorded pid and deleting a lock that merely looks stale. A pid is not proof:
 * it may have been recycled by an unrelated process, and in a container the
 * recorded pid can refer to a different namespace entirely. Deleting a live
 * owner's lock is precisely the way to get two writers on one log, which is the
 * failure this exists to prevent. The manual recovery procedure is in the error
 * message and in `docs/STAGE_D.md`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { hostname } from "node:os";

export const LOCK_FILENAME = "OWNER.lock";

export interface LockInfo {
  readonly pid: number;
  readonly hostname: string;
  readonly acquiredAt: string;
  /** Process start time, so a recycled pid can be told apart by an operator. */
  readonly processStartedAt: string;
}

export class WalLockError extends Error {
  public constructor(message: string, public readonly existing: LockInfo | string | null) {
    super(message);
    this.name = "WalLockError";
  }
}

/**
 * Hold on the directory. Released by `release()`, which is idempotent.
 *
 * The handle does not register a process exit hook: an exit hook cannot run on
 * SIGKILL or a power loss, so relying on one would make the lock *look*
 * self-cleaning while still leaving stale files in exactly the cases that
 * matter. Release is explicit, and a leftover lock is handled by the
 * fail-closed path above.
 */
export class WalLock {
  #released = false;

  private constructor(
    public readonly directory: string,
    public readonly lockPath: string,
    public readonly info: LockInfo,
  ) {}

  public static acquire(directory: string): WalLock {
    fs.mkdirSync(directory, { recursive: true });
    const lockPath = path.join(directory, LOCK_FILENAME);
    const info: LockInfo = {
      pid: process.pid,
      hostname: hostname(),
      acquiredAt: new Date().toISOString(),
      processStartedAt: new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString(),
    };

    let fd: number;
    try {
      fd = fs.openSync(lockPath, "wx", 0o644);      // O_CREAT | O_EXCL: atomic
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let existing: LockInfo | string | null = null;
      try {
        const text = fs.readFileSync(lockPath, "utf8");
        existing = JSON.parse(text) as LockInfo;
      } catch {
        try { existing = fs.readFileSync(lockPath, "utf8"); } catch { existing = null; }
      }
      throw new WalLockError(
        `the write-ahead log at ${directory} is already owned (${LOCK_FILENAME} exists). `
        + "Another process may be writing to it. This is NOT resolved automatically: a recorded pid "
        + "is not proof of liveness, since pids are recycled and may belong to another namespace. "
        + "Confirm no other exchange process is running, then remove the lockfile by hand before restarting.",
        existing,
      );
    }

    try {
      fs.writeFileSync(fd, JSON.stringify(info, null, 2) + "\n");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // The lockfile's NAME must survive a crash, or a restart could find the
    // directory unowned while the previous process is still running.
    syncDirectory(directory);
    return new WalLock(directory, lockPath, info);
  }

  public get released(): boolean { return this.#released; }

  public release(): void {
    if (this.#released) return;
    this.#released = true;
    try {
      fs.unlinkSync(this.lockPath);
      syncDirectory(this.directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/**
 * fsync a directory, so a file's NAME is durable and not just its contents.
 *
 * Without this, a newly created log can be fsynced and still vanish on a crash
 * because its directory entry was never flushed. Directory fsync is not
 * permitted on every platform; a refusal is tolerated rather than fatal,
 * because the alternative is refusing to run at all on those systems - and the
 * durability claim is documented as resting on this call where it works.
 */
export function syncDirectory(directory: string): void {
  let fd: number | null = null;
  try {
    fd = fs.openSync(directory, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // EINVAL and EPERM mean this platform does not support fsync on a
    // directory at all - the call is meaningless rather than failed, and
    // refusing to run would make the exchange unusable there. Everything else
    // is a real failure of a durability step and is propagated: swallowing
    // EACCES or EIO would leave a file whose NAME may not survive a crash
    // while reporting success.
    if (code !== "EINVAL" && code !== "EPERM") {
      throw new DirectorySyncError(
        `synchronising the directory ${directory} failed (${String(code)}); a file created in it may not survive `
        + "a crash, so durability cannot be claimed",
        error,
      );
    }
    unsupportedDirectorySync = true;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

export class DirectorySyncError extends Error {
  public constructor(message: string, public override readonly cause?: unknown) {
    super(message);
    this.name = "DirectorySyncError";
  }
}

/**
 * True once a directory fsync has been refused as unsupported.
 *
 * Reported rather than hidden: on such a platform a newly created log's name
 * is not known to be durable, and any durability claim has to be qualified
 * accordingly.
 */
let unsupportedDirectorySync = false;
export function directorySyncUnsupported(): boolean { return unsupportedDirectorySync; }
