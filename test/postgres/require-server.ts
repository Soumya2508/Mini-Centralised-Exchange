/**
 * Preflight for the strict PostgreSQL test command.
 *
 * `npm run test:pg` SKIPS when no server is reachable, which is right for a
 * machine that has none - but it means a green run proves nothing about the
 * PostgreSQL implementation. `npm run test:pg:strict` runs this first and
 * exits non-zero if the server is missing, so CI and release checks fail
 * loudly rather than passing silently.
 */

import { postgresAvailable } from "./support.js";

const { available, reason } = await postgresAvailable();
if (!available) {
  process.stderr.write(
    `FATAL: the PostgreSQL integration suite requires a reachable server and none was found.\n` +
    `  reason: ${reason}\n` +
    `  expected at: ${process.env["PGEX_HOST"] ?? "/tmp/pgrun"}:${process.env["PGEX_PORT"] ?? 5433} as ${process.env["PGEX_USER"] ?? "postgres"}\n` +
    `  Override with PGEX_HOST, PGEX_PORT, PGEX_USER, PGEX_PASSWORD.\n` +
    `  Use 'npm run test:pg' instead to allow skipping.\n`,
  );
  process.exit(1);
}
process.stdout.write("PostgreSQL server reachable; running the integration suite strictly.\n");
