import { test } from "node:test";
import assert from "node:assert/strict";
import { Connection, Keypair, SystemProgram, type VersionedTransaction } from "@solana/web3.js";
import { attempt, connect, readAll, refusal } from "../../src/next/chain.js";
import { MARKET_SIZE, PORTFOLIO_SIZE } from "../../src/next/records.js";
import { key } from "./world.js";

const account = (magic: string, size: number, owner = key(50)) =>
  ({ owner, data: Buffer.concat([Buffer.from(magic), Buffer.alloc(size - 4)]), lamports: 1, executable: false });

test("a closed account, a foreign one and one of another kind are left out", async () => {
  const given = [account("MKTP", MARKET_SIZE), null, account("PFLO", PORTFOLIO_SIZE), account("PFLO", PORTFOLIO_SIZE, key(51)),
    account("PDEX", MARKET_SIZE)];
  const conn = { getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 7 }, value: given }) } as unknown as Connection;
  const seen = await readAll(conn, key(50), [1, 2, 3, 4, 5].map(key));
  assert.deepEqual([seen.slot, [...seen.markets.keys()], seen.portfolios.map((p) => p.key.toBase58())],
    [7n, [key(1).toBase58()], [key(3).toBase58()]]);
});

test("it reads at most 100 accounts at a time and keeps them apart", async () => {
  const sizes: number[] = [];
  const conn = { getMultipleAccountsInfoAndContext: async (ks: unknown[]) => {
    sizes.push(ks.length);
    return { context: { slot: sizes.length }, value: ks.map(() => account("PFLO", PORTFOLIO_SIZE)) };
  } } as unknown as Connection;
  const keys = Array.from({ length: 150 }, () => Keypair.generate().publicKey);
  const seen = await readAll(conn, key(50), keys);
  assert.deepEqual([sizes, seen.slot], [[100, 50], 2n]);
  assert.deepEqual(seen.portfolios.map((p) => p.key), keys);
});

test("nothing is sent that the simulation refuses, nor in a dry run", async () => {
  let sent = 0;
  const conn = (err: unknown) => ({
    getLatestBlockhashAndContext: async () => ({ context: { slot: 5 }, value: { blockhash: key(1).toBase58(), lastValidBlockHeight: 9 } }),
    simulateTransaction: async () => ({ value: { err, unitsConsumed: 100 } }),
    sendTransaction: async () => { sent++; return "sig"; },
    confirmTransaction: async () => ({ context: { slot: 6 }, value: { err: null } }),
  }) as unknown as Connection;
  const payer = Keypair.generate();
  const steps = [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: key(2), lamports: 1 })];
  const refused = { InstructionError: [1, { Custom: 116 }] };
  assert.deepEqual(await attempt(conn(refused), payer, steps, { live: true }), { kind: "refused", ...refusal(refused) });
  assert.deepEqual(await attempt(conn(null), payer, steps, { live: false }), { kind: "would work" });
  assert.equal(sent, 0);
  assert.deepEqual(await attempt(conn(null), payer, steps, { live: true }), { kind: "sent", signature: "sig", slot: 6 });
  assert.equal(sent, 1);
  assert.deepEqual([refusal(refused).refused, refusal("BlockhashNotFound").refused], [116, -1]);
});

for (const end of ["confirmed", "expired"]) test(`the same transaction is sent again until it is ${end}, then no more`, async () => {
  const sent: string[] = [];
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const conn = {
    getLatestBlockhashAndContext: async () => ({ context: { slot: 5 }, value: { blockhash: key(1).toBase58(), lastValidBlockHeight: 9 } }),
    simulateTransaction: async () => ({ value: { err: null, unitsConsumed: 100 } }),
    sendTransaction: async (tx: VersionedTransaction) => {
      sent.push(Buffer.from(tx.serialize()).toString("hex"));
      if (sent.length === 2) throw new Error("the network is away"); // a failed repeat changes nothing
      return "sig";
    },
    confirmTransaction: async () => {
      while (sent.length < 4) await pause(1);
      if (end === "expired") throw new Error("block height exceeded");
      return { context: { slot: 6 }, value: { err: null } };
    },
  } as unknown as Connection;
  const payer = Keypair.generate();
  const step = SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: key(2), lamports: 1 });
  const going = attempt(conn, payer, [step], { live: true, resendMs: 2 });
  if (end === "expired") await assert.rejects(going, /block height exceeded/);
  else assert.deepEqual(await going, { kind: "sent", signature: "sig", slot: 6 });
  const n = sent.length;
  await pause(20);
  assert.deepEqual([sent.length, new Set(sent).size], [n, 1]);
});

test("connect attaches an abort signal with timeout to fetch", async () => {
  const seen: AbortSignal[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_input, init) => {
    if (init?.signal) seen.push(init.signal);
    return new Response(JSON.stringify({ jsonrpc: "2.0", result: 1, id: "1" }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await connect("http://127.0.0.1:8899", 40).getSlot();
    assert.equal(seen.length > 0, true);
    assert.equal(seen[0] instanceof AbortSignal, true);
    assert.equal(seen[0].aborted, false);
    await new Promise((done) => setTimeout(done, 60));
    assert.equal(seen[0].aborted, true);
  } finally {
    globalThis.fetch = original;
  }
});

test("attempt does not hang when confirmation stalls past its deadline", async () => {
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const base = {
    getLatestBlockhashAndContext: async () => ({ context: { slot: 5 }, value: { blockhash: key(1).toBase58(), lastValidBlockHeight: 9 } }),
    simulateTransaction: async () => ({ value: { err: null, unitsConsumed: 100 } }),
    sendTransaction: async () => "sig",
  };
  const payer = Keypair.generate();
  const steps = [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: key(2), lamports: 1 })];
  const stalled = { ...base, getSignatureStatuses: async () => ({ value: [null] }) } as unknown as Connection;
  const hung = { ...base, confirmTransaction: () => new Promise(() => {}) } as unknown as Connection;
  const t0 = Date.now();
  await assert.rejects(attempt(stalled, payer, steps, { live: true, confirmMs: 80, resendMs: 20 }), /not confirmed within 80 ms/);
  await assert.rejects(attempt(hung, payer, steps, { live: true, confirmMs: 80, resendMs: 20 }), /not confirmed within 80 ms/);
  assert.equal(Date.now() - t0 < 1_000, true);
  await pause(40);
});

test("confirmation via getSignatureStatuses captures the confirmed slot", async () => {
  let asked = 0;
  const conn = {
    getLatestBlockhashAndContext: async () => ({ context: { slot: 5 }, value: { blockhash: key(1).toBase58(), lastValidBlockHeight: 9 } }),
    simulateTransaction: async () => ({ value: { err: null, unitsConsumed: 100 } }),
    sendTransaction: async () => "sig",
    getSignatureStatuses: async () => {
      asked++;
      return asked < 2
        ? { context: { slot: 1 }, value: [null] }
        : { context: { slot: 9 }, value: [{ slot: 9, confirmations: 1, confirmationStatus: "confirmed", err: null }] };
    },
  } as unknown as Connection;
  const payer = Keypair.generate();
  const steps = [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: key(2), lamports: 1 })];
  assert.deepEqual(await attempt(conn, payer, steps, { live: true, confirmMs: 2_000 }), { kind: "sent", signature: "sig", slot: 9 });
});

test("confirmation falls back to confirmTransaction and captures the confirmed slot", async () => {
  const conn = {
    getLatestBlockhashAndContext: async () => ({ context: { slot: 5 }, value: { blockhash: key(1).toBase58(), lastValidBlockHeight: 9 } }),
    simulateTransaction: async () => ({ value: { err: null, unitsConsumed: 100 } }),
    sendTransaction: async () => "sig",
    confirmTransaction: async () => ({ context: { slot: 6 }, value: { err: null } }),
  } as unknown as Connection;
  const payer = Keypair.generate();
  const steps = [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: key(2), lamports: 1 })];
  assert.deepEqual(await attempt(conn, payer, steps, { live: true }), { kind: "sent", signature: "sig", slot: 6 });
});
