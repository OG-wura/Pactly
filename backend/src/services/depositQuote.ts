/**
 * Issue #253: what a booking's reserved SEP-38 quote allows. Read from the
 * stored row only, so the routes and the runner's anchor poll agree without
 * calling the anchor.
 */
import { USDC_AMOUNT_DECIMALS, validatedDecimalAmount } from "../anchor/sep6-deposit.js";
import type { BookingRow } from "../db/bookings.js";

/** A hold that ends with its quote asks for the new figure this long before,
 * so the client can still answer while the slot is theirs. */
export const QUOTE_RENEWAL_LEAD_SECONDS = 120;

/** Expiry (epoch seconds) of the firm quote behind the current transfer.
 * `undefined` when the deposit runs on an indicative price or has none. */
export function firmQuoteExpiresAt(booking: BookingRow): number | undefined {
  if (booking.anchorQuoteIndicative === 1) return undefined;
  return booking.anchorQuoteExpiresAt ?? undefined;
}

/** Caps a hold extension at the firm quote's expiry. */
export function capHoldToQuote(booking: BookingRow, holdExpiresAt: number): number {
  const quoteExpiresAt = firmQuoteExpiresAt(booking);
  return quoteExpiresAt === undefined ? holdExpiresAt : Math.min(holdExpiresAt, quoteExpiresAt);
}

/** True when the client has to accept a new figure to keep a live hold. Only
 * while the anchor is still waiting for the bank transfer: once the money is
 * on its way, a second transfer must never be suggested. */
export function needsNewQuote(booking: BookingRow, nowSeconds: number): boolean {
  const quoteExpiresAt = firmQuoteExpiresAt(booking);
  if (quoteExpiresAt === undefined || booking.anchorDepositStatus !== "pending_user_transfer_start") return false;
  if (booking.holdExpiresAt === null || booking.holdExpiresAt < nowSeconds) return false;
  const holdEndsWithQuote = booking.holdExpiresAt <= quoteExpiresAt;
  return nowSeconds >= quoteExpiresAt - (holdEndsWithQuote ? QUOTE_RENEWAL_LEAD_SECONDS : 0);
}

/** True when a transfer completed after its firm quote expired and credited
 * less USDC than the deposit. An anchor that does not report the credited
 * amount leaves the answer to the wallet balance check at lock time. */
export function isQuoteShortfall(booking: BookingRow): boolean {
  const quoteExpiresAt = firmQuoteExpiresAt(booking);
  if (quoteExpiresAt === undefined || booking.anchorDepositStatus !== "completed") return false;
  if (booking.anchorDepositUpdatedAt === null || booking.anchorDepositUpdatedAt < quoteExpiresAt) return false;
  const credited = validatedDecimalAmount(booking.anchorDepositAmountOut, USDC_AMOUNT_DECIMALS);
  if (credited === undefined) return false;
  const [whole = "0", fraction = ""] = credited.split(".");
  return BigInt(whole + fraction.padEnd(USDC_AMOUNT_DECIMALS, "0")) < BigInt(booking.depositAmount);
}
