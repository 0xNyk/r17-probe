/**
 * The Pyth prices of a round's markets: is what stands in the feed's account good enough, and if not, the transactions that
 * bring a new one. The keeper gives them to the markets, and everybody who trades with the PropAMM shows them to it.
 */
import { Keypair, PublicKey, type AccountInfo, type Connection, type TransactionInstruction } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { classifyPythScratch, derivePythPriceFeedAccount, encodedVaaAddress, fetchHermesLatest, parsePriceUpdateV2,
  type HermesOptions, type PythAccumulatorUpdate, type PythScratchState } from "../lean/pyth.js";
import { legacyTxSize, pythCheckedSource, pythPostGroups, type PythCheckedSource } from "../lean/pyth-keeper.js";
import { coinbaseSource, krakenSource } from "../lean/spot-source.js";
import * as adapter from "./adapter.js";
import type { Outcome } from "./chain.js";
import { note } from "./prop-amm.js";
import { readAdapter } from "./records.js";

const MAX_TX_BYTES = 1232;
const VERIFY_VAA = "6738b1e5f0674449";

/** Pyth has many accounts for each feed. This is the public one, which others write too; ours have to be the same. */
const SHARD = 0;
export const feedAccount = (feedId: Buffer) => derivePythPriceFeedAccount(SHARD, feedId);
/** The transactions that write an update into that account. */
export const postSteps = async (payer: PublicKey, feedId: Buffer, update: PythAccumulatorUpdate, seed: string, left?: PythScratchState) =>
  postFeeds(payer, [feedId], update, seed, left);
/** One Wormhole verification, then every named feed: a shared VAA is written once. */
export const postFeeds = async (payer: PublicKey, feeds: Buffer[], update: PythAccumulatorUpdate, seed: string, left?: PythScratchState) =>
  (await pythPostGroups({ payer, update, feeds, shardId: SHARD, seed, scratchState: left })).groups;

export interface Feed { symbol: string; market: PublicKey; adapter: PublicKey; feed: PublicKey; feedId: Buffer; maxFeedAge: bigint; source: PythCheckedSource }
/** What a deployment says about a market. Its place in the list is its place in the PropAMM's. */
export interface MarketPlan { symbol: string; market: string; adapter: string; feedId: string }

/** The file PYTH_KEY_FILE, or ~/.pyth. */
function pythKey(log: (line: string) => void): string | undefined {
  try {
    return fs.readFileSync(process.env.PYTH_KEY_FILE || path.join(os.homedir(), ".pyth"), "utf8").trim() || undefined;
  } catch {
    log("WARNING: no Pyth key file, so the public endpoint is asked");
    return undefined;
  }
}

/** At most half of `maxAge` seconds old and within 2 bps of the newest price. */
function goodEnough(account: AccountInfo<Buffer> | null, priceE6: bigint, maxAge: bigint): boolean {
  const now = account ? parsePriceUpdateV2(account.data) : null;
  const age = now ? BigInt(Math.floor(Date.now() / 1000)) - now.publishTime : 0n;
  const far = now?.priceE6 != null ? now.priceE6 - priceE6 : null;
  return far !== null && age * 2n <= maxAge && (far < 0n ? -far : far) * 5_000n <= priceE6;
}

export function feedsOf({ conn, payer, oracle, live, send, log, fetchLatest }: {
  conn: Connection; payer: Keypair; oracle: PublicKey; live: boolean;
  send: (what: string, steps: TransactionInstruction[]) => Promise<Outcome>; log: (line: string) => void;
  fetchLatest?: typeof fetchHermesLatest;
}) {
  const apiKey = pythKey(log);
  const hermes: HermesOptions = { apiKey };
  const latest = fetchLatest ?? fetchHermesLatest;
  /** The feeds of the markets, in their order. Another kind of adapter than ours is refused. */
  const open = (markets: MarketPlan[]): Promise<Feed[]> => Promise.all(markets.map(async (m) => {
    const feedId = Buffer.from(m.feedId.replace(/^0x/, ""), "hex"), feed = feedAccount(feedId);
    const market = new PublicKey(m.market), at = new PublicKey(m.adapter), account = await conn.getAccountInfo(at);
    if (!account?.owner.equals(oracle)) throw new Error(`${m.symbol}: no adapter at ${m.adapter}`);
    const a = readAdapter(account.data);
    const fits = a.feedType === adapter.FEED.pyth && a.feedAccount.equals(feed) && a.market.equals(market) &&
      a.feedId.toBuffer().equals(feedId) && a.flags === adapter.ONE_FEED;
    if (!fits) throw new Error(`${m.symbol}: the adapter is not this market's plain Pyth adapter`);
    const venues = [coinbaseSource({ symbol: m.symbol }), krakenSource({ symbol: m.symbol })];
    const source = pythCheckedSource({ feedId, hermes: { apiKey }, exchanges: venues, maxConfBps: a.maxConfBps, log });
    return { symbol: m.symbol, market, adapter: at, feed, feedId, maxFeedAge: a.maxFeedAge, source };
  }));

  const record = (f: Feed) => adapter.record(oracle, f.adapter, f.feed, adapter.FEED.pyth);

  async function sendGroups(what: string, groups: TransactionInstruction[][], last: TransactionInstruction[]): Promise<boolean> {
    const end = groups[groups.length - 1];
    if (legacyTxSize(payer.publicKey, [...end, ...last]) <= MAX_TX_BYTES) end.push(...last); else groups.push(last);
    for (const g of groups) if (legacyTxSize(payer.publicKey, g) > MAX_TX_BYTES)
      throw new Error(`${what}: a transaction is ${legacyTxSize(payer.publicKey, g)} bytes`);
    if (!live && groups.length > 1) { // the later ones need the first ones on chain
      log(`${what}: ${groups.length} transactions, not simulated in a dry run`);
      return false;
    }
    for (const [i, g] of groups.entries())
      if ((await send(`${what} ${i + 1}/${groups.length}`, g)).kind === "refused") return false;
    return true;
  }

  /**
   * Sends `last` when the feed's account is good: at most half of `maxAge` seconds old and within 2 bps of the newest
   * price. Before that it is written, if needed, and `last` goes into the same transaction if it fits. False: not done.
   */
  async function withGoodFeed(f: Feed, maxAge: bigint, what: string, last: TransactionInstruction[]): Promise<boolean> {
    const reading = f.source.latest();
    if (!reading) return false;
    const seed = `nk-${f.feedId.toString("hex").slice(0, 12)}`;
    const [stored, left] = await conn.getMultipleAccountsInfo([f.feed, await encodedVaaAddress(payer.publicKey, seed)], "confirmed");
    if (goodEnough(stored, reading.priceE6, maxAge))
      return last.length === 0 || (await send(what, last)).kind !== "refused";
    const groups = await postSteps(payer.publicKey, f.feedId, reading.update, seed, classifyPythScratch(left));
    return sendGroups(what, groups, last);
  }

  /**
   * Several feeds at once: stale ones share one Hermes VAA and one Wormhole verification. A single feed is `withGoodFeed`.
   */
  async function withGoodFeeds(list: Feed[], maxAge: (f: Feed) => bigint, what: (f: Feed) => string,
    lastOf: (f: Feed) => TransactionInstruction[] = () => []): Promise<boolean> {
    if (list.length === 0) return true;
    if (list.length === 1) return withGoodFeed(list[0], maxAge(list[0]), what(list[0]), lastOf(list[0]));
    const readings = list.map((f) => f.source.latest());
    if (readings.some((r) => !r)) return false;
    const seed = "nk-batch";
    const infos = await conn.getMultipleAccountsInfo([...list.map((f) => f.feed), await encodedVaaAddress(payer.publicKey, seed)], "confirmed");
    const stale = list.filter((f, i) => !goodEnough(infos[i], readings[i]!.priceE6, maxAge(f)));
    const lasts = list.flatMap(lastOf);
    if (stale.length === 0) return lasts.length === 0 || (await send(list.map(what).join(", "), lasts)).kind !== "refused";
    if (stale.length === 1) {
      if (!(await withGoodFeed(stale[0], maxAge(stale[0]), what(stale[0]), lastOf(stale[0])))) return false;
      for (const f of list) {
        if (f === stale[0]) continue;
        const last = lastOf(f);
        if (last.length && (await send(what(f), last)).kind === "refused") return false;
      }
      return true;
    }
    const fetched = await latest(stale.map((f) => f.feedId), hermes);
    const groups = await postFeeds(payer.publicKey, stale.map((f) => f.feedId), fetched.update, seed,
      classifyPythScratch(infos[list.length]));
    if (groups.flat().filter((ix) => ix.data.subarray(0, 8).toString("hex") === VERIFY_VAA).length !== 1)
      throw new Error("a shared VAA has to be verified once");
    return sendGroups(stale.map(what).join(", "), groups, lasts);
  }

  /**
   * Shows the PropAMM the real price of these markets: the feeds are made good, and the returned steps go into the
   * transaction of the trade, before it. `feeds` is the whole list, as the PropAMM has it. Null: there is no good price.
   */
  async function show(feeds: Feed[], markets: PublicKey[], amm: { program: PublicKey; context: PublicKey; maxAge: bigint }) {
    const chosen = feeds.map((f, place) => ({ f, place })).filter(({ f }) => markets.some((m) => m.equals(f.market)));
    const now = Date.now();
    await Promise.all(chosen.map(({ f }) => f.source.read(now)));
    if (!(await withGoodFeeds(chosen.map(({ f }) => f), () => amm.maxAge, (f) => `${f.symbol} price for a trade`))) return null;
    return chosen.flatMap(({ f, place }) => [record(f), note(amm.program, amm.context, f.adapter, place)]);
  }

  return { open, record, withGoodFeed, withGoodFeeds, show };
}
