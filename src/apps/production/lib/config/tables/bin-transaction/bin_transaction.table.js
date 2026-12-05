import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../../config/db/dbTables.js";

/**
 * prod_bin_transaction — 
 * Bin register (assign / transfer / relieve / location). Hard delete.
 * Audit: datec/userc · datee/usere · datea/usera
 */
export async function createProdBinTransactionTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.BIN_TRANSACTION} (
      docno         SERIAL PRIMARY KEY,
      type          TEXT NOT NULL DEFAULT 'assign',
      pjobcardno    VARCHAR(50),
      maccode       INTEGER,
      bindocno      INTEGER,
      inbin         INTEGER,
      outbin        INTEGER,
      qty           NUMERIC(14, 3),
      note          TEXT,
      datea         TIMESTAMPTZ,
      usera         VARCHAR(100),
      datec         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      userc         VARCHAR(100),
      datee         TIMESTAMPTZ,
      usere         VARCHAR(100)
    );

    CREATE INDEX IF NOT EXISTS prod_bin_tx_datec_idx ON ${T.BIN_TRANSACTION} (datec DESC);
    CREATE INDEX IF NOT EXISTS prod_bin_tx_outbin_idx ON ${T.BIN_TRANSACTION} (outbin, docno DESC);
    CREATE INDEX IF NOT EXISTS prod_bin_tx_inbin_idx ON ${T.BIN_TRANSACTION} (inbin);
    CREATE INDEX IF NOT EXISTS prod_bin_tx_pjc_idx ON ${T.BIN_TRANSACTION} (pjobcardno) WHERE pjobcardno IS NOT NULL;
    CREATE INDEX IF NOT EXISTS prod_bin_tx_mac_idx ON ${T.BIN_TRANSACTION} (maccode) WHERE maccode IS NOT NULL;
    CREATE INDEX IF NOT EXISTS prod_bin_tx_bindoc_idx ON ${T.BIN_TRANSACTION} (bindocno) WHERE bindocno IS NOT NULL;
  `);
}
