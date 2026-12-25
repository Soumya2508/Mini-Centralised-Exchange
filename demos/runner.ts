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
import {
  ReferenceExchange, type RefMarket, type RefOutcome,
} from "../test/reference/ReferenceExchange.js";
import { parseDecimalToUnits, formatUnitsToDecimal } from "../src/http/decimal.js";
import {
  MAX_BALANCE, MAX_PRICE, MAX_QUANTITY, MAX_SUPPLY, createMarket, type Market,
} from "../src/domain/units.js";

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
  /** The key this submission was sent with; ties it to its admission record. */
  readonly idempotencyKey: string;
  /** True for any response a correct demonstration should never produce. */
  readonly unexpectedFailure: boolean;
  readonly executedQtyUnits: string | null;
  readonly orderStatus: string | null;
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

  public async submit(
    command: ScenarioCommand, groupLabel: string, generatedKey: string,
  ): Promise<Submission> {
    // Every submission carries a key: an explicit one when the scenario is
    // testing retries, otherwise a generated unique one. The key is what ties
    // a response back to its admission record, so the admission order can be
    // read off the queue boundary instead of guessed from order identifiers.
    const idempotencyKey = command.idempotencyKey ?? generatedKey;
    const response = await this.#call("/api/orders", {
      method: "POST", user: command.user,
      body: {
        side: command.side, price: command.price, quantity: command.quantity,
        idempotencyKey,
      },
    });
    const result = response.body["result"] as Record<string, unknown> | undefined;
    const order = result?.["order"] as Record<string, unknown> | undefined;
    const error = response.body["error"] as Record<string, unknown> | undefined;
    // 201 accepted, 200 accepted-and-cached, 422 a deterministic business
    // rejection. Anything else - a validation error, a saturated queue, an
    // uncertain or poisoned writer - is NOT part of a correct demonstration
    // and must invalidate it rather than be absorbed.
    const expected = response.status === 201 || response.status === 200
      || response.status === 422;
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
      idempotencyKey,
      unexpectedFailure: !expected,
      executedQtyUnits: order === undefined ? null : String(order["executedQtyUnits"] ?? ""),
      orderStatus: order === undefined ? null : String(order["status"] ?? ""),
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
    // IMPORTED from the domain, not restated as literals here. Writing the
    // ceilings out again lets the reference accept what the engine refuses, so
    // a divergence gets reported as an engine defect when it is only a
    // disagreement about limits. maxCreditAmount is MAX_QUANTITY because that
    // is what Accounts.credit actually enforces.
    maxBalance: MAX_BALANCE, maxSupply: MAX_SUPPLY, maxCreditAmount: MAX_QUANTITY,
    maxPrice: MAX_PRICE, maxQuantity: MAX_QUANTITY,
  };
}

/** Ceilings on scenario input, so a malformed file fails fast and visibly. */
const LIMITS = {
  groups: 100, commandsPerGroup: 2_000, repeat: 2_000, balances: 100,
  totalCommands: 20_000, nameLength: 200,
} as const;

/**
 * Validate a scenario before anything is started.
 *
 * A scenario is a FILE, so it is input: unchecked, a malformed one either
 * crashes somewhere unhelpful or - worse - runs a degenerate workload and
 * reports a pass. Every bound is explicit and every failure names the field.
 */
function validateScenario(scenario: Scenario): void {
  const fail = (why: string): never => { throw new Error(`invalid scenario: ${why}`); };
  if (typeof scenario.name !== "string" || scenario.name.length === 0) {
    fail("name must be a non-empty string");
  }
  if (scenario.name.length > LIMITS.nameLength) {
    fail(`name is ${scenario.name.length} characters, at most ${LIMITS.nameLength} allowed`);
  }
  if (!Array.isArray(scenario.balances)) fail("balances must be an array");
  if (scenario.balances.length > LIMITS.balances) {
    fail(`${scenario.balances.length} balances, at most ${LIMITS.balances} allowed`);
  }
  for (const [i, entry] of scenario.balances.entries()) {
    if (USERS[entry.user] === undefined) fail(`balances[${i}].user "${entry.user}" is not a demo user`);
    if (typeof entry.amount !== "string") fail(`balances[${i}].amount must be a decimal string`);
    if (typeof entry.asset !== "string") fail(`balances[${i}].asset must be a string`);
  }
  if (!Array.isArray(scenario.groups)) fail("groups must be an array");
  if (scenario.groups.length === 0) fail("groups must not be empty");
  if (scenario.groups.length > LIMITS.groups) {
    fail(`${scenario.groups.length} groups, at most ${LIMITS.groups} allowed`);
  }
  let total = 0;
  for (const [i, group] of scenario.groups.entries()) {
    if (group.mode !== "sequential" && group.mode !== "concurrent") {
      fail(`groups[${i}].mode must be "sequential" or "concurrent"`);
    }
    if (!Array.isArray(group.commands) || group.commands.length === 0) {
      fail(`groups[${i}].commands must be a non-empty array`);
    }
    if (group.repeat !== undefined) {
      if (!Number.isSafeInteger(group.repeat) || group.repeat < 1) {
        fail(`groups[${i}].repeat must be a positive integer`);
      }
      if (group.repeat > LIMITS.repeat) {
        fail(`groups[${i}].repeat is ${group.repeat}, at most ${LIMITS.repeat} allowed`);
      }
    }
    const count = group.repeat ?? group.commands.length;
    if (count > LIMITS.commandsPerGroup) {
      fail(`groups[${i}] has ${count} commands, at most ${LIMITS.commandsPerGroup} allowed`);
    }
    total += count;
    for (const [j, c] of group.commands.entries()) {
      const at = `groups[${i}].commands[${j}]`;
      if (USERS[c.user] === undefined) fail(`${at}.user "${c.user}" is not a demo user`);
      if (c.side !== "buy" && c.side !== "sell") fail(`${at}.side must be "buy" or "sell"`);
      if (typeof c.price !== "string") fail(`${at}.price must be a decimal string`);
      if (typeof c.quantity !== "string") fail(`${at}.quantity must be a decimal string`);
      if (c.idempotencyKey !== undefined
        && (typeof c.idempotencyKey !== "string" || c.idempotencyKey.length === 0
          || c.idempotencyKey.length > 200)) {
        fail(`${at}.idempotencyKey must be a string of 1 to 200 characters`);
      }
    }
  }
  if (total > LIMITS.totalCommands) {
    fail(`${total} commands in total, at most ${LIMITS.totalCommands} allowed`);
  }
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
  validateScenario(scenario);
  const market = createMarket(marketInput);
  // Isolated state: a fresh WAL directory per run, so a previous experiment
  // cannot contaminate this one and nothing existing is reset.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "demo-"));
  // From here the directory exists, so every later failure - including one
  // inside startApp - must still remove it.
  // The scenario's OWN market, passed through. Without this the server ran
  // the default market while the reference ran the scenario's, so any
  // scenario that declared tick size, lot size or decimals of its own was
  // compared against a differently-configured exchange - and agreement would
  // have meant nothing.
  let app: RunningApp;
  try {
    app = await startApp({
      walDirectory: directory, port: options.port ?? 0, database: undefined,
      provisionDemoBalances: false, enableAdmin: true, market: marketInput,
    });
  } catch (error) {
    // The directory was created before this; a failed startup must not leave
    // it behind.
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
  // Evidence rather than inference: a monotonic identifier assigned where
  // commands actually enter the queue.
  app.exchange.recordAdmissions(50_000);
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

    // Carried across groups so verification can compare outcome by outcome.
    const mirrored: Array<{ submission: Submission; refOutcome: RefOutcome }> = [];
    const unexpectedFailures: string[] = [];
    let cachedRetries = 0;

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
        for (const [n, command] of commands.entries()) {
          results.push(await run.submit(command, label, `scn:${String(index)}:${String(n)}`));
        }
      } else {
        // Genuinely parallel. Admission order is recovered below, not assumed.
        results = await Promise.all(commands.map(async (c, n) =>
          run.submit(c, label, `scn:${String(index)}:${String(n)}`)));
      }

      // True admission order, from the queue boundary. Sorting server-issued
      // order identifiers was NOT evidence of this: identifiers are allocated
      // during successful execution, so a rejected command has none at all
      // and a duplicate carries its original's - which is to say the previous
      // ordering silently dropped every rejection and misplaced every retry.
      const byKey = new Map(results.map((r) => [r.idempotencyKey, r]));
      const admissionOrder = app.exchange.admissions()
        .filter((a) => a.key !== null && byKey.has(a.key))
        .sort((a, b) => a.admissionSeq - b.admissionSeq);
      const seenInThisGroup = new Set<string>();
      const groupAdmissions = admissionOrder.filter((a) => {
        const key = a.key as string;
        if (seenInThisGroup.has(key)) return false;
        seenInThisGroup.add(key);
        return true;
      });
      if (group.mode === "concurrent" && groupAdmissions.length > 1) {
        process.stdout.write(
          `  admission order (monotonic identifiers assigned at the queue boundary): `
          + `${groupAdmissions.map((a) => {
            const sub = byKey.get(a.key as string);
            return `${sub?.user ?? "?"}@${String(a.admissionSeq)}`;
          }).join(" -> ")}\n`);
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
        for (const admission of groupAdmissions) {
          const sub = byKey.get(admission.key as string);
          if (sub === undefined) continue;
          if (sub.unexpectedFailure) {
            // Not mirrored, and recorded so verification FAILS rather than
            // quietly comparing a shorter history against a longer one.
            unexpectedFailures.push(
              `${sub.user} ${sub.command.side} ${sub.command.quantity} @ ${sub.command.price}: `
              + `HTTP ${String(sub.status)} ${sub.outcome}${sub.code === null ? "" : ` (${sub.code})`}`);
            continue;
          }
          if (sub.duplicate) {
            // A cached retry executed ONCE, on its first submission. Replaying
            // it into the reference would place a second order that the
            // exchange never created.
            cachedRetries += 1;
            continue;
          }
          // Deterministic rejections are mirrored too: the reference must
          // refuse them for the same reason, and skipping them would leave the
          // two histories out of step for everything after.
          const refOutcome = reference.place(
            USERS[sub.user] as number, sub.command.side,
            parseDecimalToUnits(sub.command.price, market.quoteDecimals, "price"),
            parseDecimalToUnits(sub.command.quantity, market.baseDecimals, "quantity"),
          );
          mirrored.push({ submission: sub, refOutcome });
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
      // Any response a correct demonstration cannot produce invalidates the
      // run outright. Absorbing these would compare a short history against a
      // long one and call the agreement a pass.
      run.check("no unexpected failures", unexpectedFailures.length === 0,
        unexpectedFailures.length === 0
          ? "every submission was accepted, cached or deterministically rejected"
          : `${unexpectedFailures.length}: ${unexpectedFailures.join("; ")}`);

      // Outcome by outcome, in admission order.
      for (const { submission, refOutcome } of mirrored) {
        const serverAccepted = submission.status === 201 || submission.status === 200;
        const label = `${submission.user} ${submission.command.side} `
          + `${submission.command.quantity} @ ${submission.command.price}`;
        run.check(`reference agrees whether ${label} was accepted`,
          refOutcome.ok === serverAccepted,
          `reference ${refOutcome.ok ? "accepted" : `rejected (${refOutcome.code})`}, `
          + `server ${serverAccepted ? "accepted" : `rejected (${submission.code ?? "?"})`}`);
        if (refOutcome.ok && serverAccepted) {
          run.check(`reference agrees on trades for ${label}`,
            refOutcome.trades.length === submission.trades.length,
            `reference ${refOutcome.trades.length}, server ${submission.trades.length}`);
          if (submission.executedQtyUnits !== null && submission.executedQtyUnits !== "") {
            const executed = refOutcome.trades.reduce((t, x) => t + x.quantity, 0n);
            run.check(`reference agrees on executed quantity for ${label}`,
              executed.toString() === submission.executedQtyUnits,
              `reference ${executed.toString()}, server ${submission.executedQtyUnits}`);
          }
        }
      }

      // Aggregate trade count, which a per-outcome check cannot catch if the
      // server attributed trades to the wrong submission.
      const refTradeTotal = mirrored.reduce(
        (t, m) => t + (m.refOutcome.ok ? m.refOutcome.trades.length : 0), 0);
      run.check("reference agrees on the total number of trades",
        refTradeTotal === allTrades.length,
        `reference ${refTradeTotal}, server ${allTrades.length}`
        + `${cachedRetries === 0 ? "" : ` (${cachedRetries} cached retr`
          + `${cachedRetries === 1 ? "y" : "ies"} executed once and counted once)`}`);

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
    if (run.checks.length === 0) {
      // Nothing was verified. Reporting "0/0 checks passed" as a PASS says a
      // scenario that asserted nothing proved something.
      process.stdout.write(
        "\nFAIL: the scenario asserted nothing - no expectations and no reference "
        + "verification, so there is nothing to pass\n");
      return false;
    }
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
