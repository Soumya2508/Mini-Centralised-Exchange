import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { mutationFromError, projectionFreshness } from "../lib/freshness.js";

describe("the freshness contract", () => {
  test("projected data is stale until it reaches the watermark", () => {
    assert.deepEqual(projectionFreshness(10, 12), {
      kind: "not-fresh", asOfDecisionSeq: 10, waitingFor: 12,
    });
    assert.deepEqual(projectionFreshness(12, 12), { kind: "fresh", asOfDecisionSeq: 12 });
    // Past the watermark is fresh; the watermark is conservative.
    assert.deepEqual(projectionFreshness(40, 12), { kind: "fresh", asOfDecisionSeq: 40 });
    // Nothing being waited for means nothing is stale.
    assert.deepEqual(projectionFreshness(0, null), { kind: "fresh", asOfDecisionSeq: 0 });
  });

  test("an uncertain outcome is distinct from a rejection and from a dead writer", () => {
    const uncertain = mutationFromError(
      "durability-unknown", "DURABILITY_UNKNOWN", "sync failed",
      { retryWithSameIdempotencyKey: true, recovery: "Retry with the SAME key." });
    assert.equal(uncertain.kind, "uncertain");
    assert.equal(uncertain.kind === "uncertain" && uncertain.retryWithSameKey, true);

    const rejected = mutationFromError(
      "business-rejection", "INSUFFICIENT_FUNDS", "not enough", {});
    assert.equal(rejected.kind, "rejected");

    const dead = mutationFromError("poisoned", "ENGINE_POISONED", "fail-stopped", {});
    assert.equal(dead.kind, "poisoned");

    // Three different states. Collapsing any two of them misleads the user
    // about whether their order exists.
    assert.equal(new Set([uncertain.kind, rejected.kind, dead.kind]).size, 3);
  });

  test("an uncertain outcome without a key offers no safe retry", () => {
    const state = mutationFromError(
      "durability-unknown", "DURABILITY_UNKNOWN", "sync failed",
      { retryWithSameIdempotencyKey: false, recovery: "Read back your orders." });
    assert.equal(state.kind === "uncertain" && state.retryWithSameKey, false);
  });

  test("admission refusal is not a rejection: nothing happened", () => {
    const state = mutationFromError("queue-saturated", "QUEUE_FULL", "full", {});
    assert.equal(state.kind, "saturated");
  });
});
