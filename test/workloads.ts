/**
 * Shared workload definitions.
 *
 * The same command sequences drive the in-memory differential and the
 * PostgreSQL one, so the two implementations are judged on identical input.
 * Only the WORKLOADS are shared - no matching logic, no expected results. The
 * reference exchange remains the oracle for both.
 */

export type Side = "buy" | "sell";

export type Command =
  | { kind: "credit"; userId: number; asset: string; amount: bigint }
  | { kind: "place"; userId: number; side: Side; price: bigint; quantity: bigint }
  | { kind: "cancel"; userId: number; orderId: number };

export const usdt = (n: number): bigint => BigInt(Math.round(n * 1e6));
export const btc = (n: number): bigint => BigInt(Math.round(n * 1e8));

/** The raw, untrusted form each implementation's entry point receives. */
export function toRaw(c: Command): Record<string, unknown> {
  if (c.kind === "credit") return { kind: "credit", userId: c.userId, asset: c.asset, amount: c.amount.toString() };
  if (c.kind === "place") return { kind: "place", userId: c.userId, side: c.side, price: c.price.toString(), quantity: c.quantity.toString() };
  return { kind: "cancel", userId: c.userId, orderId: c.orderId };
}

export function xorshift(seed: number): () => number {
  let s = seed >>> 0;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 0x1_0000_0000; };
}

export interface WorkloadShape {
  readonly users: number;
  readonly commands: number;
  readonly priceSpread: number;
  readonly cancelRate: number;
  readonly invalidRate: number;
  readonly funding: "thin" | "normal" | "rich";
}

export function generate(seed: number, shape: WorkloadShape): { commands: Command[]; users: number[] } {
  const rnd = xorshift(seed);
  const users = Array.from({ length: shape.users }, (_, i) => i + 1);
  const commands: Command[] = [];

  const fundBtc = shape.funding === "thin" ? btc(0.3) : shape.funding === "normal" ? btc(5) : btc(100);
  const fundUsdt = shape.funding === "thin" ? usdt(30) : shape.funding === "normal" ? usdt(500) : usdt(20_000);
  for (const u of users) {
    commands.push({ kind: "credit", userId: u, asset: "BTC", amount: fundBtc });
    commands.push({ kind: "credit", userId: u, asset: "USDT", amount: fundUsdt });
  }

  const owner = new Map<number, number>();
  let placed = 0;
  for (let i = 0; i < shape.commands; i++) {
    const roll = rnd();
    if (roll < shape.invalidRate) {
      const which = Math.floor(rnd() * 4);
      if (which === 0) commands.push({ kind: "place", userId: 9_999, side: "buy", price: usdt(100), quantity: btc(0.1) });
      else if (which === 1) commands.push({ kind: "cancel", userId: users[0] as number, orderId: 100_000 + i });
      else if (which === 2) commands.push({ kind: "place", userId: users[0] as number, side: "buy", price: usdt(100) + 1n, quantity: btc(0.1) });
      else commands.push({ kind: "place", userId: users[0] as number, side: "sell", price: usdt(100), quantity: btc(0.1) + 1n });
    } else if (roll < shape.invalidRate + shape.cancelRate && placed > 0) {
      const target = 1 + Math.floor(rnd() * placed);
      const asOwner = rnd() < 0.8;
      const who = asOwner ? (owner.get(target) ?? (users[0] as number)) : (users[Math.floor(rnd() * users.length)] as number);
      commands.push({ kind: "cancel", userId: who, orderId: target });
    } else {
      const p = 100 + Math.round((rnd() - 0.5) * 2 * shape.priceSpread);
      const who = users[Math.floor(rnd() * users.length)] as number;
      commands.push({
        kind: "place", userId: who, side: rnd() < 0.5 ? "buy" : "sell",
        price: usdt(p), quantity: BigInt(1 + Math.floor(rnd() * 12)) * btc(0.05),
      });
      placed++;
      owner.set(placed, who);
    }
  }
  return { commands, users };
}

/** Permanent deterministic scenarios, shared by both differentials. */
export const SCENARIOS: ReadonlyArray<{ name: string; commands: Command[] }> = [
  {
    name: "a buy sweeping three ask levels, with an over-reservation refund",
    commands: [
      { kind: "credit", userId: 1, asset: "USDT", amount: usdt(10_000) },
      { kind: "credit", userId: 2, asset: "BTC", amount: btc(10) },
      { kind: "credit", userId: 3, asset: "BTC", amount: btc(10) },
      { kind: "place", userId: 2, side: "sell", price: usdt(100), quantity: btc(1) },
      { kind: "place", userId: 2, side: "sell", price: usdt(101), quantity: btc(1) },
      { kind: "place", userId: 3, side: "sell", price: usdt(102), quantity: btc(2) },
      { kind: "place", userId: 1, side: "buy", price: usdt(105), quantity: btc(3.5) },
    ],
  },
  {
    name: "self-trade with a resting remainder",
    commands: [
      { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000) },
      { kind: "credit", userId: 1, asset: "BTC", amount: btc(2) },
      { kind: "place", userId: 1, side: "sell", price: usdt(90), quantity: btc(2) },
      { kind: "place", userId: 1, side: "buy", price: usdt(110), quantity: btc(5) },
    ],
  },
  {
    name: "two asks at one price, the head cancelled, then a buy taking 1.5",
    commands: [
      { kind: "credit", userId: 1, asset: "BTC", amount: btc(5) },
      { kind: "credit", userId: 2, asset: "BTC", amount: btc(5) },
      { kind: "credit", userId: 3, asset: "USDT", amount: usdt(5_000) },
      { kind: "place", userId: 1, side: "sell", price: usdt(100), quantity: btc(1) },
      { kind: "place", userId: 2, side: "sell", price: usdt(100), quantity: btc(1) },
      { kind: "cancel", userId: 1, orderId: 1 },
      { kind: "place", userId: 3, side: "buy", price: usdt(100), quantity: btc(1.5) },
    ],
  },
  {
    name: "one account's two asks at adjacent prices, both filled by one buy",
    commands: [
      { kind: "credit", userId: 1, asset: "BTC", amount: btc(5) },
      { kind: "credit", userId: 2, asset: "USDT", amount: usdt(5_000) },
      { kind: "place", userId: 1, side: "sell", price: usdt(100), quantity: btc(1) },
      { kind: "place", userId: 1, side: "sell", price: usdt(101), quantity: btc(1) },
      { kind: "place", userId: 2, side: "buy", price: usdt(101), quantity: btc(2) },
    ],
  },
  {
    name: "a buy partly filled, its remainder cancelled, then a lower buy placed",
    commands: [
      { kind: "credit", userId: 1, asset: "BTC", amount: btc(1) },
      { kind: "credit", userId: 2, asset: "USDT", amount: usdt(1_000) },
      { kind: "place", userId: 1, side: "sell", price: usdt(100), quantity: btc(0.5) },
      { kind: "place", userId: 2, side: "buy", price: usdt(100), quantity: btc(2) },
      { kind: "cancel", userId: 2, orderId: 2 },
      { kind: "place", userId: 2, side: "buy", price: usdt(99), quantity: btc(1) },
    ],
  },
  {
    name: "a sell at 90 executing against a resting bid at 100",
    commands: [
      { kind: "credit", userId: 1, asset: "USDT", amount: usdt(1_000) },
      { kind: "credit", userId: 2, asset: "BTC", amount: btc(5) },
      { kind: "place", userId: 1, side: "buy", price: usdt(100), quantity: btc(1) },
      { kind: "place", userId: 2, side: "sell", price: usdt(90), quantity: btc(1) },
    ],
  },
  {
    // Added at review 12: more makers than one retrieval batch (32).
    name: "a sweep across 40 makers, spanning multiple retrieval batches",
    commands: [
      { kind: "credit", userId: 1, asset: "BTC", amount: btc(10) },
      { kind: "credit", userId: 2, asset: "USDT", amount: usdt(100_000) },
      ...Array.from({ length: 40 }, (): Command => ({
        kind: "place", userId: 1, side: "sell", price: usdt(100), quantity: btc(0.05),
      })),
      { kind: "place", userId: 2, side: "buy", price: usdt(100), quantity: btc(2) },
    ],
  },
  {
    name: "same-user settlement across both assets, then partial cancellation",
    commands: [
      { kind: "credit", userId: 1, asset: "USDT", amount: usdt(5_000) },
      { kind: "credit", userId: 1, asset: "BTC", amount: btc(10) },
      { kind: "place", userId: 1, side: "sell", price: usdt(100), quantity: btc(3) },
      { kind: "place", userId: 1, side: "buy", price: usdt(105), quantity: btc(5) },
      { kind: "cancel", userId: 1, orderId: 2 },
      { kind: "place", userId: 1, side: "buy", price: usdt(95), quantity: btc(1) },
      { kind: "cancel", userId: 1, orderId: 3 },
    ],
  },
];
