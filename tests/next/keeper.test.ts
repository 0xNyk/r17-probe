import { test } from "node:test";
import assert from "node:assert/strict";
import type { Connection, PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { Outcome, Seen } from "../../src/next/chain.js";
import * as keeper from "../../src/next/keeper.js";
import { wanted } from "../../src/next/prices.js";
import * as rec from "../../src/next/records.js";
import { tending } from "../../src/next/tend.js";
import { COIN, K0, LONG, SHORT, USD, key, known, leg, market, portfolio } from "./world.js";

test("margins: 2.5% of the value, the market's minimum, and a cushion on a side that was cut", () => {
  const m = market();
  assert.equal(leg(m, LONG, 10n).cachedMm, 25n * USD);
  assert.equal(keeper.marginNeeded({ ...leg(m, LONG, 1n), rawBasis: 10n }, m, m.mmBps), USD);
  const cut = market({ oiLong: 50n * COIN });
  assert.equal(leg(cut, LONG, 10n).cachedMm, 12_500_000n + 3n);
  assert.equal(leg(cut, SHORT, 10n).cachedMm, 25n * USD);
});

test("a portfolio is up to date until the price moves, money can fill a lock or a gain can be paid", () => {
  const m = market();
  const says = (p: keeper.At<rec.Portfolio>, now = m) => keeper.isUpToDate(p.value, known(now));
  assert.ok(says(portfolio(10, 0n, [leg(m, LONG, 10n)])));
  assert.ok(says(portfolio(10, 0n, [])));
  assert.ok(!says(portfolio(10, 0n, [leg(m, LONG, 10n)]), market({ kLong: K0 + 1n })));
  const short = leg(m, LONG, 10n, { lockedMm: USD });
  assert.ok(says(portfolio(10, 0n, [short])) && !says(portfolio(10, 1n, [short])));
  const owed = [leg(m, LONG, 10n, { posPnl: 5n * USD })];
  assert.ok(says(portfolio(10, 0n, owed), market({ totalPosPnl: 5n * USD })));
  assert.ok(!says(portfolio(10, 0n, owed), market({ totalPosPnl: 5n * USD, realizedPool: 1n })));
});

test("a gain is paid in full, in part, or not at all", () => {
  const owes = (over: Partial<rec.Market>) => keeper.payable(market({ totalPosPnl: 10n, ...over }), 6n);
  assert.equal(owes({ realizedPool: 10n }), 6n);
  assert.equal(owes({ realizedPool: 9n }), 5n);
  assert.equal(owes({ realizedPool: 4n }), 0n);
  // insurance fills the gap only up to the market's limit, and only to pay everything
  assert.equal(owes({ realizedPool: 9n, insurance: 2n, maxFrontBps: 5000 }), 6n);
  assert.equal(owes({ realizedPool: 9n, insurance: 1n, maxFrontBps: 5000 }), 5n);
  assert.equal(owes({ realizedPool: 9n, insurance: 2n, insFronted: 2n, maxFrontBps: 5000 }), 5n);
  assert.equal(owes({ realizedPool: 10n, status: 1 }), 0n);
});

test("everybody is refreshed, the largest loser first, and who is up to date is left out", () => {
  const m = market(), now = market({ kLong: K0 - 5n * 10_000n * USD, kShort: K0 + 5n * 10_000n * USD });
  const all = [portfolio(10, 0n, [leg(m, SHORT, 9n)]), portfolio(20, 0n, [leg(m, LONG, 1n)]),
    portfolio(30, 0n, [leg(now, LONG, 5n)]), portfolio(40, 0n, [leg(m, LONG, 8n)])];
  assert.deepEqual(keeper.toRefresh(all, known(now)).map((p) => p.key.toBase58()), [40, 20, 10].map((n) => key(n).toBase58()));
});

test("who can be taken over: short of all margins together, or under three fifths of this one", () => {
  const a = market(), b = market({ marketId: 2n });
  const taken = (capital: bigint, legs: rec.Leg[], slot = 0n, now = known(a, b)) =>
    keeper.takeable(portfolio(10, capital, legs).value, now, slot).map((l) => l.marketId);
  const lock = (n: bigint) => leg(a, LONG, 10n, { lockedMm: n * USD }); // needs $25
  assert.deepEqual(taken(0n, [lock(25n)]), []);
  assert.deepEqual(taken(0n, [lock(24n)]), [1n]);
  // a gain elsewhere counts in full, but not below three fifths
  const gain = leg(b, SHORT, 10n, { posPnl: 100n * USD });
  assert.deepEqual(taken(0n, [lock(15n), gain]), []);
  assert.deepEqual(taken(0n, [lock(14n), gain]), [1n]);
  // only while the market of that gain has a young price, and nobody is taken at an old price
  assert.deepEqual(taken(0n, [lock(24n), gain], 50n, known(a, market({ marketId: 2n, maxStaleness: 49n }))), [1n]);
  assert.deepEqual(taken(0n, [lock(24n)], 101n), []);
  // the one that lacks most of its margin comes first
  assert.deepEqual(taken(0n, [lock(20n), leg(b, LONG, 1n, { lockedMm: USD })]), [2n, 1n]);
});

test("the taker is on the same side or empty there, and has money for the initial margin", () => {
  const m = market(), x = leg(m, LONG, 10n);
  const rich = portfolio(20, 100n * USD, []), poor = portfolio(30, 50n * USD, []);
  const opposite = portfolio(40, 1000n * USD, [leg(m, SHORT, 1n)]);
  const found = keeper.takerFor([poor, opposite, rich], x, m);
  assert.ok(found!.taker.key.equals(key(20)));
  assert.equal(found!.contracts, 20n * COIN); // $100 at 5% is $2,000, which is 20 coins
  assert.equal(keeper.takerFor([opposite, portfolio(50, 0n, [])], x, m), null);
  // a flat place that still holds an unpaid gain is no obstacle
  const flat = portfolio(60, 100n * USD, [leg(m, 0, 0n, { posPnl: USD })]);
  assert.ok(keeper.takerFor([flat], x, m)!.taker.key.equals(key(60)));
});

test("a visit is a refresh, or the call that closes what is broke", () => {
  const d = { program: key(80), dex: key(90), mint: key(81), vault: key(82) };
  const { refresh, closeBroke } = keeper.visit(d, portfolio(10, 0n, [leg(market(), LONG, 10n)]));
  assert.deepEqual([...refresh.data, ...closeBroke.data], [10, 12]);
  assert.deepEqual(refresh.keys, closeBroke.keys);
});

test("a takeover refreshes both before", () => {
  const m = market();
  const steps = keeper.takeoverSteps({ program: key(80), dex: key(90), mint: key(81), vault: key(82) }, {
    market: key(1), loser: portfolio(10, 0n, [leg(m, LONG, 10n)]), taker: portfolio(20, USD, []), contracts: 7n });
  assert.deepEqual(steps.map((s) => s.data[0]), [10, 10, 15]);
  assert.equal(steps[2].data.readBigUInt64LE(1), 7n);
});

test("what was taken over is sold: longs under the mark, shorts over it, a cut side by its contracts", () => {
  const a = market(), b = market({ marketId: 2n, oiShort: 50n * COIN }), flat = market({ marketId: 3n });
  const p = portfolio(20, 0n, [leg(a, LONG, 10n), leg(b, SHORT, 10n), leg(flat, 0, 0n, { posPnl: USD })]).value;
  const got = (slot: bigint, ...ms: rec.Market[]) => keeper.sales(p, known(...ms), slot, 100n)
    .map((x) => [x.marketId, x.takerBuys, x.maxQty, x.limit]);
  assert.deepEqual(got(0n, a, b, flat), [[1n, false, 10n * COIN, 99n * USD], [2n, true, 5n * COIN, 101n * USD]]);
  assert.deepEqual(got(101n, a, b, flat), []); // the price is old
  assert.deepEqual(got(0n, { ...a, status: 1 }, b, flat).map((x) => x[0]), [2n]);
});

test("a sale refreshes both, only reduces, and gets smaller down to one unit", () => {
  const m = market(), d = { program: key(80), dex: key(90), mint: key(81), vault: key(82) };
  const seller = portfolio(20, 0n, [leg(m, LONG, 10n)]), maker = portfolio(30, USD, []);
  const [sale] = keeper.sales(seller.value, known(m), 0n, 100n);
  const steps = keeper.saleSteps(d, { seller, maker, matcherProgram: key(70), sale, qty: 7n });
  assert.deepEqual(steps.map((s) => s.data[0]), [10, 10, 23]);
  assert.deepEqual([...steps[2].data.subarray(1, 3)], [1, 0]); // only reduce, the taker sells
  assert.equal(steps[2].data.readBigUInt64LE(3), 7n);
  assert.ok(steps[2].keys[1].pubkey.equals(seller.key) && steps[2].keys[3].pubkey.equals(maker.key));
  assert.deepEqual([keeper.smaller(100n), keeper.smaller(3n)], [[100n, 25n, 6n], [3n]]);
});

test("a dead leg after a cut is not taken over, does not starve a live one, and does not ask for a price", () => {
  const cut = market({ lastOracleSlot: 1000n, oiLong: 1n, rawBasisLong: 100n * COIN });
  const liveM = market({ lastOracleSlot: 1000n, marketId: 2n });
  const dead = { ...leg(cut, LONG, 1n), rawBasis: 1n, cachedMm: 100n * USD, cachedIm: 200n * USD, lockedMm: 0n };
  const live = leg(liveM, LONG, 10n, { lockedMm: 24n * USD });
  assert.ok(dead.rawBasis > 0n && keeper.contractsOf(dead, cut) === 0n && dead.lockedMm < dead.cachedMm);
  const onlyDead = portfolio(10, 50n * USD, [dead]);
  assert.deepEqual(keeper.takeable(onlyDead.value, known(cut), 1001n), []);
  const both = portfolio(11, 0n, [dead, live]);
  assert.deepEqual(keeper.takeable(both.value, known(cut, liveM), 1001n).map((l) => l.marketId), [2n]);
  const prices = new Map([[key(1).toBase58(), 99n * USD], [key(2).toBase58(), 100n * USD]]);
  assert.equal(wanted([onlyDead], known(cut), prices, 1001n, new Set()).get(key(1).toBase58()), undefined);
});

test("a takeover refreshes the loser again only when a gain can be paid and no flat leg would vanish", () => {
  const m = market(), other = market({ marketId: 2n });
  const d = { program: key(80), dex: key(90), mint: key(81), vault: key(82) };
  const steps = (legs: rec.Leg[]) => keeper.takeoverSteps(d, {
    market: key(1), loser: portfolio(10, 0n, legs), taker: portfolio(20, USD, []), contracts: 7n,
  }).map((s) => s.data[0]);
  assert.deepEqual(steps([leg(m, LONG, 10n, { posPnl: USD })]), [10, 10, 10, 15]);
  assert.deepEqual(steps([leg(m, LONG, 10n)]), [10, 10, 15]);
  assert.deepEqual(steps([leg(m, LONG, 10n, { posPnl: USD }), leg(other, 0, 0n, { posPnl: USD })]), [10, 10, 15]);
});

const d = { program: key(80), dex: key(90), mint: key(81), vault: key(82) };
const matcherProgram = key(70), matcherCtx = key(71), self = key(99);
const ammData = (() => {
  const data = Buffer.alloc(rec.PROP_AMM_SIZE);
  data.write("MRET", 0, "latin1");
  data.writeBigUInt64LE(30n, rec.PROP_AMM.maxAge[1]);
  return data;
})();
const conn = { getAccountInfo: async () => ({ owner: matcherProgram, data: ammData }) } as unknown as Connection;
const seenOf = (markets: rec.Market[], portfolios: keeper.At<rec.Portfolio>[], slot = 0n): Seen =>
  ({ slot, markets: known(...markets), portfolios });
const refreshMarkets = (steps: TransactionInstruction[], who: PublicKey) => {
  const ix = steps.find((s) => s.data[0] === 10 && s.keys[1].pubkey.equals(who));
  return ix ? ix.keys.slice(2).map((k) => k.pubkey.toBase58()) : [];
};

test("takeOver re-reads after the first sent takeover so the next one refreshes the taker's new market", async () => {
  const a = market(), b = market({ marketId: 2n });
  const taker0 = portfolio(20, 1000n * USD, []);
  const loserA = portfolio(10, 0n, [leg(a, LONG, 10n, { lockedMm: 24n * USD })]);
  const loserB = portfolio(11, 0n, [leg(b, LONG, 10n, { lockedMm: 24n * USD })]);
  const maker = portfolio(30, USD, []);
  maker.value.matcherCtx = matcherCtx;
  let current = seenOf([a, b], [taker0, loserA, loserB, maker]);
  const sent: TransactionInstruction[][] = [];
  const { takeOver } = tending({
    conn, d, live: true, self, ours: new Set([key(1), key(2)].map((k) => k.toBase58())),
    takers: new Set([taker0.key.toBase58()]), maker: maker.key, show: async () => [], log: () => {},
    send: async (_what, steps) => { sent.push(steps); return { kind: "sent", signature: "sig", slot: 1 }; },
  });
  let reads = 0;
  const after = await takeOver(current, async () => {
    reads++;
    const taker = portfolio(20, 1000n * USD, [leg(a, LONG, 1n)]);
    current = seenOf([a, b], [taker, loserB, maker]);
    return current;
  });
  assert.equal(sent.length, 2);
  assert.equal(reads, 2);
  assert.deepEqual(refreshMarkets(sent[0], taker0.key), []);
  assert.deepEqual(refreshMarkets(sent[1], taker0.key), [key(1).toBase58()]);
  assert.ok(after.portfolios.some((p) => p.key.equals(taker0.key) && p.value.legs.some((l) => l.market.equals(key(1)))));
});

test("takeOver takes a later underwater leg when the first has no compatible taker", async () => {
  const a = market(), b = market({ marketId: 2n });
  const first = leg(a, LONG, 10n, { lockedMm: 0n });
  const second = leg(b, LONG, 10n, { lockedMm: 24n * USD });
  const loser = portfolio(10, 0n, [first, second]);
  const taker = portfolio(20, 1000n * USD, [leg(a, SHORT, 1n)]);
  const maker = portfolio(30, USD, []);
  maker.value.matcherCtx = matcherCtx;
  assert.equal(keeper.takerFor([taker], first, a), null);
  assert.ok(keeper.takerFor([taker], second, b));
  assert.deepEqual(keeper.takeable(loser.value, known(a, b), 0n).map((l) => l.marketId), [1n, 2n]);
  const logs: string[] = [], sent: string[] = [];
  const { takeOver } = tending({
    conn, d, live: true, self, ours: new Set([key(1), key(2)].map((k) => k.toBase58())),
    takers: new Set([taker.key.toBase58()]), maker: maker.key, show: async () => [], log: (l) => logs.push(l),
    send: async (what) => { sent.push(what); return { kind: "sent", signature: "sig", slot: 1 }; },
  });
  await takeOver(seenOf([a, b], [loser, taker, maker]), async () => seenOf([a, b], [loser, taker, maker]));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].includes(key(2).toBase58().slice(0, 6)));
  assert.equal(logs.filter((l) => l.startsWith("ALARM")).length, 0);
});

test("sellOff re-reads after a confirmed sale and shows each market once across smaller retries", async () => {
  const a = market(), b = market({ marketId: 2n });
  const seller0 = portfolio(20, 0n, [leg(a, LONG, 10n), leg(b, LONG, 10n)]);
  const maker = portfolio(30, USD, []);
  maker.value.matcherCtx = matcherCtx;
  let current = seenOf([a, b], [seller0, maker]);
  const shown: string[] = [], sent: TransactionInstruction[][] = [];
  let refusedOnce = false, reads = 0;
  const { sellOff } = tending({
    conn, d, live: true, self, ours: new Set([key(1), key(2)].map((k) => k.toBase58())),
    takers: new Set([seller0.key.toBase58()]), maker: maker.key, log: () => {},
    show: async (market) => { shown.push(market.toBase58()); return []; },
    send: async (_what, steps) => {
      sent.push(steps);
      if (!refusedOnce) { refusedOnce = true; return { kind: "refused", refused: 1, text: "no" } satisfies Outcome; }
      return { kind: "sent", signature: "sig", slot: 1 };
    },
  });
  await sellOff(current, async () => {
    reads++;
    const seller = reads === 1 ? portfolio(20, 0n, [leg(b, LONG, 10n)]) : portfolio(20, 0n, []);
    current = seenOf([a, b], [seller, maker]);
    return current;
  });
  assert.deepEqual(shown, [key(1).toBase58(), key(2).toBase58()]);
  assert.equal(reads, 2);
  assert.ok(sent.length >= 3);
  const sellerRefresh = (steps: TransactionInstruction[]) =>
    steps.find((s) => s.data[0] === 10 && s.keys[1].pubkey.equals(seller0.key))!;
  assert.deepEqual(sellerRefresh(sent[2]).keys.slice(2).map((k) => k.pubkey.toBase58()), [key(2).toBase58()]);
});
