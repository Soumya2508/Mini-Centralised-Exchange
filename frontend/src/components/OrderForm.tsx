import { useMemo, useState } from "react";

import type { BalanceView, MarketInfo } from "../api/client.js";
import { DecimalError, formatUnits, isAligned, parseUnits, settle } from "../lib/decimal.js";

/**
 * Order entry.
 *
 * Validation here mirrors the engine's rules so the user gets an immediate
 * answer, but it is NOT the authority: the engine validates everything again,
 * and a disagreement is resolved in the engine's favour. The point of
 * validating twice is a responsive form, not a trusted one.
 *
 * Every computation is BigInt. The cost preview uses the engine's own
 * settlement equation rather than multiplying two displayed decimals.
 */
/** The largest multiple of `step` at or below `units`. */
function alignDown(units: bigint, step: bigint): bigint {
  return step <= 0n ? units : units - (units % step);
}

/**
 * A realistic example quantity: about 0.05 of the base asset, rounded DOWN to
 * a whole number of lots so the placeholder is itself a value the exchange
 * would accept. Naively padding zeros produced "0.00000050" on an 8-decimal
 * market, which is a legal lot multiple but not a quantity anyone would type.
 */
function exampleQuantity(market: MarketInfo): string {
  const lot = BigInt(market.lotSizeUnits);
  const target = 5n * 10n ** BigInt(Math.max(0, market.baseDecimals - 2));
  const aligned = alignDown(target, lot);
  return formatUnits(aligned > 0n ? aligned : lot, market.baseDecimals);
}

export function OrderForm(
  { market, balances, onSubmit, busy, balancesKnown }: {
    market: MarketInfo;
    balances: readonly BalanceView[];
    onSubmit: (order: { side: "buy" | "sell"; price: string; quantity: string }) => void;
    busy: boolean;
    /** False when balances could not be read at all. */
    balancesKnown: boolean;
  },
): React.JSX.Element {
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [price, setPrice] = useState("");
  const [quantity, setQuantity] = useState("");

  const check = useMemo(() => {
    if (price.trim() === "" || quantity.trim() === "") {
      return { ok: false as const, problem: null, cost: null };
    }
    try {
      const priceUnits = parseUnits(price, market.quoteDecimals, "price");
      const quantityUnits = parseUnits(quantity, market.baseDecimals, "quantity");
      if (priceUnits === 0n) return { ok: false as const, problem: "Price must be above zero.", cost: null };
      if (quantityUnits === 0n) {
        return { ok: false as const, problem: "Quantity must be above zero.", cost: null };
      }
      if (!isAligned(priceUnits, BigInt(market.tickSizeUnits))) {
        return {
          ok: false as const,
          problem: `Price must be an exact multiple of the ${market.tickSize} tick size.`,
          cost: null,
        };
      }
      if (!isAligned(quantityUnits, BigInt(market.lotSizeUnits))) {
        return {
          ok: false as const,
          problem: `Quantity must be an exact multiple of the ${market.lotSize} lot size.`,
          cost: null,
        };
      }
      const costUnits = settle(priceUnits, quantityUnits, market.baseDecimals);
      const needed = side === "buy" ? costUnits : quantityUnits;
      const asset = side === "buy" ? market.quote : market.base;
      const decimals = side === "buy" ? market.quoteDecimals : market.baseDecimals;
      const cost = `${formatUnits(costUnits, market.quoteDecimals)} ${market.quote}`;
      // With no readable balances there is nothing to check against. Treating
      // "unknown" as "zero" told the user they had no funds when the truth was
      // that the writer could not be read - a different situation calling for
      // a different response.
      if (!balancesKnown) {
        return {
          ok: true as const, cost,
          problem: "Balances cannot be read right now, so affordability was not checked here. "
            + "The exchange will still refuse this if the funds are not there.",
        };
      }
      const held = balances.find((b) => b.asset === asset);
      const available = held === undefined ? 0n : BigInt(held.availableUnits);
      if (available < needed) {
        return {
          ok: false as const,
          cost,
          problem: `This needs ${formatUnits(needed, decimals)} ${asset} but only `
            + `${formatUnits(available, decimals)} is available. The exchange reserves funds `
            + `before matching, so it would refuse this.`,
        };
      }
      return { ok: true as const, problem: null, cost };
    } catch (error) {
      return {
        ok: false as const,
        problem: error instanceof DecimalError ? error.message : String(error),
        cost: null,
      };
    }
  }, [price, quantity, side, market, balances, balancesKnown]);

  return (
    <section className="panel">
      <h2>Place an order</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (check.ok && !busy) onSubmit({ side, price: price.trim(), quantity: quantity.trim() });
        }}
      >
        <div className="sides">
          <button
            type="button"
            className={side === "buy" ? "side side-buy active" : "side side-buy"}
            onClick={() => { setSide("buy"); }}
            aria-pressed={side === "buy"}
          >
            Buy {market.base}
          </button>
          <button
            type="button"
            className={side === "sell" ? "side side-sell active" : "side side-sell"}
            onClick={() => { setSide("sell"); }}
            aria-pressed={side === "sell"}
          >
            Sell {market.base}
          </button>
        </div>

        <label htmlFor="price">
          Price <span className="unit">{market.quote}</span>
          <span className="hint">multiple of {market.tickSize}</span>
        </label>
        <input
          id="price" name="price" type="text" inputMode="decimal" autoComplete="off"
          placeholder={`e.g. ${formatUnits(
            alignDown(parseUnits("68000", market.quoteDecimals, "price"),
              BigInt(market.tickSizeUnits)), market.quoteDecimals)}`}
          value={price} onChange={(e) => { setPrice(e.target.value); }}
        />

        <label htmlFor="quantity">
          Quantity <span className="unit">{market.base}</span>
          <span className="hint">multiple of {market.lotSize}</span>
        </label>
        <input
          id="quantity" name="quantity" type="text" inputMode="decimal" autoComplete="off"
          placeholder={`e.g. ${exampleQuantity(market)}`}
          value={quantity} onChange={(e) => { setQuantity(e.target.value); }}
        />

        {check.cost !== null && (
          <p className="cost">
            {side === "buy" ? "Reserves" : "Proceeds at this price"}: <strong>{check.cost}</strong>
            <span className="muted"> — computed with the engine's settlement equation</span>
          </p>
        )}
        {check.problem !== null && <p className="problem">{check.problem}</p>}

        <button type="submit" className="primary" disabled={!check.ok || busy}>
          {busy ? "Submitting…" : `${side === "buy" ? "Buy" : "Sell"} ${market.base}`}
        </button>
      </form>
      <p className="muted">
        Self-trading is permitted: your own orders can match each other.
      </p>
    </section>
  );
}
