/**
 * Issue #328: full pair-matrix & source-level enforcement suite for the three
 * booking/cash-out lifecycle state machines (`escrowState`, `balanceState`,
 * and cash-out `status`).
 */
import "./testConfigEnv.js";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BALANCE_TRANSITIONS,
  CASH_OUT_TRANSITIONS,
  ESCROW_TRANSITIONS,
  MACHINE_STATES,
  TRANSITION_SOURCES,
  applyLifecycleTransitionSync,
  evaluateTransition,
  getRefusedTransitionCounts,
  resetRefusedTransitionCounts,
  type TransitionSource,
} from "../src/db/bookingTransitions.js";
import { sql } from "drizzle-orm";

import { processEvent } from "../src/chain/event-worker.js";
import {
  getBookingById,
  markBalancePaidCashIfUnpaidSync,
  markBalancePaidPlatformSync,
  setBookingNote,
  updateBalanceState,
  updateEscrowState,
  updateEscrowStateIfNotTerminalSync,
  updateEscrowStateSync,
} from "../src/db/bookings.js";
import {
  getCashOutById,
  insertCashOutSync,
  markCashOutSentSync,
  releaseCashOutBuiltHashSync,
  updateCashOutSync,
} from "../src/db/cashOuts.js";
import { BALANCE_STATES, CASH_OUT_STATES, ESCROW_STATES, streamEvents } from "../src/db/schema.js";
import { closeDatabase, fakeChainEvent, openTestDatabase, randomBookingId, seedBooking } from "./helpers.js";

function seedTestCashOut(db: ReturnType<typeof openTestDatabase>["db"], id: string, providerWallet: string): void {
  insertCashOutSync(db, {
    id,
    providerWalletAddress: providerWallet,
    anchorTransactionId: `anchor-${id}`,
    treasuryAccount: providerWallet,
    memo: "1234",
    memoType: "id",
    amount: "10000000",
    fiatAmount: "100.00",
    fiatCurrency: "TRY",
    anchorStatus: "incomplete",
    status: "awaiting_signature",
    createdAt: 1000,
    updatedAt: 1000,
  });
}

function setEscrow(db: ReturnType<typeof openTestDatabase>["db"], id: string, state: (typeof ESCROW_STATES)[number] | null): void {
  db.run(sql`UPDATE bookings SET escrow_state = ${state} WHERE id = ${id}`);
}
function setCashOutStatus(db: ReturnType<typeof openTestDatabase>["db"], id: string, status: string): void {
  db.run(sql`UPDATE cash_outs SET status = ${status} WHERE id = ${id}`);
}

test("enumerates every (from, to, source) triple across escrow, balance, and cash-out tables", async () => {
  assert.deepEqual(MACHINE_STATES.escrow, [null, ...ESCROW_STATES]);
  assert.deepEqual(MACHINE_STATES.balance, BALANCE_STATES);
  assert.deepEqual(MACHINE_STATES.cash_out, CASH_OUT_STATES);

  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    for (const from of MACHINE_STATES.escrow) {
      for (const to of ESCROW_STATES) {
        const rule = ESCROW_TRANSITIONS.find((r) => r.from === from && r.to === to);
        for (const source of TRANSITION_SOURCES) {
          setEscrow(result.db, bookingId, from);
          const logs: string[] = [];
          const out = applyLifecycleTransitionSync(result.db, {
            machine: "escrow",
            id: bookingId,
            to,
            source,
            log: (m) => logs.push(m),
          });
          if (from === to) {
            assert.equal(out.status, "noop");
          } else if (rule && rule.sources.includes(source)) {
            assert.equal(out.status, "applied");
            assert.equal((await getBookingById(result.db, bookingId))?.escrowState, to);
          } else {
            assert.equal(out.status, "refused", `${String(from)} -> ${to} by ${source}`);
            assert.equal((await getBookingById(result.db, bookingId))?.escrowState, from);
            assert.equal(logs.length, 1);
            assert.match(logs[0]!, new RegExp(`bookingId=${bookingId}`));
          }
        }
      }
    }
  } finally {
    closeDatabase(result);
  }
});

test("enumerates every pair of balanceState and cashOut status transitions against the tables", async () => {
  const result = openTestDatabase();
  try {
    const bookingId = await seedBooking(result);
    for (const from of BALANCE_STATES) {
      for (const to of BALANCE_STATES) {
        const rule = BALANCE_TRANSITIONS.find((r) => r.from === from && r.to === to);
        for (const source of TRANSITION_SOURCES) {
          result.db.run(sql`UPDATE bookings SET balance_state = ${from} WHERE id = ${bookingId}`);
          const out = applyLifecycleTransitionSync(result.db, { machine: "balance", id: bookingId, to, source, log: () => {} });
          if (from === to) {
            assert.equal(out.status, "noop");
          } else if (rule && rule.sources.includes(source)) {
            assert.equal(out.status, "applied");
            assert.equal((await getBookingById(result.db, bookingId))?.balanceState, to);
          } else {
            assert.equal(out.status, "refused", `${from} -> ${to} by ${source}`);
            assert.equal((await getBookingById(result.db, bookingId))?.balanceState, from);
          }
        }
      }
    }

    const cashId = "co-matrix";
    seedTestCashOut(result.db, cashId, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF");
    for (const from of CASH_OUT_STATES) {
      for (const to of CASH_OUT_STATES) {
        const rule = CASH_OUT_TRANSITIONS.find((r) => r.from === from && r.to === to);
        for (const source of TRANSITION_SOURCES) {
          setCashOutStatus(result.db, cashId, from);
          const out = applyLifecycleTransitionSync(result.db, { machine: "cash_out", id: cashId, to, source, log: () => {} });
          if (from === to) {
            assert.equal(out.status, "noop");
          } else if (rule && rule.sources.includes(source)) {
            assert.equal(out.status, "applied");
            assert.equal((await getCashOutById(result.db, cashId))?.status, to);
          } else {
            assert.equal(out.status, "refused", `${from} -> ${to} by ${source}`);
            assert.equal((await getCashOutById(result.db, cashId))?.status, from);
          }
        }
      }
    }
    // What the tables say, in words: paid_out is final, `confirming` is never
    // stored, and only a chain mirror may move a terminal escrow state.
    assert.equal(CASH_OUT_TRANSITIONS.some((r) => r.from === "paid_out" || r.from === "confirming" || r.to === "confirming"), false);
    assert.equal(
      ESCROW_TRANSITIONS.some(
        (r) => (r.from === "released" || r.from === "refunded") && r.sources.some((s) => s === "reconciler" || s === "user_action"),
      ),
      false,
    );
  } finally {
    closeDatabase(result);
  }
});

test("the flows the writers perform today pass the guard unrefused and keep their side effects", async () => {
  const result = openTestDatabase();
  try {
    resetRefusedTransitionCounts();
    const db = result.db;
    const escrowOf = async (id: string) => (await getBookingById(db, id))?.escrowState;

    // Event worker: mirrors the chain in whatever order events arrive.
    const viaWorker = await seedBooking(result);
    for (const [eventType, expected] of [
      ["locked", "locked"],
      ["dispute_opened", "locked"],
      ["released", "released"],
      ["dispute_withdrawn", "locked"], // an out-of-order event is written as before
      ["forfeited", "released"],
      ["refunded", "refunded"],
    ] as const) {
      assert.equal(await processEvent(db, fakeChainEvent({ bookingId: viaWorker, eventType })), "applied");
      assert.equal(await escrowOf(viaWorker), expected);
    }
    assert.notEqual((await getBookingById(db, viaWorker))?.finalStateAt ?? null, null, "finalStateAt is stamped");

    // Reconciler writer: any move while not terminal, then nothing.
    const viaReconciler = await seedBooking(result);
    for (const to of ["locked", "disputed", "locked", "disputed", "refunded"] as const) {
      assert.equal(updateEscrowStateIfNotTerminalSync(db, viaReconciler, to, 1_800_000_000), true);
      assert.equal(await escrowOf(viaReconciler), to);
    }
    assert.equal((await getBookingById(db, viaReconciler))?.finalStateAt, 1_800_000_000);
    const direct = await seedBooking(result);
    assert.equal(updateEscrowStateIfNotTerminalSync(db, direct, "released"), true, "null -> released");
    // releaseDeposit's own call, and a same-state write on a live booking.
    const viaUser = await seedBooking(result);
    updateEscrowStateSync(db, viaUser, "locked");
    assert.equal(updateEscrowStateIfNotTerminalSync(db, viaUser, "locked"), true);
    assert.equal(updateEscrowStateIfNotTerminalSync(db, viaUser, "released", undefined, "user_action"), true);
    // Admin reindex may rewrite a terminal state.
    updateEscrowStateSync(db, viaUser, "refunded", undefined, "admin");
    assert.equal(await escrowOf(viaUser), "refunded");

    // Balance: both paid marks, with the columns they clear and the event they publish.
    const platform = await seedBooking(result);
    db.run(sql`UPDATE bookings SET swap_built_hash = 'swap', balance_payment_built_hash = 'built' WHERE id = ${platform}`);
    assert.equal(db.transaction((tx) => markBalancePaidPlatformSync(tx, platform, "tx-hash")), true);
    const paid = await getBookingById(db, platform);
    assert.deepEqual(
      [paid?.balanceState, paid?.balancePaymentTxHash, paid?.swapBuiltHash, paid?.balancePaymentBuiltHash],
      ["paid_platform", "tx-hash", null, null],
    );
    const cash = await seedBooking(result);
    assert.equal(db.transaction((tx) => markBalancePaidCashIfUnpaidSync(tx, cash)), true);
    const balanceEvents = db
      .select()
      .from(streamEvents)
      .all()
      .filter((event) => event.eventType === "balance_state" && (event.bookingId === platform || event.bookingId === cash));
    assert.equal(balanceEvents.length, 2);
    await updateBalanceState(db, cash, "unpaid");
    assert.equal((await getBookingById(db, cash))?.balanceState, "unpaid");

    // Cash-outs: the anchor's answers, a resume, a cancel, and a transfer
    // that confirms late on a failed and on an expired row.
    const wallet = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
    const statusOf = async (id: string) => (await getCashOutById(db, id))?.status;
    const walk = async (id: string, steps: ReadonlyArray<readonly [string, () => boolean]>) => {
      seedTestCashOut(db, id, wallet);
      for (const [expected, step] of steps) {
        assert.equal(db.transaction(() => step()), true, `${id}: -> ${expected}`);
        assert.equal(await statusOf(id), expected);
      }
    };
    const move = (id: string, status: "awaiting_signature" | "waiting" | "paid_out" | "failed" | "expired") => () =>
      updateCashOutSync(db, id, { status, updatedAt: 2000 });
    await walk("co-happy", [
      ["awaiting_signature", move("co-happy", "awaiting_signature")],
      ["waiting", move("co-happy", "waiting")],
      ["awaiting_signature", move("co-happy", "awaiting_signature")], // resume (#256)
      ["sent", () => markCashOutSentSync(db, "co-happy", "pay-1", 2001)],
      ["paid_out", move("co-happy", "paid_out")],
    ]);
    await walk("co-late-failed", [
      ["failed", () => releaseCashOutBuiltHashSync(db, "co-late-failed", { updatedAt: 2000, status: "failed", reason: "x" })],
      ["sent", () => markCashOutSentSync(db, "co-late-failed", "pay-2", 2001)], // late confirmation (#249)
      ["failed", move("co-late-failed", "failed")],
    ]);
    await walk("co-late-expired", [
      ["expired", move("co-late-expired", "expired")],
      ["sent", () => markCashOutSentSync(db, "co-late-expired", "pay-3", 2001)],
    ]);
    await walk("co-anchor", [
      ["waiting", move("co-anchor", "waiting")],
      ["expired", move("co-anchor", "expired")],
      ["waiting", move("co-anchor", "waiting")],
      ["failed", move("co-anchor", "failed")],
      ["paid_out", move("co-anchor", "paid_out")],
    ]);
    await walk("co-direct", [["paid_out", move("co-direct", "paid_out")]]);

    assert.deepEqual(getRefusedTransitionCounts().total, 0, "none of today's flows is refused");

    // What is refused: a write that would leave paid_out. Nothing is written,
    // so the caller has nothing to audit.
    assert.equal(updateCashOutSync(db, "co-happy", { status: "failed", anchorStatus: "error", updatedAt: 3000 }), false);
    assert.equal(releaseCashOutBuiltHashSync(db, "co-happy", { updatedAt: 3000, status: "failed" }), false);
    assert.equal(markCashOutSentSync(db, "co-direct", "pay-9", 3000), false);
    const untouched = await getCashOutById(db, "co-happy");
    assert.deepEqual([untouched?.status, untouched?.anchorStatus, untouched?.updatedAt], ["paid_out", "incomplete", 2000]);
    assert.equal(getRefusedTransitionCounts().byMachine.cash_out, 3);
  } finally {
    closeDatabase(result);
  }
});

test("edge cases: null initial state, duplicate write, sequential batch, outer tx preservation, and operations counters", async () => {
  const result = openTestDatabase();
  try {
    resetRefusedTransitionCounts();
    const bookingId = await seedBooking(result);
    assert.equal((await getBookingById(result.db, bookingId))?.escrowState, null);

    // 1. First event from null, 2. a duplicate is not an error.
    await updateEscrowState(result.db, bookingId, "locked");
    await updateEscrowState(result.db, bookingId, "locked");
    assert.equal((await getBookingById(result.db, bookingId))?.escrowState, "locked");
    assert.equal(getRefusedTransitionCounts().total, 0);

    // 3. Sequential reconciler batch: released then stale locked -> refused
    assert.equal(updateEscrowStateIfNotTerminalSync(result.db, bookingId, "released"), true);
    assert.equal(updateEscrowStateIfNotTerminalSync(result.db, bookingId, "locked"), false);
    assert.equal(updateEscrowStateIfNotTerminalSync(result.db, bookingId, "released"), false);
    assert.equal((await getBookingById(result.db, bookingId))?.escrowState, "released");

    // 4. Refused transition inside an outer transaction preserves caller's other writes
    const otherId = await seedBooking(result);
    await updateEscrowState(result.db, otherId, "locked");
    await setBookingNote(result.db, otherId, "before-outer");
    const logs: string[] = [];
    result.db.transaction((tx) => {
      assert.equal(updateCashOutSync(tx, "missing-cashout", { status: "sent", updatedAt: 2000 }, "user_action"), false);
      const refused = applyLifecycleTransitionSync(tx, {
        machine: "balance",
        id: bookingId,
        to: "paid_cash",
        source: "event_worker" as TransitionSource,
        log: (m) => logs.push(m),
      });
      assert.equal(refused.status, "refused");
      assert.equal(markBalancePaidCashIfUnpaidSync(tx, otherId), true);
    });

    assert.equal((await getBookingById(result.db, otherId))?.balanceState, "paid_cash");
    assert.equal((await getBookingById(result.db, bookingId))?.balanceState, "unpaid");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /from=unpaid to=paid_cash source=event_worker reason=disallowed_source/);

    const counts = getRefusedTransitionCounts();
    assert.ok(counts.total >= 3);
    assert.ok(counts.byMachine.escrow >= 1);
    assert.ok(counts.byMachine.balance >= 1);
    assert.ok(counts.byMachine.cash_out >= 1);

    // A paid balance is not paid a second time by a user action.
    assert.equal(result.db.transaction((tx) => markBalancePaidPlatformSync(tx, otherId, "late-hash")), false);
    assert.equal((await getBookingById(result.db, otherId))?.balanceState, "paid_cash");
    assert.deepEqual(evaluateTransition("balance", "paid_platform", "paid_cash", "user_action"), {
      allowed: false,
      reason: "disallowed_source",
    });
    assert.equal(updateEscrowStateIfNotTerminalSync(result.db, randomBookingId(), "locked"), false);
    assert.throws(() => updateEscrowStateSync(result.db, randomBookingId(), "locked"), TypeError);
  } finally {
    closeDatabase(result);
  }
});

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

test("source-level guard: no direct escrowState, balanceState, or cashOuts status writes exist outside the guarded db writers", () => {
  const srcRoot = fileURLToPath(new URL("../src", import.meta.url));
  const files = collectTsFiles(srcRoot);
  const violations: string[] = [];

  for (const file of files) {
    const rel = relative(srcRoot, file).replace(/\\/g, "/");
    // The tables, and the two db modules whose status writers each call the
    // guard before their own statement. No other module may write a status.
    if (rel === "db/bookingTransitions.ts" || rel === "db/bookings.ts" || rel === "db/cashOuts.ts") continue;
    const raw = readFileSync(file, "utf8");
    const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

    if (/\.set\s*\(\s*\{[^}]*\b(escrowState|balanceState)\b/.test(stripped)) {
      violations.push(`${rel}: direct .set({ escrowState/balanceState }) write`);
    }
    if (/update\s*\(\s*cashOuts\s*\)[\s\S]{0,120}?\.set\s*\(\s*\{[^}]*\bstatus\b/.test(stripped)) {
      violations.push(`${rel}: direct update(cashOuts).set({ status }) write`);
    }
    if (/UPDATE\s+bookings\s+SET[\s\S]{0,160}?\b(escrow_state|balance_state)\s*=/i.test(stripped)) {
      violations.push(`${rel}: raw SQL UPDATE bookings SET escrow_state/balance_state`);
    }
    if (/UPDATE\s+cash_outs\s+SET[\s\S]{0,160}?\bstatus\s*=/i.test(stripped)) {
      violations.push(`${rel}: raw SQL UPDATE cash_outs SET status`);
    }
  }

  assert.deepEqual(violations, []);
});
