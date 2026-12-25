import { test } from "node:test";
import assert from "node:assert/strict";
import { PublicKey } from "@solana/web3.js";
import { closeStep, fillQty, matcherOf, tokensNeeded } from "../../src/next/close.js";
import { contractsOf } from "../../src/next/keeper.js";
import { COIN, LONG, SHORT, USD, key, known, leg, market, portfolio } from "./world.js";

const a = market(), cut = market({ oiLong: 50n * COIN });
const A = key(1);
const dust = market({ oiLong: 1n, rawBasisLong: 100n * COIN });
const withMatcher = (n: number, capital: bigint, legs: ReturnType<typeof leg>[], ctx = key(70)) => {
  const p = portfolio(n, capital, legs);
  return { ...p, value: { ...p.value, matcherCtx: ctx } };
};

test("the maker names the matcher; a trader's empty field is not used", () => {
  const trader = portfolio(10, USD, [leg(a, LONG, 1n)]).value;
  const maker = withMatcher(20, USD, []).value;
  assert.ok(trader.matcherCtx.equals(PublicKey.default));
  assert.ok(matcherOf(maker).equals(key(70)));
  assert.ok(matcherOf({ ...maker, matcherCtx: PublicKey.default }, key(71)).equals(key(71)));
  assert.throws(() => matcherOf(trader), /the maker names no matcher/);
  assert.throws(() => matcherOf({ ...maker, matcherCtx: PublicKey.default }), /the maker names no matcher/);
});

test("a sale is the contracts still held, in pieces of at most the AMM's fill", () => {
  assert.equal(fillQty(25n, 10n), 10n);
  assert.equal(fillQty(7n, 10n), 7n);
  assert.throws(() => fillQty(1n, 0n), /cannot quote/);
  const p = portfolio(10, USD, [leg(a, LONG, 25n)]).value;
  const step = closeStep(p, A, known(a), 10n * COIN, 100n);
  assert.equal(step.do, "sell");
  if (step.do !== "sell") return;
  assert.deepEqual([step.sale.takerBuys, step.sale.maxQty, step.sale.limit], [false, 10n * COIN, 99n * USD]);
  const cutStep = closeStep(portfolio(10, USD, [leg(cut, LONG, 10n)]).value, A, known(cut), 100n * COIN, 100n);
  assert.equal(cutStep.do, "sell");
  if (cutStep.do !== "sell") return;
  assert.equal(cutStep.sale.maxQty, 5n * COIN);
  const short = closeStep(portfolio(10, USD, [leg(a, SHORT, 2n)]).value, A, known(a), 10n * COIN, 100n);
  assert.equal(short.do, "sell");
  if (short.do !== "sell") return;
  assert.deepEqual([short.sale.takerBuys, short.sale.maxQty, short.sale.limit], [true, 2n * COIN, 101n * USD]);
});

test("on a cut side the worth can round to 0 while units remain: that dust is cleared", () => {
  const l = { ...leg(dust, LONG, 10n), rawBasis: 50n };
  assert.equal(contractsOf(l, dust), 0n);
  assert.equal(closeStep(portfolio(10, USD, [l]).value, A, known(dust), COIN, 100n).do, "clear");
  assert.equal(closeStep(portfolio(10, USD, [leg(a, 0, 0n)]).value, A, known(a), COIN, 100n).do, "clear");
});

test("each pass reads the accounts again, so a capped fill makes progress towards the dust", () => {
  const largest = 10n * COIN;
  let coins = 25n;
  const seen: string[] = [];
  for (let n = 0; n < 6; n++) {
    const p = portfolio(10, USD, coins === 0n ? [] : [leg(a, LONG, coins)]).value;
    const step = closeStep(p, A, known(a), largest, 100n);
    seen.push(step.do === "sell" ? `sell ${step.sale.maxQty}` : step.do);
    if (step.do === "sell") coins -= step.sale.maxQty / COIN;
    else break;
  }
  assert.deepEqual(seen, [`sell ${10n * COIN}`, `sell ${10n * COIN}`, `sell ${5n * COIN}`, "withdraw"]);
  const stale = portfolio(10, USD, [leg(a, LONG, 25n)]).value;
  const again = closeStep(stale, A, known(a), largest, 100n);
  assert.equal(again.do, "sell");
  if (again.do !== "sell") return;
  assert.equal(again.sale.maxQty, 10n * COIN);
});

test("after the last position is gone the money is withdrawn, then the empty portfolio is closed", () => {
  const funded = portfolio(10, 5n * USD, []).value;
  const empty = portfolio(10, 0n, []).value;
  assert.ok(tokensNeeded(funded) && !tokensNeeded(empty) && !tokensNeeded(portfolio(10, 5n * USD, [leg(a, LONG, 1n)]).value));
  assert.deepEqual(closeStep(funded, A, known(a), COIN, 100n), { do: "withdraw", amount: 5n * USD });
  assert.deepEqual(closeStep(empty, A, known(a), COIN, 100n), { do: "close" });
  const other = market({ marketId: 2n });
  assert.equal(closeStep(portfolio(10, 5n * USD, [leg(other, LONG, 1n)]).value, A, known(a, other), COIN, 100n).do, "done");
});
