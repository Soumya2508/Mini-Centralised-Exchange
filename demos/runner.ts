/**
 * A configurable demonstration runner.
 *
 * ── What this is for ─────────────────────────────────────────────
 *
 * Making actual system behaviour observable and independently verifiable. An
 * interviewer should be able to change a price, a balance, a quantity or an
 * order sequence in a JSON file, rerun, and get the real newly computed
 * result - including a FAILURE if the backend is wrong.
 *
 * It is not a simulation, a visualiser or a game. Nothing is mocked and no
 * output is hardcoded.
 *
 * ── How verification stays independent ───────────────────────────
 *
 * Expected outcomes come from one of two places, never from the production
 * matcher:
 *
 *   - explicit financial assertions written into the scenario file, for cases
 *     simple enough to state directly ("alice ends with 999,317.50 USDT");
 *   - the ReferenceExchange, the independent model the engine is
 *     differentially tested against.
 *
 * ── Concurrency ─────────────────────────────────────────────────-
 *
 * A concurrent group fires genuinely parallel HTTP requests. The ADMISSION
 * order is then recovered from the server itself - order identifiers are
 * issued at admission - rather than assumed from array order or from the order
 * Promise.all resolves, neither of which says anything about what the server
 * did. Execution results are compared against that recovered order.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { startApp, type RunningApp } from "../src/http/app.js";
import { ReferenceExchange, type RefMarket } from "../test/reference/ReferenceExchange.js";
import { parseDecimalToUnits, formatUnitsToDecimal } from "../src/http/decimal.js";
import { createMarket, type Market } from "../src/domain/units.js";

export interface ScenarioCommand {
  readonly user: string;
  readonly side: "buy" | "sell";
  readonly price: string;
  readonly quantity: string;
  readonly idempotencyKey?: string;
}

export interface ScenarioGroup {
  /** "sequential" submits in order and waits; "concurrent" fires together. */
  readonly mode: "sequential" | "concurrent";
  readonly label?: string;
  readonly commands: readonly ScenarioCommand[];
  /** Submit this group's single command this many times. */
  readonly repeat?: number;
}

export interface ScenarioExpectation {
  readonly user: string;
  readonly asset: string;
  readonly available?: string;
  readonly locked?: string;
}

export interface Scenario {
  readonly name: string;
  readonly description?: string;
  readonly market?: Record<string, unknown>;
  readonly balances: ReadonlyArray<{ user: string; asset: string; amount: string }>;
  readonly groups: readonly ScenarioGroup[];
  /** Explicit financial assertions. Checked in addition to the reference. */
  readonly expect?: {
    readonly balances?: readonly ScenarioExpectation[];
    readonly totalTradedQuantity?: string;
    readonly tradeCount?: number;
    readonly acceptedCount?: number;
    readonly rejectedCount?: number;
  };
  /** Compare the final state against the independent reference matcher. */
  readonly verifyAgainstReference?: boolean;
}

const USERS: Record<string, number> = { alice: 1, bob: 2, carol: 3, dave: 4 };

export interface Submission {
  readonly user: string;
  readonly status: number;
  readonly outcome: string;
  readonly duplicate: boolean;
  readonly orderId: number | null;
  readonly trades: ReadonlyArray<Record<string, unknown>>;
  readonly code: string | null;
  readonly groupLabel: string;
  /**
   * The command this submission came from.
   *
   * Carried explicitly because looking it up afterwards by user is wrong: a
   * user with two commands in one group would have both submissions matched to
   * the first. That mirrored one of Bob's sells at the wrong price and made
   * the reference disagree with the server by exactly 1 USDT - which is what
   * independent verification is for.
   */
  readonly command: ScenarioCommand;
}

interface Check { readonly name: string; readonly pass: boolean; readonly detail: string }

export class ScenarioRun {
  readonly #app: RunningApp;
  readonly #market: Market;
  readonly #verbose: boolean;
  readonly submissions: Submission[] = [];
  readonly checks: Check[] = [];

  public constructor(app: RunningApp, market: Market, verbose: boolean) {
    this.#app = app;
    this.#market = market;
    this.#verbose = verbose;
  }

  async #call(route: string, options: { body?: unknown; user?: string; method?: string } = {}): Promise<{
    status: number; body: Record<string, unknown>;
  }> {
    const headers: Record<string, string> = {};
    if (options.body !== undefined) headers["content-type"] = "application/json";
    if (options.user !== undefined) headers["x-demo-user"] = options.user;
    const response = await fetch(`http://127.0.0.1:${this.#app.port}${route}`, {
      method: options.method ?? "GET", headers,
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { raw: text }; }
    return { status: response.status, body };
  }

  public async fund(user: string, asset: string, amount: string): Promise<void> {
    const userId = USERS[user];
    if (userId === undefined) throw new Error(`unknown demo user ${user}`);
    const response = await this.#call("/api/admin/credit", {
      method: "POST", body: { userId, asset, amount },
    });
    if (response.status !== 200) {
      throw new Error(`funding ${user} failed: ${JSON.stringify(response.body)}`);
    }
  }

  public async submit(command: ScenarioCommand, groupLabel: string): Promise<Submission> {
    const response = await this.#call("/api/orders", {
      method: "POST", user: command.user,
      body: {
        side: command.side, price: command.price, quantity: command.quantity,
        ...(command.idempotencyKey === undefined ? {} : { idempotencyKey: command.idempotencyKey }),
      },
    });
    const result = response.body["result"] as Record<string, unknown> | undefined;
    const order = result?.["order"] as Record<string, unknown> | undefined;
    const error = response.body["error"] as Record<string, unknown> | undefined;
    const submission: Submission = {
      user: command.user,
      status: response.status,
      outcome: String(response.body["outcome"] ?? error?.["category"] ?? "unknown"),
      duplicate: response.body["duplicate"] === true,
      orderId: order === undefined ? null : Number(order["orderId"]),
      trades: (result?.["trades"] as Array<Record<string, unknown>> | undefined) ?? [],
      code: error === undefined ? null : String(error["code"]),
      groupLabel,
      command,
    };
    this.submissions.push(submission);
    return submission;
  }

  public async balances(user: string): Promise<Array<Record<string, unknown>>> {
    const response = await this.#call("/api/balances", { user });
    return (response.body["balances"] as Array<Record<string, unknown>> | undefined) ?? [];
  }

  public check(name: string, pass: boolean, detail: string): void {
    this.checks.push({ name, pass, detail });
    if (this.#verbose || !pass) {
      process.stdout.write(`  ${pass ? "PASS" : "FAIL"}  ${name}\n        ${detail}\n`);
    }
  }

  public get market(): Market { return this.#market; }
  public get passed(): boolean { return this.checks.every((c) => c.pass); }
}

function refMarket(market: Market): RefMarket {
  return {
    base: market.base, quote: market.quote,
    baseDecimals: market.baseDecimals,
    tickSize: market.tickSize, lotSize: market.lotSize,
    maxBalance: 10n ** 30n, maxSupply: 10n ** 30n, maxCreditAmount: 10n ** 30n,
    maxPrice: 10n ** 18n, maxQuantity: 10n ** 18n,
  };
}

/** Run one scenario end to end and report PASS/FAIL. */
export async function runScenario(
  scenario: Scenario, options: { verbose?: boolean; port?: number } = {},
): Promise<boolean> {
  // A JSON file can only express tick and lot sizes as strings, so they are
  // converted here. The market contract itself requires BigInt.
  const raw = scenario.market ?? {
    base: "BTC", quote: "USDT", baseDecimals: 8, quoteDecimals: 6,
    tickSize: "10000", lotSize: "10000",
  };
  const marketInput = {
    ...raw,
    tickSize: BigInt(String(raw["tickSize"] ?? "10000")),
    lotSize: BigInt(String(raw["lotSize"] ?? "10000")),
  };
  const market = createMarket(marketInput);
  // Isolated state: a fresh WAL directory per run, so a previous experiment
  // cannot contaminate this one and nothing existing is reset.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "demo-"));
  const app = await startApp({
    walDirectory: directory, port: options.port ?? 0, database: undefined,
    provisionDemoBalances: false, enableAdmin: true,
  });
  const run = new ScenarioRun(app, market, options.verbose === true);
  const reference = new ReferenceExchange(refMarket(market));

  try {
    process.stdout.write(`\n=== ${scenario.name} ===\n`);
    if (scenario.description !== undefined) process.stdout.write(`${scenario.description}\n`);

    process.stdout.write("\ninitial state\n");
    for (const entry of scenario.balances) {
      await run.fund(entry.user, entry.asset, entry.amount);
      const decimals = entry.asset === market.base ? market.baseDecimals : market.quoteDecimals;
      reference.credit(
        USERS[entry.user] as number, entry.asset,
        parseDecimalToUnits(entry.amount, decimals, "amount"),
      );
      process.stdout.write(`  ${entry.user}: ${entry.amount} ${entry.asset}\n`);
    }

    for (const [index, group] of scenario.groups.entries()) {
      const label = group.label ?? `group ${index + 1}`;
      const commands = group.repeat === undefined
        ? group.commands
        : Array.from({ length: group.repeat }, () => group.commands[0] as ScenarioCommand);
      process.stdout.write(`\n${label} (${group.mode}, ${commands.length} command(s))\n`);
      for (const c of commands) {
        process.stdout.write(`  -> ${c.user} ${c.side} ${c.quantity} @ ${c.price}\n`);
      }

      let results: Submission[];
      if (group.mode === "sequential") {
        results = [];
        for (const command of commands) results.push(await run.submit(command, label));
      } else {
        // Genuinely parallel. Admission order is recovered below, not assumed.
        results = await Promise.all(commands.map(async (c) => run.submit(c, label)));
      }

      const admitted = results.filter((s) => s.orderId !== null)
        .sort((a, b) => (a.orderId ?? 0) - (b.orderId ?? 0));
      if (group.mode === "concurrent" && admitted.length > 1) {
        process.stdout.write(
          `  admission order (from server-issued order ids): `
          + `${admitted.map((s) => `${s.user}#${String(s.orderId)}`).join(" -> ")}\n`);
      }
      for (const s of results) {
        const trades = s.trades.length === 0
          ? "no trades"
          : s.trades.map((t) => `${String(t["quantity"])} @ ${String(t["price"])}`).join(", ");
        process.stdout.write(
          `  <- ${s.user}: ${String(s.status)} ${s.outcome}${s.code === null ? "" : ` (${s.code})`}`
          + `${s.orderId === null ? "" : ` order ${String(s.orderId)}`} - ${trades}\n`);
      }

      // Mirror the group into the reference, in the order the SERVER admitted.
      if (scenario.verifyAgainstReference === true) {
        const ordered = group.mode === "sequential" ? results : admitted;
        for (const s of ordered) {
          reference.place(
            USERS[s.user] as number, s.command.side,
            parseDecimalToUnits(s.command.price, market.quoteDecimals, "price"),
            parseDecimalToUnits(s.command.quantity, market.baseDecimals, "quantity"),
          );
        }
      }
    }

    // ── verification ──
    process.stdout.write("\nverification\n");
    const accepted = run.submissions.filter((s) => s.status === 201 || s.status === 200);
    const rejected = run.submissions.filter((s) => s.status === 422);
    const allTrades = run.submissions.flatMap((s) => s.trades);
    const totalQuantity = allTrades.reduce(
      (total, t) => total + BigInt(String(t["quantityUnits"])), 0n);

    const expect = scenario.expect;
    if (expect?.acceptedCount !== undefined) {
      run.check("accepted count", accepted.length === expect.acceptedCount,
        `expected ${expect.acceptedCount}, got ${accepted.length}`);
    }
    if (expect?.rejectedCount !== undefined) {
      run.check("rejected count", rejected.length === expect.rejectedCount,
        `expected ${expect.rejectedCount}, got ${rejected.length}`);
    }
    if (expect?.tradeCount !== undefined) {
      run.check("trade count", allTrades.length === expect.tradeCount,
        `expected ${expect.tradeCount}, got ${allTrades.length}`);
    }
    if (expect?.totalTradedQuantity !== undefined) {
      const wanted = parseDecimalToUnits(expect.totalTradedQuantity, market.baseDecimals, "quantity");
      run.check("total traded quantity", totalQuantity === wanted,
        `expected ${formatUnitsToDecimal(wanted, market.baseDecimals)}, `
        + `got ${formatUnitsToDecimal(totalQuantity, market.baseDecimals)}`);
    }
    for (const wanted of expect?.balances ?? []) {
      const balances = await run.balances(wanted.user);
      const actual = balances.find((b) => b["asset"] === wanted.asset);
      if (wanted.available !== undefined) {
        const decimals = wanted.asset === market.base ? market.baseDecimals : market.quoteDecimals;
        const expectedUnits = parseDecimalToUnits(wanted.available, decimals, "available").toString();
        run.check(`${wanted.user} ${wanted.asset} available`,
          actual?.["availableUnits"] === expectedUnits,
          `expected ${wanted.available}, got ${String(actual?.["available"])}`);
      }
      if (wanted.locked !== undefined) {
        const decimals = wanted.asset === market.base ? market.baseDecimals : market.quoteDecimals;
        const expectedUnits = parseDecimalToUnits(wanted.locked, decimals, "locked").toString();
        run.check(`${wanted.user} ${wanted.asset} locked`,
          actual?.["lockedUnits"] === expectedUnits,
          `expected ${wanted.locked}, got ${String(actual?.["locked"])}`);
      }
    }

    if (scenario.verifyAgainstReference === true) {
      for (const [name, userId] of Object.entries(USERS)) {
        for (const asset of [market.base, market.quote]) {
          const theirs = reference.balance(userId, asset);
          const ours = app.exchange.balanceOf(userId, asset);
          run.check(`reference agrees on ${name} ${asset}`,
            theirs.available === ours.available && theirs.locked === ours.locked,
            `reference ${theirs.available.toString()}/${theirs.locked.toString()}, `
            + `server ${ours.available.toString()}/${ours.locked.toString()}`);
        }
      }
    }

    process.stdout.write("\nfinal state\n");
    for (const name of Object.keys(USERS)) {
      const balances = await run.balances(name);
      const shown = balances
        .filter((b) => b["availableUnits"] !== "0" || b["lockedUnits"] !== "0")
        .map((b) => `${String(b["asset"])} ${String(b["available"])} (locked ${String(b["locked"])})`);
      if (shown.length > 0) process.stdout.write(`  ${name}: ${shown.join(", ")}\n`);
    }

    const failures = run.checks.filter((c) => !c.pass);
    process.stdout.write(
      `\n${run.passed ? "PASS" : "FAIL"}: ${run.checks.length - failures.length}`
      + `/${run.checks.length} checks passed\n`);
    return run.passed;
  } finally {
    await app.shutdown();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** Load a scenario file and run it. Exits nonzero on failure. */
export async function main(defaultScenario: string): Promise<void> {
  const index = process.argv.indexOf("--scenario");
  const file = index === -1 ? defaultScenario : (process.argv[index + 1] ?? defaultScenario);
  const verbose = process.argv.includes("--verbose");
  const scenario = JSON.parse(fs.readFileSync(file, "utf8")) as Scenario;
  const passed = await runScenario(scenario, { verbose });
  if (!passed) process.exitCode = 1;
}
