/** What the owner of a position does next to leave a market, including one whose side was cut. No network and no keys here. */
import { PublicKey } from "@solana/web3.js";
import { NOBODY } from "./core.js";
import { isFlat } from "./exit.js";
import { contractsOf, marketOf, type Markets, type Sale } from "./keeper.js";
import type { Portfolio } from "./records.js";

const LONG = 1, BPS = 10_000n;
const max = (a: bigint, b: bigint) => (a > b ? a : b);

export type CloseStep =
  | { do: "sell"; sale: Sale }
  | { do: "clear" }
  | { do: "withdraw"; amount: bigint }
  | { do: "close" }
  | { do: "done" };

/**
 * The matcher that quotes for the maker. A trader's or a keeper's portfolio names none: only the maker is bound.
 * `named` is the deployment's `ammContext`, used when the maker's own field is empty.
 */
export function matcherOf(maker: Portfolio, named?: PublicKey): PublicKey {
  if (!maker.matcherCtx.equals(NOBODY)) return maker.matcherCtx;
  if (named && !named.equals(NOBODY)) return named;
  throw new Error("the maker names no matcher");
}

/** One fill is at most the PropAMM's `maxFillQty`. */
export const fillQty = (worth: bigint, largest: bigint): bigint => {
  if (largest <= 0n) throw new Error("the AMM cannot quote");
  return worth < largest ? worth : largest;
};

/** Money leaves only a flat portfolio, and only then is a token account needed. */
export const tokensNeeded = (p: Portfolio): boolean => isFlat(p) && p.capital > 0n;

/**
 * One step from the accounts as they are now. A sale is `contractsOf`, capped by the AMM, reduce-only, no worse than
 * `worstBps` from the mark. Dust is cleared once that worth is 0. The money is taken out, then the portfolio is closed.
 */
export function closeStep(p: Portfolio, market: PublicKey, markets: Markets, largest: bigint, worstBps: bigint): CloseStep {
  const leg = p.legs.find((l) => l.market.equals(market));
  if (!leg) {
    if (!isFlat(p)) return { do: "done" };
    return tokensNeeded(p) ? { do: "withdraw", amount: p.capital } : { do: "close" };
  }
  if (leg.side === 0) return { do: "clear" };
  const m = marketOf(markets, leg), worth = contractsOf(leg, m);
  if (worth === 0n) return { do: "clear" };
  const takerBuys = leg.side !== LONG, off = (m.markPrice * worstBps) / BPS;
  const limit = takerBuys ? m.markPrice + off : max(m.markPrice - off, 1n);
  return { do: "sell", sale: { market: leg.market, marketId: m.marketId, takerBuys, maxQty: fillQty(worth, largest), limit } };
}
