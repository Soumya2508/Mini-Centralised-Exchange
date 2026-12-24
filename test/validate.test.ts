import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createMarket, MAX_PRICE, MAX_QUANTITY } from "../src/domain/units.js";
import { validateTradingCommand, validateAdminCommand } from "../src/domain/validate.js";
import type { RejectionCode } from "../src/domain/validate.js";

const MARKET = createMarket({
  base: "BTC", quote: "USDT",
  baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});

const PLACE = { kind: "place", userId: 1, side: "buy", price: "50000000000", quantity: "1000000" } as const;
const CANCEL = { kind: "cancel", userId: 1, orderId: 7 } as const;
const CREDIT = { kind: "credit", userId: 1, asset: "USDT", amount: "1000000000" } as const;

type Validator = (raw: unknown) => { ok: boolean; code?: RejectionCode; field?: string };

const trading: Validator = (raw) => validateTradingCommand(MARKET, raw);
const admin: Validator = (raw) => validateAdminCommand(MARKET, raw);

function expectReject(v: Validator, raw: unknown, code: RejectionCode, label: string): void {
  const r = v(raw);
  assert.equal(r.ok, false, `${label}: expected rejection, got acceptance`);
  assert.equal(r.code, code, `${label}: expected ${code}, got ${r.code}`);
}

function expectAccept(v: Validator, raw: unknown, label: string): void {
  const r = v(raw);
  assert.equal(r.ok, true, `${label}: expected acceptance, got ${r.code}`);
}

// ---------------------------------------------------------------------------

describe("accepted commands", () => {
  test("a valid place command", () => {
    const r = validateTradingCommand(MARKET, PLACE);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.value.kind, "place");
    assert.equal(r.value.userId, 1);
    if (r.value.kind !== "place") return;
    assert.equal(r.value.side, "buy");
    assert.equal(r.value.price, 50_000_000_000n);
    assert.equal(r.value.quantity, 1_000_000n);
  });

  test("a valid cancel command", () => {
    const r = validateTradingCommand(MARKET, CANCEL);
    assert.equal(r.ok, true);
    if (!r.ok || r.value.kind !== "cancel") return;
    assert.equal(r.value.orderId, 7);
  });

  test("a valid credit command", () => {
    const r = validateAdminCommand(MARKET, CREDIT);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.value.asset, "USDT");
    assert.equal(r.value.amount, 1_000_000_000n);
  });

  test("a sell side is accepted", () => expectAccept(trading, { ...PLACE, side: "sell" }, "sell"));
  test("the base asset is a valid credit asset", () => expectAccept(admin, { ...CREDIT, asset: "BTC" }, "BTC credit"));
});

describe("the validated result is frozen and does not alias its input", () => {
  test("the returned command is frozen", () => {
    const r = validateTradingCommand(MARKET, { ...PLACE });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(Object.isFrozen(r.value), true);
    assert.throws(() => { (r.value as { userId: number }).userId = 99; }, TypeError);
  });

  test("mutating the untrusted input afterwards does not change the result", () => {
    const mutable: Record<string, unknown> = { ...PLACE };
    const r = validateTradingCommand(MARKET, mutable);
    assert.equal(r.ok, true);
    if (!r.ok || r.value.kind !== "place") return;
    mutable["userId"] = 999;
    mutable["price"] = "1";
    mutable["side"] = "sell";
    assert.equal(r.value.userId, 1);
    assert.equal(r.value.price, 50_000_000_000n);
    assert.equal(r.value.side, "buy");
  });
});

describe("command envelope", () => {
  for (const [label, value] of [
    ["null", null], ["undefined", undefined], ["a string", "place"], ["a number", 1],
    ["a boolean", true], ["an array", [PLACE]], ["a bigint", 1n],
  ] as ReadonlyArray<readonly [string, unknown]>) {
    test(`rejects ${label} as a command`, () => expectReject(trading, value, "MALFORMED_COMMAND", label));
  }

  test("rejects a missing kind", () => expectReject(trading, { userId: 1 }, "MISSING_FIELD", "no kind"));
  test("rejects an unsupported discriminator", () => expectReject(trading, { kind: "transfer" }, "UNKNOWN_COMMAND", "transfer"));
  test("rejects a non-string discriminator", () => expectReject(trading, { kind: 7 }, "UNKNOWN_COMMAND", "numeric kind"));
  test("rejects a bigint discriminator without throwing", () => expectReject(trading, { kind: 1n }, "UNKNOWN_COMMAND", "bigint kind"));
  test("rejects a symbol discriminator without throwing", () => expectReject(trading, { kind: Symbol("place") }, "UNKNOWN_COMMAND", "symbol kind"));
  test("rejects a bigint side without throwing", () => expectReject(trading, { ...PLACE, side: 1n }, "INVALID_SIDE", "bigint side"));
});

describe("administrative and trading paths are separate", () => {
  test("credit cannot be submitted through the trading path", () => {
    expectReject(trading, CREDIT, "WRONG_ENTRY_POINT", "credit via trading");
  });
  test("place cannot be submitted through the administrative path", () => {
    expectReject(admin, PLACE, "WRONG_ENTRY_POINT", "place via admin");
  });
  test("cancel cannot be submitted through the administrative path", () => {
    expectReject(admin, CANCEL, "WRONG_ENTRY_POINT", "cancel via admin");
  });
});

describe("unknown properties are rejected, not ignored", () => {
  test("an extra property on place", () => expectReject(trading, { ...PLACE, isAdmin: true }, "UNKNOWN_PROPERTY", "place extra"));
  test("an extra property on cancel", () => expectReject(trading, { ...CANCEL, force: 1 }, "UNKNOWN_PROPERTY", "cancel extra"));
  test("an extra property on credit", () => expectReject(admin, { ...CREDIT, reason: "x" }, "UNKNOWN_PROPERTY", "credit extra"));
  test("a prototype-shaped key is still an unknown property", () => {
    expectReject(trading, { ...PLACE, constructor: 1 }, "UNKNOWN_PROPERTY", "constructor key");
  });
});

describe("missing required fields", () => {
  for (const field of ["userId", "side", "price", "quantity"]) {
    test(`place without ${field}`, () => {
      const o: Record<string, unknown> = { ...PLACE };
      delete o[field];
      expectReject(trading, o, "MISSING_FIELD", field);
    });
  }
  test("cancel without orderId", () => expectReject(trading, { kind: "cancel", userId: 1 }, "MISSING_FIELD", "orderId"));
  test("credit without asset", () => expectReject(admin, { kind: "credit", userId: 1, amount: "1" }, "MISSING_FIELD", "asset"));
  test("credit without amount", () => expectReject(admin, { kind: "credit", userId: 1, asset: "USDT" }, "MISSING_FIELD", "amount"));
});

describe("identifier validation", () => {
  const cases: ReadonlyArray<readonly [string, unknown, boolean]> = [
    ["1", 1, true],
    ["Number.MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER, true],
    ["0", 0, false],
    ["-1", -1, false],
    ["fractional 1.5", 1.5, false],
    ["NaN", Number.NaN, false],
    ["Infinity", Number.POSITIVE_INFINITY, false],
    ["-Infinity", Number.NEGATIVE_INFINITY, false],
    ["Number.MAX_SAFE_INTEGER + 1", Number.MAX_SAFE_INTEGER + 1, false],
    ["the string \"1\"", "1", false],
    ["true", true, false],
    ["null", null, false],
    ["undefined", undefined, false],
    ["a bigint", 1n, false],
    ["an array", [1], false],
    ["an object", { v: 1 }, false],
  ];

  for (const [label, value, shouldAccept] of cases) {
    test(`userId ${label} is ${shouldAccept ? "accepted" : "rejected"}`, () => {
      if (shouldAccept) expectAccept(trading, { ...PLACE, userId: value }, label);
      else expectReject(trading, { ...PLACE, userId: value }, "INVALID_USER_ID", label);
    });
    test(`orderId ${label} is ${shouldAccept ? "accepted" : "rejected"}`, () => {
      if (shouldAccept) expectAccept(trading, { ...CANCEL, orderId: value }, label);
      else expectReject(trading, { ...CANCEL, orderId: value }, "INVALID_ORDER_ID", label);
    });
  }
});

describe("side validation", () => {
  for (const [label, value] of [
    ["BUY upper case", "BUY"], ["Buy mixed case", "Buy"], ["long", "buy "],
    ["empty", ""], ["a number", 0], ["null", null], ["undefined", undefined],
    ["true", true], ["an array", ["buy"]],
  ] as ReadonlyArray<readonly [string, unknown]>) {
    test(`rejects side ${label}`, () => expectReject(trading, { ...PLACE, side: value }, "INVALID_SIDE", label));
  }
});

describe("asset validation", () => {
  for (const [label, value] of [
    ["an unconfigured symbol", "ETH"], ["lower case base", "btc"], ["empty", ""],
    ["a number", 1], ["null", null], ["undefined", undefined], ["an object", {}],
  ] as ReadonlyArray<readonly [string, unknown]>) {
    test(`rejects asset ${label}`, () => expectReject(admin, { ...CREDIT, asset: value }, "UNKNOWN_ASSET", label));
  }
});

describe("financial values: wrong runtime type", () => {
  for (const [label, value] of [
    ["a JSON number", 50000000000],
    ["a float", 1.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a bigint", 50_000_000_000n],
    ["true", true],
    ["null", null],
    ["undefined", undefined],
    ["an array", ["50000000000"]],
    ["an object", { value: "50000000000" }],
  ] as ReadonlyArray<readonly [string, unknown]>) {
    test(`rejects a price that is ${label}`, () => expectReject(trading, { ...PLACE, price: value }, "NOT_A_STRING", label));
    test(`rejects a quantity that is ${label}`, () => expectReject(trading, { ...PLACE, quantity: value }, "NOT_A_STRING", label));
    test(`rejects an amount that is ${label}`, () => expectReject(admin, { ...CREDIT, amount: value }, "NOT_A_STRING", label));
  }
});

describe("financial values: non-canonical strings", () => {
  for (const [label, value] of [
    ["empty string", ""],
    ["leading zero", "0100000000"],
    ["explicit plus", "+100000000"],
    ["negative", "-100000000"],
    ["decimal notation", "1000000.00"],
    ["exponent notation", "1e9"],
    ["capital exponent", "1E9"],
    ["hexadecimal", "0x10000000"],
    ["leading space", " 100000000"],
    ["trailing space", "100000000 "],
    ["trailing newline", "100000000\n"],
    ["internal space", "100 000000"],
    ["underscore separator", "100_000_000"],
    ["non-ASCII digits", "\u0665\u0660\u0660\u0660"],
    ["a word", "fifty"],
    ["comma separator", "100,000,000"],
  ] as ReadonlyArray<readonly [string, string]>) {
    test(`rejects a price with ${label}`, () => expectReject(trading, { ...PLACE, price: value }, "NOT_CANONICAL_INTEGER", label));
  }
});

describe("financial values: positivity and bounds", () => {
  test("rejects a zero price", () => expectReject(trading, { ...PLACE, price: "0" }, "MUST_BE_POSITIVE", "zero price"));
  test("rejects a zero quantity", () => expectReject(trading, { ...PLACE, quantity: "0" }, "MUST_BE_POSITIVE", "zero quantity"));
  test("rejects a zero credit amount", () => expectReject(admin, { ...CREDIT, amount: "0" }, "MUST_BE_POSITIVE", "zero amount"));

  test("accepts a price exactly at MAX_PRICE", () => {
    expectAccept(trading, { ...PLACE, price: MAX_PRICE.toString() }, "price at bound");
  });
  test("accepts a quantity exactly at MAX_QUANTITY", () => {
    expectAccept(trading, { ...PLACE, quantity: MAX_QUANTITY.toString() }, "quantity at bound");
  });
  test("rejects a price one tick above MAX_PRICE", () => {
    expectReject(trading, { ...PLACE, price: (MAX_PRICE + 10_000n).toString() }, "OUT_OF_BOUNDS", "price over bound");
  });
  test("rejects a quantity one lot above MAX_QUANTITY", () => {
    expectReject(trading, { ...PLACE, quantity: (MAX_QUANTITY + 10_000n).toString() }, "OUT_OF_BOUNDS", "quantity over bound");
  });
  test("rejects a credit amount above MAX_QUANTITY", () => {
    expectReject(admin, { ...CREDIT, amount: (MAX_QUANTITY + 1n).toString() }, "OUT_OF_BOUNDS", "amount over bound");
  });
});

describe("financial values: length cap runs before conversion", () => {
  test("a 40-digit value passes the length cap and is rejected on bounds instead", () => {
    expectReject(trading, { ...PLACE, price: "1".repeat(40) }, "OUT_OF_BOUNDS", "40 digits");
  });
  test("a 41-digit value is rejected as too long", () => {
    expectReject(trading, { ...PLACE, price: "1".repeat(41) }, "VALUE_TOO_LONG", "41 digits");
  });
  test("a one-million-digit value is rejected as too long, not parsed", () => {
    // The code is VALUE_TOO_LONG rather than NOT_CANONICAL_INTEGER, which
    // proves the length check ran before the regex and before BigInt.
    expectReject(trading, { ...PLACE, price: "1".repeat(1_000_000) }, "VALUE_TOO_LONG", "1e6 digits");
  });
});

describe("tick and lot alignment", () => {
  test("rejects a valid integer price that is not a tick multiple", () => {
    expectReject(trading, { ...PLACE, price: "50000000001" }, "TICK_MISALIGNED", "off by one");
  });
  test("rejects a price one below a tick boundary", () => {
    expectReject(trading, { ...PLACE, price: "9999" }, "TICK_MISALIGNED", "9999");
  });
  test("rejects a valid integer quantity that is not a lot multiple", () => {
    expectReject(trading, { ...PLACE, quantity: "1000001" }, "LOT_MISALIGNED", "off by one");
  });
  test("accepts the smallest aligned price and quantity", () => {
    expectAccept(trading, { ...PLACE, price: "10000", quantity: "10000" }, "one tick, one lot");
  });
  test("a credit amount has no alignment requirement", () => {
    // Credits are denominated in the asset's own smallest units, not in lots.
    expectAccept(admin, { ...CREDIT, amount: "1" }, "one quote unit");
  });
});

describe("no malformed input produces an unhandled exception", () => {
  test("a wide matrix of hostile inputs all return rejections", () => {
    const hostile: ReadonlyArray<unknown> = [
      null, undefined, 0, 1, -1, Number.NaN, Number.POSITIVE_INFINITY, "", "x", true, false,
      [], [1, 2], {}, { kind: null }, { kind: {} }, { kind: [] },
      { kind: "place" }, { kind: "cancel" }, { kind: "credit" },
      { kind: "place", userId: null, side: null, price: null, quantity: null },
      { kind: "place", userId: {}, side: [], price: {}, quantity: [] },
      { kind: "cancel", userId: Number.NaN, orderId: Number.NaN },
      { kind: "credit", userId: -0, asset: 0, amount: 0 },
      Object.create(null) as unknown,
      new Date(),
      Symbol("x") as unknown,
      () => undefined,
    ];
    for (const [i, input] of hostile.entries()) {
      for (const v of [trading, admin]) {
        // String() itself throws on a null-prototype object, so the label is
        // built from the index rather than the value.
        const r = v(input);
        assert.equal(r.ok, false, `expected rejection for hostile input #${i}`);
        assert.equal(typeof r.code, "string");
      }
    }
  });
});
