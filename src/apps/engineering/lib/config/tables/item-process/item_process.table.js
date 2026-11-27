import dbQuery from "../../../../../../config/db/db.js";
import { ENGINEERING_TABLES as T } from "../../../../../../config/db/dbTables.js";
import { dropColumnIfExists, ensureColumns } from "../../../../../../config/db/ensureDbColumns.js";

/**
 * Item process — Prime / FG process plan of an item (one row = one plan).
 *
 *   type 1 = PRIME → item_dcode = the prime item (HN006)
 *   type 2 = FG    → item_dcode = the FG item (HN006, HN006TW, HN006Y — each its own row)
 *   rm_items JSONB — plan RM only (same shape as rmstore_master_production.rm_items). Not stored inside process JSON.
 *   process JSON — { type, stages: [{ stage, processes: [{ process, machines, all? }] }], connecting? }.
 */
export async function createItemProcessTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.ITEM_PROCESS} (
      id          SERIAL PRIMARY KEY,
      type        SMALLINT NOT NULL,      -- 1 prime · 2 fg
      item_dcode  INTEGER NOT NULL,       -- the item of this plan (prime or fg)
      process     JSON NOT NULL,          -- { type, stages, connecting? }
      rm_items    JSONB NOT NULL DEFAULT '[]'::jsonb,
      is_deleted  BOOLEAN DEFAULT false,
      deleted_by  TEXT,
      deleted_at  TIMESTAMP,
      created_by  TEXT,
      created_at  TIMESTAMP DEFAULT NOW(),
      updated_by  TEXT,
      updated_at  TIMESTAMP,
      is_approved BOOLEAN NOT NULL DEFAULT false,
      approved_by TEXT,
      approved_at TIMESTAMP
    );

    CREATE UNIQUE INDEX IF NOT EXISTS eng_item_process_type_item_unique_active
      ON ${T.ITEM_PROCESS} (type, item_dcode) WHERE is_deleted = false;
  `);

  await dropColumnIfExists(dbQuery, T.ITEM_PROCESS, "connecting_process_id");
  await ensureColumns(dbQuery, T.ITEM_PROCESS, [
    { name: "is_approved", addSql: "is_approved BOOLEAN NOT NULL DEFAULT false" },
    { name: "approved_by", addSql: "approved_by TEXT" },
    { name: "approved_at", addSql: "approved_at TIMESTAMP" },
    { name: "rm_items", addSql: "rm_items JSONB NOT NULL DEFAULT '[]'::jsonb" },
  ]);
}
