/**
 * Issue #253: the firm SEP-38 quote reserved for a local-currency deposit.
 * `anchor_quote_id` is already part of the baseline.
 */

import type { Database } from "better-sqlite3";

import type { Migration } from "./index.js";
import { hasColumn } from "./baseline.js";

const COLUMNS: ReadonlyArray<{ name: string; type: string }> = [
  { name: "anchor_quote_sell_amount", type: "TEXT" },
  { name: "anchor_quote_buy_amount", type: "TEXT" },
  { name: "anchor_quote_fee", type: "TEXT" },
  { name: "anchor_quote_fee_asset", type: "TEXT" },
  { name: "anchor_quote_expires_at", type: "INTEGER" },
  { name: "anchor_quote_indicative", type: "INTEGER NOT NULL DEFAULT 0" },
];

export const migration: Migration = {
  version: 15,
  up(sqlite: Database): void {
    for (const column of COLUMNS) {
      if (!hasColumn(sqlite, "bookings", column.name)) {
        sqlite.exec(`ALTER TABLE bookings ADD COLUMN ${column.name} ${column.type}`);
      }
    }
  },
};
