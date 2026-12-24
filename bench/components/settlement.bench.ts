/** Settlement arithmetic: the hottest primitive, called once per fill. */
import { createMarket, settle, priceImprovement } from "../../src/domain/units.js";
import { runBenchmark, makeRandom, type BenchmarkResult } from "../harness.js";

const MARKET = createMarket({
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});

export function settlementBenchmarks(): BenchmarkResult[] {
  const rnd = makeRandom(0x5EED_1);
  const prices: bigint[] = [];
  const quantities: bigint[] = [];
  for (let i = 0; i < 4096; i++) {
    prices.push(BigInt(Math.floor(rnd() * 100_000) + 1) * MARKET.tickSize);
    quantities.push(BigInt(Math.floor(rnd() * 1_000_000) + 1) * MARKET.lotSize);
  }
  let k = 0;
  const next = (): number => (k = (k + 1) & 4095);

  return [
    runBenchmark({
      name: "settle(price, quantity)",
      group: "settlement arithmetic",
      innerIterations: 50_000,
      config: { baseDecimals: 8, quoteDecimals: 6 },
      setup: () => next(),
      operation: (i) => settle(MARKET, prices[i] as bigint, quantities[i] as bigint),
      note: "Includes alignment validation; a BigInt multiply, divide and modulo.",
    }),
    runBenchmark({
      name: "priceImprovement(limit, exec, quantity)",
      group: "settlement arithmetic",
      innerIterations: 50_000,
      setup: () => next(),
      operation: (i) =>
        priceImprovement(MARKET, (prices[i] as bigint) + MARKET.tickSize, prices[i] as bigint, quantities[i] as bigint),
      note: "Two settlements and a subtraction.",
    }),
    runBenchmark({
      name: "settle, large operands (~1e22 notional)",
      group: "settlement arithmetic",
      innerIterations: 50_000,
      setup: () => 0,
      operation: () => settle(MARKET, 10n ** 13n * MARKET.tickSize, 10n ** 9n * MARKET.lotSize),
      note: "Whether BigInt leaves the one-limb fast path at realistic magnitudes.",
    }),
  ];
}
