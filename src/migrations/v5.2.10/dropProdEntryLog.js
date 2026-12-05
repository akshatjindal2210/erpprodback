/**
 * Drop unused legacy tables (idempotent).
 * - prod_entry_log → PE history is activity_logs + prod_bin_tx_log
 * - prod_plan_manpower → live manpower is prod_plan_mp
 */
import dbQuery from "../../config/db/db.js";

export default async function dropUnusedProdTables() {
  await dbQuery(`DROP TABLE IF EXISTS prod_entry_log CASCADE`);
  await dbQuery(`DROP TABLE IF EXISTS prod_plan_manpower CASCADE`);
}
