import dbQuery from "../../../../../config/db/db.js";
import { PURCHASE_TABLES as T } from "../../../../../config/db/dbTables.js";

/**
 * pur_bop_shortage — Purchase BOP shortage register. One row per accept (prime item + month + qty).
 * ims_shortage.docno → pur_bop_shortage.docno for BOP lines (shares the docno series with prod_jc / mjcnew).
 * statuscode: 1 pending · 2 running · 3 complete
 */
export async function createBopShortageTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.BOP_SHORTAGE} (
      docno       INTEGER PRIMARY KEY,
      itemdcode   INTEGER NOT NULL,
      month       DATE NOT NULL DEFAULT date_trunc('month', CURRENT_DATE)::date,
      qty         NUMERIC NOT NULL DEFAULT 0,
      schdate     DATE,
      schqty      NUMERIC,
      status      VARCHAR(20) NOT NULL DEFAULT 'pending',
      statuscode  SMALLINT NOT NULL DEFAULT 1,
      remarks     TEXT,
      userc       TEXT,
      datec       TIMESTAMP DEFAULT NOW(),
      usere       TEXT,
      datee       TIMESTAMP,
      isapp       BOOLEAN NOT NULL DEFAULT false,
      usera       TEXT,
      datea       TIMESTAMP,
      isdel       BOOLEAN NOT NULL DEFAULT false,
      userd       TEXT,
      dated       TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS pur_bop_shortage_item_idx ON ${T.BOP_SHORTAGE} (itemdcode) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS pur_bop_shortage_status_idx ON ${T.BOP_SHORTAGE} (statuscode) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS pur_bop_shortage_month_idx ON ${T.BOP_SHORTAGE} (month) WHERE isdel = false;
  `);
}
