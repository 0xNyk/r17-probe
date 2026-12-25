/**
 * The Pyth prices of a round's markets: is what stands in the feed's account good enough, and if not, the transactions that
 * bring a new one. The keeper gives them to the markets, and everybody who trades with the PropAMM shows them to it.
 */
import { Keypair, PublicKey, type Connection, type TransactionInstruction } from "@solana/web3.js";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { classifyPythScratch, derivePythPriceFeedAccount, encodedVaaAddress, parsePriceUpdateV2, type PriceUpdateV2,
  type PythAccumulatorUpdate, type PythScratchState } from "../lean/pyth.js";
import { legacyTxSize, pythCheckedSource, pythPostGroups, type PythCheckedSource } from "../lean/pyth-keeper.js";
import { coinbaseSource, krakenSource } from "../lean/spot-source.js";
import * as adapter from "./adapter.js";
import { caughtUp, type Outcome } from "./chain.js";
import { note } from "./prop-amm.js";
import { readAdapter } from "./records.js";

const MAX_TX_BYTES = 1232;

/** Pyth has many accounts for each feed. This is the public one, which others write too; ours have to be the same. */
const SHARD = 0;
export const feedAccount = (feedId: Buffer) => derivePythPriceFeedAccount(SHARD, feedId);
/** The transactions that write an update into that account. */
export const postSteps = async (payer: PublicKey, feedId: Buffer, update: PythAccumulatorUpdate, seed: string, left?: PythScratchState) =>
  (await pythPostGroups({ payer, update, feeds: [feedId], shardId: SHARD, seed, scratchState: left })).groups;

export interface Feed { symbol: string; market: PublicKey; adapter: PublicKey; feed: PublicKey; feedId: Buffer; maxFeedAge: bigint; maxConfBps: bigint; source: PythCheckedSource }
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

/** Full verification, a positive price, and confidence within `confLimit` bps: what the adapter and the PropAMM take. */
function tightEnough(now: PriceUpdateV2, confLimit: bigint): boolean {
  return now.full && now.confE6 !== null && now.priceE6 !== null && now.priceE6 > 0n
    && now.confE6 * 10_000n <= now.priceE6 * confLimit;
}

export function feedsOf({ conn, payer, oracle, live, send, log }: {
  conn: Connection; payer: Keypair; oracle: PublicKey; live: boolean;
  send: (what: string, steps: TransactionInstruction[]) => Promise<Outcome>; log: (line: string) => void;
}) {
  const apiKey = pythKey(log);
  /** The slot of the last confirmed send from this helper: a later read asks for a bank at least that far. */
  let seen = 0n;
  const sendSeen = async (what: string, steps: TransactionInstruction[]) => {
    const o = await send(what, steps);
    if (o.kind === "sent" && BigInt(o.slot) > seen) seen = BigInt(o.slot);
    return o;
  };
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
    return { symbol: m.symbol, market, adapter: at, feed, feedId, maxFeedAge: a.maxFeedAge, maxConfBps: a.maxConfBps, source };
  }));

  const record = (f: Feed) => adapter.record(oracle, f.adapter, f.feed, adapter.FEED.pyth);

  /**
   * Sends `last` when the feed's account is good: fully verified, within `maxConfBps` (or a tighter `confLimit`), at most
   * half of `maxAge` seconds old and within 2 bps of the newest price. Before that it is written, if needed, and `last`
   * goes into the same transaction if it fits. False: not done. When the account is already as new as Hermes and not
   * good, nothing is posted: `update_price_feed` would refuse it as not monotonic.
   */
  async function withGoodFeed(f: Feed, maxAge: bigint, what: string, last: TransactionInstruction[], minSlot?: bigint,
    confLimit = f.maxConfBps): Promise<boolean> {
    const reading = f.source.latest();
    if (!reading) return false;
    const seed = `nk-${f.feedId.toString("hex").slice(0, 12)}`;
    const floor = minSlot !== undefined && minSlot > seen ? minSlot : seen;
    const keys = [f.feed, await encodedVaaAddress(payer.publicKey, seed)];
    const [stored, left] = await caughtUp(() => conn.getMultipleAccountsInfo(keys, floor > 0n
      ? { commitment: "confirmed", minContextSlot: Number(floor) } : "confirmed"));
    const now = stored ? parsePriceUpdateV2(stored.data) : null;
    const age = now ? BigInt(Math.floor(Date.now() / 1000)) - now.publishTime : 0n;
    const usable = now !== null && tightEnough(now, confLimit) && age * 2n <= maxAge;
    const far = now?.priceE6 != null ? now.priceE6 - reading.priceE6 : null;
    const near = far !== null && (far < 0n ? -far : far) * 5_000n <= reading.priceE6;
    const notNewer = now !== null && now.publishTime >= reading.feed.publishTime;
    if (notNewer) {
      if (!usable) return false;
      return last.length === 0 || (await sendSeen(what, last)).kind !== "refused";
    }
    if (usable && near)
      return last.length === 0 || (await sendSeen(what, last)).kind !== "refused";
    const groups = await postSteps(payer.publicKey, f.feedId, reading.update, seed, classifyPythScratch(left));
    const end = groups[groups.length - 1];
    if (legacyTxSize(payer.publicKey, [...end, ...last]) <= MAX_TX_BYTES) end.push(...last); else groups.push(last);
    if (!live && groups.length > 1) { // the later ones need the first ones on chain
      log(`${what}: ${groups.length} transactions, not simulated in a dry run`);
      return false;
    }
    for (const [i, g] of groups.entries())
      if ((await sendSeen(`${what} ${i + 1}/${groups.length}`, g)).kind === "refused") return false;
    return true;
  }

  /**
   * Shows the PropAMM the real price of these markets: the feeds are made good, and the returned steps go into the
   * transaction of the trade, before it. `feeds` is the whole list, as the PropAMM has it. Null: there is no good price.
   * When the PropAMM names its own `maxConfBps`, the tighter of that and the adapter's is the confidence bound.
   */
  async function show(feeds: Feed[], markets: PublicKey[], amm: {
    program: PublicKey; context: PublicKey; maxAge: bigint; maxConfBps?: bigint; minSlot?: bigint;
  }) {
    const steps: TransactionInstruction[] = [];
    for (const [place, f] of feeds.entries()) {
      if (!markets.some((m) => m.equals(f.market))) continue;
      await f.source.read(Date.now());
      const confLimit = amm.maxConfBps !== undefined && amm.maxConfBps < f.maxConfBps ? amm.maxConfBps : f.maxConfBps;
      if (!(await withGoodFeed(f, amm.maxAge, `${f.symbol} price for a trade`, [], amm.minSlot, confLimit))) return null;
      steps.push(record(f), note(amm.program, amm.context, f.adapter, place));
    }
    return steps;
  }

  return { open, record, withGoodFeed, show };
}
