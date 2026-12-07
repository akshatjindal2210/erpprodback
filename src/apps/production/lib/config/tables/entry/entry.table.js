import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../../config/db/dbTables.js";
import { dropColumnsIfExist } from "../../../../../../config/db/ensureDbColumns.js";

/**
 * prod_entry — final short schema (CREATE only).
 * Live renames → migrations/v5.2.10/prodEntryTrayBinBackfill.js
 *
 * rproc/nproc · opid/opname · qcid/qcname · tqty/pqty/lqty/rqty/oqty · i4qty
 * outbin/inbin · coildocnos · remark · audit userc/datec …
 * delete = hard DELETE (activity_logs + prod_bin_tx_log for history)
 */

export async function createProdEntryTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.ENTRY} (
      docno       SERIAL PRIMARY KEY,
      docdt       DATE NOT NULL,
      dept        SMALLINT NOT NULL DEFAULT 0,
      pjobcardno  VARCHAR(30),
      itemdcode   INTEGER,
      shift       SMALLINT NOT NULL,
      starttime   TIMESTAMP,
      endtime     TIMESTAMP,
      rproc       INTEGER,
      nproc       INTEGER,
      opid        VARCHAR(200),
      opname      TEXT,
      qcid        VARCHAR(50),
      qcname      VARCHAR(100),
      machine     INTEGER NOT NULL,
      cavity      VARCHAR(50),
      cycle       INTEGER,
      tqty        NUMERIC(12,2) DEFAULT 0,
      pqty        NUMERIC(12,2) DEFAULT 0,
      lqty        NUMERIC(12,2) DEFAULT 0,
      rqty        NUMERIC(12,2) DEFAULT 0,
      oqty        NUMERIC(12,2) DEFAULT 0,
      i4qty       NUMERIC(12,2) DEFAULT 0,
      outbin      TEXT,
      inbin       TEXT,
      coildocnos  TEXT,
      remark      TEXT,
      userc       TEXT,
      datec       TIMESTAMP DEFAULT NOW(),
      usere       TEXT,
      datee       TIMESTAMP,
      usera       TEXT,
      datea       TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS prod_entry_docdt_idx ON ${T.ENTRY} (docdt);
    CREATE INDEX IF NOT EXISTS prod_entry_pjc_idx ON ${T.ENTRY} (pjobcardno) WHERE pjobcardno IS NOT NULL;
    CREATE INDEX IF NOT EXISTS prod_entry_datec_idx ON ${T.ENTRY} (datec DESC);
  `);

  // Drop legacy soft-delete columns if present on older DBs.
  await dropColumnsIfExist(dbQuery, T.ENTRY, ["is_deleted", "userd", "dated"]);
}
