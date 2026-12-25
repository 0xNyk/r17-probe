/**
 * Closes one position of a portfolio: sells what the position still stands for against the market maker, then
 * clears the dust, withdraws the free money and closes the portfolio when it is flat.
 *
 *   npx tsx scripts/next-close.ts <deployment.json> <portfolio> <market> [--live]
 *
 * Environment: RPC_URL; OWNER_KEY, the file of the portfolio's owner. TOKEN_ACCOUNT is needed only when money is
 * withdrawn. PYTH_KEY_FILE (default ~/.pyth) is used when the adapter's publication is stale: the price is posted
 * and recorded in the transaction, so this works while a market is quiet. On a side that was cut, `contractsOf` is
 * what can still be sold; the units it leaves are dust and `clearPosition` takes them once the worth rounds to 0.
 */
import { Connection, Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import * as fs from "fs";
import { assertCluster, manifestCluster } from "../src/lean/cluster.js";
import { errText, maskSecrets } from "../src/lean/mask.js";
import { attempt, findAll, readAll } from "../src/next/chain.js";
import { closeStep, matcherOf } from "../src/next/close.js";
import * as core from "../src/next/core.js";
import { feedsOf } from "../src/next/feed.js";
import { saleSteps, type At } from "../src/next/keeper.js";
import { isRecord, PROP_AMM_SIZE, readPropAmm, type Portfolio } from "../src/next/records.js";

const [file, portfolio, marketArg] = process.argv.slice(2);
if (!file || !portfolio || !marketArg) throw new Error("usage: next-close.ts <deployment.json> <portfolio> <market> [--live]");
const LIVE = process.argv.includes("--live");
const env = (name: string): string => {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set`);
  return v;
};
/** Every fill is at most the AMM's limit, so many can be needed; this many without an end is a mistake. */
const MOST_PASSES = 200, WORST_BPS = 250n;
const log = (l: string) => console.log(`${new Date().toISOString()} ${maskSecrets(l)}`);
const plan = JSON.parse(fs.readFileSync(file, "utf8"));
const pub = (v: string) => new PublicKey(v);
const d: core.DexKeys = { program: pub(plan.core), dex: pub(plan.dex), mint: pub(plan.mint), vault: pub(plan.vault) };
const conn = new Connection(env("RPC_URL"), "confirmed");
const owner = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(env("OWNER_KEY"), "utf8"))));
const pfl = pub(portfolio), market = pub(marketArg), makerKey = pub(plan.maker);
const named = plan.ammContext ? pub(plan.ammContext) : undefined;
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
  const feeds = feedsOf({ conn, payer: owner, oracle: pub(plan.oracleAdapter), live: LIVE, send, log });
  const all = await feeds.open(plan.markets);
  const find = (seen: Awaited<ReturnType<typeof readAll>>, k: PublicKey, what: string): At<Portfolio> => {
    const p = seen.portfolios.find((x) => x.key.equals(k));
    if (!p) throw new Error(`there is no ${what} ${k.toBase58()}`);
    return p;
  };

  for (let n = 0; ; n++) {
    if (n === MOST_PASSES) throw new Error(`not closed after ${n} passes`);
    const seen = await readAll(conn, d.program, keys, ours || undefined);
    const taker = find(seen, pfl, "portfolio"), maker = find(seen, makerKey, "maker");
    if (!taker.value.owner.equals(owner.publicKey)) throw new Error("the portfolio is not this key's");
    const ctx = matcherOf(maker.value, named);
    const context = await conn.getAccountInfo(ctx);
    if (!context || !isRecord(context.data, PROP_AMM_SIZE, "MRET")) throw new Error("the maker names no matcher");
    const amm = readPropAmm(context.data);
    const step = closeStep(taker.value, market, seen.markets, amm.maxFillQty, WORST_BPS);
    switch (step.do) {
      case "sell": {
        const real = await feeds.show(all, [market], { program: context.owner, context: ctx, maxAge: amm.maxAge });
        if (!real) { log(`no real price, nothing sold${LIVE ? ", again" : " in a dry run"}`); if (LIVE) continue; return; }
        const o = await send("sell", [...real, ...saleSteps(d, { seller: taker, maker, matcherProgram: context.owner,
          sale: step.sale, qty: step.sale.maxQty })]);
        if (o.kind === "refused") throw new Error(o.text);
        if (o.kind !== "sent") return;
        break;
      }
      case "clear": {
        const refreshed = await send("refresh", [core.refresh(d, pfl, taker.value)]);
        if (refreshed.kind === "refused") throw new Error(refreshed.text);
        const o = await send("clear the dust", [core.clearPosition(d.program, market, pfl)]);
        if (o.kind === "refused") { log("the leg is not settled yet, refresh it again"); if (!LIVE) return; break; }
        if (o.kind !== "sent") return;
        break;
      }
      case "withdraw": {
        const tokens = process.env.TOKEN_ACCOUNT;
        if (!tokens) throw new Error("TOKEN_ACCOUNT is not set");
        const o = await send("withdraw", [core.withdrawCollateral(d, pfl, taker.value, pub(tokens), step.amount)]);
        if (o.kind === "refused") throw new Error(o.text);
        if (o.kind !== "sent") return;
        break;
      }
      case "close": {
        const o = await send("close", [core.closePortfolio(d.program, pfl, owner.publicKey)]);
        if (o.kind === "refused") throw new Error(o.text);
        return;
      }
      case "done":
        log("no position there");
        return;
      default: {
        const _exhaustive: never = step;
        throw new Error(`unknown close step ${JSON.stringify(_exhaustive)}`);
      }
    }
  }
}
main().then(() => process.exit(0)).catch((e) => { log(`FAILED: ${errText(e)}`); process.exit(1); });
