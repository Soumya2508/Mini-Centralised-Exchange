/**
 * The supported input contract, and adversarial inputs around its edges.
 *
 * The contract is documented in src/domain/units.ts: commands and market
 * configurations must be ordinary JSON-like data objects. This file pins down
 * what that means in practice.
 */
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createMarket, MAX_PRICE, MAX_QUANTITY } from "../src/domain/units.js";
import {
  validateTradingCommand, validateAdminCommand, MAX_MESSAGE_VALUE_CHARS,
} from "../src/domain/validate.js";
import type { RejectionCode } from "../src/domain/validate.js";

const MARKET = createMarket({
  base: "BTC", quote: "USDT",
  baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});

const PLACE = { kind: "place", userId: 1, side: "buy", price: "50000000000", quantity: "1000000" } as const;
const CREDIT = { kind: "credit", userId: 1, asset: "USDT", amount: "1000000000" } as const;

function rejectionOf(raw: unknown, admin = false): { code?: RejectionCode; message?: string } {
  const r = admin ? validateAdminCommand(MARKET, raw) : validateTradingCommand(MARKET, raw);
  assert.equal(r.ok, false, "expected a rejection");
  return r.ok ? {} : { code: r.code, message: r.message };
}

describe("object forms outside the supported contract", () => {
  test("a class instance is rejected even with every required field", () => {
    class PlaceCommand {
      public kind = "place"; public userId = 1; public side = "buy";
      public price = "50000000000"; public quantity = "1000000";
    }
    assert.equal(rejectionOf(new PlaceCommand()).code, "MALFORMED_COMMAND");
  });

  test("a Date is rejected", () => assert.equal(rejectionOf(new Date()).code, "MALFORMED_COMMAND"));
  test("a Map is rejected", () => assert.equal(rejectionOf(new Map()).code, "MALFORMED_COMMAND"));
  test("a Set is rejected", () => assert.equal(rejectionOf(new Set()).code, "MALFORMED_COMMAND"));

  test("a null-prototype object IS within the contract", () => {
    const o = Object.create(null) as Record<string, unknown>;
    Object.assign(o, PLACE);
    const r = validateTradingCommand(MARKET, o);
    assert.equal(r.ok, true);
  });

  test("an object with more than 64 properties is rejected", () => {
    const o: Record<string, unknown> = { ...PLACE };
    for (let i = 0; i < 70; i++) o[`pad${i}`] = 1;
    assert.equal(rejectionOf(o).code, "MALFORMED_COMMAND");
  });
});

describe("property visibility", () => {
  test("an object inheriting its fields is rejected as out of contract", () => {
    // Object.create(parent) gives a prototype that is neither Object.prototype
    // nor null, so the whole object form is refused. Inheritance is handled by
    // rejecting the shape rather than by quietly ignoring inherited fields.
    const parent = { kind: "place", userId: 1, side: "buy", price: "50000000000", quantity: "1000000" };
    const child = Object.create(parent) as Record<string, unknown>;
    child["kind"] = "place";
    assert.equal(rejectionOf(child).code, "MALFORMED_COMMAND");
  });

  test("a non-enumerable required property does not count as present", () => {
    const o: Record<string, unknown> = { kind: "place", userId: 1, side: "buy", price: "50000000000" };
    Object.defineProperty(o, "quantity", { value: "1000000", enumerable: false });
    assert.equal(rejectionOf(o).code, "MISSING_FIELD");
  });

  test("a symbol-keyed property is invisible and harmless", () => {
    const o: Record<string | symbol, unknown> = { ...PLACE };
    o[Symbol("isAdmin")] = true;
    assert.equal(validateTradingCommand(MARKET, o).ok, true);
  });

  test("a throwing getter is rejected WITHOUT being executed", () => {
    let executed = false;
    const o = { kind: "place", userId: 1, side: "buy", quantity: "1000000",
      get price(): string { executed = true; throw new Error("boom"); } };
    assert.equal(rejectionOf(o).code, "MALFORMED_COMMAND");
    assert.equal(executed, false, "the getter must never run");
  });

  test("an innocuous getter is also rejected, and never executed", () => {
    // Property descriptors are inspected rather than values read, so no
    // caller-supplied code runs inside the validator at all.
    let reads = 0;
    const o = { kind: "place", userId: 1, side: "buy", quantity: "1000000",
      get price(): string { reads++; return "50000000000"; } };
    assert.equal(rejectionOf(o).code, "MALFORMED_COMMAND");
    assert.equal(reads, 0, "the getter must never run");
  });

  test("a setter-only property is rejected too", () => {
    const o: Record<string, unknown> = { kind: "place", userId: 1, side: "buy", quantity: "1000000" };
    Object.defineProperty(o, "price", { set(_v: string) { /* ignored */ }, enumerable: true, configurable: true });
    assert.equal(rejectionOf(o).code, "MALFORMED_COMMAND");
  });
});

describe("__proto__ arriving as real JSON data", () => {
  const parsed = JSON.parse('{"kind":"place","userId":1,"side":"buy","price":"50000000000","quantity":"1000000","__proto__":{"isAdmin":true}}') as unknown;

  test("JSON.parse really does create it as an own property", () => {
    assert.equal(Object.prototype.hasOwnProperty.call(parsed as object, "__proto__"), true);
  });

  test("it is rejected as an unknown property, not silently absorbed", () => {
    assert.equal(rejectionOf(parsed).code, "UNKNOWN_PROPERTY");
  });

  test("nothing was written to Object.prototype", () => {
    assert.equal((Object.prototype as unknown as Record<string, unknown>)["isAdmin"], undefined);
  });
});

describe("missing versus explicitly undefined", () => {
  test("an absent field is MISSING_FIELD", () => {
    const o: Record<string, unknown> = { ...PLACE };
    delete o["userId"];
    assert.equal(rejectionOf(o).code, "MISSING_FIELD");
  });

  test("a field explicitly set to undefined is present but invalid", () => {
    // The key exists, so it is not missing - it fails type validation instead.
    assert.equal(rejectionOf({ ...PLACE, userId: undefined }).code, "INVALID_USER_ID");
  });
});

describe("rejection messages stay bounded", () => {
  const HUGE = "A".repeat(100_000);

  const cases: ReadonlyArray<readonly [string, unknown, boolean]> = [
    ["a huge discriminator", { kind: HUGE }, false],
    ["a huge side", { ...PLACE, side: HUGE }, false],
    ["a huge asset", { ...CREDIT, asset: HUGE }, true],
    ["a huge property name", { ...PLACE, [HUGE]: 1 }, false],
    ["a huge raw string command", HUGE, false],
  ];

  for (const [label, input, admin] of cases) {
    test(`${label} produces a bounded message`, () => {
      const { message } = rejectionOf(input, admin);
      assert.ok(message !== undefined);
      assert.ok(message.length < 600, `message was ${message.length} chars`);
      assert.ok(!message.includes(HUGE), "the full value was echoed back");
      assert.ok(message.includes("..."), "expected the value to be visibly truncated");
    });
  }

  test("the truncation limit is respected for a value just over it", () => {
    const over = "B".repeat(MAX_MESSAGE_VALUE_CHARS + 50);
    const { message } = rejectionOf({ ...PLACE, side: over });
    assert.ok(message !== undefined);
    assert.ok(!message.includes(over));
    // The raw length is reported, because the value is clipped BEFORE being
    // serialised rather than serialised in full and trimmed afterwards.
    assert.ok(message.includes(`(${over.length} chars)`));
  });
});

describe("line terminators in financial strings", () => {
  for (const [label, suffix] of [
    ["carriage return", "\r"],
    ["CRLF", "\r\n"],
    ["line feed", "\n"],
    ["Unicode line separator U+2028", "\u2028"],
    ["Unicode paragraph separator U+2029", "\u2029"],
    ["form feed", "\f"],
    ["vertical tab", "\v"],
    ["tab", "\t"],
    ["NUL", "\u0000"],
    ["zero-width space", "\u200B"],
  ] as ReadonlyArray<readonly [string, string]>) {
    test(`rejects a price ending in ${label}`, () => {
      assert.equal(rejectionOf({ ...PLACE, price: `50000000000${suffix}` }).code, "NOT_CANONICAL_INTEGER");
    });
    test(`rejects a price beginning with ${label}`, () => {
      assert.equal(rejectionOf({ ...PLACE, price: `${suffix}50000000000` }).code, "NOT_CANONICAL_INTEGER");
    });
  }
});

describe("administrative command edges", () => {
  test("an unknown administrative property is rejected", () => {
    assert.equal(rejectionOf({ ...CREDIT, override: true }, true).code, "UNKNOWN_PROPERTY");
  });
  test("the maximum allowed credit amount is accepted", () => {
    const r = validateAdminCommand(MARKET, { ...CREDIT, amount: MAX_QUANTITY.toString() });
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.value.amount, MAX_QUANTITY);
  });
  test("a class instance is rejected on the administrative path too", () => {
    assert.equal(rejectionOf(new Date(), true).code, "MALFORMED_COMMAND");
  });
});

describe("alignment against an unevenly dividing tick size", () => {
  // 30000 * 10000 = 3*10^8, divisible by 10^8, but 30000 does not divide
  // MAX_PRICE evenly - so the highest usable price is below MAX_PRICE.
  const UNEVEN = createMarket({
    base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
    tickSize: 30_000n, lotSize: 10_000n,
  });

  test("a raw MAX_PRICE is rejected because it is misaligned", () => {
    const r = validateTradingCommand(UNEVEN, { ...PLACE, price: MAX_PRICE.toString() });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "TICK_MISALIGNED");
  });

  test("the highest valid aligned price is accepted", () => {
    const r = validateTradingCommand(UNEVEN, { ...PLACE, price: UNEVEN.maxAlignedPrice.toString() });
    assert.equal(r.ok, true);
    if (r.ok && r.value.kind === "place") assert.equal(r.value.price, UNEVEN.maxAlignedPrice);
  });

  test("one tick above the highest aligned price is out of bounds", () => {
    const r = validateTradingCommand(UNEVEN, { ...PLACE, price: (UNEVEN.maxAlignedPrice + 30_000n).toString() });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.code, "OUT_OF_BOUNDS");
  });
});

describe("market configuration follows the same input contract", () => {
  const VALID_CFG = { base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6, tickSize: 10_000n, lotSize: 10_000n };

  test("a class instance configuration is rejected", () => {
    class Cfg {
      public base = "BTC"; public quote = "USDT";
      public baseDecimals = 8; public quoteDecimals = 6;
      public tickSize = 10_000n; public lotSize = 10_000n;
    }
    assert.throws(() => createMarket(new Cfg()), /NOT_AN_OBJECT/);
  });

  test("a null-prototype configuration is accepted", () => {
    const o = Object.create(null) as Record<string, unknown>;
    Object.assign(o, VALID_CFG);
    assert.equal(createMarket(o).base, "BTC");
  });

  test("a configuration inheriting its fields is rejected as out of contract", () => {
    const child = Object.create(VALID_CFG) as Record<string, unknown>;
    assert.throws(() => createMarket(child), /NOT_AN_OBJECT/);
  });

  test("a getter in the configuration is rejected without being executed", () => {
    let executed = false;
    const o = { ...VALID_CFG, get tickSize(): bigint { executed = true; throw new Error("boom"); } };
    assert.throws(() => createMarket(o), /NOT_AN_OBJECT/);
    assert.equal(executed, false, "the getter must never run");
  });
});
