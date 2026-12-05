/**
 * v5.2.10 — prod_plan short columns (idempotent).
 * CREATE = plan.table.js only.
 *
 * Underscore / long names → short; if both exist, copy then DROP legacy.
 */
import dbQuery from "../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { columnExists, dropColumnsIfExist, renameColumnIfExists } from "../../config/db/ensureDbColumns.js";

const TABLE = T.PLAN;

/** [from, to] — oldest first */
const RENAMES = [
  ["itemdcode", "rmitemdcode"],
  ["rm_itemdcode", "rmitemdcode"],
  ["qty", "rmqty"],
  ["rm_qty", "rmqty"],
  ["queue_seq", "seq"],
  ["stage_no", "stageno"],
  ["act_start", "actstart"],
  ["act_end", "actend"],
  ["created_at", "datec"],
  ["created_by", "userc"],
  ["updated_at", "datee"],
  ["updated_by", "usere"],
];

const DROP = [
  "queue_seq",
  "rm_itemdcode",
  "rm_qty",
  "act_start",
  "act_end",
  "mp_start",
  "mp_end",
  "sys_start",
  "sys_end",
  "produced_qty",
  "processed_qty",
  "start_shift",
  "end_shift",
  "itemdcode",
  "qty",
  "stage_no",
];

async function coalesceRename(from, to) {
  if (!(await columnExists(dbQuery, TABLE, from))) return;
  if (!(await columnExists(dbQuery, TABLE, to))) {
    await renameColumnIfExists(dbQuery, TABLE, from, to);
    return;
  }
  await dbQuery(
    `UPDATE ${TABLE} SET "${to}" = COALESCE("${to}", "${from}")
     WHERE "${from}" IS NOT NULL AND "${to}" IS NULL`
  );
  await dropColumnsIfExist(dbQuery, TABLE, [from]);
}

export default async function up() {
  const tables = await dbQuery(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'prod_plan' LIMIT 1`
  );
  if (!tables?.length) return;

  for (const [from, to] of RENAMES) await coalesceRename(from, to);
  await dropColumnsIfExist(dbQuery, TABLE, DROP);
}
