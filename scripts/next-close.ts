/**
 * Closes one position of a portfolio: sells what the position still stands for against the market's matcher, then
 * clears the dust, withdraws the free money and closes the portfolio when it is flat.
 *
 *   npx tsx scripts/next-close.ts <deployment.json> <portfolio> <market> [--live]
 *
 * Environment: RPC_URL; OWNER_KEY, the file of the portfolio's owner. PYTH_KEY_FILE (default ~/.pyth) is used when
 * the adapter's publication is stale: the price is posted and recorded in the transaction, so this works while a
 * market is quiet. On a side that was cut, `contractsOf` is what can still be sold; the units it leaves are dust and
 * `clearPosition` takes them once the worth rounds to 0.
 */
import { Connection, Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import * as fs from "fs";
import { assertCluster, manifestCluster } from "../src/lean/cluster.js";
import { errText } from "../src/lean/mask.js";
import { attempt, findAll, readAll } from "../src/next/chain.js";
import * as core from "../src/next/core.js";
import { feedsOf } from "../src/next/feed.js";
import { contractsOf, marketOf } from "../src/next/keeper.js";
import { isRecord, PROP_AMM_SIZE, readPropAmm } from "../src/next/records.js";

const [file, portfolio, marketArg] = process.argv.slice(2);
if (!file || !portfolio || !marketArg) throw new Error("usage: next-close.ts <deployment.json> <portfolio> <market> [--live]");
const LIVE = process.argv.includes("--live");
const env = (n: string) => { const v = process.env[n]; if (!v) throw new Error(`${n} is not set`); return v; };
const log = (l: string) => console.log(`${new Date().toISOString()} ${l}`);
const plan = JSON.parse(fs.readFileSync(file, "utf8"));
const pub = (v: string) => new PublicKey(v);
const d: core.DexKeys = { program: pub(plan.core), dex: pub(plan.dex), mint: pub(plan.mint), vault: pub(plan.vault) };
const conn = new Connection(env("RPC_URL"), "confirmed");
const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(env("OWNER_KEY"), "utf8"))));
const pfl = pub(portfolio), market = pub(marketArg);
const ata = pub(env("TOKEN_ACCOUNT"));
let ours = 0;
const send = async (what: string, steps: TransactionInstruction[]) => {
  const o = await attempt(conn, owner, steps, { live: LIVE, minContextSlot: ours });
  if (o.kind === "sent") ours = Math.max(ours, o.slot);
  log(`${what}: ${o.kind === "sent" ? o.signature : o.kind === "refused" ? o.text : o.kind}`);
  return o;
};

async function main() {
  await assertCluster(conn, manifestCluster(plan) ?? "mainnet");
  const keys = await findAll(conn, d.program, d.dex);
  const seen = await readAll(conn, d.program, keys, ours || undefined);
  const p = seen.portfolios.find((x) => x.key.equals(pfl)) ?? (() => { throw new Error("the portfolio was not read"); })();
  if (!p.value.owner.equals(owner.publicKey)) throw new Error("the portfolio is not this key's");
  const ctx = p.value.matcherCtx;
  const context = await conn.getAccountInfo(ctx);
  if (!context || !isRecord(context.data, PROP_AMM_SIZE, "MRET")) throw new Error("the portfolio names no matcher");
  const amm = readPropAmm(context.data);
  const feeds = feedsOf({ conn, payer: owner, oracle: pub(plan.oracleAdapter), live: LIVE, send, log });
  const all = await feeds.open(plan.markets);

  for (let n = 0; n < 6; n++) {
    const leg = p.value.legs.find((l) => l.market.equals(market));
    if (!leg) { log("no position there"); break; }
    const m = marketOf(seen.markets, leg);
    const worth = contractsOf(leg, m);
    await send("refresh", [core.refresh(d, pfl, p.value)]);
    if (worth > 0n) {
      const real = await feeds.show(all, [market], { program: context.owner, context: ctx, maxAge: amm.maxAge });
      if (!real) { log("no real price, nothing sold"); break; }
      const buys = leg.side !== 1;
      const limit = buys ? m.markPrice + (m.markPrice * 250n) / 10_000n : m.markPrice - (m.markPrice * 250n) / 10_000n;
      const o = await send("sell", [...real, core.tradeWithMatcher(d, { takerKey: pfl, taker: p.value,
        makerKey: pub(plan.maker), maker: (() => { const k = seen.portfolios.find((x) => x.key.equals(pub(plan.maker)));
          if (!k) throw new Error("the maker is not a portfolio of this dex"); return k.value; })(),
        matcherProgram: context.owner, orders: [{ market, marketId: m.marketId, takerBuys: buys, maxQty: worth,
          limit: limit > 0n ? limit : 1n, onlyReduce: true }] })]);
      if (o.kind === "refused") break;
      continue;
    }
    const o = await send("clear the dust", [core.clearPosition(d.program, market, pfl)]);
    if (o.kind === "refused") { log("the leg is not settled yet, refresh it again"); continue; }
    const q = (await readAll(conn, d.program, [pfl], ours || undefined)).portfolios[0]?.value;
    if (q && q.legs.length === 0) {
      if (q.capital > 0n) await send("withdraw", [core.withdrawCollateral(d, pfl, q, ata, q.capital)]);
      if (q.capital === 0n) await send("close", [core.closePortfolio(d.program, pfl, owner.publicKey)]);
      break;
    }
  }
}
main().then(() => process.exit(0)).catch((e) => { log(`FAILED: ${errText(e)}`); process.exit(1); });
