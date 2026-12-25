/**
 * A REAL exchange with a REAL write-ahead-log synchronisation fault armed.
 *
 * This exists so the terminal's uncertain-outcome state can be photographed
 * against a server that genuinely produces it, rather than against a stubbed
 * response. The fault is the same hook the WAL crash tests use: the next fsync
 * covering a batch fails, the decision has already been appended and applied,
 * and the bus settles it as DURABILITY_UNKNOWN.
 *
 * Not part of the deployment. It is a verification harness.
 */
import { startApp } from "../build/src/http/app.js";
import { armWalFault } from "../build/src/wal/faults.js";

const wal = process.argv[2] ?? "/tmp/faulty-wal";
const port = Number(process.argv[3] ?? 8090);

const app = await startApp({
  walDirectory: wal, port, database: undefined,
  provisionDemoBalances: true, enableAdmin: false,
});
process.stdout.write(`${JSON.stringify({ listening: app.port, wal })}\n`);

// Arm it after provisioning, so the demo accounts exist and the very next
// user-submitted order is the one whose durability becomes unknown.
armWalFault({ kind: "fsync-error" });
process.stdout.write(`${JSON.stringify({ armed: "fsync-error" })}\n`);
