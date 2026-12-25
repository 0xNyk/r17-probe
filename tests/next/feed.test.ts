import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey, type Connection, type TransactionInstruction } from "@solana/web3.js";
import { parsePythAccumulatorUpdate, type PythAccumulatorUpdate, type PythFeedUpdate } from "../../src/lean/pyth.js";
import { legacyTxSize, type PythCheckedReading, type PythCheckedSource } from "../../src/lean/pyth-keeper.js";
import { feedAccount, feedsOf, postFeeds, postSteps, type Feed } from "../../src/next/feed.js";
import { key } from "./world.js";
import * as fs from "fs";

const VERIFY_VAA = "6738b1e5f0674449";
const BTC = Buffer.from("e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", "hex");
const ETH = Buffer.from("ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", "hex");
const FX = JSON.parse(fs.readFileSync(new URL("../lean/fixtures/pyth-real.json", import.meta.url), "utf8"));
const REAL = parsePythAccumulatorUpdate(Buffer.from(FX.hermesBinary, "base64"));

const feedUpdate = (feedId: Buffer, over: Partial<PythFeedUpdate> = {}): PythFeedUpdate => ({
  feedId, message: Buffer.alloc(85), proof: Array.from({ length: 12 }, () => Buffer.alloc(20)),
  price: 1n, conf: 0n, expo: -8, publishTime: 1n, prevPublishTime: 0n, priceE6: 1_000_000n, confE6: 0n, ...over,
});
/** A 13-signature VAA of about 958 bytes, the size of a current mainnet Wormhole proof. */
const sharedUpdate = (feeds: Buffer[]): PythAccumulatorUpdate => {
  const vaa = Buffer.alloc(958); vaa[0] = 1; vaa[5] = 13;
  return { vaa, guardianSetIndex: 0, numSignatures: 13, updates: feeds.map((feedId) => feedUpdate(feedId)) };
};
const readingOf = (feedId: Buffer, update: PythAccumulatorUpdate): PythCheckedReading => {
  const feed = update.updates.find((u) => u.feedId.equals(feedId))!;
  return { update, feed, priceE6: feed.priceE6!, confE6: feed.confE6!, fetchedMs: Date.now(),
    check: { ok: true, reason: "", maxDevBps: 0, used: ["coinbase"] } };
};
const sourceOf = (read: PythCheckedSource["read"], latest: PythCheckedSource["latest"]): PythCheckedSource => ({
  name: "pyth", stats: { reads: 0, ok: 0, rejected: 0, hermesErrors: 0, maxDevBps: 0 }, read, latest,
});
const feedOf = (symbol: string, n: number, feedId: Buffer, source: PythCheckedSource): Feed => ({
  symbol, market: key(n), adapter: key(n + 20), feed: feedAccount(feedId), feedId, maxFeedAge: 60n, source,
});
const verifies = (groups: TransactionInstruction[][]) =>
  groups.flat().filter((ix) => ix.data.subarray(0, 8).toString("hex") === VERIFY_VAA).length;

test("a price is written into the account that the adapters read, the public one of Pyth", async () => {
  const feedId = Buffer.from("e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", "hex");
  assert.equal(feedAccount(feedId).toBase58(), "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo");
  const one = { feedId, message: Buffer.alloc(85), proof: [], price: 1n, conf: 0n, expo: -8, publishTime: 1n, prevPublishTime: 0n, priceE6: 1n, confE6: 0n };
  const groups = await postSteps(new PublicKey(Buffer.alloc(32, 9)), feedId, { vaa: Buffer.alloc(600), guardianSetIndex: 0, numSignatures: 3, updates: [one] }, "test");
  assert.ok(groups.flat().some((ix) => ix.keys.some((k) => k.isWritable && k.pubkey.equals(feedAccount(feedId)))));
});

test("show() reads every needed feed source at once", async () => {
  let inflight = 0, most = 0;
  const delayed = sourceOf(async () => {
    inflight++; most = Math.max(most, inflight);
    await new Promise((done) => setTimeout(done, 40));
    inflight--;
    return null;
  }, () => null);
  const feeds = [feedOf("BTC", 1, BTC, delayed), feedOf("ETH", 2, ETH, delayed)];
  const prices = feedsOf({
    conn: {} as Connection, payer: Keypair.generate(), oracle: key(9), live: false,
    send: async () => ({ kind: "would work" }), log: () => undefined,
  });
  assert.equal(await prices.show(feeds, feeds.map((f) => f.market), { program: key(8), context: key(7), maxAge: 30n }), null);
  assert.equal(most, 2);
});

test("two feeds that share a VAA are verified once, in three transactions that each fit", async () => {
  const payer = Keypair.generate();
  const update = sharedUpdate([BTC, ETH]);
  const alone = [
    ...await postSteps(payer.publicKey, BTC, { ...update, updates: [feedUpdate(BTC)] }, "one"),
    ...await postSteps(payer.publicKey, ETH, { ...update, updates: [feedUpdate(ETH)] }, "two"),
  ];
  assert.equal(alone.length, 4);
  assert.equal(verifies(alone), 2);

  const together = await postFeeds(payer.publicKey, [BTC, ETH], update, "both");
  assert.equal(together.length, 3);
  assert.equal(verifies(together), 1);
  for (const g of together) assert.ok(legacyTxSize(payer.publicKey, g) <= 1232, `tx size ${legacyTxSize(payer.publicKey, g)}`);
  assert.ok(together.flat().some((ix) => ix.keys.some((k) => k.isWritable && k.pubkey.equals(feedAccount(BTC)))));
  assert.ok(together.flat().some((ix) => ix.keys.some((k) => k.isWritable && k.pubkey.equals(feedAccount(ETH)))));

  const sent: TransactionInstruction[][] = [];
  const prices = feedsOf({
    conn: { getMultipleAccountsInfo: async (keys: PublicKey[]) => keys.map(() => null) } as unknown as Connection,
    payer, oracle: key(9), live: true, log: () => undefined,
    send: async (_what, steps) => { sent.push(steps); return { kind: "sent", signature: "sig", slot: 1 }; },
    fetchLatest: async (ids) => {
      assert.deepEqual(ids.map((id) => Buffer.from(id as Buffer).toString("hex")).sort(), [BTC, ETH].map((b) => b.toString("hex")).sort());
      return { binary: Buffer.alloc(0), update, fetchedMs: Date.now() };
    },
  });
  const btc = feedOf("BTC", 1, BTC, sourceOf(async () => null, () => readingOf(BTC, { ...update, updates: [feedUpdate(BTC)] })));
  const eth = feedOf("ETH", 2, ETH, sourceOf(async () => null, () => readingOf(ETH, { ...update, updates: [feedUpdate(ETH)] })));
  const steps = await prices.show([btc, eth], [btc.market, eth.market], { program: key(8), context: key(7), maxAge: 30n });
  assert.ok(steps && steps.length === 4);
  assert.equal(sent.length, 3);
  assert.equal(verifies(sent), 1);
  for (const g of sent) assert.ok(legacyTxSize(payer.publicKey, g) <= 1232, `tx size ${legacyTxSize(payer.publicKey, g)}`);
});

test("the real two-feed Hermes update still packs, and one feed still posts on its own", async () => {
  const payer = Keypair.generate().publicKey;
  const one = await postSteps(payer, BTC, { ...REAL, updates: REAL.updates.filter((u) => u.feedId.equals(BTC)) }, "solo");
  const two = await postFeeds(payer, [BTC, ETH], REAL, "pair");
  assert.equal(verifies(one), 1);
  assert.equal(verifies(two), 1);
  for (const g of [...one, ...two]) assert.ok(legacyTxSize(payer, g) <= 1232);
});
