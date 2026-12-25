import assert from "node:assert/strict";
import { test } from "node:test";
import { Keypair, PublicKey, type Connection } from "@solana/web3.js";
import { PRICE_UPDATE_V2_DISC, type PythAccumulatorUpdate, type PythFeedUpdate } from "../../src/lean/pyth.js";
import type { PythCheckedReading, PythCheckedSource } from "../../src/lean/pyth-keeper.js";
import { feedAccount, feedsOf, postSteps, type Feed } from "../../src/next/feed.js";
import type { Outcome } from "../../src/next/chain.js";

const FEED_ID = Buffer.from("e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", "hex");
const PRICE = 100_000_000_000n, EXPO = -8, PRICE_E6 = 1_000_000_000n;
const TIGHT_CONF = 10_000_000n, WIDE_CONF = 1_000_000_000n; // 1 bp and 10 bps of PRICE_E6; adapter bound 5 bps
const MAX_CONF_BPS = 5n, MAX_AGE = 60n;

test("a price is written into the account that the adapters read, the public one of Pyth", async () => {
  assert.equal(feedAccount(FEED_ID).toBase58(), "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo");
  const one = { feedId: FEED_ID, message: Buffer.alloc(85), proof: [], price: 1n, conf: 0n, expo: -8, publishTime: 1n, prevPublishTime: 0n, priceE6: 1n, confE6: 0n };
  const groups = await postSteps(new PublicKey(Buffer.alloc(32, 9)), FEED_ID, { vaa: Buffer.alloc(600), guardianSetIndex: 0, numSignatures: 3, updates: [one] }, "test");
  assert.ok(groups.flat().some((ix) => ix.keys.some((k) => k.isWritable && k.pubkey.equals(feedAccount(FEED_ID)))));
});

/** A PriceUpdateV2 account: Full is 134 bytes, Partial one more for `numSignatures`. */
function priceUpdateV2(o: { full: boolean; conf?: bigint; publishTime: bigint; price?: bigint }): Buffer {
  const full = o.full, data = Buffer.alloc(full ? 134 : 135), at = full ? 41 : 42;
  data.writeBigUInt64LE(PRICE_UPDATE_V2_DISC, 0);
  data[40] = full ? 1 : 0;
  if (!full) data[41] = 3;
  FEED_ID.copy(data, at);
  data.writeBigInt64LE(o.price ?? PRICE, at + 32);
  data.writeBigUInt64LE(o.conf ?? TIGHT_CONF, at + 40);
  data.writeInt32LE(EXPO, at + 48);
  data.writeBigInt64LE(o.publishTime, at + 52);
  data.writeBigInt64LE(o.publishTime - 1n, at + 60);
  data.writeBigInt64LE(o.price ?? PRICE, at + 68);
  data.writeBigUInt64LE(o.conf ?? TIGHT_CONF, at + 76);
  data.writeBigUInt64LE(1n, at + 84);
  return data;
}

function feedUpdate(publishTime: bigint): PythFeedUpdate {
  return { feedId: FEED_ID, message: Buffer.alloc(85), proof: [], price: PRICE, conf: TIGHT_CONF, expo: EXPO,
    publishTime, prevPublishTime: publishTime - 1n, priceE6: PRICE_E6, confE6: PRICE_E6 * 1n / 10_000n };
}

function readingOf(publishTime: bigint): PythCheckedReading {
  const feed = feedUpdate(publishTime);
  const update: PythAccumulatorUpdate = { vaa: Buffer.alloc(600), guardianSetIndex: 0, numSignatures: 3, updates: [feed] };
  return { update, feed, priceE6: PRICE_E6, confE6: feed.confE6!, fetchedMs: Date.now(),
    check: { ok: true, reason: "", maxDevBps: 0, used: ["test"] } };
}

function sourceOf(reading: PythCheckedReading): PythCheckedSource {
  return { name: "pyth", stats: { reads: 0, ok: 0, rejected: 0, hermesErrors: 0, maxDevBps: 0 },
    latest: () => reading, read: async () => ({ price: Number(PRICE_E6) / 1e6, tsMs: Number(reading.feed.publishTime) * 1000, fetchedMs: reading.fetchedMs }) };
}

const account = (data: Buffer) => ({ owner: PublicKey.default, data, lamports: 1, executable: false, rentEpoch: 0 });

function harness(stored: Buffer | null) {
  const reads: unknown[] = [];
  const sent: TransactionInstructionLike[] = [];
  const conn = {
    getMultipleAccountsInfo: async (_keys: PublicKey[], commitmentOrConfig?: unknown) => {
      reads.push(commitmentOrConfig);
      return [stored ? account(stored) : null, null];
    },
  } as unknown as Connection;
  const send = async (_what: string, steps: { programId: PublicKey }[]): Promise<Outcome> => {
    sent.push(...steps);
    return { kind: "sent", signature: "sig", slot: 9 };
  };
  const feeds = feedsOf({ conn, payer: Keypair.generate(), oracle: PublicKey.default, live: true, send, log: () => undefined });
  return { feeds, reads, sent };
}
type TransactionInstructionLike = { programId: PublicKey };

function feedOf(reading: PythCheckedReading): Feed {
  return { symbol: "BTC", market: PublicKey.default, adapter: PublicKey.default, feed: feedAccount(FEED_ID), feedId: FEED_ID,
    maxFeedAge: MAX_AGE, maxConfBps: MAX_CONF_BPS, source: sourceOf(reading) };
}

const nowSec = () => BigInt(Math.floor(Date.now() / 1000));
const posted = (sent: TransactionInstructionLike[]) => sent.length > 0;

test("Shard-0 Partial PriceUpdateV2 within 2 bps is not reused: the Full Hermes update is posted", async () => {
  const t = nowSec();
  const { feeds, sent } = harness(priceUpdateV2({ full: false, publishTime: t - 1n }));
  assert.equal(await feeds.withGoodFeed(feedOf(readingOf(t)), MAX_AGE, "btc", []), true);
  assert.ok(posted(sent), "a Partial account is not good enough to reuse");
});

test("Shard-0 PriceUpdateV2 with wide confidence within 2 bps is not reused: the tight Hermes update is posted", async () => {
  const t = nowSec();
  const { feeds, sent } = harness(priceUpdateV2({ full: true, conf: WIDE_CONF, publishTime: t - 1n }));
  assert.equal(await feeds.withGoodFeed(feedOf(readingOf(t)), MAX_AGE, "btc", []), true);
  assert.ok(posted(sent), "wide confidence is not good enough to reuse");
});

test("Shard-0 PriceUpdateV2 at least as new as Hermes and usable is reused without posting a VAA", async () => {
  const t = nowSec();
  const { feeds, sent } = harness(priceUpdateV2({ full: true, publishTime: t }));
  assert.equal(await feeds.withGoodFeed(feedOf(readingOf(t - 1n)), MAX_AGE, "btc", []), true);
  assert.equal(sent.length, 0);
});

test("Shard-0 PriceUpdateV2 at least as new as Hermes but unusable posts nothing and is not treated as good", async () => {
  const t = nowSec();
  for (const stored of [
    priceUpdateV2({ full: false, publishTime: t }),
    priceUpdateV2({ full: true, conf: WIDE_CONF, publishTime: t }),
  ]) {
    const { feeds, sent } = harness(stored);
    assert.equal(await feeds.withGoodFeed(feedOf(readingOf(t - 1n)), MAX_AGE, "btc", []), false);
    assert.equal(sent.length, 0);
  }
});

test("minContextSlot is passed to getMultipleAccountsInfo when a slot is given", async () => {
  const t = nowSec();
  const { feeds, reads } = harness(priceUpdateV2({ full: true, publishTime: t }));
  assert.equal(await feeds.withGoodFeed(feedOf(readingOf(t)), MAX_AGE, "btc", [], 42n), true);
  assert.deepEqual(reads, [{ commitment: "confirmed", minContextSlot: 42 }]);
});
