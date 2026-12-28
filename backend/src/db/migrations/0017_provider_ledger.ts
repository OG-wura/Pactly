/**
 * Issue #355: the append-only provider earnings ledger (see schema.ts).
 * Existing bookings and cash-outs get their entries from
 * `npm run -w backend ledger:backfill`; nothing reads totals from this table
 * that was computed elsewhere before, so an empty ledger changes no figure.
 */

import type { Database } from "better-sqlite3";

import type { Migration } from "./index.js";

export const PROVIDER_LEDGER_INDEXES: ReadonlyArray<{ name: string; sql: string }> = [
  // A shop's ledger, newest first, for paged reads.
  { name: "idx_provider_ledger_provider_time", sql: "ON provider_ledger_entries(provider_profile_id, occurred_at, id)" },
];

/** Also run on every open, like the baseline's own index self-heal. */
export function ensureProviderLedgerIndexes(sqlite: Database): void {
  for (const index of PROVIDER_LEDGER_INDEXES) {
    sqlite.exec(`CREATE INDEX IF NOT EXISTS ${index.name} ${index.sql}`);
  }
}

export const migration: Migration = {
  version: 17,
  up(sqlite: Database): void {
    sqlite.exec(`
      CREATE TABLE IF NOT EXISTS provider_ledger_entries (
        id TEXT PRIMARY KEY,
        provider_profile_id TEXT NOT NULL REFERENCES provider_profiles(id),
        booking_id TEXT,
        cash_out_id TEXT,
        kind TEXT NOT NULL,
        amount TEXT NOT NULL,
        asset TEXT NOT NULL DEFAULT 'USDC',
        tx_hash TEXT,
        occurred_at INTEGER NOT NULL,
        source_key TEXT NOT NULL UNIQUE,
        recorded_at INTEGER NOT NULL
      );
    `);
    ensureProviderLedgerIndexes(sqlite);
  },
};
