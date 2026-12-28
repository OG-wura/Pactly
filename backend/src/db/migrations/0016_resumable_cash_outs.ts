/**
 * Issue #256: resumable cash-outs. The stored unsigned envelope, the amount
 * a cash-out reserves while it waits for the transfer, and when a provider
 * cancelled it.
 */

import type { Database } from "better-sqlite3";

import type { Migration } from "./index.js";
import { hasColumn } from "./baseline.js";

const COLUMNS: ReadonlyArray<{ name: string; type: string }> = [
  { name: "payment_built_xdr", type: "TEXT" },
  { name: "reserved_amount", type: "TEXT" },
  { name: "cancelled_at", type: "INTEGER" },
];

export const migration: Migration = {
  version: 16,
  up(sqlite: Database): void {
    for (const column of COLUMNS) {
      if (!hasColumn(sqlite, "cash_outs", column.name)) {
        sqlite.exec(`ALTER TABLE cash_outs ADD COLUMN ${column.name} ${column.type}`);
      }
    }
  },
};
