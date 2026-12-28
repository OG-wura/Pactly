/**
 * Issue #328: single declarative transition tables and guarded atomic writer
 * for all three lifecycle state machines (`escrowState`, `balanceState`, and
 * cash-out `status`). Every status write is checked against these tables:
 * the writers in `db/bookings.ts` and `db/cashOuts.ts` call
 * {@link guardLifecycleTransitionSync} before their own statement, and no
 * other module may write a status column.
 */
import { and, eq, isNull } from "drizzle-orm";

import type { Db, DbOrTx } from "./client.js";
import {
  BALANCE_STATES,
  CASH_OUT_STATES,
  ESCROW_STATES,
  bookings,
  cashOuts,
  type BalanceState,
  type CashOutState,
  type EscrowState,
} from "./schema.js";

export const TRANSITION_SOURCES = ["event_worker", "reconciler", "user_action", "admin"] as const;
export type TransitionSource = (typeof TRANSITION_SOURCES)[number];

export type LifecycleMachine = "escrow" | "balance" | "cash_out";

export interface StateMap {
  escrow: EscrowState | null;
  balance: BalanceState;
  cash_out: CashOutState;
}

export interface TransitionRule<S> {
  readonly from: S;
  readonly to: Exclude<S, null>;
  readonly sources: readonly TransitionSource[];
}

function pairs<S>(
  froms: readonly S[],
  tos: readonly Exclude<S, null>[],
  sources: readonly TransitionSource[],
): TransitionRule<S>[] {
  const rules: TransitionRule<S>[] = [];
  for (const from of froms) {
    for (const to of tos) {
      if (from !== to) rules.push({ from, to, sources });
    }
  }
  return rules;
}

/**
 * The escrow machine as the writers perform it today:
 * - the event worker and the admin reindex mirror the chain and write
 *   whatever state the chain reports, from any state;
 * - the reconciler moves a booking only while it is not terminal;
 * - a user action releases a non-terminal booking (`releaseDeposit`, which
 *   mirrors evidence the reconciler already recorded) or withdraws a dispute
 *   (`disputed -> locked`).
 */
export const ESCROW_TRANSITIONS: readonly TransitionRule<EscrowState | null>[] = pairs<EscrowState | null>(
  [null, ...ESCROW_STATES],
  ESCROW_STATES,
  [],
).map(({ from, to }) => {
  const sources: TransitionSource[] = ["event_worker", "admin"];
  const terminal = from === "released" || from === "refunded";
  if (!terminal) {
    sources.push("reconciler");
    if (to === "released" || (from === "disputed" && to === "locked")) sources.push("user_action");
  }
  return { from, to, sources };
});

/**
 * The balance machine: a payment (confirmed by the payer's submit or found
 * later by the payment reconciler) or the provider's cash mark moves
 * `unpaid` to a paid state, once. `updateBalanceState` is the unconditional
 * maintenance writer and is the only `admin` source.
 */
export const BALANCE_TRANSITIONS: readonly TransitionRule<BalanceState>[] = [
  { from: "unpaid", to: "paid_platform", sources: ["user_action", "reconciler", "admin"] },
  { from: "unpaid", to: "paid_cash", sources: ["user_action", "reconciler", "admin"] },
  ...pairs<BalanceState>(BALANCE_STATES, BALANCE_STATES, ["admin"]).filter(
    (rule) => !(rule.from === "unpaid" && (rule.to === "paid_platform" || rule.to === "paid_cash")),
  ),
];

/**
 * The cash-out machine. `paid_out` is final. Every other stored state can
 * move to any other one: the anchor's answer decides `waiting`, `paid_out`,
 * `failed` and `expired`; a resume moves `waiting` back to
 * `awaiting_signature`; and a transfer that confirms late on the ledger
 * moves a `failed` or `expired` row to `sent`. `confirming` is only ever
 * shown, never stored, so nothing moves to or from it.
 */
const STORED_CASH_OUT_STATES = CASH_OUT_STATES.filter((state) => state !== "confirming");
export const CASH_OUT_TRANSITIONS: readonly TransitionRule<CashOutState>[] = pairs<CashOutState>(
  STORED_CASH_OUT_STATES.filter((state) => state !== "paid_out"),
  STORED_CASH_OUT_STATES,
  ["reconciler", "user_action", "admin"],
);

export const TRANSITION_TABLES: {
  readonly [M in LifecycleMachine]: readonly TransitionRule<StateMap[M]>[];
} = {
  escrow: ESCROW_TRANSITIONS,
  balance: BALANCE_TRANSITIONS,
  cash_out: CASH_OUT_TRANSITIONS,
};

export const MACHINE_STATES = {
  escrow: [null, ...ESCROW_STATES] as const,
  balance: BALANCE_STATES,
  cash_out: CASH_OUT_STATES,
} as const;

export type RefusalReason =
  | "not_found"
  | "illegal_transition"
  | "disallowed_source"
  | "concurrent_state_change";

export type TransitionResult<S> =
  | { readonly status: "applied"; readonly from: S; readonly to: Exclude<S, null> }
  | { readonly status: "noop"; readonly state: Exclude<S, null> }
  | {
      readonly status: "refused";
      readonly reason: RefusalReason;
      readonly from: S | undefined;
      readonly to: Exclude<S, null>;
    };

export interface RefusedTransitionCounts {
  total: number;
  byMachine: Record<LifecycleMachine, number>;
  bySource: Record<TransitionSource, number>;
}

const refusedCounts: RefusedTransitionCounts = {
  total: 0,
  byMachine: { escrow: 0, balance: 0, cash_out: 0 },
  bySource: { event_worker: 0, reconciler: 0, user_action: 0, admin: 0 },
};

export function getRefusedTransitionCounts(): RefusedTransitionCounts {
  return {
    total: refusedCounts.total,
    byMachine: { ...refusedCounts.byMachine },
    bySource: { ...refusedCounts.bySource },
  };
}

export function resetRefusedTransitionCounts(): void {
  refusedCounts.total = 0;
  refusedCounts.byMachine = { escrow: 0, balance: 0, cash_out: 0 };
  refusedCounts.bySource = { event_worker: 0, reconciler: 0, user_action: 0, admin: 0 };
}

export function evaluateTransition<M extends LifecycleMachine>(
  machine: M,
  from: StateMap[M],
  to: Exclude<StateMap[M], null>,
  source: TransitionSource,
): { allowed: true; noop: boolean } | { allowed: false; reason: "illegal_transition" | "disallowed_source" } {
  if (from === to) {
    return { allowed: true, noop: true };
  }
  const rules = TRANSITION_TABLES[machine] as readonly TransitionRule<StateMap[M]>[];
  const matchingPair = rules.find((rule) => rule.from === from && rule.to === to);
  if (!matchingPair) {
    return { allowed: false, reason: "illegal_transition" };
  }
  if (!matchingPair.sources.includes(source)) {
    return { allowed: false, reason: "disallowed_source" };
  }
  return { allowed: true, noop: false };
}

export type TransitionLogger = (message: string) => void;

function defaultTransitionLog(message: string): void {
  console.warn(message);
}

function recordRefusal<M extends LifecycleMachine>(
  machine: M,
  entityId: string,
  from: StateMap[M] | undefined,
  to: Exclude<StateMap[M], null>,
  source: TransitionSource,
  reason: RefusalReason,
  log: TransitionLogger,
): TransitionResult<StateMap[M]> {
  refusedCounts.total += 1;
  refusedCounts.byMachine[machine] += 1;
  refusedCounts.bySource[source] += 1;
  const label = machine === "cash_out" ? "cashOutId" : "bookingId";
  log(
    `[booking-transitions] refused ${machine} transition: ${label}=${entityId} ` +
      `from=${String(from)} to=${String(to)} source=${source} reason=${reason}`,
  );
  return { status: "refused", reason, from, to };
}

export type GuardResult<S> =
  | { readonly status: "allowed"; readonly from: S; readonly noop: boolean }
  | Extract<TransitionResult<S>, { status: "refused" }>;

function currentState<M extends LifecycleMachine>(db: DbOrTx, machine: M, id: string): { state: StateMap[M] } | undefined {
  if (machine === "cash_out") {
    const row = db.select({ status: cashOuts.status }).from(cashOuts).where(eq(cashOuts.id, id)).get();
    return row ? { state: row.status as StateMap[M] } : undefined;
  }
  const row = db
    .select({ escrowState: bookings.escrowState, balanceState: bookings.balanceState })
    .from(bookings)
    .where(eq(bookings.id, id))
    .get();
  if (!row) return undefined;
  return { state: (machine === "escrow" ? row.escrowState : row.balanceState) as StateMap[M] };
}

/**
 * The check every status writer in `db/bookings.ts` and `db/cashOuts.ts`
 * runs before its own write: reads the current state and looks the move up
 * in the tables. A refusal is counted and logged here and the writer then
 * writes nothing; an allowed move (or a same-state write) is left to the
 * writer's own statement, which keeps the columns, conditions and stream
 * events that belong to it. Runs inside the caller's transaction when there
 * is one.
 */
export function guardLifecycleTransitionSync<M extends LifecycleMachine>(
  db: DbOrTx,
  input: { machine: M; id: string; to: Exclude<StateMap[M], null>; source: TransitionSource; log?: TransitionLogger },
): GuardResult<StateMap[M]> {
  const log = input.log ?? defaultTransitionLog;
  const row = currentState(db, input.machine, input.id);
  if (!row) {
    return recordRefusal(input.machine, input.id, undefined, input.to, input.source, "not_found", log) as GuardResult<StateMap[M]>;
  }
  const evaluated = evaluateTransition(input.machine, row.state, input.to, input.source);
  if (!evaluated.allowed) {
    return recordRefusal(input.machine, input.id, row.state, input.to, input.source, evaluated.reason, log) as GuardResult<StateMap[M]>;
  }
  return { status: "allowed", from: row.state, noop: evaluated.noop };
}

export interface ApplyTransitionInput<M extends LifecycleMachine> {
  machine: M;
  id: string;
  to: Exclude<StateMap[M], null>;
  source: TransitionSource;
  /** Optional extra column updates committed atomically ONLY when status === "applied" or "noop" (for cash-out metadata). */
  extraBookingSet?: Partial<Omit<typeof bookings.$inferInsert, "id" | "escrowState" | "balanceState">>;
  extraCashOutSet?: Partial<Omit<typeof cashOuts.$inferInsert, "id" | "status">>;
  applyExtraOnNoop?: boolean;
  log?: TransitionLogger;
}

function runInsideTx<T>(db: DbOrTx, fn: (tx: DbOrTx) => T): T {
  // Drizzle's root SQLite database and nested transaction both expose `.transaction(...)`
  // (using SAVEPOINT inside an active transaction). Running without throwing on refusal
  // ensures an outer caller's transaction and writes are never aborted!
  return (db as Db).transaction((tx) => fn(tx));
}

/** A state-only writer over the same tables. The application's own writers
 * (`db/bookings.ts`, `db/cashOuts.ts`) do not use it: they call
 * {@link guardLifecycleTransitionSync} and then run their own statement,
 * because a real state change also stamps `finalStateAt`, clears payment and
 * swap columns and publishes stream events. */
export function applyLifecycleTransitionSync<M extends LifecycleMachine>(
  db: DbOrTx,
  input: ApplyTransitionInput<M>,
): TransitionResult<StateMap[M]> {
  const log = input.log ?? defaultTransitionLog;

  return runInsideTx(db, (tx) => {
    if (input.machine === "escrow" || input.machine === "balance") {
      const row = tx
        .select({ escrowState: bookings.escrowState, balanceState: bookings.balanceState })
        .from(bookings)
        .where(eq(bookings.id, input.id))
        .get();
      if (!row) {
        return recordRefusal(input.machine, input.id, undefined, input.to, input.source, "not_found", log);
      }
      const current = (input.machine === "escrow" ? row.escrowState : row.balanceState) as StateMap[M];
      const evalRes = evaluateTransition(input.machine, current, input.to, input.source);
      if (!evalRes.allowed) {
        return recordRefusal(input.machine, input.id, current, input.to, input.source, evalRes.reason, log);
      }
      if (evalRes.noop) {
        if (input.applyExtraOnNoop && input.extraBookingSet && Object.keys(input.extraBookingSet).length > 0) {
          tx.update(bookings).set(input.extraBookingSet).where(eq(bookings.id, input.id)).run();
        }
        return { status: "noop", state: input.to };
      }

      const expectedCond =
        input.machine === "escrow"
          ? current === null
            ? isNull(bookings.escrowState)
            : eq(bookings.escrowState, current as EscrowState)
          : eq(bookings.balanceState, current as BalanceState);

      const patch =
        input.machine === "escrow"
          ? { ...(input.extraBookingSet ?? {}), escrowState: input.to as EscrowState }
          : { ...(input.extraBookingSet ?? {}), balanceState: input.to as BalanceState };

      const res = tx
        .update(bookings)
        .set(patch)
        .where(and(eq(bookings.id, input.id), expectedCond))
        .run();

      if (res.changes === 0) {
        return recordRefusal(input.machine, input.id, current, input.to, input.source, "concurrent_state_change", log);
      }
      return { status: "applied", from: current, to: input.to };
    }

    const cashRow = tx.select({ status: cashOuts.status }).from(cashOuts).where(eq(cashOuts.id, input.id)).get();
    if (!cashRow) {
      return recordRefusal(input.machine, input.id, undefined, input.to, input.source, "not_found", log);
    }
    const current = cashRow.status as StateMap[M];
    const evalRes = evaluateTransition(input.machine, current, input.to, input.source);
    if (!evalRes.allowed) {
      return recordRefusal(input.machine, input.id, current, input.to, input.source, evalRes.reason, log);
    }
    if (evalRes.noop) {
      if (input.applyExtraOnNoop && input.extraCashOutSet && Object.keys(input.extraCashOutSet).length > 0) {
        tx.update(cashOuts).set(input.extraCashOutSet).where(eq(cashOuts.id, input.id)).run();
      }
      return { status: "noop", state: input.to };
    }
    const res = tx
      .update(cashOuts)
      .set({ ...(input.extraCashOutSet ?? {}), status: input.to as CashOutState })
      .where(and(eq(cashOuts.id, input.id), eq(cashOuts.status, current as CashOutState)))
      .run();
    if (res.changes === 0) {
      return recordRefusal(input.machine, input.id, current, input.to, input.source, "concurrent_state_change", log);
    }
    return { status: "applied", from: current, to: input.to };
  });
}
