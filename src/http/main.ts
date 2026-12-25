/**
 * The backend as a process.
 *
 *   node build/src/http/main.js [--wal <dir>] [--port <n>] [--no-db] [--demo]
 *
 * Binds to loopback only. Not for public deployment: demo identities are
 * unverified and there is no authentication.
 */

import * as os from "node:os";
import * as path from "node:path";

import { startApp } from "./app.js";

function arg(name: string, fallback?: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}
const flag = (name: string): boolean => process.argv.includes(`--${name}`);

/** Every `--allow-host <name>` on the command line. */
function allowedHosts(): string[] {
  const names: string[] = [];
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === "--allow-host") {
      const value = process.argv[i + 1];
      if (value !== undefined && !value.startsWith("--")) names.push(value);
    }
  }
  return names;
}

async function main(): Promise<void> {
  const app = await startApp({
    walDirectory: arg("wal", path.join(os.tmpdir(), "mcx-wal")) as string,
    port: Number(arg("port", "8080")),
    database: flag("no-db") ? undefined : {
      host: process.env["PGHOST"] ?? "/tmp/pgrun",
      port: Number(process.env["PGPORT"] ?? 5433),
      database: process.env["PGDATABASE"] ?? "postgres",
      user: process.env["PGUSER"] ?? "postgres",
      ...(process.env["PGPASSWORD"] === undefined
        ? {} : { password: process.env["PGPASSWORD"] }),
    },
    // Loopback unless asked otherwise. A container passes --host 0.0.0.0,
    // because binding 127.0.0.1 there binds the CONTAINER's loopback and
    // nothing outside it - not the reverse proxy, not Docker's publishing -
    // can reach the server at all.
    bindHost: arg("host", "127.0.0.1") as string,
    // Repeatable: --allow-host exchange
    allowedHosts: allowedHosts(),
    provisionDemoBalances: flag("demo"),
    // Administrative funding is a SEPARATE flag from demo provisioning.
    //
    // These were one flag, which meant that asking for demo accounts also
    // opened POST /api/admin/credit to every caller that could reach the
    // server - letting anyone mint balances. Provisioning fixed starting
    // balances once and exposing an endpoint that mints more are different
    // decisions, and only the first is wanted in an ordinary deployment.
    enableAdmin: flag("admin"),
  });

  process.stdout.write(`${JSON.stringify({
    listening: `http://${arg("host", "127.0.0.1") as string}:${app.port}`,
    boundTo: arg("host", "127.0.0.1"),
    walDirectory: arg("wal"),
    recovery: app.recovery,
    projectedEndpoints: app.database !== null,
    adminEndpointsEnabled: flag("admin"),
    warning: flag("admin")
      ? "Demo identities are NOT authenticated AND administrative funding is ENABLED: any "
        + "caller that can reach this server can mint balances. Local use only."
      : "Demo identities are NOT authenticated. Local use only.",
  })}\n`);

  let closing = false;
  const stop = (): void => {
    if (closing) return;
    closing = true;
    void app.shutdown().then(() => {
      process.stdout.write(`${JSON.stringify({ stopped: true })}\n`);
      process.exit(0);
    });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

void main().catch((error: unknown) => {
  process.stderr.write(`${JSON.stringify({
    fatal: error instanceof Error ? error.message : String(error),
  })}\n`);
  process.exitCode = 1;
});
