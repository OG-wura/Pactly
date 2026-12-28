/**
 * Issue #256: resumable cash-outs, reservations, resume and cancel, on top
 * of the #249 ledger reconciliation. The anchor, the ledger lookup and the
 * payment build are injected: no network is reached.
 */
import "./testConfigEnv.js";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Account, Keypair, TransactionBuilder, rpc, type Transaction } from "@stellar/stellar-sdk";

import { config } from "../src/config.js";
import type { AnchorFetchLike } from "../src/anchor/http.js";
import { upsertAnchorJwt } from "../src/db/anchorJwts.js";
import { getCashOutById, insertCashOutSync } from "../src/db/cashOuts.js";
import { PaymentConfirmingError, PaymentUnavailableError } from "../src/payments/errors.js";
import { buildBalancePaymentTransaction } from "../src/payments/stellar.js";
import { pollAnchorTransfersOnce } from "../src/services/anchorPoller.js";
import { XdrMismatchError } from "../src/services/booking.js";
import {
  AnchorInstructionsMismatchError,
  CashOutExpiredError,
  CashOutStateError,
  cancelCashOut,
  getCashOut,
  getCashOutBalance,
  reconcileCashOutPayment,
  resumeCashOut,
  startCashOut,
  submitCashOut,
  type CashOutDeps,
} from "../src/services/cashOut.js";
import { resetUsdcAssetCacheForTests } from "../src/anchor/usdc.js";
import { closeDatabase, FAKE_USDC, openTestDatabase, seedProviderProfile } from "./helpers.js";

const HOME = config.anchorHomeDomain;
const AMOUNT = "5000000";
const MEMO = "7";

function fakeJwt(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ sub, iat: now, exp: now + 86_400 })).toString("base64url");
  return `${header}.${payload}.unsigned`;
}

interface World {
  /** Epoch seconds the injected clock reports. */
  now: number;
  /** What the ledger says about any looked-up hash. */
  ledger: "NOT_FOUND" | "SUCCESS" | "FAILED" | "down";
  /** Envelope the ledger returns for a SUCCESS lookup. */
  landedXdr?: string;
  anchorStatus: string;
  anchorMemo?: string;
  anchorCalls: number;
  builds: number;
  lookups: number;
}

function anchorRouter(world: World): AnchorFetchLike {
  const toml = `
WEB_AUTH_ENDPOINT="https://${HOME}/auth"
SIGNING_KEY="${Keypair.random().publicKey()}"
TRANSFER_SERVER="https://${HOME}/sep6"

[[CURRENCIES]]
code="USDC"
issuer="${FAKE_USDC.issuer}"
`;
  return async (url) => {
    const parsed = new URL(url);
    const json = (status: number, body: unknown) => ({
      ok: status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body),
    });
    if (parsed.pathname.endsWith("/.well-known/stellar.toml")) {
      return { ok: true, status: 200, json: async () => ({}), text: async () => toml };
    }
    if (parsed.pathname === "/sep6/transaction") {
      world.anchorCalls += 1;
      return json(200, {
        transaction: {
          id: parsed.searchParams.get("id"),
          status: world.anchorStatus,
          ...(world.anchorMemo !== undefined ? { withdraw_memo: world.anchorMemo, withdraw_memo_type: "id" } : {}),
        },
      });
    }
    throw new Error(`unexpected URL in test: ${url}`);
  };
}

function depsFor(world: World): CashOutDeps {
  return {
    now: () => world.now * 1000,
    fetchImpl: anchorRouter(world),
    resolveUsdcAsset: async () => FAKE_USDC,
    readBalance: async () => ({ balance: "100000000", hasTrustline: true }),
    buildPayment: {
      getAccount: async (publicKey) => {
        world.builds += 1;
        // A new sequence number each time, so a rebuilt envelope differs.
        return new Account(publicKey, String(100 + world.builds));
      },
    },
    getTransaction: async () => {
      world.lookups += 1;
      if (world.ledger === "down") throw new Error("rpc unreachable");
      if (world.ledger === "SUCCESS") {
        return {
          status: rpc.Api.GetTransactionStatus.SUCCESS,
          envelopeXdr: world.landedXdr,
        } as unknown as rpc.Api.GetTransactionResponse;
      }
      return { status: rpc.Api.GetTransactionStatus[world.ledger] } as unknown as rpc.Api.GetTransactionResponse;
    },
  };
}

async function setup(options: { relayed?: boolean; expired?: boolean; storeXdr?: boolean } = {}) {
  resetUsdcAssetCacheForTests();
  const result = openTestDatabase();
  const providerKey = Keypair.random();
  const provider = providerKey.publicKey();
  await seedProviderProfile(result, { walletAddress: provider, isApproved: true });
  await upsertAnchorJwt(result.db, {
    walletAddress: provider,
    jwt: fakeJwt(provider),
    expiresAt: Date.now() + 86_400_000,
    updatedAt: Date.now(),
  });
  const treasury = Keypair.random().publicKey();
  const builtAt = Math.floor(Date.now() / 1000);
  const built = await buildBalancePaymentTransaction(
    {
      sourceAddress: provider,
      destinationAddress: treasury,
      assetCode: FAKE_USDC.code,
      assetIssuer: FAKE_USDC.issuer,
      amount: AMOUNT,
      memo: { type: "id", value: MEMO },
    },
    { getAccount: async (publicKey) => new Account(publicKey, "1") },
  );
  const id = randomUUID();
  insertCashOutSync(result.db, {
    id,
    providerWalletAddress: provider,
    anchorTransactionId: `wd-${id}`,
    treasuryAccount: treasury,
    memo: MEMO,
    memoType: "id",
    amount: AMOUNT,
    fiatAmount: "20",
    fiatCurrency: "TRY",
    anchorStatus: "pending_user_transfer_start",
    status: "awaiting_signature",
    paymentBuiltHash: built.txHash,
    paymentBuiltXdr: options.storeXdr === false ? null : built.unsignedXdr,
    paymentBuiltExpiresAt: builtAt + 300,
    paymentSubmittedAt: options.relayed ? builtAt + 5 : null,
    reservedAmount: AMOUNT,
    createdAt: builtAt,
    updatedAt: builtAt,
  });
  const world: World = {
    now: options.expired ? builtAt + 301 : builtAt + 10,
    ledger: "NOT_FOUND",
    landedXdr: built.unsignedXdr,
    anchorStatus: "pending_user_transfer_start",
    anchorCalls: 0,
    builds: 0,
    lookups: 0,
  };
  return { result, providerKey, provider, treasury, built, id, world, deps: depsFor(world), builtAt };
}

function sign(unsignedXdr: string, signer: Keypair): string {
  const tx = TransactionBuilder.fromXDR(unsignedXdr, config.stellarNetworkPassphrase);
  tx.sign(signer);
  return tx.toXDR();
}

test("cancel after a submit timeout finds the landed transfer and marks the cash-out sent instead", async () => {
  const s = await setup({ relayed: true });
  try {
    s.world.ledger = "SUCCESS";
    await assert.rejects(() => cancelCashOut(s.result.db, s.provider, s.id, s.deps), CashOutStateError);
    const row = await getCashOutById(s.result.db, s.id);
    assert.equal(row?.status, "sent");
    assert.equal(row?.paymentTxHash, s.built.txHash);
    assert.equal(row?.cancelledAt, null);
    assert.equal(row?.reservedAmount, null);
  } finally {
    closeDatabase(s.result);
  }
});

test("resume after a submit timeout finds the landed transfer and never builds a second one", async () => {
  const s = await setup({ relayed: true, expired: true });
  try {
    s.world.ledger = "SUCCESS";
    await assert.rejects(() => resumeCashOut(s.result.db, s.provider, s.id, s.deps), CashOutStateError);
    assert.equal(s.world.builds, 0, "no second envelope may be built for a transfer that landed");
    assert.equal(s.world.anchorCalls, 0);
    const row = await getCashOutById(s.result.db, s.id);
    assert.equal(row?.status, "sent");
    assert.equal(row?.paymentTxHash, s.built.txHash);

    // A repeated start does not open another cash-out beside it either.
    await assert.rejects(() => startCashOut(s.result.db, s.provider, AMOUNT, s.deps), CashOutStateError);
    assert.equal(s.world.builds, 0);
  } finally {
    closeDatabase(s.result);
  }
});

test("a relayed transfer that could still confirm is neither cancelled nor rebuilt", async () => {
  const s = await setup({ relayed: true });
  try {
    await assert.rejects(() => cancelCashOut(s.result.db, s.provider, s.id, s.deps), PaymentConfirmingError);
    await assert.rejects(() => resumeCashOut(s.result.db, s.provider, s.id, s.deps), PaymentConfirmingError);
    assert.equal(s.world.builds, 0);
    const row = await getCashOutById(s.result.db, s.id);
    assert.equal(row?.status, "awaiting_signature");
    assert.equal(row?.paymentBuiltHash, s.built.txHash);
    const view = await getCashOut(s.result.db, s.provider, s.id, s.deps);
    assert.equal(view.status, "confirming");
    assert.equal(view.canCancel, false);
  } finally {
    closeDatabase(s.result);
  }
});

test("cancel and resume are refused when the ledger cannot be checked", async () => {
  const s = await setup({ relayed: true, expired: true });
  try {
    s.world.ledger = "down";
    await assert.rejects(() => cancelCashOut(s.result.db, s.provider, s.id, s.deps), PaymentUnavailableError);
    await assert.rejects(() => resumeCashOut(s.result.db, s.provider, s.id, s.deps), PaymentUnavailableError);
    assert.equal(s.world.builds, 0);
    const row = await getCashOutById(s.result.db, s.id);
    assert.equal(row?.status, "awaiting_signature");
    assert.equal(row?.paymentBuiltHash, s.built.txHash);
  } finally {
    closeDatabase(s.result);
  }
});

test("an expired, never-relayed envelope is resumed for the same anchor transaction and the old envelope is refused", async () => {
  const s = await setup({ expired: true });
  try {
    const before = await getCashOut(s.result.db, s.provider, s.id, s.deps);
    assert.equal(before.canResume, true);
    await assert.rejects(
      () => submitCashOut(s.result.db, s.provider, s.id, sign(s.built.unsignedXdr, s.providerKey), s.deps),
      CashOutExpiredError,
    );

    const resumed = await resumeCashOut(s.result.db, s.provider, s.id, s.deps);
    assert.equal(resumed.cashOutId, s.id);
    assert.notEqual(resumed.unsignedXdr, s.built.unsignedXdr);
    assert.equal(s.world.lookups, 1, "the old hash is looked up before rebuilding");
    const row = await getCashOutById(s.result.db, s.id);
    assert.equal(row?.anchorTransactionId, `wd-${s.id}`);
    assert.equal(row?.status, "awaiting_signature");
    assert.notEqual(row?.paymentBuiltHash, s.built.txHash);
    assert.equal(row?.paymentBuiltXdr, resumed.unsignedXdr);
    assert.equal(row?.paymentBuiltExpiresAt, s.world.now + 300);
    assert.equal(row?.reservedAmount, AMOUNT);

    const rebuilt = TransactionBuilder.fromXDR(resumed.unsignedXdr, config.stellarNetworkPassphrase) as Transaction;
    assert.equal(rebuilt.memo.value?.toString(), MEMO);
    const op = rebuilt.operations[0];
    assert.ok(op && op.type === "payment" && op.destination === s.treasury);

    await assert.rejects(
      () => submitCashOut(s.result.db, s.provider, s.id, sign(s.built.unsignedXdr, s.providerKey), s.deps),
      XdrMismatchError,
    );
  } finally {
    closeDatabase(s.result);
  }
});

test("a second start returns the open cash-out's own envelope and the balance shows the reservation", async () => {
  const s = await setup();
  try {
    const again = await startCashOut(s.result.db, s.provider, "9000000", s.deps);
    assert.deepEqual(again, { cashOutId: s.id, unsignedXdr: s.built.unsignedXdr });
    assert.equal(s.world.builds, 0);
    assert.equal(s.world.anchorCalls, 0);

    const balance = await getCashOutBalance(s.result.db, s.provider, s.deps);
    assert.equal(balance.reserved, AMOUNT);
    assert.equal(balance.balance, "95000000");
    const view = await getCashOut(s.result.db, s.provider, s.id, s.deps);
    assert.equal(view.reservedAmount, AMOUNT);
    assert.equal(view.canResume, false);
    assert.equal(view.canCancel, true);
  } finally {
    closeDatabase(s.result);
  }
});

test("a live envelope that was never stored is not duplicated by a resume", async () => {
  const s = await setup({ storeXdr: false });
  try {
    await assert.rejects(() => resumeCashOut(s.result.db, s.provider, s.id, s.deps), PaymentConfirmingError);
    assert.equal(s.world.builds, 0);
  } finally {
    closeDatabase(s.result);
  }
});

test("resume refuses anchor instructions that changed and an anchor transaction that expired", async () => {
  const changed = await setup({ expired: true });
  try {
    changed.world.anchorMemo = "8";
    await assert.rejects(
      () => resumeCashOut(changed.result.db, changed.provider, changed.id, changed.deps),
      AnchorInstructionsMismatchError,
    );
    assert.equal(changed.world.builds, 0);
    assert.equal((await getCashOutById(changed.result.db, changed.id))?.paymentBuiltHash, changed.built.txHash);
  } finally {
    closeDatabase(changed.result);
  }

  const expired = await setup({ expired: true });
  try {
    expired.world.anchorStatus = "expired";
    await assert.rejects(
      () => resumeCashOut(expired.result.db, expired.provider, expired.id, expired.deps),
      CashOutExpiredError,
    );
    const row = await getCashOutById(expired.result.db, expired.id);
    assert.equal(row?.status, "expired");
    assert.equal(row?.reservedAmount, null);
    assert.equal(row?.paymentBuiltHash, null);
    const balance = await getCashOutBalance(expired.result.db, expired.provider, expired.deps);
    assert.equal(balance.reserved, "0");
  } finally {
    closeDatabase(expired.result);
  }
});

test("cancel before send releases the reservation, keeps the live hash findable, and refuses a later submit", async () => {
  const s = await setup();
  try {
    const view = await cancelCashOut(s.result.db, s.provider, s.id, s.deps);
    assert.equal(view.status, "failed");
    assert.equal(view.reason, "You cancelled this cash-out.");
    assert.equal(view.canCancel, false);
    assert.equal(view.canResume, false);
    const row = await getCashOutById(s.result.db, s.id);
    assert.equal(row?.cancelledAt, s.world.now);
    assert.equal(row?.reservedAmount, null);
    assert.equal(row?.paymentBuiltHash, s.built.txHash, "an envelope the provider still holds stays reconcilable");

    await assert.rejects(
      () => submitCashOut(s.result.db, s.provider, s.id, sign(s.built.unsignedXdr, s.providerKey), s.deps),
      CashOutStateError,
    );
    await assert.rejects(() => cancelCashOut(s.result.db, s.provider, s.id, s.deps), CashOutStateError);
    // While that envelope could still be included, no second transfer opens.
    await assert.rejects(() => startCashOut(s.result.db, s.provider, AMOUNT, s.deps), PaymentConfirmingError);

    // The provider signed and sent the copy they held: reconciliation
    // still records the transfer.
    s.world.ledger = "SUCCESS";
    const outcome = await reconcileCashOutPayment(s.result.db, s.id, {
      now: s.world.now,
      resolveUsdcAsset: s.deps.resolveUsdcAsset,
      getTransaction: s.deps.getTransaction,
    });
    assert.equal(outcome, "confirmed");
    assert.equal((await getCashOutById(s.result.db, s.id))?.status, "sent");
  } finally {
    closeDatabase(s.result);
  }
});

test("cancel of an expired envelope drops the hash once the ledger confirms it never landed", async () => {
  const s = await setup({ expired: true });
  try {
    const view = await cancelCashOut(s.result.db, s.provider, s.id, s.deps);
    assert.equal(view.status, "failed");
    assert.equal(s.world.lookups, 1);
    const row = await getCashOutById(s.result.db, s.id);
    assert.equal(row?.paymentBuiltHash, null);
    assert.equal(row?.paymentBuiltXdr, null);
  } finally {
    closeDatabase(s.result);
  }
});

test("the reconciler leaves a never-relayed expired cash-out open for a resume", async () => {
  const s = await setup({ expired: true });
  try {
    const outcome = await reconcileCashOutPayment(s.result.db, s.id, {
      now: s.world.now,
      resolveUsdcAsset: s.deps.resolveUsdcAsset,
      getTransaction: s.deps.getTransaction,
    });
    assert.equal(outcome, "released");
    const row = await getCashOutById(s.result.db, s.id);
    assert.equal(row?.status, "awaiting_signature");
    assert.equal(row?.paymentBuiltHash, null);
    const view = await getCashOut(s.result.db, s.provider, s.id, s.deps);
    assert.equal(view.canResume, true);

    const resumed = await resumeCashOut(s.result.db, s.provider, s.id, s.deps);
    assert.equal(resumed.cashOutId, s.id);
    assert.ok(resumed.unsignedXdr);
  } finally {
    closeDatabase(s.result);
  }
});

test("a runner tick expires an awaiting_signature cash-out whose anchor transaction expired", async () => {
  const s = await setup({ expired: true });
  try {
    s.world.anchorStatus = "expired";
    await pollAnchorTransfersOnce(s.result.db, { fetchImpl: s.deps.fetchImpl, now: () => (s.world.now + 3600) * 1000 });
    const row = await getCashOutById(s.result.db, s.id);
    assert.equal(row?.status, "expired");
    assert.equal(row?.reservedAmount, null);
    const view = await getCashOut(s.result.db, s.provider, s.id, s.deps);
    assert.equal(view.statusLabel, "Expired");
    assert.equal(view.canResume, false);
    assert.equal(view.canCancel, false);
  } finally {
    closeDatabase(s.result);
  }
});

test("a runner tick keeps the #249 path for a relayed transfer whose anchor transaction expired", async () => {
  const s = await setup({ relayed: true, expired: true });
  try {
    s.world.anchorStatus = "expired";
    await pollAnchorTransfersOnce(s.result.db, { fetchImpl: s.deps.fetchImpl, now: () => (s.world.now + 3600) * 1000 });
    const row = await getCashOutById(s.result.db, s.id);
    assert.equal(row?.status, "failed");
    assert.equal(row?.paymentBuiltHash, s.built.txHash, "the hash stays so a landed transfer is still found");
  } finally {
    closeDatabase(s.result);
  }
});
