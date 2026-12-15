import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../../config/db/dbTables.js";
import { patchTableSchema, patchCol } from "../../../../../../config/db/ensureDbColumns.js";

/** prod_bin_transaction_log — append-only bin log (PE + Bin Manage): one row per bin with aqty (in) / mqty (out). */
export async function createProdBinTxLogTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.BIN_TRANSACTION_LOG} (
      docno       SERIAL PRIMARY KEY,
      type        TEXT NOT NULL DEFAULT 'assign',
      source      TEXT NOT NULL DEFAULT 'bin_manage',
      sourceref   INTEGER,
      pjobcardno  VARCHAR(50),
      startcode   VARCHAR(100),
      endcode     VARCHAR(100),
      note        TEXT,
      datec       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      userc       VARCHAR(100)
    );

    CREATE INDEX IF NOT EXISTS prod_bin_transaction_log_datec_idx ON ${T.BIN_TRANSACTION_LOG} (datec DESC);
    CREATE INDEX IF NOT EXISTS prod_bin_transaction_log_src_idx ON ${T.BIN_TRANSACTION_LOG} (source, datec DESC);
    CREATE INDEX IF NOT EXISTS prod_bin_transaction_log_ref_idx ON ${T.BIN_TRANSACTION_LOG} (sourceref) WHERE sourceref IS NOT NULL;
    CREATE INDEX IF NOT EXISTS prod_bin_transaction_log_pjc_idx ON ${T.BIN_TRANSACTION_LOG} (pjobcardno) WHERE pjobcardno IS NOT NULL;
    CREATE INDEX IF NOT EXISTS prod_bin_transaction_log_type_idx ON ${T.BIN_TRANSACTION_LOG} (type);
  `);

  // Bin entry per bin: what came in (aqty) / went out (mqty) on this row. Negative = undo.
  await patchTableSchema(dbQuery, T.BIN_TRANSACTION_LOG, {
    columns: [
      patchCol("bindocno", "INTEGER"), // bin (tray master id)
      patchCol("bincode", "VARCHAR(100)"),
      patchCol("aqty", "NUMERIC(14, 3)"), // in on this row
      patchCol("mqty", "NUMERIC(14, 3)"), // out on this row
    ],
    indexes: [`CREATE INDEX IF NOT EXISTS prod_bin_transaction_log_bindocno_idx ON ${T.BIN_TRANSACTION_LOG} (bindocno, docno DESC) WHERE bindocno IS NOT NULL`],
  });
}
