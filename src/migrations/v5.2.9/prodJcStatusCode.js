/**
 * prod_jc — add status_code; drop legacy `type` (use jcseriescode 30/31).
 * Idempotent — v5.2.9 boot. Does not touch prod_plan.
 */
import dbQuery from "../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { columnExists, dropColumnsIfExist, dropIndexesIfExist, ensureColumns, ensureIndexes, patchCol } from "../../config/db/ensureDbColumns.js";

const TABLE = T.JC;

export default async function up() {
  const tables = await dbQuery(
    `SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'prod_jc' LIMIT 1`
  );
  if (!tables?.length) return;

  await ensureColumns(dbQuery, TABLE, [
    patchCol("status_code", "SMALLINT NOT NULL DEFAULT 1"),
  ]);

  if (await columnExists(dbQuery, TABLE, "type")) {
    await dbQuery(
      `UPDATE ${TABLE} SET jcseriescode = 31 WHERE type = 1 AND COALESCE(jcseriescode, 30) = 30`
    );
    await dbQuery(
      `UPDATE ${TABLE} SET jcseriescode = 30 WHERE COALESCE(jcseriescode, 0) IN (0) AND COALESCE(type, 0) = 0`
    );
  }
  await dropIndexesIfExist(dbQuery, ["prod_jc_type_idx"]);
  await dropColumnsIfExist(dbQuery, TABLE, ["type"]);

  await ensureIndexes(dbQuery, [
    `CREATE INDEX IF NOT EXISTS prod_jc_series_idx ON ${TABLE} (jcseriescode) WHERE is_deleted = false`,
    `CREATE INDEX IF NOT EXISTS prod_jc_status_code_idx ON ${TABLE} (status_code) WHERE is_deleted = false`,
  ]);
}
