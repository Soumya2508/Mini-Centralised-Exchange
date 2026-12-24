# Legacy implementation — archive, not maintained

This is the original TypeScript exchange (Stage 0–4, Aug–Sep 2026): a
transactional Postgres baseline, an in-memory single-writer engine, a custom
WAL with group commit and CRC32 framing, and a Postgres projection worker.

It is kept for reference and for the historical benchmark narrative in
`DEVLOG.md`. Its last working state is commit `e385148`.

**It is not part of the current build.** `tsconfig.json` excludes this
directory, nothing under `src/` imports from it, and its runtime compatibility
is not maintained — dependencies and scripts have moved on.

The second-generation implementation under `src/` shares no code with it. See
`docs/STAGE_A_LLD.md` for why the engine, accounting model and transaction
representation are being rebuilt rather than extended.
