import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { createMarket, MAX_BALANCE, MAX_SUPPLY } from "../src/domain/units.js";
import type { Market } from "../src/domain/units.js";
import {
  Accounts, StagedBalances, StaleStagedBalancesError, AccountsError, DEFAULT_LIMITS,
} from "../src/state/Accounts.js";
import type { BalanceUpdate, SupplyUpdate, AccountsRejectionCode, UserId } from "../src/state/Accounts.js";

const MARKET: Market = createMarket({
  base: "BTC", quote: "USDT",
  baseDecimals: 8, quoteDecimals: 6,
  tickSize: 10_000n, lotSize: 10_000n,
});
const BTC = MARKET.base;
const USDT = MARKET.quote;

const ALICE = 1, BOB = 2, CAROL = 3;

// ── helpers ────────────────────────────────────────────────────

function fresh(limits = DEFAULT_LIMITS): Accounts {
  return new Accounts(MARKET, limits);
}

/** Credit `amount` of `asset` to `user`, asserting success. */
function credit(a: Accounts, user: number, asset: string, amount: bigint): void {
  const before = a.balanceOf(user, asset);
  const r = a.stage("credit",
    [{ userId: user, asset, availableAfter: before.available + amount, lockedAfter: before.locked }],
    [{ asset, supplyAfter: a.supplyOf(asset) + amount }]);
  assert.equal(r.ok, true, r.ok ? "" : `credit rejected: ${r.code} ${r.message}`);
  if (r.ok) a.commit(r.staged);
}

/** Apply a trade-kind update, asserting success. */
function trade(a: Accounts, updates: readonly BalanceUpdate[], supply: readonly SupplyUpdate[] = []): void {
  const r = a.stage("trade", updates, supply);
  assert.equal(r.ok, true, r.ok ? "" : `trade rejected: ${r.code} ${r.message}`);
  if (r.ok) a.commit(r.staged);
}

function expectReject(
  a: Accounts, kind: "trade" | "credit",
  updates: readonly BalanceUpdate[], supply: readonly SupplyUpdate[],
  code: AccountsRejectionCode, label: string,
): void {
  const before = a.fingerprint();
  const r = a.stage(kind, updates, supply);
  assert.equal(r.ok, false, `${label}: expected rejection`);
  if (!r.ok) assert.equal(r.code, code, `${label}: expected ${code}, got ${r.code} - ${r.message}`);
  assert.equal(a.fingerprint(), before, `${label}: staging mutated state`);
}

function assertSound(a: Accounts): void {
  const f = a.checkInvariants();
  assert.deepEqual(f, [], `invariant failures: ${f.join("; ")}`);
}

// ── 1-2: account creation and credit ───────────────────────────

describe("credit and account creation", () => {
  test("1. the first credit creates the account and the supply", () => {
    const a = fresh();
    assert.equal(a.exists(ALICE), false);
    const r = a.stage("credit",
      [{ userId: ALICE, asset: USDT, availableAfter: 1_000n, lockedAfter: 0n }],
      [{ asset: USDT, supplyAfter: 1_000n }]);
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

  test("a second credit to an existing account creates nothing", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const r = a.stage("credit",
      [{ userId: ALICE, asset: USDT, availableAfter: 1_500n, lockedAfter: 0n }],
      [{ asset: USDT, supplyAfter: 1_500n }]);
    assert.equal(r.ok, true);
    if (r.ok) assert.deepEqual([...r.createdAccounts], []);
  });
});

// ── 3-4: reservations ──────────────────────────────────────────

describe("reservations", () => {
  test("3. moving available to locked conserves the combined balance", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    trade(a, [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }]);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 400n, locked: 600n });
    assert.equal(a.supplyOf(USDT), 1_000n);
    assertSound(a);
  });

  test("4a. a partial release returns part of the reservation", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    trade(a, [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }]);
    trade(a, [{ userId: ALICE, asset: USDT, availableAfter: 650n, lockedAfter: 350n }]);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 650n, locked: 350n });
    assertSound(a);
  });

  test("4b. a complete release restores the original available balance", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    trade(a, [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }]);
    trade(a, [{ userId: ALICE, asset: USDT, availableAfter: 1_000n, lockedAfter: 0n }]);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 1_000n, locked: 0n });
    assertSound(a);
  });
});

// ── 5-6: transfers and multiple assets ─────────────────────────

describe("transfers and multiple assets", () => {
  test("5. a transfer between users conserves the asset", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, USDT, 500n);
    trade(a, [
      { userId: ALICE, asset: USDT, availableAfter: 700n, lockedAfter: 0n },
      { userId: BOB,   asset: USDT, availableAfter: 800n, lockedAfter: 0n },
    ]);
    assert.equal(a.balanceOf(ALICE, USDT).available, 700n);
    assert.equal(a.balanceOf(BOB, USDT).available, 800n);
    assert.equal(a.supplyOf(USDT), 1_500n);
    assertSound(a);
  });

  test("6. a two-asset settlement keeps each asset's accounting independent", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, BTC, 50n);
    // Alice pays 600 USDT for 30 BTC.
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

  test("24. conservation is checked per asset, not across assets", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, BTC, 50n);
    // Destroys 100 USDT while creating 100 BTC: the totals would net out if
    // assets were pooled, so this only fails under a per-asset check.
    expectReject(a, "trade", [
      { userId: ALICE, asset: USDT, availableAfter: 900n, lockedAfter: 0n },
      { userId: BOB,   asset: BTC,  availableAfter: 150n, lockedAfter: 0n },
    ], [], "CONSERVATION_VIOLATED", "cross-asset netting");
  });
});

// ── 7: existence versus zero ───────────────────────────────────

describe("existence is not the same as holding a balance", () => {
  test("7. an account still exists after its balances reach zero", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, USDT, 0n + 1n);
    trade(a, [
      { userId: ALICE, asset: USDT, availableAfter: 0n,     lockedAfter: 0n },
      { userId: BOB,   asset: USDT, availableAfter: 1_001n, lockedAfter: 0n },
    ]);
    assert.equal(a.exists(ALICE), true, "existence must survive a zero balance");
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 0n, locked: 0n });
    assert.deepEqual([...a.knownAccounts()], [ALICE, BOB]);
    assertSound(a);
  });

  test("an unknown account reads as zero, and exists() is the only distinction", () => {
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

// ── 8-15: rejections ───────────────────────────────────────────

describe("rejections", () => {
  test("8. a negative available balance is rejected", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 100n);
    expectReject(a, "trade", [{ userId: ALICE, asset: USDT, availableAfter: -1n, lockedAfter: 0n }], [],
      "NEGATIVE_AVAILABLE", "negative available");
  });

  test("8b. a negative locked balance is rejected", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 100n);
    expectReject(a, "trade", [{ userId: ALICE, asset: USDT, availableAfter: 100n, lockedAfter: -1n }], [],
      "NEGATIVE_LOCKED", "negative locked");
  });

  test("10a. a negative credited supply is rejected", () => {
    const a = fresh();
    expectReject(a, "credit", [{ userId: ALICE, asset: USDT, availableAfter: 0n, lockedAfter: 0n }],
      [{ asset: USDT, supplyAfter: -1n }], "NEGATIVE_SUPPLY", "negative supply");
  });

  test("10b. at production limits the BALANCE cap fires before the supply cap", () => {
    // MAX_BALANCE and MAX_SUPPLY are both 10^30, so a single account cannot
    // reach the supply cap without first breaching its own balance cap. This
    // is the unreachability documented in the LLD, asserted rather than
    // assumed. Real supply-cap coverage uses reduced limits below.
    const a = fresh();
    assert.equal(MAX_BALANCE, MAX_SUPPLY);
    expectReject(a, "credit", [{ userId: ALICE, asset: USDT, availableAfter: MAX_SUPPLY + 1n, lockedAfter: 0n }],
      [{ asset: USDT, supplyAfter: MAX_SUPPLY + 1n }], "BALANCE_LIMIT_EXCEEDED", "supply over limit");
  });

  test("10c. a decrease in credited supply is rejected", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    expectReject(a, "credit", [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 0n }],
      [{ asset: USDT, supplyAfter: 400n }], "SUPPLY_DECREASED", "supply decrease");
  });

  test("11. assets created out of nothing are rejected", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, USDT, 500n);
    // Bob is credited without Alice being debited.
    expectReject(a, "trade", [{ userId: BOB, asset: USDT, availableAfter: 800n, lockedAfter: 0n }], [],
      "CONSERVATION_VIOLATED", "credit with no debit");
  });

  test("12. assets destroyed are rejected", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    expectReject(a, "trade", [{ userId: ALICE, asset: USDT, availableAfter: 700n, lockedAfter: 0n }], [],
      "CONSERVATION_VIOLATED", "debit with no credit");
  });

  test("13. a trade may not change the credited supply", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    expectReject(a, "trade", [{ userId: ALICE, asset: USDT, availableAfter: 1_500n, lockedAfter: 0n }],
      [{ asset: USDT, supplyAfter: 1_500n }], "SUPPLY_CHANGED_BY_TRADE", "trade minting");
  });

  test("14a. duplicate balance updates for the same user and asset are rejected", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    expectReject(a, "trade", [
      { userId: ALICE, asset: USDT, availableAfter: 900n, lockedAfter: 0n },
      { userId: ALICE, asset: USDT, availableAfter: 800n, lockedAfter: 0n },
    ], [], "DUPLICATE_BALANCE_UPDATE", "duplicate balance");
  });

  test("14b. duplicate supply updates for the same asset are rejected", () => {
    const a = fresh();
    expectReject(a, "credit", [{ userId: ALICE, asset: USDT, availableAfter: 100n, lockedAfter: 0n }], [
      { asset: USDT, supplyAfter: 100n },
      { asset: USDT, supplyAfter: 200n },
    ], "DUPLICATE_SUPPLY_UPDATE", "duplicate supply");
  });

  test("15. an unknown account cannot be touched by a trade", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    expectReject(a, "trade", [
      { userId: ALICE, asset: USDT, availableAfter: 700n, lockedAfter: 0n },
      { userId: CAROL, asset: USDT, availableAfter: 300n, lockedAfter: 0n },
    ], [], "UNKNOWN_ACCOUNT", "trade creating an account");
  });

  test("an invalid user id is rejected", () => {
    const a = fresh();
    for (const bad of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expectReject(a, "credit", [{ userId: bad, asset: USDT, availableAfter: 1n, lockedAfter: 0n }],
        [{ asset: USDT, supplyAfter: 1n }], "INVALID_USER_ID", `userId ${String(bad)}`);
    }
  });

  test("an unsupported asset in an update is rejected", () => {
    const a = fresh();
    expectReject(a, "credit", [{ userId: ALICE, asset: "ETH", availableAfter: 1n, lockedAfter: 0n }],
      [{ asset: "ETH", supplyAfter: 1n }], "UNSUPPORTED_ASSET", "unsupported asset");
  });

  test("22. one invalid update rejects the entire transaction", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(a, BOB, USDT, 1_000n);
    const before = a.fingerprint();
    const r = a.stage("trade", [
      { userId: ALICE, asset: USDT, availableAfter: 600n, lockedAfter: 0n },
      { userId: BOB,   asset: USDT, availableAfter: -1n,  lockedAfter: 0n },   // invalid
    ], []);
    assert.equal(r.ok, false);
    assert.equal(a.fingerprint(), before);
    assert.equal(a.balanceOf(ALICE, USDT).available, 1_000n, "the valid half must not apply");
  });
});

// ── 16-21: staging and token safety ────────────────────────────

describe("staging and token safety", () => {
  test("16. staging mutates nothing, even when it succeeds", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const before = a.fingerprint();
    const r = a.stage("trade", [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }], []);
    assert.equal(r.ok, true);
    assert.equal(a.fingerprint(), before, "a successful stage must not mutate");
  });

  test("17. a token cannot be committed twice", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const r = a.stage("trade", [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }], []);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    a.commit(r.staged);
    assert.throws(() => a.commit(r.staged), StaleStagedBalancesError);
    assert.deepEqual(a.balanceOf(ALICE, USDT), { available: 400n, locked: 600n });
  });

  test("18. a token staged before another commit is stale", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const first = a.stage("trade", [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }], []);
    const second = a.stage("trade", [{ userId: ALICE, asset: USDT, availableAfter: 300n, lockedAfter: 700n }], []);
    assert.equal(first.ok && second.ok, true);
    if (!first.ok || !second.ok) return;
    a.commit(first.staged);
    const after = a.fingerprint();
    assert.throws(() => a.commit(second.staged), StaleStagedBalancesError);
    assert.equal(a.fingerprint(), after, "a stale token must not mutate anything");
  });

  test("19. a token from another Accounts instance is refused", () => {
    const a = fresh(), b = fresh();
    credit(a, ALICE, USDT, 1_000n);
    credit(b, ALICE, USDT, 1_000n);
    const r = a.stage("trade", [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }], []);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.throws(() => b.commit(r.staged), StaleStagedBalancesError);
  });

  test("a forged token is refused", () => {
    const a = fresh();
    assert.throws(() => a.commit(new StagedBalances()), StaleStagedBalancesError);
  });

  test("20. mutating the input array or its objects after staging changes nothing", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const updates: BalanceUpdate[] = [{ userId: ALICE, asset: USDT, availableAfter: 400n, lockedAfter: 600n }];
    const r = a.stage("trade", updates, []);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    // Tamper with both the array and the object it held.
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

  test("knownAccounts returns a copy, not the internal Set", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1n);
    const list = a.knownAccounts();
    assert.throws(() => (list as UserId[]).push(999), TypeError);
    assert.deepEqual([...a.knownAccounts()], [ALICE]);
  });
});

// ── 23: fingerprints ───────────────────────────────────────────

describe("fingerprints", () => {
  test("23a. the fingerprint covers existence, balances, supply and revision", () => {
    const a = fresh();
    credit(a, ALICE, USDT, 1_000n);
    const f = a.fingerprint();
    assert.match(f, /rev:1/);
    assert.match(f, /accounts:\[1\]/);
    assert.match(f, /1:USDT=1000\/0/);
    assert.match(f, /USDT=1000/);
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

  test("23c. an account whose balance went to zero still appears in the fingerprint", () => {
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

// ── 10: boundaries, using reduced limits ───────────────────────

describe("boundaries under reduced test limits", () => {
  // The production limits make an ordinary transfer unable to breach
  // MAX_BALANCE, because no account can hold more than the total supply and
  // the two caps are equal. A supply cap ABOVE the balance cap is what makes
  // the condition reachable at all. This is constructor configuration; no
  // public method changes a limit, and the Engine always uses the defaults.
  const SMALL = { maxBalance: 1_000n, maxSupply: 10_000n } as const;

  test("the production defaults really are equal, which is why this fixture exists", () => {
    assert.equal(DEFAULT_LIMITS.maxBalance, MAX_BALANCE);
    assert.equal(DEFAULT_LIMITS.maxSupply, MAX_SUPPLY);
    assert.equal(DEFAULT_LIMITS.maxBalance, DEFAULT_LIMITS.maxSupply);
  });

  test("9a. a credit that would breach the combined balance cap is rejected", () => {
    const a = fresh(SMALL);
    credit(a, ALICE, USDT, 1_000n);
    expectReject(a, "credit", [{ userId: ALICE, asset: USDT, availableAfter: 1_001n, lockedAfter: 0n }],
      [{ asset: USDT, supplyAfter: 1_001n }], "BALANCE_LIMIT_EXCEEDED", "credit over cap");
  });

  test("9b. the cap is on available PLUS locked, not on either alone", () => {
    const a = fresh(SMALL);
    credit(a, ALICE, USDT, 1_000n);
    // 600 + 401 = 1001: both components are under the cap, the total is not.
    expectReject(a, "trade", [{ userId: ALICE, asset: USDT, availableAfter: 600n, lockedAfter: 401n }], [],
      "BALANCE_LIMIT_EXCEEDED", "combined over cap");
  });

  test("9c. an ordinary transfer that would overfill the recipient is rejected", () => {
    const a = fresh(SMALL);
    credit(a, ALICE, USDT, 900n);
    credit(a, BOB, USDT, 900n);           // total supply 1800 > maxBalance 1000
    assert.equal(a.supplyOf(USDT), 1_800n);
    expectReject(a, "trade", [
      { userId: ALICE, asset: USDT, availableAfter: 700n,   lockedAfter: 0n },
      { userId: BOB,   asset: USDT, availableAfter: 1_100n, lockedAfter: 0n },
    ], [], "BALANCE_LIMIT_EXCEEDED", "transfer over recipient cap");
  });

  test("exactly at the cap is accepted", () => {
    const a = fresh(SMALL);
    credit(a, ALICE, USDT, 1_000n);
    assert.equal(a.balanceOf(ALICE, USDT).available, 1_000n);
    assertSound(a);
  });

  test("the supply cap is enforced independently", () => {
    const a = fresh(SMALL);
    for (let i = 0; i < 10; i++) credit(a, i + 1, USDT, 1_000n);
    assert.equal(a.supplyOf(USDT), 10_000n);
    expectReject(a, "credit", [{ userId: 11, asset: USDT, availableAfter: 1n, lockedAfter: 0n }],
      [{ asset: USDT, supplyAfter: 10_001n }], "SUPPLY_LIMIT_EXCEEDED", "supply over cap");
  });
});

// ── randomized ─────────────────────────────────────────────────

describe("seeded randomized workload", () => {
  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s; };
  }

  test("4000 random operations keep every invariant, and most succeed (seed 24122026)", () => {
    const next = rng(24_122_026);
    const a = fresh();
    const users = [1, 2, 3, 4, 5];
    const assets = [USDT, BTC];
    let ok = 0, rejected = 0;

    for (const u of users) for (const asset of assets) credit(a, u, asset, 1_000_000n);

    for (let i = 0; i < 4000; i++) {
      const op = next() % 4;
      const asset = assets[next() % 2] as string;
      const u1 = users[next() % users.length] as number;
      const u2 = users[next() % users.length] as number;
      const before = a.fingerprint();
      let r: ReturnType<Accounts["stage"]>;

      if (op === 0) {
        const amount = BigInt(next() % 1_000) + 1n;
        const b = a.balanceOf(u1, asset);
        r = a.stage("credit",
          [{ userId: u1, asset, availableAfter: b.available + amount, lockedAfter: b.locked }],
          [{ asset, supplyAfter: a.supplyOf(asset) + amount }]);
      } else if (op === 1) {
        // reserve
        const b = a.balanceOf(u1, asset);
        const amount = b.available === 0n ? 0n : BigInt(next() % Number(b.available % 1_000n + 1n));
        r = a.stage("trade",
          [{ userId: u1, asset, availableAfter: b.available - amount, lockedAfter: b.locked + amount }], []);
      } else if (op === 2) {
        // release
        const b = a.balanceOf(u1, asset);
        const amount = b.locked === 0n ? 0n : BigInt(next() % Number(b.locked % 1_000n + 1n));
        r = a.stage("trade",
          [{ userId: u1, asset, availableAfter: b.available + amount, lockedAfter: b.locked - amount }], []);
      } else {
        // transfer
        const from = a.balanceOf(u1, asset), to = a.balanceOf(u2, asset);
        const amount = from.available === 0n ? 0n : BigInt(next() % Number(from.available % 1_000n + 1n));
        r = u1 === u2
          ? a.stage("trade", [{ userId: u1, asset, availableAfter: from.available, lockedAfter: from.locked }], [])
          : a.stage("trade", [
              { userId: u1, asset, availableAfter: from.available - amount, lockedAfter: from.locked },
              { userId: u2, asset, availableAfter: to.available + amount,   lockedAfter: to.locked },
            ], []);
      }

      if (r.ok) {
        a.commit(r.staged);
        ok++;
        const failures = a.checkInvariants();
        assert.deepEqual(failures, [], `iteration ${i}: ${failures.join("; ")}`);
      } else {
        rejected++;
        assert.equal(a.fingerprint(), before, `iteration ${i}: a rejection mutated state`);
      }
    }

    assert.equal(ok + rejected, 4000);
    assert.ok(ok > 3600, `expected mostly successful operations, got ${ok} of 4000`);
    assertSound(a);
  });
});
