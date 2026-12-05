import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../../config/db/dbTables.js";

/**
 * prod_entry_log — one row per create / update / delete.
 * pjobcardno = column (filter). detail = compact JSON (no jc repeat).
 * detail: { summary, machine, shift, prd, ok, rej, lose, inbin?, outbin?, remark?, changes? }
 */
export async function createProdEntryLogTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.ENTRY_LOG} (
      docno        SERIAL PRIMARY KEY,
      entrydoc     INTEGER,
      type         VARCHAR(24) NOT NULL,
      pjobcardno   VARCHAR(50),
      detail       JSONB NOT NULL DEFAULT '{}'::jsonb,
      datec        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      userc        VARCHAR(100)
    );

    CREATE INDEX IF NOT EXISTS prod_entry_log_datec_idx ON ${T.ENTRY_LOG} (datec DESC);
    CREATE INDEX IF NOT EXISTS prod_entry_log_entry_idx ON ${T.ENTRY_LOG} (entrydoc, datec DESC);
    CREATE INDEX IF NOT EXISTS prod_entry_log_pjc_idx ON ${T.ENTRY_LOG} (pjobcardno) WHERE pjobcardno IS NOT NULL;
    CREATE INDEX IF NOT EXISTS prod_entry_log_type_idx ON ${T.ENTRY_LOG} (type);
  `);
}
