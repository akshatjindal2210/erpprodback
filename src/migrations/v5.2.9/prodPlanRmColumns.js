/**
 * prod_plan:
 *   - itemdcode/qty → rm_itemdcode/rm_qty (RM wire)
 *   - add queue_seq (Board drag order; mid = (a+b)/2)
 *   - drop sys_start/sys_end (dates live on read) + leftover experiment cols
 * Idempotent — v5.2.9 boot.
 */
import dbQuery from "../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { patchProdPlanColumns } from "../../apps/production/lib/config/tables/plan/plan.table.js";
import { columnExists, dropColumnsIfExist, ensureColumns, ensureIndexes, patchCol, renameColumnIfExists } from "../../config/db/ensureDbColumns.js";

const TABLE = T.PLAN;

export default async function up() {
  const tables = await dbQuery(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'prod_plan' LIMIT 1`
  );
  if (!tables?.length) return;

  await renameColumnIfExists(dbQuery, TABLE, "itemdcode", "rm_itemdcode");
  await renameColumnIfExists(dbQuery, TABLE, "qty", "rm_qty");

  await ensureColumns(dbQuery, TABLE, [
    patchCol("rm_itemdcode", "INTEGER"),
    patchCol("rm_qty", "NUMERIC"),
    patchCol("queue_seq", "NUMERIC"),
  ]);

  await patchProdPlanColumns(dbQuery);

  if (await columnExists(dbQuery, TABLE, "seq")) {
    await dbQuery(`ALTER TABLE ${TABLE} ALTER COLUMN seq TYPE NUMERIC USING seq::numeric`).catch(() => null);
  }

  await dbQuery(`
    WITH ranked AS (
      SELECT docno,
             ROW_NUMBER() OVER (
               PARTITION BY COALESCE(maccode, 0)
               ORDER BY seq ASC NULLS LAST, docno ASC
             )::numeric AS n
      FROM ${TABLE}
      WHERE seq IS NULL
    )
    UPDATE ${TABLE} p
    SET seq = ranked.n
    FROM ranked
    WHERE p.docno = ranked.docno
  `);

  await dropColumnsIfExist(dbQuery, TABLE, ["produced_qty", "processed_qty", "start_shift", "end_shift", "sys_start", "sys_end"]);

  await ensureIndexes(dbQuery, [`CREATE INDEX IF NOT EXISTS prod_plan_mac_seq_idx ON ${TABLE} (maccode, seq)`]);
}
