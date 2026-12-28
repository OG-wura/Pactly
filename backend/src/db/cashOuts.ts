/**
 * Issue #1 (Story 2.3): the only place SQL touches `cash_outs`. Every read
 * is scoped by the caller's own wallet where ownership matters, so a
 * provider can never address another provider's row -- the service turns a
 * missing row into the same `404 CASH_OUT_NOT_FOUND` either way.
 */
import { and, desc, eq, inArray, isNotNull, isNull, ne, notInArray } from "drizzle-orm";

import { guardLifecycleTransitionSync, type TransitionSource } from "./bookingTransitions.js";
import type { Db, DbOrTx } from "./client.js";
import { cashOuts, type CashOutState } from "./schema.js";
import { recordCashOutFailedLedgerSync, recordCashOutSentLedgerSync } from "../services/providerLedger.js";
import { sql } from "drizzle-orm";

export type CashOutRow = typeof cashOuts.$inferSelect;

export interface NewCashOut {
  id: string;
  providerWalletAddress: string;
  anchorTransactionId: string;
  treasuryAccount: string;
  memo: string;
  memoType: string;
  amount: string;
  fiatAmount: string;
  fiatCurrency: string;
  anchorStatus: string;
  status: CashOutState;
  moreInfoUrl?: string | null;
  paymentBuiltHash?: string | null;
  paymentBuiltXdr?: string | null;
  paymentBuiltExpiresAt?: number | null;
  reservedAmount?: string | null;
  paymentSubmittedAt?: number | null;
  reconcileAttemptedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

/** Issue #256: states after which a cash-out no longer counts as open. */
export const FINAL_CASH_OUT_STATUSES: readonly CashOutState[] = ["paid_out", "failed", "expired"];

export function insertCashOutSync(db: DbOrTx, values: NewCashOut): void {
  db.insert(cashOuts).values(values).run();
}

export async function getCashOutById(db: Db, id: string): Promise<CashOutRow | undefined> {
  const rows = await db.select().from(cashOuts).where(eq(cashOuts.id, id)).limit(1);
  return rows[0];
}

export async function getCashOutForProvider(
  db: Db,
  id: string,
  providerWalletAddress: string,
): Promise<CashOutRow | undefined> {
  const rows = await db
    .select()
    .from(cashOuts)
    .where(and(eq(cashOuts.id, id), eq(cashOuts.providerWalletAddress, providerWalletAddress)))
    .limit(1);
  return rows[0];
}

/** Issue #256: synchronous read for use inside a write transaction. */
export function getCashOutForProviderSync(
  db: DbOrTx,
  id: string,
  providerWalletAddress: string,
): CashOutRow | undefined {
  return db
    .select()
    .from(cashOuts)
    .where(and(eq(cashOuts.id, id), eq(cashOuts.providerWalletAddress, providerWalletAddress)))
    .limit(1)
    .get();
}

/** Issue #256: the provider's one open cash-out, if any (not paid_out,
 * failed or expired). */
export async function getOpenCashOutForProvider(db: Db, providerWalletAddress: string): Promise<CashOutRow | undefined> {
  const rows = await db
    .select()
    .from(cashOuts)
    .where(
      and(
        eq(cashOuts.providerWalletAddress, providerWalletAddress),
        notInArray(cashOuts.status, [...FINAL_CASH_OUT_STATUSES]),
      ),
    )
    .orderBy(desc(cashOuts.createdAt), desc(cashOuts.id))
    .limit(1);
  return rows[0];
}

export function getOpenCashOutForProviderSync(db: DbOrTx, providerWalletAddress: string): CashOutRow | undefined {
  return db
    .select()
    .from(cashOuts)
    .where(
      and(
        eq(cashOuts.providerWalletAddress, providerWalletAddress),
        notInArray(cashOuts.status, [...FINAL_CASH_OUT_STATUSES]),
      ),
    )
    .orderBy(desc(cashOuts.createdAt), desc(cashOuts.id))
    .limit(1)
    .get();
}

/** Issue #256: rows whose amount still reserves part of the wallet balance
 * (waiting for a signature or transfer, not yet sent or final). */
export async function listReservingCashOutsForProvider(db: Db, providerWalletAddress: string): Promise<CashOutRow[]> {
  return db
    .select()
    .from(cashOuts)
    .where(
      and(
        eq(cashOuts.providerWalletAddress, providerWalletAddress),
        inArray(cashOuts.status, ["awaiting_signature", "waiting"]),
      ),
    );
}

export interface CashOutPatch {
  anchorStatus?: string;
  status?: CashOutState;
  reason?: string | null;
  moreInfoUrl?: string | null;
  paymentBuiltHash?: string | null;
  paymentBuiltXdr?: string | null;
  paymentBuiltExpiresAt?: number | null;
  reservedAmount?: string | null;
  paymentSubmittedAt?: number | null;
  reconcileAttemptedAt?: number | null;
  paymentTxHash?: string | null;
  sentAt?: number | null;
  cancelledAt?: number | null;
  updatedAt: number;
}

/** Returns `false`, having written nothing, when the patch carries a status
 * the transition table refuses (issue #328); the caller must then skip
 * whatever it would have recorded about that move. */
export function updateCashOutSync(
  db: DbOrTx,
  id: string,
  patch: CashOutPatch,
  source: TransitionSource = "reconciler",
): boolean {
  if (
    patch.status !== undefined &&
    guardLifecycleTransitionSync(db, { machine: "cash_out", id, to: patch.status, source }).status === "refused"
  ) {
    return false;
  }
  db.update(cashOuts).set(patch).where(eq(cashOuts.id, id)).run();
  if (patch.status === "failed") {
    // Issue #355: a payout that fails after its transfer was sent appends the
    // return entry with the status change; one that never left the wallet
    // appends nothing (the helper looks for the sent entry).
    recordCashOutFailedLedgerSync(db, id, patch.updatedAt);
  }
  return true;
}

/** Issue #249: records that a signed transfer envelope was relayed, before
 * waiting on the network, so a timeout leaves the row confirming. */
export function recordCashOutPaymentSubmittedSync(db: DbOrTx, id: string, submittedAt: number): void {
  db.update(cashOuts)
    .set({ paymentSubmittedAt: submittedAt, updatedAt: submittedAt })
    .where(eq(cashOuts.id, id))
    .run();
}

/** Issue #249: releases a built transfer the network never saw (or that
 * failed or expired) and marks the row failed so a new build is allowed. */
export function releaseCashOutBuiltHashSync(
  db: DbOrTx,
  id: string,
  options: { updatedAt: number; status?: CashOutState; reason?: string | null },
  source: TransitionSource = "reconciler",
): boolean {
  // Issue #328: a status the transition table refuses writes nothing.
  if (
    options.status !== undefined &&
    guardLifecycleTransitionSync(db, { machine: "cash_out", id, to: options.status, source }).status === "refused"
  ) {
    return false;
  }
  db.update(cashOuts)
    .set({
      paymentBuiltHash: null,
      paymentBuiltXdr: null,
      paymentBuiltExpiresAt: null,
      paymentSubmittedAt: null,
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      updatedAt: options.updatedAt,
    })
    .where(eq(cashOuts.id, id))
    .run();
  return true;
}

/** Issue #249: marks a cash-out sent from a confirmed on-chain transfer,
 * exactly once (guarded on no prior payment hash and not already paid_out). */
export function markCashOutSentSync(
  db: DbOrTx,
  id: string,
  txHash: string,
  sentAt: number,
  source: TransitionSource = "reconciler",
): boolean {
  // Issue #328: checked against the transition table first.
  if (guardLifecycleTransitionSync(db, { machine: "cash_out", id, to: "sent", source }).status === "refused") {
    return false;
  }
  const result = db
    .update(cashOuts)
    .set({
      status: "sent",
      paymentTxHash: txHash,
      sentAt,
      reason: null,
      reservedAmount: null,
      paymentBuiltHash: null,
      paymentBuiltXdr: null,
      paymentBuiltExpiresAt: null,
      paymentSubmittedAt: null,
      reconcileAttemptedAt: null,
      updatedAt: sentAt,
    })
    .where(and(eq(cashOuts.id, id), isNull(cashOuts.paymentTxHash), ne(cashOuts.status, "paid_out")))
    .run();
  if (result.changes > 0) {
    // Issue #355: every path that marks a cash-out sent (submit, the payment
    // reconciler, resume/cancel after a ledger lookup, a late confirmation of
    // a failed or expired row) goes through here, so the entry is written
    // once, in the caller's transaction.
    recordCashOutSentLedgerSync(db, id, txHash, sentAt);
  }
  return result.changes > 0;
}

/** Issue #249: atomic 15-second cool-down for the manual cash-out "check
 * again" route. */
export function claimCashOutReconcileSync(db: DbOrTx, id: string, now: number): boolean {
  const result = db.run(sql`
    UPDATE cash_outs
    SET reconcile_attempted_at = ${now}
    WHERE id = ${id}
      AND payment_built_hash IS NOT NULL
      AND payment_tx_hash IS NULL
      AND status != 'paid_out'
      AND (
        reconcile_attempted_at IS NULL
        OR reconcile_attempted_at <= ${now - 15}
      )
  `);
  return result.changes > 0;
}

/** Issue #249: every built-but-unconfirmed cash-out transfer the runner
 * must look up, including one the anchor already called failed/expired. */
export async function listCashOutsWithUnconfirmedPayment(db: Db): Promise<CashOutRow[]> {
  return db
    .select()
    .from(cashOuts)
    .where(
      and(
        isNotNull(cashOuts.paymentBuiltHash),
        isNull(cashOuts.paymentTxHash),
        ne(cashOuts.status, "paid_out"),
      ),
    )
    .orderBy(desc(cashOuts.createdAt), desc(cashOuts.id));
}

/** Issue #249: a provider's open rows with a built transfer, used to refuse
 * a second cash-out while an earlier envelope can still be included. */
export async function listUnconfirmedCashOutsForProvider(
  db: Db,
  providerWalletAddress: string,
): Promise<CashOutRow[]> {
  return db
    .select()
    .from(cashOuts)
    .where(
      and(
        eq(cashOuts.providerWalletAddress, providerWalletAddress),
        isNotNull(cashOuts.paymentBuiltHash),
        isNull(cashOuts.paymentTxHash),
        ne(cashOuts.status, "paid_out"),
      ),
    )
    .orderBy(desc(cashOuts.createdAt), desc(cashOuts.id));
}

/** Newest first, by the panel's own `createdAt` ordering. */
export async function listCashOutsForProvider(db: Db, providerWalletAddress: string): Promise<CashOutRow[]> {
  return db
    .select()
    .from(cashOuts)
    .where(eq(cashOuts.providerWalletAddress, providerWalletAddress))
    .orderBy(desc(cashOuts.createdAt), desc(cashOuts.id));
}
