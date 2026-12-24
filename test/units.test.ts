import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  createMarket, settle, priceImprovement, isPriceAligned, isQuantityAligned,
  MAX_PRICE, MAX_BALANCE, ExactnessError,
} from "../src/domain/units.js";
import type { Market } from "../src/domain/units.js";

/** The reference BTC/USDT market from the LLD. */
const BTC_USDT: Market = createMarket({
  base: "BTC", quote: "USDT",
  baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});

/** A second market with different precision, to prove nothing is hard-coded. */
const ETH_USDC: Market = createMarket({
  base: "ETH", quote: "USDC",
  baseDecimals: 18, quoteDecimals: 6,
  tickSize: 10n ** 9n, lotSize: 10n ** 9n,
});

/**
 * The coarsest market the global bounds permit. MAX_PRICE * MAX_QUANTITY is
 * 10^36, so baseScale must be at least 10^6 for maxNotional to stay within
 * MAX_BALANCE. baseDecimals = 6 sits exactly on that boundary.
 */
const XAU_USD: Market = createMarket({
  base: "XAU", quote: "USD",
  baseDecimals: 6, quoteDecimals: 2,
  tickSize: 10n ** 3n, lotSize: 10n ** 3n,
});

describe("settle: independently calculated results for BTC/USDT", () => {
  // Every expected value below was computed by hand from
  //     cost = price * quantity / 10^8
  // and is written as a literal. None is derived by calling settle.
  const cases: ReadonlyArray<readonly [bigint, bigint, bigint, string]> = [
    [10_000n,            10_000n,       1n,              "one tick by one lot is one quote unit"],
    [50_000_000_000n,    100_000_000n,  50_000_000_000n, "50000 USDT/BTC for 1 BTC"],
    [50_000_250_000n,    1_500_000n,    750_003_750n,    "50000.25 USDT/BTC for 0.015 BTC"],
    [50_000_000_000n,    1_000_000n,    500_000_000n,    "50000 USDT/BTC for 0.01 BTC"],
    [49_900_000_000n,    1_000_000n,    499_000_000n,    "49900 USDT/BTC for 0.01 BTC"],
    [10n ** 18n,         10n ** 18n,    10n ** 28n,      "both bounds at once"],
  ];

  for (const [price, quantity, expected, label] of cases) {
    test(`${label}: settle(${price}, ${quantity}) === ${expected}`, () => {
      assert.equal(settle(BTC_USDT, price, quantity), expected);
    });
  }
});

describe("settle: contract", () => {
  test("zero quantity costs zero - zero is legal for this general helper", () => {
    assert.equal(settle(BTC_USDT, 50_000_000_000n, 0n), 0n);
  });

  test("zero price costs zero", () => {
    assert.equal(settle(BTC_USDT, 0n, 1_000_000n), 0n);
  });

  test("rejects a tick-misaligned price", () => {
    assert.throws(() => settle(BTC_USDT, 10_001n, 10_000n), ExactnessError);
  });

  test("rejects a lot-misaligned quantity", () => {
    assert.throws(() => settle(BTC_USDT, 10_000n, 10_001n), ExactnessError);
  });

  test("rejects a negative price", () => {
    assert.throws(() => settle(BTC_USDT, -10_000n, 10_000n), ExactnessError);
  });

  test("rejects a negative quantity", () => {
    assert.throws(() => settle(BTC_USDT, 10_000n, -10_000n), ExactnessError);
  });

  test("does NOT enforce bounds - that is validation's job, not arithmetic's", () => {
    const beyond = MAX_PRICE + BTC_USDT.tickSize;
    assert.equal(settle(BTC_USDT, beyond, 10_000n), (beyond * 10_000n) / 100_000_000n);
  });
});

describe("settle: exactness", () => {
  test("minimum valid tick by minimum valid lot is exactly representable", () => {
    assert.equal(settle(BTC_USDT, BTC_USDT.tickSize, BTC_USDT.lotSize), 1n);
  });

  test("maximum aligned price by maximum aligned quantity", () => {
    const got = settle(BTC_USDT, BTC_USDT.maxAlignedPrice, BTC_USDT.maxAlignedQuantity);
    assert.equal(got, BTC_USDT.maxNotional);
    assert.equal(got, 10n ** 28n);
    assert.ok(got <= MAX_BALANCE);
  });

  test("the division never truncates for aligned inputs", () => {
    for (let k = 1n; k <= 50n; k++) {
      for (let m = 1n; m <= 50n; m++) {
        const p = k * BTC_USDT.tickSize;
        const q = m * BTC_USDT.lotSize;
        assert.equal(settle(BTC_USDT, p, q) * BTC_USDT.baseScale, p * q);
      }
    }
  });

  test("float64 cannot represent 2^53 + 1, and BigInt can", () => {
    // A direct numerical assertion, not a comparison of formatted strings.
    const exact = 9_007_199_254_740_993n;          // 2^53 + 1
    assert.equal(BigInt(Number(exact)), 9_007_199_254_740_992n);
    assert.notEqual(BigInt(Number(exact)), exact);
  });

  test("settle returns 2^53 + 1 exactly, which float64 could not", () => {
    // tickSize 1 and lotSize 10^8 keep the exactness condition satisfied
    // (1 * 10^8 is divisible by 10^8) while allowing an arbitrary integer
    // price, so the awkward value can actually be used.
    const fine = createMarket({
      base: "BTC", quote: "USDT",
      baseDecimals: 8, quoteDecimals: 6,
      tickSize: 1n, lotSize: 100_000_000n,
    });
    const price = 9_007_199_254_740_993n;          // 2^53 + 1
    const got = settle(fine, price, 100_000_000n);
    assert.equal(got, 9_007_199_254_740_993n);
    assert.notEqual(got, BigInt(Number(price)));   // float64 would give ...992
  });

  test("precision is preserved far above Number.MAX_SAFE_INTEGER", () => {
    const got = settle(BTC_USDT, 10n ** 17n, 10n ** 17n);
    assert.equal(got, 10n ** 26n);
    assert.ok(got > BigInt(Number.MAX_SAFE_INTEGER));
  });
});

describe("settle: additivity over split quantities", () => {
  test("settle(p, q1+q2) === settle(p, q1) + settle(p, q2)", () => {
    const p = 50_000_250_000n;
    const q1 = 1_500_000n;
    const q2 = 2_340_000n;
    assert.equal(settle(BTC_USDT, p, q1 + q2), settle(BTC_USDT, p, q1) + settle(BTC_USDT, p, q2));
  });

  test("a three-way split of the worked sweep sums to the whole", () => {
    const p = 50_000_000_000n;
    const whole = settle(BTC_USDT, p, 2_500_000n);
    const parts = settle(BTC_USDT, p, 1_000_000n)
                + settle(BTC_USDT, p, 1_000_000n)
                + settle(BTC_USDT, p, 500_000n);
    assert.equal(whole, parts);
    assert.equal(whole, 1_250_000_000n);  // hand-computed
  });
});

describe("priceImprovement", () => {
  test("the worked example: limit 50000, execution 49900, 0.01 BTC refunds 1.00 USDT", () => {
    const refund = priceImprovement(BTC_USDT, 50_000_000_000n, 49_900_000_000n, 1_000_000n);
    assert.equal(refund, 1_000_000n);   // hand-computed: 1e6 quote units = 1.00 USDT
  });

  test("no refund when execution is at the limit", () => {
    assert.equal(priceImprovement(BTC_USDT, 50_000_000_000n, 50_000_000_000n, 1_000_000n), 0n);
  });

  test("equals settle of the price difference", () => {
    const L = 50_000_000_000n, p = 49_900_000_000n, q = 1_000_000n;
    assert.equal(priceImprovement(BTC_USDT, L, p, q), settle(BTC_USDT, L - p, q));
  });

  test("spent plus released equals the original reservation", () => {
    const L = 50_000_000_000n;
    const reserved = settle(BTC_USDT, L, 2_500_000n);
    const fills: ReadonlyArray<readonly [bigint, bigint]> = [
      [1_000_000n, 49_900_000_000n],
      [1_000_000n, 50_000_000_000n],
      [500_000n,   50_000_000_000n],
    ];
    let spent = 0n, released = 0n;
    for (const [q, p] of fills) {
      spent += settle(BTC_USDT, p, q);
      released += priceImprovement(BTC_USDT, L, p, q);
    }
    assert.equal(spent, 1_249_000_000n);      // hand-computed
    assert.equal(released, 1_000_000n);       // hand-computed
    assert.equal(spent + released, reserved);
    assert.equal(reserved, 1_250_000_000n);   // hand-computed
  });

  test("rejects an execution price above the limit", () => {
    assert.throws(() => priceImprovement(BTC_USDT, 49_900_000_000n, 50_000_000_000n, 1_000_000n), ExactnessError);
  });
});

describe("alternative market precision", () => {
  test("ETH/USDC with 18 base decimals settles exactly", () => {
    // 1 ETH = 10^18 base units, price 2000 USDC = 2_000_000_000 quote units.
    // cost = 2_000_000_000 * 10^18 / 10^18 = 2_000_000_000
    assert.equal(settle(ETH_USDC, 2_000_000_000n, 10n ** 18n), 2_000_000_000n);
  });

  test("XAU/USD with the minimum feasible 6 base decimals settles exactly", () => {
    // baseScale is 10^6: cost = 350_00 * 10^6 / 10^6 = 35000 quote units.
    assert.equal(settle(XAU_USD, 35_000n, 10n ** 6n), 35_000n);
  });

  test("each market's maxNotional comes from its own precision, not an assumption", () => {
    assert.equal(BTC_USDT.maxNotional, 10n ** 28n);
    assert.equal(ETH_USDC.maxNotional, 10n ** 18n);
    assert.equal(XAU_USD.maxNotional, 10n ** 30n);   // exactly at MAX_BALANCE
    for (const m of [BTC_USDT, ETH_USDC, XAU_USD]) assert.ok(m.maxNotional <= MAX_BALANCE);
  });
});

describe("alignment predicates", () => {
  test("aligned values", () => {
    assert.equal(isPriceAligned(BTC_USDT, 50_000_000_000n), true);
    assert.equal(isQuantityAligned(BTC_USDT, 1_500_000n), true);
    assert.equal(isPriceAligned(BTC_USDT, 0n), true);
  });
  test("misaligned values", () => {
    assert.equal(isPriceAligned(BTC_USDT, 10_001n), false);
    assert.equal(isQuantityAligned(BTC_USDT, 1n), false);
  });
});

describe("seeded randomized arithmetic", () => {
  /** xorshift32 - five lines, deterministic, no dependency. */
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s; };
  }

  test("1000 random aligned pairs settle exactly and additively (seed 20261224)", () => {
    const next = rng(20261224);
    for (let i = 0; i < 1000; i++) {
      const k = BigInt(next() % 1_000_000) + 1n;
      const m = BigInt(next() % 1_000_000) + 1n;
      const n = BigInt(next() % 1_000_000) + 1n;
      const p = k * BTC_USDT.tickSize;
      const q1 = m * BTC_USDT.lotSize;
      const q2 = n * BTC_USDT.lotSize;

      // exactness: multiplying the result back must reproduce the product
      assert.equal(settle(BTC_USDT, p, q1) * BTC_USDT.baseScale, p * q1,
        `exactness failed at i=${i} p=${p} q=${q1}`);
      // additivity
      assert.equal(settle(BTC_USDT, p, q1 + q2), settle(BTC_USDT, p, q1) + settle(BTC_USDT, p, q2),
        `additivity failed at i=${i} p=${p} q1=${q1} q2=${q2}`);
    }
  });
});
