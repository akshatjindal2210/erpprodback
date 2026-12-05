import dbQuery from "../../../../../../config/db/db.js";
import { ENGINEERING_TABLES as T } from "../../../../../../config/db/dbTables.js";
import { ensureColumns } from "../../../../../../config/db/ensureDbColumns.js";

/** eng_item_process — item_dcode PK · rm_items · prime_process · finish_process
 * Approval = row columns only: is_approved / approved_by / approved_at.
 */
export async function createItemProcessTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.ITEM_PROCESS} (
      item_dcode      INTEGER PRIMARY KEY,
      rm_items        JSONB NOT NULL DEFAULT '[]'::jsonb,
      prime_process   JSONB,
      finish_process  JSONB,
      is_deleted      BOOLEAN DEFAULT false,
      deleted_by      TEXT,
      deleted_at      TIMESTAMP,
      created_by      TEXT,
      created_at      TIMESTAMP DEFAULT NOW(),
      updated_by      TEXT,
      updated_at      TIMESTAMP,
      is_approved     BOOLEAN NOT NULL DEFAULT false,
      approved_by     TEXT,
      approved_at     TIMESTAMP
    );
  `);

  await ensureColumns(dbQuery, T.ITEM_PROCESS, [
    { name: "rm_items", addSql: "rm_items JSONB NOT NULL DEFAULT '[]'::jsonb" },
    { name: "prime_process", addSql: "prime_process JSONB" },
    { name: "finish_process", addSql: "finish_process JSONB" },
    { name: "is_approved", addSql: "is_approved BOOLEAN NOT NULL DEFAULT false" },
    { name: "approved_by", addSql: "approved_by TEXT" },
    { name: "approved_at", addSql: "approved_at TIMESTAMP" },
  ]);
}
