/**
 * A bounded FIFO queue over a fixed-size ring buffer.
 *
 * `Array.shift()` is O(n) in V8 for large arrays, because the remaining
 * elements are moved down. A queue drained one item at a time while being
 * filled would do quadratic work for nothing. A ring buffer moves nothing: an
 * index advances and the slot is cleared.
 *
 * Nothing clever beyond that - no lock-free structures, no growth strategy.
 * The capacity is fixed at construction because admission control needs a hard
 * limit anyway, and a queue that grows has no limit to enforce.
 */
export class RingQueue<T> {
  readonly #slots: Array<T | undefined>;
  readonly #capacity: number;
  #head = 0;   // next to remove
  #tail = 0;   // next to insert
  #size = 0;

  public constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError(`queue capacity must be a positive safe integer, got ${String(capacity)}`);
    }
    this.#capacity = capacity;
    this.#slots = new Array<T | undefined>(capacity).fill(undefined);
  }

  public get capacity(): number { return this.#capacity; }
  public get size(): number { return this.#size; }
  public get isFull(): boolean { return this.#size === this.#capacity; }
  public get isEmpty(): boolean { return this.#size === 0; }

  /** Returns false when full. The caller decides what a refusal means. */
  public push(value: T): boolean {
    if (this.#size === this.#capacity) return false;
    this.#slots[this.#tail] = value;
    this.#tail = (this.#tail + 1) % this.#capacity;
    this.#size++;
    return true;
  }

  public shift(): T | undefined {
    if (this.#size === 0) return undefined;
    const value = this.#slots[this.#head] as T;
    // Cleared so the queue does not retain a reference to a completed command.
    this.#slots[this.#head] = undefined;
    this.#head = (this.#head + 1) % this.#capacity;
    this.#size--;
    return value;
  }

  /** Remaining entries in FIFO order, emptying the queue. For shutdown. */
  /**
   * Push, discarding the oldest entry when full.
   *
   * For a bounded DIAGNOSTIC ring, where the newest entries are the
   * interesting ones and losing the oldest is acceptable. Never used for
   * commands: `push` refuses instead, because silently dropping an admitted
   * command would lose a caller's order.
   */
  public pushEvicting(value: T): void {
    if (this.#size === this.#capacity) this.shift();
    this.push(value);
  }

  /** A copy of the contents, oldest first, without removing anything. */
  public snapshot(): T[] {
    const out: T[] = [];
    for (let i = 0; i < this.#size; i++) {
      out.push(this.#slots[(this.#head + i) % this.#capacity] as T);
    }
    return out;
  }

  public drain(): T[] {
    const out: T[] = [];
    for (;;) {
      const v = this.shift();
      if (v === undefined) break;
      out.push(v);
    }
    return out;
  }
}
