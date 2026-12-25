/**
 * Demonstration 4 — idempotency survives a restart.
 *
 * The claim: a command submitted under an idempotency key executes at most
 * once, and resubmitting the same key after the process has been restarted
 * returns the ORIGINAL recorded outcome rather than executing again.
 *
 * This is what makes an uncertain outcome recoverable. If the registry lived
 * only in memory, a retry after a restart - exactly when a client is most
 * likely to retry - would place a second order.
 *
 * Genuine HTTP throughout, against a real server that is actually stopped and
 * started again. Inputs below are editable.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Demonstration } from "./report.js";

// ── editable inputs ──
const PORT = Number(process.env["PORT"] ?? 8123);
const KEY = process.env["KEY"] ?? "survives-restart-1";
const SIDE = process.env["SIDE"] ?? "buy";
const PRICE = process.env["PRICE"] ?? "61000.00";
const QUANTITY = process.env["QUANTITY"] ?? "0.02000000";
const USER = process.env["USER_NAME"] ?? "alice";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "demo-idem-"));
const base = `http://127.0.0.1:${String(PORT)}`;

async function startServer(): Promise<ChildProcess> {
  const child = spawn(process.execPath, [
    "build/src/http/main.js", "--wal", directory, "--port", String(PORT), "--no-db", "--demo",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error("the server did not start")); }, 30_000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (String(chunk).includes("listening")) { clearTimeout(timer); resolve(); }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`the server exited with code ${String(code)}`));
    });
  });
  return child;
}

async function stopServer(child: ChildProcess): Promise<void> {
  const ended = new Promise<void>((resolve) => { child.on("exit", () => { resolve(); }); });
  child.kill("SIGTERM");
  await Promise.race([ended, new Promise<void>((r) => { setTimeout(r, 15_000); })]);
  if (child.exitCode === null) child.kill("SIGKILL");
}

async function place(): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${base}/api/orders`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-demo-user": USER },
    body: JSON.stringify({ side: SIDE, price: PRICE, quantity: QUANTITY, idempotencyKey: KEY }),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function openOrders(): Promise<number> {
  // Authoritative: counted from the writer, not a projection.
  const response = await fetch(`${base}/api/balances`, { headers: { "x-demo-user": USER } });
  const body = await response.json() as Record<string, unknown>;
  const balances = body["balances"] as Array<Record<string, unknown>>;
  const usdt = balances.find((b) => b["asset"] === "USDT");
  return Number(usdt?.["lockedUnits"] ?? 0);
}

const demo = new Demonstration(
  "Demonstration 4 — idempotency survives a restart",
  "One keyed order, submitted; the server stopped and started; the SAME key\n"
  + "submitted again. It must come back as the original outcome, not a new order.");

let server: ChildProcess | null = null;
try {
  demo.section("initial conditions");
  demo.say(`a fresh write-ahead log at ${directory}`);
  demo.say(`demo accounts provisioned; acting as ${USER}`);
  demo.say(`order: ${SIDE} ${QUANTITY} @ ${PRICE}, idempotency key "${KEY}"`);

  demo.section("operations");
  server = await startServer();
  demo.say(`started the exchange on ${base}`);

  const first = await place();
  const firstResult = first.body["result"] as Record<string, unknown>;
  const firstOrder = firstResult["order"] as Record<string, unknown>;
  demo.say(`submitted the order -> HTTP ${String(first.status)}, `
    + `order ${String(firstOrder["orderId"])}, duplicate=${String(first.body["duplicate"])}`);
  const lockedAfterFirst = await openOrders();
  demo.say(`locked quote funds after the first submission: ${String(lockedAfterFirst)} units`);

  await stopServer(server);
  server = null;
  demo.say("stopped the exchange (SIGTERM, clean shutdown)");

  server = await startServer();
  demo.say("started it again on the same log; state recovered by replay");

  const second = await place();
  const secondResult = second.body["result"] as Record<string, unknown>;
  const secondOrder = secondResult["order"] as Record<string, unknown>;
  demo.say(`submitted the IDENTICAL request with the SAME key -> HTTP `
    + `${String(second.status)}, duplicate=${String(second.body["duplicate"])}`);
  const lockedAfterSecond = await openOrders();
  demo.say(`locked quote funds after the second submission: ${String(lockedAfterSecond)} units`);

  demo.section("observed results");
  demo.check("the retry is reported as a duplicate",
    second.body["duplicate"] === true,
    `duplicate=${String(second.body["duplicate"])} (a fresh execution would be false)`);
  demo.check("the retry returns the ORIGINAL order identifier",
    firstOrder["orderId"] === secondOrder["orderId"],
    `first ${String(firstOrder["orderId"])}, second ${String(secondOrder["orderId"])}`);
  demo.check("the retry returns the original transaction sequence",
    firstResult["transactionSeq"] === secondResult["transactionSeq"],
    `first ${String(firstResult["transactionSeq"])}, `
    + `second ${String(secondResult["transactionSeq"])}`);
  demo.check("no second order was created: reserved funds are unchanged",
    lockedAfterFirst === lockedAfterSecond && lockedAfterFirst > 0,
    `${String(lockedAfterFirst)} -> ${String(lockedAfterSecond)} units locked`);
  demo.check("the retry did not execute: the status code says 200, not 201",
    second.status === 200 && first.status === 201,
    `first ${String(first.status)}, second ${String(second.status)}`);

  demo.finish([
    "A keyed command executes AT MOST ONCE, across process restarts.",
    "The idempotency registry is rebuilt from the write-ahead log during recovery, "
    + "so it is durable rather than in-memory.",
    "A retry returns the original recorded outcome verbatim - same order, same "
    + "transaction sequence - rather than a fresh result that happens to look similar.",
    "This is what makes retrying an uncertain outcome safe: the retry either finds the "
    + "decision already recorded, or executes it once.",
  ]);
} finally {
  if (server !== null) await stopServer(server);
  fs.rmSync(directory, { recursive: true, force: true });
}
