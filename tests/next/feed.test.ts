import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "fs";
import { Connection, Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import { parsePriceUpdateV2, parsePythAccumulatorUpdate } from "../../src/lean/pyth.js";
import type { PythCheckedSource } from "../../src/lean/pyth-keeper.js";
import * as adapter from "../../src/next/adapter.js";
import { feedAccount, feedsOf, postSteps } from "../../src/next/feed.js";
import { ADAPTER_SIZE } from "../../src/next/records.js";
import { key } from "./world.js";

const FX = JSON.parse(fs.readFileSync(new URL("../lean/fixtures/pyth-real.json", import.meta.url), "utf8"));
const FULL = Buffer.from(FX.full, "base64");
const UPDATE = parsePythAccumulatorUpdate(Buffer.from(FX.hermesBinary, "base64"));
const BTC = Buffer.from("e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", "hex");
assert.equal(parsePriceUpdateV2(FULL).feedId.toString("hex"), BTC.toString("hex"));

test("a price is written into the account that the adapters read, the public one of Pyth", async () => {
  const feedId = Buffer.from("e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43", "hex");
  assert.equal(feedAccount(feedId).toBase58(), "4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo");
  const one = { feedId, message: Buffer.alloc(85), proof: [], price: 1n, conf: 0n, expo: -8, publishTime: 1n, prevPublishTime: 0n, priceE6: 1n, confE6: 0n };
  const groups = await postSteps(new PublicKey(Buffer.alloc(32, 9)), feedId, { vaa: Buffer.alloc(600), guardianSetIndex: 0, numSignatures: 3, updates: [one] }, "test");
  assert.ok(groups.flat().some((ix) => ix.keys.some((k) => k.isWritable && k.pubkey.equals(feedAccount(feedId)))));
});

/** An adapter that `feedsOf.open` accepts: plain Pyth, this market, this feed. */
function adapterData(market: PublicKey, feed: PublicKey, feedId: Buffer): Buffer {
  const data = Buffer.concat([Buffer.from("OADP"), Buffer.alloc(ADAPTER_SIZE - 4)]);
  data.writeUInt8(adapter.FEED.pyth, 5);
  data.writeUInt8(adapter.ONE_FEED, 7);
  market.toBuffer().copy(data, 40);
  feed.toBuffer().copy(data, 72);
  data.writeBigUInt64LE(60n, 104);
  feedId.copy(data, 152);
  return data;
}

const HERMES = UPDATE.updates.find((u) => u.feedId.equals(BTC))!;

function pythAccount(publishTime: bigint): Buffer {
  const data = Buffer.from(FULL);
  data.writeBigInt64LE(HERMES.price, 73);
  data.writeBigUInt64LE(HERMES.conf, 81);
  data.writeInt32LE(HERMES.expo, 89);
  data.writeBigInt64LE(publishTime, 93);
  return data;
}

function fakeSource(): PythCheckedSource {
  const reading = { update: UPDATE, feed: HERMES, priceE6: HERMES.priceE6!, confE6: HERMES.confE6!, fetchedMs: Date.now(),
    check: { ok: true, used: ["pyth"], maxDevBps: 0, reason: "" } };
  return {
    name: "pyth",
    stats: { reads: 0, ok: 0, rejected: 0, hermesErrors: 0, maxDevBps: 0 },
    latest: () => reading,
    read: async () => ({ price: Number(reading.priceE6) / 1e6, tsMs: Number(HERMES.publishTime) * 1000, fetchedMs: reading.fetchedMs }),
  };
}

async function opened(stored: Buffer) {
  const oracle = key(9), market = key(1), at = key(2), payer = Keypair.generate();
  const sent: TransactionInstruction[][] = [];
  const conn = {
    getAccountInfo: async (k: PublicKey) => k.equals(at)
      ? { owner: oracle, data: adapterData(market, feedAccount(BTC), BTC), lamports: 1, executable: false }
      : null,
    getMultipleAccountsInfo: async () => [{ owner: key(8), data: stored, lamports: 1, executable: false }, null],
  } as unknown as Connection;
  const feeds = feedsOf({
    conn, payer, oracle, live: true, log: () => undefined,
    send: async (_what, steps) => { sent.push(steps); return { kind: "sent", signature: "sig", slot: 1 }; },
  });
  const [f] = await feeds.open([{ symbol: "BTC", market: market.toBase58(), adapter: at.toBase58(), feedId: BTC.toString("hex") }]);
  f.source = fakeSource();
  return { feeds, f, sent };
}

test("withGoodFeed with no trailing instruction sends nothing while the Pyth account is young", async () => {
  const { feeds, f, sent } = await opened(pythAccount(BigInt(Math.floor(Date.now() / 1000))));
  assert.equal(await feeds.withGoodFeed(f, 15n, "publication", []), true);
  assert.equal(sent.length, 0);
});

test("a publication refresh records the adapter even when the Pyth account is already good", async () => {
  const { feeds, f, sent } = await opened(pythAccount(BigInt(Math.floor(Date.now() / 1000))));
  const recorded = feeds.record(f);
  assert.equal(await feeds.withGoodFeed(f, 15n, "publication", [recorded]), true);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].map((ix) => [...ix.data]), [[2, adapter.FEED.pyth]]);
  assert.ok(sent[0][0].keys[0].pubkey.equals(f.adapter));
});

test("a stale Pyth account is posted, and the record still goes with it", async () => {
  const { feeds, f, sent } = await opened(pythAccount(BigInt(Math.floor(Date.now() / 1000)) - 20n));
  assert.equal(await feeds.withGoodFeed(f, 15n, "publication", [feeds.record(f)]), true);
  assert.ok(sent.length >= 1);
  const last = sent[sent.length - 1];
  assert.ok(last.some((ix) => ix.data[0] === 2 && ix.data[1] === adapter.FEED.pyth));
  assert.ok(!last.some((ix) => ix.data[0] === 1)); // no crank: the mark stays where the last price step left it
});
