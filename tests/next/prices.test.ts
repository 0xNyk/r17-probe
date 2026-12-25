import { test } from "node:test";
import assert from "node:assert/strict";
import * as adapter from "../../src/next/adapter.js";
import type { At } from "../../src/next/keeper.js";
import { atPrice, isNearlyShort, publicationDue, wanted } from "../../src/next/prices.js";
import type { Market, Portfolio } from "../../src/next/records.js";
import { COIN, K0, LONG, SHORT, USD, key, known, leg, market, portfolio } from "./world.js";

const M = key(1).toBase58(), M2 = key(2).toBase58();
const at = (usd: number) => new Map([[M, BigInt(Math.round(usd * 1e6))]]);
const why = (m: Market, usd: number, slot: bigint, people: At<Portfolio>[] = [], following: string[] = []) =>
  wanted(people, known(m), at(usd), slot, new Set(following)).get(M);

test("a price is due at 45% of the time that it may be old, and never twice in a slot", () => {
  const m = market({ lastOracleSlot: 1000n });
  assert.equal(why(m, 100, 1044n), undefined);
  assert.equal(why(m, 100, 1045n), "due");
  assert.equal(why(market({ lastOracleSlot: 1000n, markPrice: 0n }), 100, 1000n), undefined);
  assert.equal(why(market({ lastOracleSlot: 1000n, markPrice: 0n }), 100, 1001n), "first price");
  assert.equal(why(market({ lastOracleSlot: 1000n, status: 1 }), 100, 1099n), undefined);
});

test("it follows the feed from 2% away until it is 1% away, but not in a market without positions", () => {
  const m = market({ lastOracleSlot: 1000n });
  assert.equal(why(m, 101.99, 1001n), undefined);
  assert.equal(why(m, 102, 1001n), "far");
  assert.equal(why(m, 101.5, 1001n, [], [M]), "far");
  assert.equal(why(m, 101, 1001n, [], [M]), undefined);
  const empty = market({ lastOracleSlot: 1000n, oiLong: 0n, oiShort: 0n, rawBasisLong: 0n, rawBasisShort: 0n });
  assert.equal(why(empty, 110, 1001n), undefined);
});

test("at a new mark a long wins what a short loses, and a side that was cut moves less for each unit", () => {
  const up = atPrice(market(), 101n * USD);
  assert.deepEqual([up.kLong - K0, up.kShort - K0], [10_000n * USD, -10_000n * USD]);
  assert.equal(atPrice(market({ oiLong: 50n * COIN }), 101n * USD).kLong - K0, 5_000n * USD);
});

test("somebody short at the real price wants it, before the mark is there", () => {
  const m = market({ lastOracleSlot: 1000n });
  // 10 coins at $100: $25 of margin locked and $10 more
  const p = portfolio(10, 10n * USD, [leg(m, LONG, 10n)]);
  assert.ok(!isNearlyShort(p.value, known(m), at(100)));
  assert.equal(why(m, 99.6, 1001n, [p]), undefined);
  // $10 lost, the margin just covered: the lead makes it early
  assert.equal(why(m, 99, 1001n, [p]), "somebody is short");
  assert.equal(why(m, 101, 1001n, [p]), undefined);
  assert.equal(why(m, 101, 1001n, [portfolio(10, 10n * USD, [leg(m, SHORT, 10n)])]), "somebody is short");
  // the mark is at the price: one more update would not help
  assert.equal(why(m, 100, 1001n, [portfolio(10, 0n, [leg(m, LONG, 10n)])]), undefined);
});

test("a gain in one market carries a loss in another, and both prices are wanted if it does not", () => {
  const [a, b] = [market({ lastOracleSlot: 1000n }), market({ lastOracleSlot: 1000n, marketId: 2n })];
  const p = portfolio(10, 20n * USD, [leg(a, LONG, 10n), leg(b, SHORT, 10n)]);
  const wants = (x: number, y: number) => [...wanted([p], known(a, b),
    new Map([[M, BigInt(x * 1e6)], [M2, BigInt(y * 1e6)]]), 1001n, new Set()).keys()].sort();
  assert.deepEqual(wants(99, 99), []);
  assert.deepEqual(wants(99, 101), [M, M2].sort());
});

test("a publication is recorded again once it is older than half of the PropAMM's maxAge", () => {
  const due = (age: bigint, lamports = 1e9, min = 5e7, maxAge = 15n) =>
    publicationDue(1_000n, 1_000n + age, maxAge, lamports, min);
  assert.equal(due(0n), false);
  assert.equal(due(7n), false); // 7 * 2 <= 15: Note still takes it, and withGoodFeed would skip a young Pyth account
  assert.equal(due(8n), true);
  assert.equal(due(15n), true);
  assert.equal(due(847n), true); // the live BTC adapter, quiet market
  assert.equal(publicationDue(0n, 1_000n, 15n, 1e9, 5e7), true); // never recorded
  assert.equal(publicationDue(1_010n, 1_000n, 15n, 1e9, 5e7), false); // clock a little ahead
  assert.equal(due(8n, 5e7 - 1, 5e7), false); // below MIN_SOL: takeovers only
  assert.equal(due(8n, 5e7, 5e7), true);
  assert.equal(due(8n, 1e9, 5e7, 0n), false);
});

test("a publication refresh records the adapter and leaves the mark where the last price step put it", () => {
  const recorded = adapter.record(key(1), key(2), key(3), adapter.FEED.pyth);
  const cranked = adapter.crank(key(1), key(4), key(2), key(5));
  assert.deepEqual([...recorded.data], [2, adapter.FEED.pyth]);
  assert.equal(cranked.data[0], 1);
});
