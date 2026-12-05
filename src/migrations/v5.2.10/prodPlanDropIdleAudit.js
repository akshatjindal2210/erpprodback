/**
 * v5.2.10 — drop idle create/authorize audit on prod_plan (idempotent).
 *
 * Keep: usere / datee (Board Start · move · reorder · Hold apply).
 * Drop: userc / datec (always "System" on JC sync) · usera / datea (never written; approve lives on prod_plan_log).
 */
import dbQuery from "../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { dropColumnsIfExist } from "../../config/db/ensureDbColumns.js";

const TABLE = T.PLAN;

const DROP = [
  "userc",
  "datec",
  "usera",
  "datea",
  // legacy long names if short rename never ran
  "created_by",
  "created_at",
];

export default async function up() {
  const tables = await dbQuery(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'prod_plan' LIMIT 1`
  );
  if (!tables?.length) return;
  await dropColumnsIfExist(dbQuery, TABLE, DROP);
}
