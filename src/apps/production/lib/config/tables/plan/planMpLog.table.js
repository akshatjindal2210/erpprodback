import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../../config/db/dbTables.js";

/** prod_plan_mp_log — calendar manpower. mpdocno→prod_plan_mp.docno */
export async function createProdPlanMpLogTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.PLAN_MP_LOG} (
      docno     SERIAL PRIMARY KEY,
      action    VARCHAR(16) NOT NULL,
      mpdocno   INTEGER,
      mac       INTEGER,
      emp       VARCHAR(40),
      note      TEXT,
      approved  BOOLEAN,
      datea     TIMESTAMPTZ,
      usera     VARCHAR(100),
      datec     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      userc     VARCHAR(100),
      datee     TIMESTAMPTZ,
      usere     VARCHAR(100)
    );
    CREATE INDEX IF NOT EXISTS prod_plan_mp_log_datec_idx ON ${T.PLAN_MP_LOG} (datec DESC);
    CREATE INDEX IF NOT EXISTS prod_plan_mp_log_mac_idx ON ${T.PLAN_MP_LOG} (mac, datec DESC);
  `);
}
