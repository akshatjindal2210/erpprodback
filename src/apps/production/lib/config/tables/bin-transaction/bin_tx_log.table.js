import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../../config/db/dbTables.js";

/** prod_bin_tx_log — append-only event log (PE + Bin Manage). */
export async function createProdBinTxLogTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.BIN_TX_LOG} (
      docno       SERIAL PRIMARY KEY,
      type        TEXT NOT NULL DEFAULT 'assign',
      source      TEXT NOT NULL DEFAULT 'bin_manage',
      sourceref   INTEGER,
      pjobcardno  VARCHAR(50),
      startcode   VARCHAR(100),
      endcode     VARCHAR(100),
      qty         NUMERIC(14, 3),
      note        TEXT,
      datec       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      userc       VARCHAR(100)
    );

    CREATE INDEX IF NOT EXISTS prod_bin_tx_log_datec_idx ON ${T.BIN_TX_LOG} (datec DESC);
    CREATE INDEX IF NOT EXISTS prod_bin_tx_log_src_idx ON ${T.BIN_TX_LOG} (source, datec DESC);
    CREATE INDEX IF NOT EXISTS prod_bin_tx_log_ref_idx ON ${T.BIN_TX_LOG} (sourceref) WHERE sourceref IS NOT NULL;
    CREATE INDEX IF NOT EXISTS prod_bin_tx_log_pjc_idx ON ${T.BIN_TX_LOG} (pjobcardno) WHERE pjobcardno IS NOT NULL;
    CREATE INDEX IF NOT EXISTS prod_bin_tx_log_type_idx ON ${T.BIN_TX_LOG} (type);
  `);
}
