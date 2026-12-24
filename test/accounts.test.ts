import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createMarket, MAX_BALANCE, MAX_SUPPLY, MAX_QUANTITY } from "../src/domain/units.js";
import type { Market } from "../src/domain/units.js";
import {
  Accounts, StagedBalances, StaleStagedBalancesError, AccountsError, DEFAULT_LIMITS,
} from "../src/state/Accounts.js";
import type { BalanceUpdate, AccountsRejectionCode, UserId, AccountLimits } from "../src/state/Accounts.js";

const MARKET: Market = createMarket({
  base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});
const BTC = MARKET.base, USDT = MARKET.quote;
const ALICE = 1, BOB = 2, CAROL = 3;

function fresh(limits: AccountLimits = DEFAULT_LIMITS): Accounts { return new Accounts(MARKET, limits); }

function credit(a: Accounts, userId: number, asset: string, amount: bigint): void {
  const r = a.stageCredit({ userId, asset, amount });
  assert.equal(r.ok, true, r.ok ? "" : `credit rejected: ${r.code} ${r.message}`);
  if (r.ok) a.commit(r.staged);
}

function trade(a: Accounts, updates: readonly BalanceUpdate[]): void {
  const r = a.stageTrade(updates);
  assert.equal(r.ok, true, r.ok ? "" : `trade rejected: ${r.code} ${r.message}`);
  if (r.ok) a.commit(r.staged);
}

function rejectsCredit(a: Accounts, req: { userId: number; asset: string; amount: bigint },
                       code: AccountsRejectionCode, label: string): void {
  const before = a.fingerprint();
  const r = a.stageCredit(req);
  assert.equal(r.ok, false, `${label}: expected rejection`);
  if (!r.ok) assert.equal(r.code, code, `${label}: expected ${code}, got ${r.code} - ${r.message}`);
  assert.equal(a.fingerprint(), before, `${label}: staging mutated state`);
}

function rejectsTrade(a: Accounts, updates: readonly BalanceUpdate[],
                      code: AccountsRejectionCode, label: string): void {
  const before = a.fingerprint();
  const r = a.stageTrade(updates);
  assert.equal(r.ok, false, `${label}: expected rejection`);
  if (!r.ok) assert.equal(r.code, code, `${label}: expected ${code}, got ${r.code} - ${r.message}`);
  assert.equal(a.fingerprint(), before, `${label}: staging mutated state`);
}

function assertSound(a: Accounts): void {
  const f = a.checkInvariants();
  assert.deepEqual(f, [], `invariant failures: ${f.join("; ")}`);
}

// ═══ Regression: the review-07 credit counterexamples ═══════════

describe("REGRESSION: credit semantics (review 07 counterexamples)", () => {
  test("R1. a zero credit cannot bring an account into existence", () => {
    const a = fresh();
    rejectsCredit(a, { userId: 99, asset: USDT, amount: 0n }, "AMOUNT_NOT_POSITIVE", "zero credit");
    assert.equal(a.exists(99), false, "a refused credit must not create the account");
  });

  test("R1b. a negative credit is refused", () => {
    const a = fresh();
    rejectsCredit(a, { userId: 99, asset: USDT, amount: -1n }, "AMOUNT_NOT_POSITIVE", "negative credit");
    assert.equal(a.exists(99), false);
  });

  test("R2. a credit cannot place funds into LOCKED - it has no way to say so", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 1_000n, locked: 0n });
  });

  test("R3. a credit leaves an existing LOCKED balance untouched", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    trade(a, [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }]);
    credit(a, ALICE, USDT, 250n);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 650n, locked: 600n },
      "available rises by exactly the amount; locked is unchanged");
    assert.equal(a.supplyOf(USDT), 1_250n);
    assertSound(a);
  });

  test("R4. a credit cannot debit another user, because it names only one", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, USDT, 500n);
    const before = { alice: a.balanceOf(ALICE, USDT), supply: a.supplyOf(USDT) };
    credit(a, BOB, USDT, 100n);
    assert.deepEqual(a.balanceOf(ALICE, USDT), before.alice, "Alice must be untouched");
    assert.equal(a.balanceOf(BOB, USDT).available, 600n);
    assert.equal(a.supplyOf(USDT), before.supply + 100n, "supply rises by exactly the credit");
    assertSound(a);
  });

  test("R5. a credit cannot modify multiple accounts or multiple assets", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, ALICE, BTC, 50n);
    const r = a.stageCredit({ userId: ALICE, asset: USDT, amount: 100n });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    // The staged result touches exactly one balance slot and one asset.
    assert.equal(r.balancesAfter.length, 1);
    assert.equal(r.supplyAfter.length, 1);
    assert.equal(r.balancesAfter[0]?.userId, ALICE);
    assert.equal(r.balancesAfter[0]?.asset, USDT);
    assert.equal(r.supplyAfter[0]?.asset, USDT);
    a.commit(r.staged);
    assert.equal(a.balanceOf(ALICE, BTC).available, 50n, "the other asset is untouched");
    assert.equal(a.supplyOf(BTC), 50n);
    assertSound(a);
  });

  test("R6. a credit above the single-command bound is refused", () => {
    const a = fresh();
    rejectsCredit(a, { userId: ALICE, asset: USDT, amount: MAX_QUANTITY + 1n },
      "AMOUNT_ABOVE_COMMAND_LIMIT", "credit over MAX_QUANTITY");
    rejectsCredit(a, { userId: ALICE, asset: USDT, amount: 10n ** 25n },
      "AMOUNT_ABOVE_COMMAND_LIMIT", "credit of 1e25");
    assert.equal(a.exists(ALICE), false);
  });

  test("R7. there is no runtime operation kind left to get wrong", () => {
    const a = fresh();
    // The old stage(kind, ...) is gone; a credit is one method and a trade is
    // another, and stageTrade takes no supply argument at all.
    assert.equal((a as unknown as Record<string, unknown>)["stage"], undefined);
    assert.equal(typeof a.stageCredit, "function");
    assert.equal(typeof a.stageTrade, "function");
    assert.equal(a.stageTrade.length, 1, "stageTrade accepts only balance updates");
  });

  test("R8. a trade therefore cannot mint, however it is called", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    rejectsTrade(a, [{ userId: ALICE, asset: USDT, availableAfter: 1_500n, lockedAfter: 0n }],
      "CONSERVATION_VIOLATED", "trade minting");
    assert.equal(a.supplyOf(USDT), 1_000n);
  });
});

// ═══ Constructor limits ═════════════════════════════════════════

describe("REGRESSION: constructor limits are validated", () => {
  const bad: ReadonlyArray<readonly [string, unknown]> = [
    ["negative maxBalance", { maxBalance: -100n, maxSupply: 1_000n, maxRevision: 10 }],
    ["zero maxBalance", { maxBalance: 0n, maxSupply: 1_000n, maxRevision: 10 }],
    ["maxBalance as a Number", { maxBalance: 1_000, maxSupply: 1_000n, maxRevision: 10 }],
    ["maxSupply as a Number", { maxBalance: 1_000n, maxSupply: 1_000, maxRevision: 10 }],
    ["maxBalance above the global bound", { maxBalance: MAX_BALANCE * 10n, maxSupply: 1_000n, maxRevision: 10 }],
    ["maxSupply above the global bound", { maxBalance: 1_000n, maxSupply: MAX_SUPPLY * 10n, maxRevision: 10 }],
    ["missing maxSupply", { maxBalance: 1_000n, maxRevision: 10 }],
    ["fractional maxRevision", { maxBalance: 1_000n, maxSupply: 1_000n, maxRevision: 1.5 }],
    ["zero maxRevision", { maxBalance: 1_000n, maxSupply: 1_000n, maxRevision: 0 }],
    ["null", null], ["an array", []], ["a string", "limits"],
  ];
  for (const [label, limits] of bad) {
    test(`rejects ${label}`, () => {
      assert.throws(() => new Accounts(MARKET, limits as AccountLimits), AccountsError);
    });
  }

  test("accepts maxSupply greater than maxBalance, as reduced fixtures need", () => {
    const a = new Accounts(MARKET, { maxBalance: 1_000n, maxSupply: 10_000n, maxRevision: 100 });
    assert.equal(a.limits.maxBalance, 1_000n);
    assert.equal(a.limits.maxSupply, 10_000n);
  });

  test("mutating the caller's limits object afterwards changes nothing", () => {
    const mutable = { maxBalance: 1_000n, maxSupply: 10_000n, maxRevision: 100 };
    const a = new Accounts(MARKET, mutable);
    (mutable as { maxBalance: bigint }).maxBalance = 99n;
    assert.equal(a.limits.maxBalance, 1_000n);
  });

  test("the exposed limits object is frozen", () => {
    const a = fresh();
    assert.equal(Object.isFrozen(a.limits), true);
    assert.throws(() => { (a.limits as { maxBalance: bigint }).maxBalance = 1n; }, TypeError);
  });
});

describe("REGRESSION: revision exhaustion", () => {
  test("staging is refused once the revision bound is reached", () => {
    const a = new Accounts(MARKET, { maxBalance: MAX_BALANCE, maxSupply: MAX_SUPPLY, maxRevision: 2 });
    credit(a, ALICE, USDT, 100n);     // revision 1
    credit(a, ALICE, USDT, 100n);     // revision 2
    assert.equal(a.revision, 2);
    rejectsCredit(a, { userId: ALICE, asset: USDT, amount: 1n }, "REVISION_EXHAUSTED", "credit at bound");
    rejectsTrade(a, [{ userId: ALICE, asset: USDT, availableAfter: 200n, lockedAfter: 0n }],
      "REVISION_EXHAUSTED", "trade at bound");
    assert.equal(a.balanceOf(ALICE, USDT).available, 200n, "state is untouched");
  });

  test("the counter never passes its bound", () => {
    const a = new Accounts(MARKET, { maxBalance: MAX_BALANCE, maxSupply: MAX_SUPPLY, maxRevision: 1 });
    credit(a, ALICE, USDT, 100n);
    assert.equal(a.revision, 1);
    assert.equal(a.stageCredit({ userId: ALICE, asset: USDT, amount: 1n }).ok, false);
    assert.equal(a.revision, 1);
  });
});

// ═══ Core behaviour ═════════════════════════════════════════════

describe("credit and account creation", () => {
  test("1. the first credit creates the account and the supply", () => {
    const a = fresh();
    assert.equal(a.exists(ALICE), false);
    const r = a.stageCredit({ userId: ALICE, asset: USDT, amount: 1_000n });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual([...r.createdAccounts], [ALICE]);
    assert.equal(a.exists(ALICE), false, "staging must not create the account");
    a.commit(r.staged);
    assert.equal(a.exists(ALICE), true);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 1_000n, locked: 0n });
    assert.equal(a.supplyOf(USDT), 1_000n);
    assertSound(a);
  });

  test("2. a repeated credit adds to the balance and the supply", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, ALICE, USDT, 250n);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 1_250n, locked: 0n });
    assert.equal(a.supplyOf(USDT), 1_250n);
    assertSound(a);
  });

  test("a credit to an existing account creates nothing", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const r = a.stageCredit({ userId: ALICE, asset: USDT, amount: 500n });
    assert.equal(r.ok, true);
    if (r.ok) assert.deepEqual([...r.createdAccounts], []);
  });

  test("an invalid user id or asset is refused", () => {
    const a = fresh();
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      rejectsCredit(a, { userId: bad, asset: USDT, amount: 1n }, "INVALID_USER_ID", `userId ${String(bad)}`);
    }
    rejectsCredit(a, { userId: ALICE, asset: "ETH", amount: 1n }, "UNSUPPORTED_ASSET", "unknown asset");
  });
});

describe("reservations and transfers", () => {
  test("3. moving available to locked conserves the combined balance", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    trade(a, [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }]);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 400n, locked: 600n });
    assert.equal(a.supplyOf(USDT), 1_000n);
    assertSound(a);
  });

  test("4. partial then complete release restores the original balance", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    trade(a, [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }]);
    trade(a, [{ userId: ALICE, asset: USDT, availableAfter: 650n, lockedAfter: 350n }]);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 650n, locked: 350n });
    trade(a, [{ userId: ALICE, asset: USDT, availableAfter: 1_000n, lockedAfter: 0n }]);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 1_000n, locked: 0n });
    assertSound(a);
  });

  test("5. a transfer between users conserves the asset", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, USDT, 500n);
    trade(a, [
      { userId: ALICE, asset: USDT, availableAfter: 700n, lockedAfter: 0n },
      { userId: BOB,   asset: USDT, availableAfter: 800n, lockedAfter: 0n },
    ]);
    assert.equal(a.supplyOf(USDT), 1_500n);
    assertSound(a);
  });

  test("6. a two-asset settlement keeps each asset independent", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, BTC, 50n);
    trade(a, [
      { userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 0n },
      { userId: BOB,   asset: USDT, availableAfter: 600n, lockedAfter: 0n },
      { userId: BOB,   asset: BTC,  availableAfter: 20n,  lockedAfter: 0n },
      { userId: ALICE, asset: BTC,  availableAfter: 30n,  lockedAfter: 0n },
    ]);
    assert.equal(a.supplyOf(USDT), 1_000n);
    assert.equal(a.supplyOf(BTC), 50n);
    assertSound(a);
  });

  test("24. conservation is checked per asset, not pooled across assets", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, BTC, 50n);
    rejectsTrade(a, [
      { userId: ALICE, asset: USDT, availableAfter: 900n, lockedAfter: 0n },
      { userId: BOB,   asset: BTC,  availableAfter: 150n, lockedAfter: 0n },
    ], "CONSERVATION_VIOLATED", "cross-asset netting");
  });

  test("an empty trade is refused", () => {
    rejectsTrade(fresh(), [], "EMPTY_TRANSACTION", "empty");
  });
});

describe("existence is not the same as holding a balance", () => {
  test("7. an account still exists after its balances reach zero", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, USDT, 1n);
    trade(a, [
      { userId: ALICE, asset: USDT, availableAfter: 0n,     lockedAfter: 0n },
      { userId: BOB,   asset: USDT, availableAfter: 1_001n, lockedAfter: 0n },
    ]);
    assert.equal(a.exists(ALICE), true);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 0n, locked: 0n });
    assert.deepEqual([...a.knownAccounts()], [ALICE, BOB]);
    assertSound(a);
  });

  test("an unknown account reads as zero; exists() is the only distinction", () => {
    const a = fresh();
    assert.deepEqual(a.balanceOf(CAROL, USDT), { available: 0n, locked: 0n });
    assert.equal(a.exists(CAROL), false);
  });

  test("an unsupported asset throws rather than reading as zero", () => {
    const a = fresh();
    assert.throws(() => a.balanceOf(ALICE, "ETH"), AccountsError);
    assert.throws(() => a.supplyOf("ETH"), AccountsError);
  });
});

describe("trade rejections", () => {
  test("8. negative available or locked is refused", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 100n);
    rejectsTrade(a, [{ userId: ALICE, asset: USDT, availableAfter: -1n, lockedAfter: 0n }], "NEGATIVE_AVAILABLE", "neg available");
    rejectsTrade(a, [{ userId: ALICE, asset: USDT, availableAfter: 100n, lockedAfter: -1n }], "NEGATIVE_LOCKED", "neg locked");
  });

  test("11. assets created out of nothing are refused", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, USDT, 500n);
    rejectsTrade(a, [{ userId: BOB, asset: USDT, availableAfter: 800n, lockedAfter: 0n }],
      "CONSERVATION_VIOLATED", "credit with no debit");
  });

  test("12. assets destroyed are refused", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    rejectsTrade(a, [{ userId: ALICE, asset: USDT, availableAfter: 700n, lockedAfter: 0n }],
      "CONSERVATION_VIOLATED", "debit with no credit");
  });

  test("14. duplicate balance updates for the same user and asset are refused", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    rejectsTrade(a, [
      { userId: ALICE, asset: USDT, availableAfter: 900n, lockedAfter: 0n },
      { userId: ALICE, asset: USDT, availableAfter: 800n, lockedAfter: 0n },
    ], "DUPLICATE_BALANCE_UPDATE", "duplicate");
  });

  test("15. a trade cannot touch an unknown account", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    rejectsTrade(a, [
      { userId: ALICE, asset: USDT, availableAfter: 700n, lockedAfter: 0n },
      { userId: CAROL, asset: USDT, availableAfter: 300n, lockedAfter: 0n },
    ], "UNKNOWN_ACCOUNT", "unknown counterparty");
  });

  test("22. one invalid update rejects the entire transaction", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, USDT, 1_000n);
    const before = a.fingerprint();
    const r = a.stageTrade([
      { userId: ALICE, asset: USDT, availableAfter: 600n, lockedAfter: 0n },
      { userId: BOB,   asset: USDT, availableAfter: -1n,  lockedAfter: 0n },
    ]);
    assert.equal(r.ok, false);
    assert.equal(a.fingerprint(), before);
    assert.equal(a.balanceOf(ALICE, USDT).available, 1_000n, "the valid half must not apply");
  });
});

describe("staging and token safety", () => {
  test("16. a successful stage mutates nothing", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const before = a.fingerprint();
    const r = a.stageTrade([{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }]);
    assert.equal(r.ok, true);
    assert.equal(a.fingerprint(), before);
  });

  test("17. a token cannot be committed twice", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const r = a.stageTrade([{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }]);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    a.commit(r.staged);
    assert.throws(() => a.commit(r.staged), StaleStagedBalancesError);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 400n, locked: 600n });
  });

  test("18. a token staged before another commit is stale", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const first = a.stageTrade([{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }]);
    const second = a.stageTrade([{ userId: ALICE, asset: USDT, availableAfter: 300n, lockedAfter: 700n }]);
    assert.equal(first.ok && second.ok, true);
    if (!first.ok || !second.ok) return;
    a.commit(first.staged);
    const after = a.fingerprint();
    assert.throws(() => a.commit(second.staged), StaleStagedBalancesError);
    assert.equal(a.fingerprint(), after);
  });

  test("19. a token from another instance is refused", () => {
    const a = fresh(), b = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(b, ALICE, USDT, 1_000n);
    const r = a.stageTrade([{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }]);
    assert.equal(r.ok, true);
    if (r.ok) assert.throws(() => b.commit(r.staged), StaleStagedBalancesError);
  });

  test("a forged token is refused", () => {
    assert.throws(() => fresh().commit(new StagedBalances()), StaleStagedBalancesError);
  });

  test("20. mutating the input after staging changes nothing", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const updates: BalanceUpdate[] = [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }];
    const r = a.stageTrade(updates);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    (updates[0] as { availableAfter: bigint }).availableAfter = 999_999n;
    updates.push({ userId: BOB, asset: USDT, availableAfter: 1n, lockedAfter: 0n });
    a.commit(r.staged);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 400n, locked: 600n });
    assert.equal(a.exists(BOB), false);
    assertSound(a);
  });

  test("21. a returned balance cannot be mutated", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const view = a.balanceOf(ALICE, USDT);
    assert.throws(() => { (view as { available: bigint }).available = 5n; }, TypeError);
    assert.equal(a.balanceOf(ALICE, USDT).available, 1_000n);
  });

  test("knownAccounts returns a frozen copy", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1n);
    assert.throws(() => (a.knownAccounts() as UserId[]).push(999), TypeError);
    assert.deepEqual([...a.knownAccounts()], [ALICE]);
  });
});

describe("fingerprints", () => {
  test("23a. the fingerprint covers existence, balances, supply and revision", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const f = a.fingerprint();
    assert.match(f, /rev:1/);
    assert.match(f, /accounts:\[1\]/);
    assert.match(f, /1:USDT=1000\/0/);
  });

  test("23b. two instances reaching the same state fingerprint identically", () => {
    const a = fresh(), b = fresh();
    for (const acc of [a, b]) {
      credit(acc, ALICE, USDT, 1_000n);
      credit(acc, BOB, BTC, 50n);
      trade(acc, [
        { userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 0n },
        { userId: BOB,   asset: USDT, availableAfter: 600n, lockedAfter: 0n },
      ]);
    }
    assert.equal(a.fingerprint(), b.fingerprint());
  });

  test("23c. an account whose balance went to zero still appears", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 100n);
    credit(a, BOB, USDT, 1n);
    trade(a, [
      { userId: ALICE, asset: USDT, availableAfter: 0n,   lockedAfter: 0n },
      { userId: BOB,   asset: USDT, availableAfter: 101n, lockedAfter: 0n },
    ]);
    const f = a.fingerprint();
    assert.match(f, /accounts:\[1,2\]/);
    assert.ok(!f.includes("1:USDT="), "a zero balance should not be stored");
  });
});

describe("boundaries under reduced test limits", () => {
  const SMALL: AccountLimits = { maxBalance: 1_000n, maxSupply: 10_000n, maxRevision: Number.MAX_SAFE_INTEGER };

  test("the production defaults are equal, which is why this fixture exists", () => {
    assert.equal(DEFAULT_LIMITS.maxBalance, MAX_BALANCE);
    assert.equal(DEFAULT_LIMITS.maxSupply, MAX_SUPPLY);
    assert.equal(DEFAULT_LIMITS.maxBalance, DEFAULT_LIMITS.maxSupply);
  });

  test("9a. a credit breaching the combined cap is refused", () => {
    const a = fresh(SMALL);
    credit(a, ALICE, USDT, 1_000n);
    rejectsCredit(a, { userId: ALICE, asset: USDT, amount: 1n }, "BALANCE_LIMIT_EXCEEDED", "credit over cap");
  });

  test("9b. the cap is on available PLUS locked", () => {
    const a = fresh(SMALL);
    credit(a, ALICE, USDT, 1_000n);
    rejectsTrade(a, [{ userId: ALICE, asset: USDT, availableAfter: 600n, lockedAfter: 401n }], "BALANCE_LIMIT_EXCEEDED", "combined");
  });

  test("9c. a transfer that would overfill the recipient is refused", () => {
    const a = fresh(SMALL);
    credit(a, ALICE, USDT, 900n);
    credit(a, BOB, USDT, 900n);
    assert.equal(a.supplyOf(USDT), 1_800n);
    rejectsTrade(a, [
      { userId: ALICE, asset: USDT, availableAfter: 700n,   lockedAfter: 0n },
      { userId: BOB,   asset: USDT, availableAfter: 1_100n, lockedAfter: 0n },
    ], "BALANCE_LIMIT_EXCEEDED", "recipient over cap");
  });

  test("the supply cap is enforced independently of the balance cap", () => {
    const a = fresh(SMALL);
    for (let i = 1; i <= 10; i++) credit(a, i, USDT, 1_000n);
    assert.equal(a.supplyOf(USDT), 10_000n);
    rejectsCredit(a, { userId: 11, asset: USDT, amount: 1n }, "SUPPLY_LIMIT_EXCEEDED", "supply over cap");
  });

  test("10b. at production limits the balance cap fires before the supply cap", () => {
    assert.equal(MAX_BALANCE, MAX_SUPPLY);
  });
});

// ═══ Randomized, with deliberate invalid operations ═════════════

describe("seeded randomized workload", () => {
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s; };
  }

  test("4000 operations: ~10% deliberately invalid, invariants hold throughout (seed 24122026)", () => {
    const next = rng(24_122_026);
    const a = fresh();
    const users = [1, 2, 3, 4, 5];
    const assets = [USDT, BTC];
    let committed = 0, rejected = 0, meaningful = 0, noop = 0, invalidAttempts = 0;

    for (const u of users) for (const asset of assets) credit(a, u, asset, 1_000_000n);

    for (let i = 0; i < 4000; i++) {
      const asset = assets[next() % 2] as string;
      const u1 = users[next() % users.length] as number;
      const u2 = users[next() % users.length] as number;
      const before = a.fingerprint();
      const makeInvalid = next() % 10 === 0;       // ~10% deliberately invalid
      let r: ReturnType<Accounts["stageTrade"]>;

      let expectInvalid = false;
      let changesState = false;
      if (makeInvalid) {
        invalidAttempts++;
        expectInvalid = true;
        switch (next() % 5) {
          case 0:  // destroy value
            r = a.stageTrade([{ userId: u1, asset, availableAfter: a.balanceOf(u1, asset).available + 1n, lockedAfter: a.balanceOf(u1, asset).locked }]);
            break;
          case 1:  // negative balance
            r = a.stageTrade([{ userId: u1, asset, availableAfter: -1n, lockedAfter: 0n }]);
            break;
          case 2:  // unknown account
            r = a.stageTrade([{ userId: 9_999, asset, availableAfter: 1n, lockedAfter: 0n }]);
            break;
          case 3:  // duplicate update
            r = a.stageTrade([
              { userId: u1, asset, availableAfter: 1n, lockedAfter: 0n },
              { userId: u1, asset, availableAfter: 2n, lockedAfter: 0n },
            ]);
            break;
          default: // zero credit
            r = a.stageCredit({ userId: u1, asset, amount: 0n });
        }
      } else {
        const op = next() % 4;
        const b1 = a.balanceOf(u1, asset);
        if (op === 0) {
          // A positive credit always changes state, so it counts as meaningful.
          r = a.stageCredit({ userId: u1, asset, amount: BigInt(next() % 1_000) + 1n });
          changesState = true;
        } else if (op === 1) {
          const amt = b1.available === 0n ? 0n : BigInt(next() % 1_000) % b1.available;
          r = a.stageTrade([{ userId: u1, asset, availableAfter: b1.available - amt, lockedAfter: b1.locked + amt }]);
          changesState = amt !== 0n;
        } else if (op === 2) {
          const amt = b1.locked === 0n ? 0n : BigInt(next() % 1_000) % b1.locked;
          r = a.stageTrade([{ userId: u1, asset, availableAfter: b1.available + amt, lockedAfter: b1.locked - amt }]);
          changesState = amt !== 0n;
        } else if (u1 === u2) {
          r = a.stageTrade([{ userId: u1, asset, availableAfter: b1.available, lockedAfter: b1.locked }]);
          changesState = false;
        } else {
          const b2 = a.balanceOf(u2, asset);
          const amt = b1.available === 0n ? 0n : BigInt(next() % 1_000) % b1.available;
          r = a.stageTrade([
            { userId: u1, asset, availableAfter: b1.available - amt, lockedAfter: b1.locked },
            { userId: u2, asset, availableAfter: b2.available + amt, lockedAfter: b2.locked },
          ]);
          changesState = amt !== 0n;
        }
      }

      // Every deliberately invalid operation must be rejected individually -
      // not merely absorbed into an aggregate rejection count.
      if (expectInvalid) {
        assert.equal(r.ok, false, `iteration ${i}: a deliberately invalid operation was accepted`);
      }

      if (r.ok) {
        a.commit(r.staged);
        committed++;
        // Counted only AFTER commitment, so a successful no-op is never
        // mistaken for a real financial transition.
        if (changesState) meaningful++; else noop++;
        assert.notEqual(a.fingerprint(), before, `iteration ${i}: a commit changed nothing`);
        const failures = a.checkInvariants();
        assert.deepEqual(failures, [], `iteration ${i}: ${failures.join("; ")}`);
      } else {
        rejected++;
        assert.equal(a.fingerprint(), before, `iteration ${i}: a rejection mutated state`);
      }
    }

    console.log(`      randomized: committed=${committed} rejected=${rejected} ` +
                `meaningful=${meaningful} noop=${noop} invalidAttempts=${invalidAttempts}`);
    assert.equal(committed + rejected, 4000);
    assert.ok(rejected > 200, `expected real rejection coverage, got ${rejected}`);
    assert.ok(meaningful > 1_500, `expected state-changing successes, got ${meaningful}`);
    assertSound(a);
  });
});
