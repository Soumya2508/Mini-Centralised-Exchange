import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createMarket, MarketConfigError, MAX_PRICE, MAX_QUANTITY } from "../src/domain/units.js";
import type { MarketConfigErrorCode } from "../src/domain/units.js";

const VALID = {
  base: "BTC", quote: "USDT",
  baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
} as const;

/** Build the reference config with one field overridden. */
function withField(field: string, value: unknown): Record<string, unknown> {
  return { ...VALID, [field]: value };
}

function assertRejected(input: unknown, code: MarketConfigErrorCode, label: string): void {
  assert.throws(
    () => createMarket(input),
    (err: unknown) => {
      assert.ok(err instanceof MarketConfigError, `${label}: expected MarketConfigError, got ${String(err)}`);
      assert.equal(err.code, code, `${label}: expected code ${code}, got ${err.code}`);
      return true;
    },
    label,
  );
}

describe("valid configuration", () => {
  test("the reference BTC/USDT market is accepted and fully derived", () => {
    const m = createMarket(VALID);
    assert.equal(m.base, "BTC");
    assert.equal(m.quote, "USDT");
    assert.equal(m.baseDecimals, 8);
    assert.equal(m.quoteDecimals, 6);
    assert.equal(m.tickSize, 10_000n);
    assert.equal(m.lotSize, 10_000n);
    assert.equal(m.baseScale, 100_000_000n);
    assert.equal(m.maxAlignedPrice, MAX_PRICE);
    assert.equal(m.maxAlignedQuantity, MAX_QUANTITY);
    assert.equal(m.maxNotional, 10n ** 28n);
  });

  test("the returned market is frozen", () => {
    const m = createMarket(VALID);
    assert.equal(Object.isFrozen(m), true);
    assert.throws(() => { (m as { tickSize: bigint }).tickSize = 1n; }, TypeError);
  });

  test("mutating the caller's config object afterwards does not change the market", () => {
    const mutable: Record<string, unknown> = { ...VALID };
    const m = createMarket(mutable);
    mutable["tickSize"] = 7n;
    mutable["base"] = "DOGE";
    mutable["baseDecimals"] = 2;
    assert.equal(m.tickSize, 10_000n);
    assert.equal(m.base, "BTC");
    assert.equal(m.baseDecimals, 8);
    assert.equal(m.baseScale, 100_000_000n);
  });
});

describe("configuration shape", () => {
  for (const [label, value] of [
    ["null", null], ["undefined", undefined], ["a string", "BTC/USDT"],
    ["a number", 42], ["a bigint", 1n], ["a boolean", true], ["an array", [VALID]],
  ] as ReadonlyArray<readonly [string, unknown]>) {
    test(`rejects ${label}`, () => assertRejected(value, "NOT_AN_OBJECT", label));
  }
});

describe("asset identifiers", () => {
  test("rejects identical base and quote", () => {
    assertRejected({ ...VALID, quote: "BTC" }, "ASSETS_NOT_DISTINCT", "BTC/BTC");
  });

  for (const [label, value] of [
    ["empty string", ""], ["lower case", "btc"], ["with a space", "BT C"],
    ["with a hyphen", "BT-C"], ["17 characters", "A".repeat(17)],
  ] as ReadonlyArray<readonly [string, unknown]>) {
    test(`rejects a base that is ${label}`, () => assertRejected(withField("base", value), "INVALID_ASSET_ID", label));
    test(`rejects a quote that is ${label}`, () => assertRejected(withField("quote", value), "INVALID_ASSET_ID", label));
  }

  for (const [label, value] of [
    ["a number", 1], ["null", null], ["undefined", undefined],
    ["a boolean", true], ["an object", {}], ["an array", ["BTC"]], ["a bigint", 1n],
  ] as ReadonlyArray<readonly [string, unknown]>) {
    test(`rejects a base that is ${label} at runtime`, () => assertRejected(withField("base", value), "INVALID_ASSET_ID", label));
  }
});

describe("decimal precision", () => {
  for (const [label, value] of [
    ["negative", -1], ["fractional", 8.5], ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY], ["-Infinity", Number.NEGATIVE_INFINITY],
    ["above the supported range", 19], ["a string", "8"], ["a bigint", 8n],
    ["null", null], ["undefined", undefined], ["a boolean", true],
  ] as ReadonlyArray<readonly [string, unknown]>) {
    test(`rejects baseDecimals that is ${label}`, () => assertRejected(withField("baseDecimals", value), "INVALID_DECIMALS", label));
    test(`rejects quoteDecimals that is ${label}`, () => assertRejected(withField("quoteDecimals", value), "INVALID_DECIMALS", label));
  }

  test("accepts baseDecimals 18, the top of the supported range", () => {
    assert.equal(createMarket({ ...VALID, baseDecimals: 18, tickSize: 10n ** 9n, lotSize: 10n ** 9n }).baseDecimals, 18);
  });

  test("accepts baseDecimals 6, the smallest value the global bounds permit", () => {
    // MAX_PRICE * MAX_QUANTITY is 10^36, so baseScale must be at least 10^6
    // for maxNotional to stay within MAX_BALANCE of 10^30.
    const m = createMarket({ ...VALID, baseDecimals: 6, tickSize: 10n ** 3n, lotSize: 10n ** 3n });
    assert.equal(m.baseDecimals, 6);
    assert.equal(m.maxNotional, 10n ** 30n);
  });

  test("baseDecimals below 6 is syntactically valid but infeasible under the global bounds", () => {
    // Rejected by the notional check rather than the decimals check - the
    // precision itself is legal, the resulting market simply cannot exist.
    assertRejected({ ...VALID, baseDecimals: 5, tickSize: 10n ** 3n, lotSize: 10n ** 2n },
      "MAX_NOTIONAL_ABOVE_BALANCE_LIMIT", "5 decimals");
  });
});

describe("tick and lot size", () => {
  test("rejects a tickSize given as a Number rather than a bigint", () => {
    assertRejected(withField("tickSize", 10000), "NOT_A_BIGINT", "Number tickSize");
  });
  test("rejects a lotSize given as a Number rather than a bigint", () => {
    assertRejected(withField("lotSize", 10000), "NOT_A_BIGINT", "Number lotSize");
  });
  for (const [label, value] of [
    ["a string", "10000"], ["null", null], ["undefined", undefined], ["NaN", Number.NaN], ["a boolean", true],
  ] as ReadonlyArray<readonly [string, unknown]>) {
    test(`rejects a tickSize that is ${label}`, () => assertRejected(withField("tickSize", value), "NOT_A_BIGINT", label));
  }

  test("rejects a zero tickSize", () => assertRejected(withField("tickSize", 0n), "NOT_POSITIVE", "zero tick"));
  test("rejects a negative tickSize", () => assertRejected(withField("tickSize", -10_000n), "NOT_POSITIVE", "negative tick"));
  test("rejects a zero lotSize", () => assertRejected(withField("lotSize", 0n), "NOT_POSITIVE", "zero lot"));
  test("rejects a negative lotSize", () => assertRejected(withField("lotSize", -10_000n), "NOT_POSITIVE", "negative lot"));

  test("rejects a tickSize above MAX_PRICE", () => {
    assertRejected(withField("tickSize", MAX_PRICE * 10n), "ABOVE_BOUND", "tick above bound");
  });
  test("rejects a lotSize above MAX_QUANTITY", () => {
    assertRejected(withField("lotSize", MAX_QUANTITY * 10n), "ABOVE_BOUND", "lot above bound");
  });
});

describe("the exactness condition", () => {
  test("rejects tick*lot not divisible by 10^baseDecimals", () => {
    // 1000 * 1000 = 10^6, which is not divisible by 10^8.
    assertRejected({ ...VALID, tickSize: 1_000n, lotSize: 1_000n }, "EXACTNESS_VIOLATED", "10^6 vs 10^8");
  });

  test("rejects a combination that is close but still inexact", () => {
    // 10^4 * 10^3 = 10^7, one factor of ten short of 10^8.
    assertRejected({ ...VALID, tickSize: 10_000n, lotSize: 1_000n }, "EXACTNESS_VIOLATED", "10^7 vs 10^8");
  });

  test("accepts any combination whose product is divisible by 10^baseDecimals", () => {
    assert.ok(createMarket({ ...VALID, tickSize: 10n ** 8n, lotSize: 1n }));
    assert.ok(createMarket({ ...VALID, tickSize: 1n, lotSize: 10n ** 8n }));
    assert.ok(createMarket({ ...VALID, tickSize: 2n * 10n ** 4n, lotSize: 5n * 10n ** 4n }));
  });
});

describe("tick and lot sizes that do not divide the bounds evenly", () => {
  // tickSize 30000: 30000 * 10000 = 3*10^8, divisible by 10^8, so the
  // exactness condition holds - but 30000 does not divide MAX_PRICE evenly.
  const UNEVEN = { ...VALID, tickSize: 30_000n, lotSize: 10_000n } as const;

  test("the configuration is accepted", () => {
    assert.ok(createMarket(UNEVEN));
  });

  test("maxAlignedPrice is the largest multiple at or below MAX_PRICE, not MAX_PRICE", () => {
    const m = createMarket(UNEVEN);
    assert.equal(m.maxAlignedPrice, (MAX_PRICE / 30_000n) * 30_000n);
    assert.equal(m.maxAlignedPrice, 999_999_999_999_990_000n);   // hand-computed
    assert.ok(m.maxAlignedPrice < MAX_PRICE);
    assert.equal(m.maxAlignedPrice % 30_000n, 0n);
  });

  test("maxAlignedQuantity divides evenly here, so it equals MAX_QUANTITY", () => {
    assert.equal(createMarket(UNEVEN).maxAlignedQuantity, MAX_QUANTITY);
  });

  test("a lot size that does not divide MAX_QUANTITY evenly", () => {
    const m = createMarket({ ...VALID, tickSize: 10_000n, lotSize: 30_000n });
    assert.equal(m.maxAlignedQuantity, (MAX_QUANTITY / 30_000n) * 30_000n);
    assert.ok(m.maxAlignedQuantity < MAX_QUANTITY);
  });
});

describe("maximum notional against the balance limit", () => {
  test("rejects a market whose largest possible notional exceeds MAX_BALANCE", () => {
    // baseDecimals 0 means baseScale 1, so the notional is price*quantity with
    // no division: 10^18 * 10^18 = 10^36, far above MAX_BALANCE of 10^30.
    assertRejected(
      { base: "SHR", quote: "USD", baseDecimals: 0, quoteDecimals: 2, tickSize: 1n, lotSize: 1n },
      "MAX_NOTIONAL_ABOVE_BALANCE_LIMIT", "0 decimals, unit tick and lot",
    );
  });

  test("a larger lot size does NOT rescue it - alignment does not reduce magnitude", () => {
    // maxAlignedQuantity is floor(MAX_QUANTITY/lot)*lot, which stays close to
    // MAX_QUANTITY whatever the lot size is. Only a larger baseScale helps.
    assertRejected(
      { base: "SHR", quote: "USD", baseDecimals: 0, quoteDecimals: 2, tickSize: 1n, lotSize: 10n ** 12n },
      "MAX_NOTIONAL_ABOVE_BALANCE_LIMIT", "0 decimals with a huge lot",
    );
  });

  test("only additional base precision rescues it", () => {
    const m = createMarket({ base: "SHR", quote: "USD", baseDecimals: 6, quoteDecimals: 2, tickSize: 1n, lotSize: 10n ** 6n });
    assert.ok(m.maxNotional <= 10n ** 30n);
  });
});

describe("invalid configurations cannot become usable markets", () => {
  test("every rejected configuration throws rather than returning a partial market", () => {
    const bad: ReadonlyArray<unknown> = [
      null, undefined, [], "x", 1,
      withField("base", ""), withField("quote", "btc"),
      { ...VALID, quote: "BTC" },
      withField("baseDecimals", -1), withField("baseDecimals", Number.NaN), withField("baseDecimals", 19),
      withField("tickSize", 0n), withField("lotSize", -1n), withField("tickSize", 10000),
      { ...VALID, tickSize: 1_000n, lotSize: 1_000n },
      { base: "A", quote: "B", baseDecimals: 0, quoteDecimals: 2, tickSize: 1n, lotSize: 1n },
      { base: "A", quote: "B", baseDecimals: 5, quoteDecimals: 2, tickSize: 10n ** 3n, lotSize: 10n ** 2n },
    ];
    for (const input of bad) {
      let produced: unknown = null;
      try { produced = createMarket(input); } catch { /* expected */ }
      assert.equal(produced, null, `a market was produced from ${JSON.stringify(String(input))}`);
    }
  });
});
