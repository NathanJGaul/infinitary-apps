import { addColumn } from "./addColumn";
import type { AppDatabase } from "./db";

/**
 * When the app's quit killed a background job, on its clock, and the end a
 * job's row keeps until its owner's lane holds it (`JobRowStore`,
 * src/core/session/conversationRules.ts). Null on every existing row: a
 * marked one reads as stopped with no time, so its run time says zero.
 * `JobStore` is the only writer; no published view reads either column.
 * Additive and reversible: dropping both columns undoes it.
 */
export function addJobEnds(db: AppDatabase): void {
  addColumn(db, "jobs", "stopped_at", "INTEGER");
  addColumn(db, "jobs", "exit", "TEXT");
}
