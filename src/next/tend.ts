/** What a keeper does with everybody's portfolios, beside giving prices. Anybody can do all of it. */
import type { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { errText } from "../lean/mask.js";
import type { Outcome, Seen } from "./chain.js";
import type { DexKeys } from "./core.js";
import * as keeper from "./keeper.js";
import { readPropAmm } from "./records.js";

/** A refresh can pay a winner from what a loser paid just before, so one round is seldom enough. */
const ROUNDS = 4;
/** How far from the mark a position is sold at worst: as far as Core takes a price. The PropAMM sells at the real one. */
const SELL_WORST_BPS = 250n;
const short = (k: PublicKey | string) => k.toString().slice(0, 6);

/**
 * `ours` are the markets that we look after. Anybody can open one in the same DEX and sign its prices, so in any other market
 * nothing is taken over: its price can take the money of whoever does.
 * `takers` are the portfolios of the key `self` that take positions over; `maker` is the one that buys them.
 */
export function tending({ conn, d, live, self, ours, takers, maker, show, send, log }: {
  conn: Connection; d: DexKeys; live: boolean; self: PublicKey; ours: ReadonlySet<string>; takers: ReadonlySet<string>; maker: PublicKey;
  /** The steps that show the maker's matcher the real price of a market, or null if there is none. */
  show: (market: PublicKey, matcher: { program: PublicKey; context: PublicKey; maxAge: bigint }) => Promise<TransactionInstruction[] | null>;
  send: (what: string, steps: TransactionInstruction[]) => Promise<Outcome>; log: (line: string) => void;
}) {
  /** Refreshes everybody in our markets who is not up to date. Who cannot be refreshed is broke, and is closed. */
  async function visitAll(seen: Seen, read: () => Promise<Seen>): Promise<Seen> {
    for (let round = 0; round < ROUNDS; round++) {
      const left = keeper.toRefresh(seen.portfolios.filter((p) => p.value.legs.some((l) => ours.has(l.market.toBase58()))), seen.markets);
      if (left.length === 0) return seen;
      for (const p of left) {
        const { refresh, closeBroke } = keeper.visit(d, p);
        try {
          const o = await send(`refresh ${short(p.key)}`, [refresh]);
          if (o.kind === "refused") await send(`close the broke positions of ${short(p.key)}`, [closeBroke]);
        } catch (e) { log(`WARNING: ${short(p.key)} was not visited: ${errText(e)}`); } // the others still are
      }
      if (!live) return seen;
      seen = await read();
    }
    return seen;
  }

  async function takeOver(seen: Seen, read: () => Promise<Seen>): Promise<Seen> {
    const losers = seen.portfolios.filter((p) => !takers.has(p.key.toBase58())).map((p) => p.key);
    for (const key of losers) {
      const loser = seen.portfolios.find((p) => p.key.equals(key));
      if (!loser) continue;
      const own = seen.portfolios.filter((p) => takers.has(p.key.toBase58()));
      // one position for each visit: afterwards the rest may be fine
      const candidates = keeper.takeable(loser.value, seen.markets, seen.slot).filter((x) => ours.has(x.market.toBase58()));
      if (candidates.length === 0) continue;
      let chosen: { l: (typeof candidates)[0]; found: NonNullable<ReturnType<typeof keeper.takerFor>> } | undefined;
      for (const l of candidates) {
        const found = keeper.takerFor(own, l, keeper.marketOf(seen.markets, l));
        if (found) { chosen = { l, found }; break; }
      }
      if (!chosen) { log(`ALARM: nobody of ours can take ${short(loser.key)}'s position in ${short(candidates[0].market)}`); continue; }
      try {
        const o = await send(`take over from ${short(loser.key)} in ${short(chosen.l.market)}`,
          keeper.takeoverSteps(d, { market: chosen.l.market, loser, taker: chosen.found.taker, contracts: chosen.found.contracts }));
        if (o.kind === "sent") seen = await read();
      } catch (e) { log(`WARNING: takeover from ${short(loser.key)} failed: ${errText(e)}`); }
    }
    return seen;
  }

  /** The program that quotes for the maker: the owner of the account that its portfolio names. */
  async function matcherOf(seen: Seen): Promise<{ program: PublicKey; context: PublicKey; maxAge: bigint }> {
    const p = seen.portfolios.find((x) => x.key.equals(maker));
    if (!p) throw new Error(`the maker ${maker.toBase58()} is not a portfolio of this DEX`);
    if (p.value.owner.equals(self)) throw new Error("the maker belongs to this key, so nothing could be sold to it");
    const context = await conn.getAccountInfo(p.value.matcherCtx);
    if (!context) throw new Error("the maker names no matcher");
    return { program: context.owner, context: p.value.matcherCtx, maxAge: readPropAmm(context.data).maxAge };
  }

  /** Sells what the taking portfolios hold. The next visit sells what is left. */
  async function sellOff(seen: Seen, read: () => Promise<Seen>): Promise<void> {
    const holding = seen.portfolios.filter((p) => takers.has(p.key.toBase58()))
      .map((seller) => ({ seller, sales: keeper.sales(seller.value, seen.markets, seen.slot, SELL_WORST_BPS) }))
      .filter((x) => x.sales.length > 0);
    if (holding.length === 0) return;
    const amm = await matcherOf(seen);
    let buyer = seen.portfolios.find((p) => p.key.equals(maker))!;
    for (const held of holding) {
      let seller = seen.portfolios.find((p) => p.key.equals(held.seller.key)) ?? held.seller;
      for (const sale of held.sales) {
        try {
          const real = await show(sale.market, amm);
          if (!real) { log(`WARNING: no real price of ${short(sale.market)}, so nothing is sold there`); continue; }
          for (const qty of keeper.smaller(sale.maxQty)) {
            const o = await send(`sell ${qty} of ${short(seller.key)}'s position in ${short(sale.market)}`,
              [...real, ...keeper.saleSteps(d, { seller, maker: buyer, matcherProgram: amm.program, sale, qty })]);
            if (o.kind === "sent") {
              seen = await read();
              seller = seen.portfolios.find((p) => p.key.equals(seller.key)) ?? seller;
              buyer = seen.portfolios.find((p) => p.key.equals(maker)) ?? buyer;
              break;
            }
            if (o.kind !== "refused") break;
          }
        } catch (e) { log(`WARNING: ${short(seller.key)} did not sell in ${short(sale.market)}: ${errText(e)}`); }
      }
    }
  }

  return { visitAll, takeOver, matcherOf, sellOff };
}
