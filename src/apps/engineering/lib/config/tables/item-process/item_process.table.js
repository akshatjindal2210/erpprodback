import dbQuery from "../../../../../../config/db/db.js";
import { ENGINEERING_TABLES as T } from "../../../../../../config/db/dbTables.js";
import { ensureColumns } from "../../../../../../config/db/ensureDbColumns.js";

/** eng_item_process — one row per item: rm_items · prime_process · finish_process
 * Approval per part: rm_approved · prime_approved · finish_approved.
 * Outer is_approved / approved_by / approved_at = every saved part approved.
 * audit JSONB = who / when per part: { rm: {…}, prime: {…}, finish: {…} }
 *   each { created_by, created_at, updated_by, updated_at, approved_by, approved_at }
 * Old data is filled by migrations/v5.2.14/engItemProcessSections.js.
 */
export async function createItemProcessTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.ITEM_PROCESS} (
      item_dcode      INTEGER PRIMARY KEY,
      rm_items        JSONB NOT NULL DEFAULT '[]'::jsonb,
      prime_process   JSONB,
      finish_process  JSONB,
      rm_approved     BOOLEAN NOT NULL DEFAULT false,
      prime_approved  BOOLEAN NOT NULL DEFAULT false,
      finish_approved BOOLEAN NOT NULL DEFAULT false,
      audit           JSONB NOT NULL DEFAULT '{}'::jsonb,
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
    { name: "rm_approved", addSql: "rm_approved BOOLEAN NOT NULL DEFAULT false" },
    { name: "prime_approved", addSql: "prime_approved BOOLEAN NOT NULL DEFAULT false" },
    { name: "finish_approved", addSql: "finish_approved BOOLEAN NOT NULL DEFAULT false" },
    { name: "audit", addSql: "audit JSONB NOT NULL DEFAULT '{}'::jsonb" },
    { name: "is_approved", addSql: "is_approved BOOLEAN NOT NULL DEFAULT false" },
    { name: "approved_by", addSql: "approved_by TEXT" },
    { name: "approved_at", addSql: "approved_at TIMESTAMP" },
  ]);
}
