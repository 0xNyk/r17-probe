import { test } from "node:test";
import assert from "node:assert/strict";
import { insDepositMint, insRequestExitCap, insSatAdd } from "../../src/lean/insurance-module.js";

const MAX = (1n << 64n) - 1n;
// lean 032604b depositMintShares, transcribed independently for the check
const leanMint = (amount: bigint, totSh: bigint, i: bigint, f: bigint) =>
  i > MAX - f
    ? ((amount >> 1n) * totSh) / ((i >> 1n) + (f >> 1n) + ((i & 1n) | (f & 1n)))
    : (amount * totSh) / (i + f);

test("satAdd caps at u64::MAX", () => {
  assert.equal(insSatAdd(MAX - 1n, 5n), MAX);
  assert.equal(insSatAdd(10n, 5n), 15n);
});

test("below 2^64 the mint is the exact pro-rata floor", () => {
  const r = insDepositMint(5000n, { insurance: 1000n, insFronted: 100n }, 500n);
  assert.equal(r.ok && r.minted, (500n * 5000n) / 1100n);
});

test("above 2^64 the mint uses ceil((I+F)/2) and amount>>1, never more than pro-rata", () => {
  const i = MAX - 7n, f = 45_148_523_418_810_001n, S = 10n ** 18n + 3n;
  for (const amount of [18_565_626_401n, 18_565_626_402n, 3n * 10n ** 12n + 1n]) {
    const r = insDepositMint(S, { insurance: i, insFronted: f }, amount);
    const want = leanMint(amount, S, i, f);
    if (want === 0n) { assert.equal(r.ok, false); continue; }
    assert.equal(r.ok && r.minted, want);
    assert.ok(want * (i + f) <= amount * S); // non-dilutive vs the TRUE I + F
  }
});

test("request exit cap uses the saturated NAV", () => {
  assert.equal(insRequestExitCap(10n, 100n, { insurance: MAX - 5n, insFronted: 100n }), (10n * MAX) / 100n);
});
