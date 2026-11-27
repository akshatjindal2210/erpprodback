import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../../config/db/dbTables.js";

/** prod_plan_log — board. mpdocno→prod_plan_mp.docno · oaction=old action */
export async function createProdPlanLogTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.PLAN_LOG} (
      docno     SERIAL PRIMARY KEY,
      action    VARCHAR(24) NOT NULL,
      plandoc   INTEGER,
      min       NUMERIC(12,2),
      ts        TIMESTAMPTZ,
      seq       INTEGER,
      mpdocno   INTEGER,
      note      TEXT,
      oaction   VARCHAR(24),
      approved  BOOLEAN,
      datea     TIMESTAMPTZ,
      usera     VARCHAR(100),
      datec     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      userc     VARCHAR(100),
      datee     TIMESTAMPTZ,
      usere     VARCHAR(100)
    );
    CREATE INDEX IF NOT EXISTS prod_plan_log_datec_idx ON ${T.PLAN_LOG} (datec DESC);
    CREATE INDEX IF NOT EXISTS prod_plan_log_plandoc_idx ON ${T.PLAN_LOG} (plandoc, datec DESC);
  `);
}
