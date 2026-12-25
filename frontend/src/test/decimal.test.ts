import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  DecimalError, formatUnits, group, isAligned, parseUnits, settle,
} from "../lib/decimal.js";

describe("exact decimal handling", () => {
  test("values above 2^53 round-trip exactly", () => {
    // Every one of these is wrong under float arithmetic. The backend's own
    // first decimal test used examples small enough that Math.round hid the
    // error; these are the sizes where it does not.
    const cases: Array<{ value: string; decimals: number; units: string }> = [
      { value: "90071992.54740993", decimals: 8, units: "9007199254740993" },
      { value: "12345678901234.567890", decimals: 6, units: "12345678901234567890" },
      { value: "999999999999999999.999999999", decimals: 9, units: "999999999999999999999999999" },
      { value: "0.000000000000000001", decimals: 18, units: "1" },
      { value: "123456789012345678901234567890", decimals: 0,
        units: "123456789012345678901234567890" },
    ];
    for (const c of cases) {
      const units = parseUnits(c.value, c.decimals, "value");
      assert.equal(units.toString(), c.units, `parsing ${c.value}`);
      assert.equal(formatUnits(units, c.decimals), c.value, `formatting ${c.value}`);
      // What a float would have produced, for the record.
      const viaFloat = BigInt(Math.round(Number(c.value) * 10 ** c.decimals));
      if (viaFloat !== units) {
        const off = viaFloat > units ? viaFloat - units : units - viaFloat;
        console.log(`#       ${c.value}: float is off by ${off.toString()} units`);
      }
    }
  });

  test("a JSON number is refused rather than coerced", () => {
    assert.throws(() => parseUnits(1.5 as unknown as string, 8, "price"),
      (e: unknown) => e instanceof DecimalError && /must be a string/.test(e.message));
  });

  test("more decimal places than the market allows is an error, not a rounding", () => {
    assert.throws(() => parseUnits("1.123456789", 8, "quantity"),
      /9 decimal places but this market allows 8/);
    // Exactly at the limit is fine.
    assert.equal(parseUnits("1.12345678", 8, "quantity").toString(), "112345678");
  });

  test("malformed input is refused", () => {
    for (const bad of ["", " ", "-1.0", "1e5", "1.", ".5", "0x10", "1,000.00", "abc", "1.2.3", "+1"]) {
      assert.throws(() => parseUnits(bad, 8, "price"), DecimalError, `"${bad}" must be refused`);
    }
  });

  test("settlement matches the engine's equation", () => {
    // 0.015 BTC at 68,000.00 USDT, 8 base decimals, 6 quote decimals.
    const price = parseUnits("68000.000000", 6, "price");
    const quantity = parseUnits("0.01500000", 8, "quantity");
    assert.equal(formatUnits(settle(price, quantity, 8), 6), "1020.000000");
  });

  test("tick and lot alignment", () => {
    // 68000.00 at 2 decimals is 6,800,000 units, and a 100.00 tick is 10,000
    // units: 680 exactly, so it IS aligned. (This test first asserted the
    // opposite and failed, which is the arithmetic being checked rather than
    // assumed.)
    assert.equal(isAligned(parseUnits("68000.00", 2, "p"), 10000n), true);
    assert.equal(isAligned(parseUnits("68000.50", 2, "p"), 10000n), false,
      "68000.50 is 6,800,050 units, 50 units past a tick boundary");
    assert.equal(isAligned(parseUnits("68000.0000", 4, "p"), 1000000n), true);
    assert.equal(isAligned(parseUnits("0.00500000", 8, "q"), 10000n), true);
    assert.equal(isAligned(parseUnits("0.00500001", 8, "q"), 10000n), false);
    assert.equal(isAligned(100n, 0n), false, "a zero step aligns nothing");
  });

  test("grouping is display-only and never re-parsed", () => {
    assert.equal(group("1234567.890000"), "1,234,567.890000");
    assert.equal(group("100"), "100");
    assert.equal(group("0.00000001"), "0.00000001");
  });
});
