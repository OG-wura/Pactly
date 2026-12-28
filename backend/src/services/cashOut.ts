/**
 * Issue #1 (Story 2.3): a provider turns released USDC into local currency.
 *
 * The provider's key never leaves their own wallet: `start` opens a SEP-6
 * withdraw, builds an unsigned USDC payment to the anchor's treasury (with
 * the anchor's memo) and stores its hash; the panel has the provider sign
 * it; `submit` relays it only if the signed envelope's hash still matches;
 * `poll` follows the anchor until it reports `completed`.
 *
 * Plain words only at this boundary (`statusLabel`); SEP vocabulary and raw
 * anchor bodies never reach the panel.
 */
import { Horizon, TransactionBuilder, rpc, type Transaction } from "@stellar/stellar-sdk";

import { clockFromMsFn, systemClock, type Clock } from "../clock.js";
import { config } from "../config.js";
import {
  AmountOutOfRangeError,
  AnchorAuthRequiredError,
  AnchorKycError,
  AnchorQuoteUnavailableError,
  Sep12NeedsInfoError,
} from "../anchor/errors.js";
import type { AnchorFetchLike } from "../anchor/http.js";
import {
  ensureSep12Approved,
  submitCustomerFields,
  type Sep12Field,
} from "../anchor/sep12.js";
import { fetchIndicativePrice } from "../anchor/sep38.js";
import { fetchSep6WithdrawLimits, openSep6Withdraw } from "../anchor/sep6-withdraw.js";
import { fetchSep6Transaction, type Sep6Transaction } from "../anchor/sep6-deposit.js";
import { resolveUsdcAsset, type ResolveUsdcAssetOptions, type UsdcAsset } from "../anchor/usdc.js";
import { appendAuditEntrySync, auditedTransaction } from "../db/auditLog.js";
import type { Db, DbOrTx } from "../db/client.js";
import {
  getCashOutById,
  getCashOutForProvider,
  getCashOutForProviderSync,
  getOpenCashOutForProvider,
  getOpenCashOutForProviderSync,
  insertCashOutSync,
  listReservingCashOutsForProvider,
  listCashOutsForProvider,
  listUnconfirmedCashOutsForProvider,
  markCashOutSentSync,
  recordCashOutPaymentSubmittedSync,
  releaseCashOutBuiltHashSync,
  updateCashOutSync,
  type CashOutRow,
} from "../db/cashOuts.js";
import { getProviderProfileByWallet } from "../db/providerProfiles.js";
import type { CashOutState } from "../db/schema.js";
import {
  PAYMENT_TIMEOUT_SECONDS,
  buildBalancePaymentTransaction,
  lookupPaymentTransaction,
  smallestUnitToStellarAmount,
  submitBalancePaymentTransaction,
  verifyPaymentTransactionOperations,
  type BuildPaymentDeps,
  type SubmitPaymentDeps,
} from "../payments/stellar.js";
import { PaymentConfirmingError, PaymentFailedError, PaymentUnavailableError } from "../payments/errors.js";
import {
  beginAnchorSep10,
  completeAnchorSep10,
  requireFreshAnchorJwt,
  type GetOrRefreshAnchorJwtDeps,
} from "./auth.js";
import { XdrMismatchError, type PaymentReconcileOutcome, type ReconcilePaymentDeps } from "./booking.js";
import { NotAProviderError } from "./profile.js";
import { insertFundLedgerSync } from "../db/fundLedger.js";
import { getUnallocatedFunds } from "./unallocatedFunds.js";

export class CashOutNotFoundError extends Error {
  constructor(message = "That cash-out could not be found.") {
    super(message);
    this.name = "CashOutNotFoundError";
  }
}

export class InsufficientBalanceError extends Error {
  constructor(message = "That's more than your wallet holds right now.") {
    super(message);
    this.name = "InsufficientBalanceError";
  }
}

export class InvalidCashOutAmountError extends Error {
  constructor(message = "Enter an amount to cash out.") {
    super(message);
    this.name = "InvalidCashOutAmountError";
  }
}

/** Issue #256: the requested action is not allowed for this cash-out's
 * current state (e.g. cancelling one that was already sent). */
export class CashOutStateError extends Error {
  constructor(message = "This cash-out can't do that right now.") {
    super(message);
    this.name = "CashOutStateError";
  }
}

/** Issue #256: the payment envelope expired and needs a resume. */
export class CashOutExpiredError extends Error {
  constructor(message = "This payment request has expired. Resume the cash-out to get a new one.") {
    super(message);
    this.name = "CashOutExpiredError";
  }
}

/** Issue #256: the anchor's transfer instructions changed, so a resumed
 * envelope is refused rather than paying a different destination or memo. */
export class AnchorInstructionsMismatchError extends Error {
  constructor(message = "The bank's transfer instructions changed. Cancel this cash-out and start a new one.") {
    super(message);
    this.name = "AnchorInstructionsMismatchError";
  }
}

export type CashOutStatusLabel =
  | "Waiting for your signature"
  | "Waiting for your transfer"
  | "Confirming payment"
  | "Sent"
  | "Paid out"
  | "Not sent"
  | "Expired";

const STATUS_LABELS: Record<CashOutState, CashOutStatusLabel> = {
  awaiting_signature: "Waiting for your transfer",
  confirming: "Confirming payment",
  waiting: "Waiting for your transfer",
  sent: "Sent",
  paid_out: "Paid out",
  failed: "Not sent",
  expired: "Expired",
};

export interface CashOutLimitsView {
  min?: string;
  max?: string;
  currency?: string;
}

export interface CashOutBalanceView {
  /** Integer string, USDC smallest units (AD-7) -- available after
   * subtracting open cash-out reservations; `"0"` without a trustline. */
  balance: string;
  /** Issue #256: total reserved by cash-outs not yet sent. */
  reserved: string;
  asset: string;
  hasTrustline: boolean;
  limits?: CashOutLimitsView;
}

export interface CashOutView {
  id: string;
  status: CashOutState;
  statusLabel: CashOutStatusLabel;
  /** The USDC the provider sends, smallest units. */
  amount: { amount: string; asset: string };
  fiat: { amount: string; currency: string };
  /** The anchor's own transaction id, kept for support. */
  anchorTransactionId: string;
  moreInfoUrl?: string;
  /** UTC epoch seconds. */
  createdAt: number;
  sentAt?: number;
  reason?: string;
  /** Anchor unreachable on the last poll: show the last known status. */
  stale?: boolean;
  needsReauth?: boolean;
  /** Issue #256: amount this row still reserves, while it is not sent. */
  reservedAmount?: string;
  /** Issue #256: UTC epoch seconds when the built envelope expires. */
  paymentExpiresAt?: number;
  /** Issue #256: the panel can offer a resume when the envelope expired. */
  canResume: boolean;
  /** Issue #256: the panel can offer cancel until the transfer is sent. */
  canCancel: boolean;
}

export interface CashOutDeps extends GetOrRefreshAnchorJwtDeps {
  fetchImpl?: AnchorFetchLike;
  now?: () => number;
  /** Overrides the Horizon balance/trustline read. */
  readBalance?: (account: string, assetCode: string, assetIssuer: string) => Promise<{ balance: string; hasTrustline: boolean }>;
  buildPayment?: BuildPaymentDeps;
  submitPayment?: SubmitPaymentDeps;
  /** Issue #249: transaction lookup and USDC asset seams for reconciliation. */
  getTransaction?: (hash: string) => Promise<rpc.Api.GetTransactionResponse>;
  resolveUsdcAsset?: (options?: ResolveUsdcAssetOptions) => Promise<UsdcAsset>;
}

function horizonUrl(): string {
  return config.stellarNetworkPassphrase.startsWith("Public Global Stellar Network")
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org";
}

async function defaultReadBalance(
  account: string,
  assetCode: string,
  assetIssuer: string,
): Promise<{ balance: string; hasTrustline: boolean }> {
  try {
    const loaded = await new Horizon.Server(horizonUrl()).loadAccount(account);
    const line = loaded.balances.find(
      (balance) => "asset_code" in balance && balance.asset_code === assetCode && balance.asset_issuer === assetIssuer,
    );
    if (!line || !("balance" in line)) {
      return { balance: "0", hasTrustline: false };
    }
    const decimal = String(line.balance);
    const [whole = "0", fraction = ""] = decimal.split(".");
    const smallest = `${whole}${fraction.padEnd(7, "0").slice(0, 7)}`.replace(/^0+(?=\d)/, "");
    return { balance: smallest || "0", hasTrustline: true };
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    const message = error instanceof Error ? error.message : String(error);
    if (name === "NotFoundError" || /not found|404/i.test(message)) {
      return { balance: "0", hasTrustline: false };
    }
    throw new PaymentUnavailableError(`Could not reach Horizon to read the USDC balance: ${message}`);
  }
}

function fiatToMinor(decimal: string): bigint | undefined {
  if (!/^\d+(\.\d+)?$/.test(decimal.trim())) return undefined;
  const [whole = "0", fraction = ""] = decimal.trim().split(".");
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
}

function resolveCashOutClock(deps: CashOutDeps): Clock {
  if (deps.now) return clockFromMsFn(deps.now);
  if (deps.clock) return deps.clock;
  return systemClock;
}

function stellarDecimalToUnits(decimal: string): bigint | undefined {
  if (!/^\d+(\.\d+)?$/.test(decimal.trim())) return undefined;
  const [whole = "0", fraction = ""] = decimal.trim().split(".");
  return BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, "0").slice(0, 7));
}

function authDeps(deps: CashOutDeps): GetOrRefreshAnchorJwtDeps {
  return {
    clock: resolveCashOutClock(deps),
    tomlFetch: deps.tomlFetch ?? deps.fetchImpl,
    sep10Fetch: deps.sep10Fetch ?? deps.fetchImpl,
  };
}

/** Issue #256: still waiting for the provider's transfer -- the only rows
 * that reserve balance and can be resumed or cancelled. */
function isOpenUnsent(row: CashOutRow): boolean {
  return (row.status === "awaiting_signature" || row.status === "waiting") && !row.paymentTxHash && row.sentAt === null;
}

/** A relayed transfer the ledger has not confirmed yet: the #249 gate in
 * `releaseStaleCashOutEnvelopes` decides what a new start may do. */
function awaitsLedgerConfirmation(row: CashOutRow): boolean {
  return isOpenUnsent(row) && row.paymentBuiltHash !== null && row.paymentSubmittedAt !== null;
}

function isEnded(row: CashOutRow): boolean {
  return row.status === "failed" || row.status === "expired";
}

function normalizeMemoType(type: string): "id" | "text" {
  return type.trim().toLowerCase() === "text" ? "text" : "id";
}

function reservationOf(row: CashOutRow): bigint {
  // Rows from before issue #256 have no reservation column: an open one
  // reserves its full amount.
  const raw = row.reservedAmount ?? row.amount;
  return /^\d+$/.test(raw) ? BigInt(raw) : 0n;
}

async function reservedForProvider(db: Db, providerWalletAddress: string): Promise<bigint> {
  const rows = await listReservingCashOutsForProvider(db, providerWalletAddress);
  return rows.filter(isOpenUnsent).reduce((sum, row) => sum + reservationOf(row), 0n);
}

/** Issue #256: the rebuilt envelope must pay the stored anchor instructions. */
export function verifyCashOutEnvelopeInstructions(
  unsignedXdr: string,
  row: Pick<CashOutRow, "treasuryAccount" | "memo" | "memoType">,
): boolean {
  try {
    const parsed = TransactionBuilder.fromXDR(unsignedXdr, config.stellarNetworkPassphrase) as Transaction;
    if (parsed.operations.length !== 1) return false;
    const op = parsed.operations[0];
    if (!op || op.type !== "payment") return false;
    if (op.destination !== row.treasuryAccount) return false;
    if (!row.memo) return parsed.memo.type === "none";
    if (parsed.memo.type !== normalizeMemoType(row.memoType)) return false;
    return String(parsed.memo.value) === row.memo;
  } catch {
    return false;
  }
}

function verifyAnchorTransactionInstructions(
  tx: Pick<Sep6Transaction, "withdrawAccountId" | "withdrawMemo" | "withdrawMemoType">,
  row: CashOutRow,
): void {
  if (tx.withdrawAccountId !== undefined && tx.withdrawAccountId !== row.treasuryAccount) {
    throw new AnchorInstructionsMismatchError();
  }
  if (tx.withdrawMemo !== undefined && tx.withdrawMemo !== row.memo) {
    throw new AnchorInstructionsMismatchError();
  }
  if (tx.withdrawMemoType !== undefined && normalizeMemoType(tx.withdrawMemoType) !== normalizeMemoType(row.memoType)) {
    throw new AnchorInstructionsMismatchError();
  }
}

function effectiveCashOutStatus(row: CashOutRow, nowSeconds: number): CashOutState {
  if (
    row.paymentTxHash === null
    && row.paymentBuiltHash
    && row.paymentSubmittedAt !== null
    && row.status !== "paid_out"
  ) {
    if (!isEnded(row)) return "confirming";
    if (row.paymentBuiltExpiresAt !== null && nowSeconds < row.paymentBuiltExpiresAt) return "confirming";
  }
  return row.status as CashOutState;
}

function toView(row: CashOutRow, extras: { stale?: boolean; now?: number } = {}): CashOutView {
  const nowSeconds = extras.now ?? systemClock.nowSeconds();
  const status = effectiveCashOutStatus(row, nowSeconds);
  const open = isOpenUnsent(row);
  const envelopeLive =
    row.paymentBuiltHash !== null &&
    row.paymentBuiltXdr !== null &&
    row.paymentBuiltExpiresAt !== null &&
    nowSeconds < row.paymentBuiltExpiresAt;
  return {
    id: row.id,
    status,
    statusLabel: STATUS_LABELS[status] ?? "Waiting for your transfer",
    amount: { amount: row.amount, asset: "USDC" },
    fiat: { amount: row.fiatAmount, currency: row.fiatCurrency },
    anchorTransactionId: row.anchorTransactionId,
    moreInfoUrl: row.moreInfoUrl ?? undefined,
    createdAt: row.createdAt,
    sentAt: row.sentAt ?? undefined,
    reason: row.reason ?? undefined,
    stale: extras.stale,
    needsReauth: row.needsReauth === 1 ? true : undefined,
    reservedAmount: open ? (row.reservedAmount ?? row.amount) : undefined,
    paymentExpiresAt: open ? (row.paymentBuiltExpiresAt ?? undefined) : undefined,
    canResume: open && !envelopeLive,
    canCancel: open && status !== "confirming",
  };
}

async function requireProvider(db: Db, walletAddress: string): Promise<void> {
  const profile = await getProviderProfileByWallet(db, walletAddress);
  if (!profile) {
    throw new NotAProviderError();
  }
}

function mapAnchorStatus(row: CashOutRow, anchorStatus: string): CashOutState {
  switch (anchorStatus) {
    case "completed":
      return "paid_out";
    case "expired":
      // Issue #256: an anchor transaction that expired before any transfer
      // was relayed is expired, not failed. A relayed transfer keeps the
      // #249 path so the ledger lookup still decides.
      if (!row.paymentTxHash && row.paymentSubmittedAt === null) return "expired";
      return row.paymentTxHash ? "sent" : "failed";
    case "error":
    case "no_market":
    case "too_small":
    case "too_large":
    case "refunded":
      // The transfer already landed on chain: a later anchor expiry must not
      // hide the confirmed payment.
      return row.paymentTxHash ? "sent" : "failed";
    default:
      // Any state past the transfer's start means the payment was relayed;
      // before that, the row's own signature/transfer state still stands.
      if (row.paymentTxHash) return "sent";
      return row.status === "awaiting_signature" ? "awaiting_signature" : "waiting";
  }
}

async function limitsView(fetchImpl: AnchorFetchLike | undefined): Promise<CashOutLimitsView | undefined> {
  try {
    const [limits, quote] = await Promise.all([
      fetchSep6WithdrawLimits({ fetchImpl }),
      fetchIndicativePrice({ amount: "10000000" }, { fetchImpl }),
    ]);
    if (!limits.minAmount && !limits.maxAmount) {
      return undefined;
    }
    return { min: limits.minAmount, max: limits.maxAmount, currency: quote.fiat.currency };
  } catch {
    // The panel's balance still matters even when the anchor's limit text
    // is unavailable; the range check on start still fails closed below.
    return undefined;
  }
}

export async function getCashOutBalance(
  db: Db,
  walletAddress: string,
  deps: CashOutDeps = {},
): Promise<CashOutBalanceView> {
  await requireProvider(db, walletAddress);
  const usdc = await resolveUsdcAsset({ fetchImpl: deps.fetchImpl });
  const readBalance = deps.readBalance ?? defaultReadBalance;
  const { balance, hasTrustline } = await readBalance(walletAddress, usdc.code, usdc.issuer);
  const provider = await getProviderProfileByWallet(db, walletAddress);
  const reserved = await reservedForProvider(db, walletAddress);
  const walletUnits = /^\d+$/.test(balance) ? BigInt(balance) : 0n;
  const available = provider
    ? (walletUnits > reserved ? walletUnits - reserved : 0n).toString()
    : (await getUnallocatedFunds(db, walletAddress, {
        fetchImpl: deps.fetchImpl,
        readBalance,
        withdrawalMinimum: undefined,
      })).unallocated;
  return {
    balance: available,
    reserved: reserved.toString(),
    asset: usdc.code,
    hasTrustline,
    limits: await limitsView(deps.fetchImpl),
  };
}

/** The provider panel's anchor sign-in, same SEP-10 challenge/verify pair
 * the booking deposit uses -- provider-only, and never mixed with Pactly's
 * own JWT cache. */
export async function beginCashOutAnchorAuth(db: Db, walletAddress: string, deps: CashOutDeps = {}) {
  await requireProvider(db, walletAddress);
  return beginAnchorSep10(db, walletAddress, authDeps(deps));
}

export async function completeCashOutAnchorAuth(
  db: Db,
  walletAddress: string,
  signedXdr: string,
  deps: CashOutDeps = {},
): Promise<void> {
  await requireProvider(db, walletAddress);
  await completeAnchorSep10(db, walletAddress, signedXdr, authDeps(deps));
}

export interface StartCashOutResult {
  cashOutId: string;
  unsignedXdr: string;
}

export type StartCashOutResultOrIdentity =
  | StartCashOutResult
  | { needsIdentity: true; fields: Sep12Field[]; existing: Record<string, unknown> };

function appendOrphanAnchorAudit(tx: DbOrTx, walletAddress: string, anchorTransactionId: string, amount: string, asset: string): void {
  // The anchor transaction was opened but is not attached to a row. Record
  // it so it is never an unrecorded orphan.
  appendAuditEntrySync(tx, {
    actorWallet: walletAddress,
    role: "provider",
    action: "cash-out.orphaned",
    target: { type: "cash-out", id: anchorTransactionId },
    detail: { amount, asset, reasonCode: "anchor-orphan" },
  });
}

function recordOrphanAnchorTransaction(db: Db, walletAddress: string, anchorTransactionId: string, amount: string, asset: string): void {
  try {
    auditedTransaction(db, (tx) => appendOrphanAnchorAudit(tx, walletAddress, anchorTransactionId, amount, asset));
  } catch (error) {
    console.error(
      `[cash-out] could not record orphan anchor transaction ${anchorTransactionId}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Issue #256: a provider has at most one cash-out that is not final. A
 * second start hands back the open one (rebuilding its envelope when that
 * is safe) instead of opening another anchor transaction. */
async function existingOpenStartResult(
  db: Db,
  walletAddress: string,
  row: CashOutRow,
  deps: CashOutDeps,
): Promise<StartCashOutResult> {
  if (isOpenUnsent(row)) {
    return resumeCashOut(db, walletAddress, row.id, deps);
  }
  throw new CashOutStateError("A cash-out is already on its way to the bank. Wait for it to finish before starting another.");
}

/** Issue #256 with #249: what the ledger says about the built transfer.
 * `landed` has already been recorded as sent; `in-flight` could still be
 * included; `gone` can never land (failed on chain, or past its time
 * bounds and not found), so the envelope may be replaced or dropped. An
 * unreachable network refuses the action rather than guessing. */
async function builtTransferState(
  db: Db,
  row: CashOutRow,
  nowSeconds: number,
  deps: CashOutDeps,
): Promise<"none" | "untouched" | "landed" | "in-flight" | "gone"> {
  if (!row.paymentBuiltHash) return "none";
  const unexpired = row.paymentBuiltExpiresAt !== null && nowSeconds < row.paymentBuiltExpiresAt;
  let response: rpc.Api.GetTransactionResponse;
  try {
    response = await lookupPaymentTransaction(row.paymentBuiltHash, {
      ...(deps.getTransaction ? { getTransaction: deps.getTransaction } : {}),
    });
  } catch (error) {
    throw new PaymentUnavailableError(
      `Could not check the cash-out transfer on the network: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (response.status === rpc.Api.GetTransactionStatus.SUCCESS) {
    await reconcileCashOutPayment(db, row.id, {
      now: nowSeconds,
      fetchImpl: deps.fetchImpl,
      getTransaction: async () => response,
      ...(deps.resolveUsdcAsset ? { resolveUsdcAsset: deps.resolveUsdcAsset } : {}),
    });
    return "landed";
  }
  if (response.status === rpc.Api.GetTransactionStatus.FAILED) return "gone";
  if (!unexpired) return "gone";
  return row.paymentSubmittedAt === null ? "untouched" : "in-flight";
}

/** Issue #256: rebuilds an expired envelope for the same open anchor
 * transaction. The stored built hash is looked up on the ledger first
 * (#249), so a transfer that landed is recorded as sent and never built a
 * second time. */
export async function resumeCashOut(
  db: Db,
  walletAddress: string,
  id: string,
  deps: CashOutDeps = {},
): Promise<StartCashOutResult> {
  await requireProvider(db, walletAddress);
  const row = await getCashOutForProvider(db, id, walletAddress);
  if (!row) {
    throw new CashOutNotFoundError();
  }
  if (row.paymentTxHash || row.status === "sent") {
    throw new CashOutStateError("This cash-out has already been sent.");
  }
  if (!isOpenUnsent(row)) {
    throw new CashOutStateError("This cash-out has already ended. Start a new one.");
  }

  const clock = resolveCashOutClock(deps);
  const nowSeconds = clock.nowSeconds();
  const transfer = await builtTransferState(db, row, nowSeconds, deps);
  if (transfer === "landed") {
    throw new CashOutStateError("This cash-out has already been sent.");
  }
  if (transfer === "in-flight") {
    throw new PaymentConfirmingError("This cash-out transfer could still confirm on the network. Wait a few moments, then try again.");
  }
  if (transfer === "untouched" && row.paymentBuiltXdr) {
    return { cashOutId: row.id, unsignedXdr: row.paymentBuiltXdr };
  }
  if (transfer === "untouched") {
    // A live envelope from before the envelope was stored: it cannot be
    // handed back, and a second one must not exist beside it.
    throw new PaymentConfirmingError("This cash-out's payment request is still valid. Wait a few minutes, then try again.");
  }

  const token = await requireFreshAnchorJwt(db, walletAddress, authDeps(deps));
  const anchorTx = await fetchSep6Transaction(row.anchorTransactionId, token, { fetchImpl: deps.fetchImpl });
  const mapped = mapAnchorStatus(row, anchorTx.status);
  if (mapped === "paid_out" || mapped === "failed" || mapped === "expired") {
    auditedTransaction(db, (tx) => {
      const current = getCashOutForProviderSync(tx, id, walletAddress);
      if (!current || !isOpenUnsent(current) || current.paymentBuiltHash !== row.paymentBuiltHash) return;
      const released = releaseCashOutBuiltHashSync(tx, id, {
        updatedAt: nowSeconds,
        status: mapped,
        reason:
          mapped === "failed"
            ? (anchorTx.message ?? "The payout did not go through.")
            : mapped === "expired"
              ? (anchorTx.message ?? "The bank transfer expired.")
              : null,
      });
      // Issue #328: a refused move changed nothing, so nothing is audited.
      if (!released) return;
      updateCashOutSync(tx, id, { anchorStatus: anchorTx.status, reservedAmount: null, updatedAt: nowSeconds });
      appendAuditEntrySync(tx, {
        actorWallet: null,
        role: "system",
        action: `cash-out.${mapped}`,
        target: { type: "cash-out", id },
        detail: { amount: row.amount },
      });
    });
    if (mapped === "expired") {
      throw new CashOutExpiredError("The bank transfer expired. Start a new cash-out.");
    }
    throw new CashOutStateError("This cash-out can no longer be resumed.");
  }
  verifyAnchorTransactionInstructions(anchorTx, row);

  const usdc = await (deps.resolveUsdcAsset ?? resolveUsdcAsset)({ fetchImpl: deps.fetchImpl });
  const built = await buildBalancePaymentTransaction(
    {
      sourceAddress: row.providerWalletAddress,
      destinationAddress: row.treasuryAccount,
      assetCode: usdc.code,
      assetIssuer: usdc.issuer,
      amount: row.amount,
      memo: row.memo ? { type: normalizeMemoType(row.memoType), value: row.memo } : undefined,
    },
    deps.buildPayment ?? {},
  );
  if (!verifyCashOutEnvelopeInstructions(built.unsignedXdr, row)) {
    throw new AnchorInstructionsMismatchError();
  }

  // Read after the build, so the stored expiry is never earlier than the
  // envelope's own time bounds.
  const builtAt = clock.nowSeconds();
  auditedTransaction(db, (tx) => {
    const current = getCashOutForProviderSync(tx, id, walletAddress);
    if (!current) throw new CashOutNotFoundError();
    // Anything that touched the row since the ledger lookup (a submit, a
    // cancel, another resume) invalidates this rebuild.
    if (
      !isOpenUnsent(current) ||
      current.paymentBuiltHash !== row.paymentBuiltHash ||
      current.paymentSubmittedAt !== row.paymentSubmittedAt
    ) {
      throw new CashOutStateError("This cash-out changed while it was being resumed. Try again.");
    }
    const resumed = updateCashOutSync(tx, id, {
      status: "awaiting_signature",
      anchorStatus: anchorTx.status,
      moreInfoUrl: anchorTx.moreInfoUrl ?? current.moreInfoUrl,
      reservedAmount: current.reservedAmount ?? current.amount,
      paymentBuiltHash: built.txHash,
      paymentBuiltXdr: built.unsignedXdr,
      paymentBuiltExpiresAt: builtAt + PAYMENT_TIMEOUT_SECONDS,
      paymentSubmittedAt: null,
      reconcileAttemptedAt: null,
      updatedAt: builtAt,
    });
    if (!resumed) throw new CashOutStateError("This cash-out changed while it was being resumed. Try again.");
    appendAuditEntrySync(tx, {
      actorWallet: walletAddress,
      role: "provider",
      action: "cash-out.resumed",
      target: { type: "cash-out", id },
      txHash: built.txHash,
      detail: { amount: current.amount, asset: usdc.code },
    });
  });

  return { cashOutId: id, unsignedXdr: built.unsignedXdr };
}

/** Issue #256: cancels a cash-out that has not been sent and releases its
 * reservation. The built hash is looked up on the ledger first (#249): a
 * transfer that landed is recorded as sent, and one that could still
 * confirm is not cancelled. */
export async function cancelCashOut(
  db: Db,
  walletAddress: string,
  id: string,
  deps: CashOutDeps = {},
): Promise<CashOutView> {
  await requireProvider(db, walletAddress);
  const row = await getCashOutForProvider(db, id, walletAddress);
  if (!row) {
    throw new CashOutNotFoundError();
  }
  if (!isOpenUnsent(row)) {
    throw new CashOutStateError("Only a cash-out that has not been sent can be cancelled.");
  }
  const nowSeconds = resolveCashOutClock(deps).nowSeconds();
  const transfer = await builtTransferState(db, row, nowSeconds, deps);
  if (transfer === "landed") {
    throw new CashOutStateError("This cash-out has already been sent.");
  }
  if (transfer === "in-flight") {
    throw new PaymentConfirmingError("This cash-out transfer could still confirm on the network. Wait a few moments, then try again.");
  }
  auditedTransaction(db, (tx) => {
    const current = getCashOutForProviderSync(tx, id, walletAddress);
    if (!current) throw new CashOutNotFoundError();
    if (
      !isOpenUnsent(current) ||
      current.paymentBuiltHash !== row.paymentBuiltHash ||
      current.paymentSubmittedAt !== row.paymentSubmittedAt
    ) {
      throw new CashOutStateError("Only a cash-out that has not been sent can be cancelled.");
    }
    const cancelled = updateCashOutSync(tx, id, {
      status: "failed",
      reason: "You cancelled this cash-out.",
      reservedAmount: null,
      paymentBuiltXdr: null,
      // A never-relayed envelope that is still inside its time bounds keeps
      // its hash: the provider holds a copy, so the reconciler must still be
      // able to find it, and a new start waits until it has expired.
      ...(transfer === "untouched" ? {} : { paymentBuiltHash: null, paymentBuiltExpiresAt: null, paymentSubmittedAt: null }),
      cancelledAt: nowSeconds,
      updatedAt: nowSeconds,
    });
    if (!cancelled) throw new CashOutStateError("Only a cash-out that has not been sent can be cancelled.");
    appendAuditEntrySync(tx, {
      actorWallet: walletAddress,
      role: "provider",
      action: "cash-out.cancelled",
      target: { type: "cash-out", id },
      detail: { amount: current.amount },
    });
  });
  const fresh = await getCashOutById(db, id);
  return toView(fresh ?? row, { now: nowSeconds });
}

/** Issue #249: release cash-out envelopes whose time bounds have expired,
 * and refuse a new withdrawal while an earlier one could still confirm.
 * Runs before any anchor call so a provider cannot open a second transfer. */
async function releaseStaleCashOutEnvelopes(db: Db, walletAddress: string, nowSeconds: number): Promise<void> {
  const pending = await listUnconfirmedCashOutsForProvider(db, walletAddress);
  if (pending.some((row) => row.paymentBuiltExpiresAt !== null && nowSeconds < row.paymentBuiltExpiresAt)) {
    throw new PaymentConfirmingError(
      "An earlier cash-out transfer could still confirm on the network. Wait a few moments, then try again.",
    );
  }
  for (const row of pending) {
    await releaseCashOutBuiltHashSync(db, row.id, {
      updatedAt: nowSeconds,
      ...(isEnded(row)
        ? {}
        : { status: "failed" as const, reason: "The transfer expired before it was sent." }),
    });
  }
}

/** Steps 5-15 of startCashOut, run once SEP-12 identity is approved.
 * Shared by startCashOut and submitCashOutIdentity so an approved identity
 * immediately resumes the cash-out (automatic resume on approval). */
async function startCashOutAfterIdentity(
  db: Db,
  walletAddress: string,
  amount: string,
  token: string,
  nowSeconds: number,
  deps: CashOutDeps,
): Promise<StartCashOutResult> {
  const clock = resolveCashOutClock(deps);
  const amountUnits = BigInt(amount);
  const quote = await fetchIndicativePrice({ amount }, { fetchImpl: deps.fetchImpl, clock });
  const limits = await fetchSep6WithdrawLimits({ fetchImpl: deps.fetchImpl });
  if (limits.minAmount) {
    const minimumUnits = stellarDecimalToUnits(limits.minAmount);
    if (minimumUnits !== undefined && amountUnits < minimumUnits) {
      throw new AmountOutOfRangeError(limits.minAmount, limits.maxAmount ?? "—", quote.fiat.currency);
    }
  }
  const fiatMinor = fiatToMinor(quote.fiat.amount);
  const minMinor = limits.minAmount ? fiatToMinor(limits.minAmount) : undefined;
  const maxMinor = limits.maxAmount ? fiatToMinor(limits.maxAmount) : undefined;
  if (
    fiatMinor !== undefined &&
    ((minMinor !== undefined && fiatMinor < minMinor) || (maxMinor !== undefined && fiatMinor > maxMinor))
  ) {
    throw new AmountOutOfRangeError(limits.minAmount ?? "0", limits.maxAmount ?? "—", quote.fiat.currency);
  }

  const usdc = await resolveUsdcAsset({ fetchImpl: deps.fetchImpl });
  const readBalance = deps.readBalance ?? defaultReadBalance;
  const wallet = await readBalance(walletAddress, usdc.code, usdc.issuer);
  const reserved = await reservedForProvider(db, walletAddress);
  const walletUnits = BigInt(wallet.balance);
  const availableUnits = walletUnits > reserved ? walletUnits - reserved : 0n;
  if (!wallet.hasTrustline || availableUnits < amountUnits) {
    throw new InsufficientBalanceError();
  }
  const provider = await getProviderProfileByWallet(db, walletAddress);
  if (!provider) {
    const unallocated = await getUnallocatedFunds(db, walletAddress, {
      fetchImpl: deps.fetchImpl,
      readBalance,
      withdrawalMinimum: limits.minAmount,
      now: nowSeconds,
    });
    if (BigInt(unallocated.unallocated) < amountUnits) {
      throw new InsufficientBalanceError("That's more than the USDC available from ended holds.");
    }
  }

  const opened = await openSep6Withdraw(
    {
      token,
      account: walletAddress,
      amount: smallestUnitToStellarAmount(amount),
      type: "bank_account",
    },
    { fetchImpl: deps.fetchImpl },
  );

  let built: Awaited<ReturnType<typeof buildBalancePaymentTransaction>>;
  try {
    built = await buildBalancePaymentTransaction(
    {
      sourceAddress: walletAddress,
      destinationAddress: opened.accountId,
      assetCode: usdc.code,
      assetIssuer: usdc.issuer,
      amount,
      memo: opened.memo ? { type: opened.memoType === "text" ? "text" : "id", value: opened.memo } : undefined,
    },
    deps.buildPayment ?? {},
    );
  } catch (error) {
    recordOrphanAnchorTransaction(db, walletAddress, opened.id, amount, usdc.code);
    throw error;
  }

  const id = crypto.randomUUID();
  // Issue #256: the one-open-cash-out check, the reservation and the insert
  // share one immediate transaction. A start that lost the race records the
  // anchor transaction it opened and returns the winner.
  const concurrent = auditedTransaction(db, (tx) => {
    const existing = getOpenCashOutForProviderSync(tx, walletAddress);
    if (existing) {
      appendOrphanAnchorAudit(tx, walletAddress, opened.id, amount, usdc.code);
      return existing;
    }
    insertCashOutSync(tx, {
      id,
      providerWalletAddress: walletAddress,
      anchorTransactionId: opened.id,
      treasuryAccount: opened.accountId,
      memo: opened.memo,
      memoType: opened.memoType,
      amount,
      fiatAmount: quote.fiat.amount,
      fiatCurrency: quote.fiat.currency,
      anchorStatus: opened.status,
      status: "awaiting_signature",
      moreInfoUrl: opened.moreInfoUrl,
      paymentBuiltHash: built.txHash,
      paymentBuiltXdr: built.unsignedXdr,
      paymentBuiltExpiresAt: nowSeconds + PAYMENT_TIMEOUT_SECONDS,
      reservedAmount: amount,
      createdAt: nowSeconds,
      updatedAt: nowSeconds,
    });
    if (!provider) {
      insertFundLedgerSync(tx, {
        walletAddress,
        kind: "withdrawal-reservation",
        amount,
        bookingId: null,
        withdrawalId: id,
        createdAt: nowSeconds,
      });
    }
    appendAuditEntrySync(tx, {
      actorWallet: walletAddress,
      role: "provider",
      action: "build.cash-out",
      target: { type: "cash-out", id },
      txHash: built.txHash,
      detail: { amount, asset: usdc.code },
    });
    return undefined;
  });
  if (concurrent) {
    return existingOpenStartResult(db, walletAddress, concurrent, deps);
  }

  return { cashOutId: id, unsignedXdr: built.unsignedXdr };
}

export async function startCashOut(
  db: Db,
  walletAddress: string,
  amount: string,
  deps: CashOutDeps = {},
): Promise<StartCashOutResultOrIdentity> {
  await requireProvider(db, walletAddress);
  if (!/^\d+$/.test(amount)) {
    throw new InvalidCashOutAmountError("Enter the amount as a whole number of USDC.");
  }
  const amountUnits = BigInt(amount);
  if (amountUnits <= 0n) {
    throw new InvalidCashOutAmountError("Enter an amount greater than zero.");
  }

  const clock = resolveCashOutClock(deps);
  const nowSeconds = clock.nowSeconds();
  const open = await getOpenCashOutForProvider(db, walletAddress);
  if (open && !awaitsLedgerConfirmation(open)) {
    return existingOpenStartResult(db, walletAddress, open, deps);
  }
  await releaseStaleCashOutEnvelopes(db, walletAddress, nowSeconds);
  const token = await requireFreshAnchorJwt(db, walletAddress, authDeps(deps));

  // Issue #258: only an ACCEPTED customer may start a withdrawal. The anchor
  // client performs the sandbox's minimal registration, but PENDING,
  // PROCESSING, REJECTED and unknown statuses never proceed.
  try {
    await ensureSep12Approved({ token, account: walletAddress }, { fetchImpl: deps.fetchImpl });
  } catch (error) {
    if (error instanceof Sep12NeedsInfoError) {
      return { needsIdentity: true, fields: error.fields, existing: error.existing };
    }
    throw error;
  }

  return startCashOutAfterIdentity(db, walletAddress, amount, token, nowSeconds, deps);
}

/** Issue #258: submits SEP-12 identity field values for a cash-out and,
 * once the anchor approves them, proceeds to start the cash-out
 * (automatic resume on approval). If the anchor still needs information,
 * returns the updated field set so the client can correct and resubmit.
 */
export async function submitCashOutIdentity(
  db: Db,
  walletAddress: string,
  amount: string,
  fields: Record<string, string>,
  deps: CashOutDeps = {},
): Promise<StartCashOutResultOrIdentity> {
  await requireProvider(db, walletAddress);
  if (!/^\d+$/.test(amount)) {
    throw new InvalidCashOutAmountError("Enter the amount as a whole number of USDC.");
  }
  const amountUnits = BigInt(amount);
  if (amountUnits <= 0n) {
    throw new InvalidCashOutAmountError("Enter an amount greater than zero.");
  }

  const clock = resolveCashOutClock(deps);
  const nowSeconds = clock.nowSeconds();
  const open = await getOpenCashOutForProvider(db, walletAddress);
  if (open && !awaitsLedgerConfirmation(open)) {
    return existingOpenStartResult(db, walletAddress, open, deps);
  }
  await releaseStaleCashOutEnvelopes(db, walletAddress, nowSeconds);
  const token = await requireFreshAnchorJwt(db, walletAddress, authDeps(deps));
  await submitCustomerFields({ token, account: walletAddress, fields }, { fetchImpl: deps.fetchImpl });

  // Re-check: only ACCEPTED resumes the cash-out. NEEDS_INFO returns the
  // updated form; PENDING/PROCESSING/REJECTED/unknown never open a withdrawal.
  try {
    await ensureSep12Approved({ token, account: walletAddress }, { fetchImpl: deps.fetchImpl });
  } catch (error) {
    if (error instanceof Sep12NeedsInfoError) {
      return { needsIdentity: true, fields: error.fields, existing: error.existing };
    }
    throw error;
  }

  return startCashOutAfterIdentity(db, walletAddress, amount, token, nowSeconds, deps);
}

/** Records the signed payment as sent only after the network confirms it. */
export async function submitCashOut(
  db: Db,
  walletAddress: string,
  id: string,
  signedXdr: string,
  deps: CashOutDeps = {},
): Promise<CashOutView> {
  await requireProvider(db, walletAddress);
  const row = await getCashOutForProvider(db, id, walletAddress);
  if (!row) {
    throw new CashOutNotFoundError();
  }
  if (isEnded(row)) {
    throw new CashOutStateError("This cash-out has ended. Start a new one.");
  }
  if (!row.paymentBuiltHash) {
    throw new XdrMismatchError();
  }
  let hash: string;
  try {
    const tx = TransactionBuilder.fromXDR(signedXdr, config.stellarNetworkPassphrase);
    hash = Buffer.from(tx.hash()).toString("hex").toLowerCase();
  } catch {
    throw new XdrMismatchError();
  }
  if (hash !== row.paymentBuiltHash.toLowerCase()) {
    throw new XdrMismatchError();
  }

  const clock = resolveCashOutClock(deps);
  const nowSeconds = clock.nowSeconds();
  if (row.paymentSubmittedAt === null && row.paymentBuiltExpiresAt !== null && nowSeconds >= row.paymentBuiltExpiresAt) {
    throw new CashOutExpiredError();
  }
  recordCashOutPaymentSubmittedSync(db, id, nowSeconds);
  let submitted: Awaited<ReturnType<typeof submitBalancePaymentTransaction>>;
  try {
    submitted = await submitBalancePaymentTransaction(signedXdr, deps.submitPayment ?? {});
  } catch (error) {
    if (error instanceof PaymentFailedError) {
      releaseCashOutBuiltHashSync(db, id, {
        updatedAt: nowSeconds,
        status: "failed",
        reason: "The cash-out payment was not accepted.",
      });
    }
    throw error;
  }
  let changed = false;
  auditedTransaction(db, (tx) => {
    changed = markCashOutSentSync(tx, id, submitted.txHash, nowSeconds);
    if (changed) {
      appendAuditEntrySync(tx, {
        actorWallet: walletAddress,
        role: "provider",
        action: "cash-out.sent",
        target: { type: "cash-out", id },
        txHash: submitted.txHash,
        detail: { amount: row.amount },
      });
    }
  });
  const fresh = await getCashOutById(db, id);
  return toView(fresh ?? row, { now: nowSeconds });
}

/** Issue #249: looks one built-but-unconfirmed cash-out transfer up on the
 * ledger, verifies its operations, and marks it sent exactly once. Also
 * handles an anchor transaction that expired before the transfer confirmed:
 * a confirmed on-chain transfer still becomes `"sent"`. */
export async function reconcileCashOutPayment(
  db: Db,
  id: string,
  deps: ReconcilePaymentDeps = {},
): Promise<PaymentReconcileOutcome> {
  const now = deps.now ?? (deps.clock ?? systemClock).nowSeconds();
  const log = deps.log ?? ((message: string) => console.error(message));
  const row = await getCashOutById(db, id);
  if (!row || !row.paymentBuiltHash || row.paymentTxHash || row.status === "paid_out") return "none";
  const builtHash = row.paymentBuiltHash;

  let response;
  try {
    response = await lookupPaymentTransaction(builtHash, { ...(deps.getTransaction ? { getTransaction: deps.getTransaction } : {}) });
  } catch (error) {
    log(
      `[cash-out] lookup for ${id} (tx ${builtHash}) failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "unavailable";
  }

  if (response.status === rpc.Api.GetTransactionStatus.FAILED) {
    auditedTransaction(db, (tx) => {
      releaseCashOutBuiltHashSync(tx, id, {
        updatedAt: now,
        status: "failed",
        reason: "The transfer failed on the Stellar network.",
      });
    });
    return "failed";
  }
  if (response.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
    if (row.paymentBuiltExpiresAt === null || now >= row.paymentBuiltExpiresAt) {
      auditedTransaction(db, (tx) => {
        // Issue #256: an envelope that was never relayed leaves its row
        // open, so the provider can resume it for the same anchor
        // transaction; a relayed one that never landed fails as before.
        releaseCashOutBuiltHashSync(tx, id, {
          updatedAt: now,
          ...(isEnded(row) || row.paymentSubmittedAt === null
            ? {}
            : { status: "failed" as const, reason: "The transfer wasn't found on the network before it expired." }),
        });
      });
      return "released";
    }
    return "pending";
  }

  let usdc: UsdcAsset;
  try {
    usdc = await (deps.resolveUsdcAsset ?? ((options) => resolveUsdcAsset({ fetchImpl: options?.fetchImpl ?? deps.fetchImpl })))();
  } catch (error) {
    log(
      `[cash-out] could not resolve USDC to verify ${id} (tx ${builtHash}): ` +
        `${error instanceof Error ? error.message : String(error)}`,
    );
    return "unavailable";
  }
  const matches = verifyPaymentTransactionOperations(response, {
    sourceAddress: row.providerWalletAddress,
    destinationAddress: row.treasuryAccount,
    assetCode: usdc.code,
    assetIssuer: usdc.issuer,
    amount: row.amount,
  });
  if (!matches) {
    log(
      `[cash-out] ${id} tx ${builtHash} confirmed with operations that do not match the built transfer; not marking sent`,
    );
    return "mismatch";
  }

  let changed = false;
  auditedTransaction(db, (tx) => {
    changed = markCashOutSentSync(tx, id, builtHash, now);
    if (changed) {
      appendAuditEntrySync(tx, {
        actorWallet: null,
        role: "system",
        action: "cash-out.sent",
        target: { type: "cash-out", id },
        txHash: builtHash,
        detail: { amount: row.amount, asset: usdc.code },
      });
    }
  });
  return changed ? "confirmed" : "already_settled";
}

/** Polls the anchor; an unreachable anchor leaves the last known status and
 * marks the view stale rather than losing the row's state. */
export async function pollCashOut(
  db: Db,
  walletAddress: string,
  id: string,
  deps: CashOutDeps = {},
): Promise<CashOutView> {
  await requireProvider(db, walletAddress);
  const row = await getCashOutForProvider(db, id, walletAddress);
  if (!row) {
    throw new CashOutNotFoundError();
  }
  const clock = resolveCashOutClock(deps);
  if (row.status === "paid_out" || row.status === "awaiting_signature") {
    return toView(row, { now: clock.nowSeconds() });
  }

  const token = await requireFreshAnchorJwt(db, walletAddress, authDeps(deps));
  try {
    const tx = await fetchSep6Transaction(row.anchorTransactionId, token, { fetchImpl: deps.fetchImpl });
    const status = mapAnchorStatus(row, tx.status);
    const nowSeconds = clock.nowSeconds();
    auditedTransaction(db, (dbTx) => {
      const written = updateCashOutSync(dbTx, id, {
        anchorStatus: tx.status,
        status,
        reason:
          status === "failed"
            ? (tx.message ?? "The payout did not go through.")
            : status === "expired"
              ? (tx.message ?? "The bank transfer expired.")
              : null,
        moreInfoUrl: tx.moreInfoUrl ?? row.moreInfoUrl,
        updatedAt: nowSeconds,
      });
      // Issue #328: a refused move changed nothing, so nothing is audited.
      if (!written) return;
      if (status !== row.status && (status === "paid_out" || status === "failed" || status === "expired")) {
        appendAuditEntrySync(dbTx, {
          actorWallet: null,
          role: "system",
          action: `cash-out.${status}`,
          target: { type: "cash-out", id },
          txHash: row.paymentTxHash ?? undefined,
          detail: { amount: row.amount },
        });
      }
    });
    const fresh = await getCashOutById(db, id);
    return toView(fresh ?? row, { now: nowSeconds });
  } catch (error) {
    if (error instanceof AnchorAuthRequiredError) {
      throw error;
    }
    return toView(row, { stale: true, now: clock.nowSeconds() });
  }
}

export async function getCashOut(
  db: Db,
  walletAddress: string,
  id: string,
  deps: CashOutDeps = {},
): Promise<CashOutView> {
  await requireProvider(db, walletAddress);
  const row = await getCashOutForProvider(db, id, walletAddress);
  if (!row) {
    throw new CashOutNotFoundError();
  }
  return toView(row, { now: resolveCashOutClock(deps).nowSeconds() });
}

export async function listCashOuts(db: Db, walletAddress: string, clock: Clock = systemClock): Promise<CashOutView[]> {
  await requireProvider(db, walletAddress);
  const rows = await listCashOutsForProvider(db, walletAddress);
  const now = clock.nowSeconds();
  return rows.map((row) => toView(row, { now }));
}

