import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../../config/db/dbTables.js";

/** prod_plan_mp — mac+date+shift + ss/se snapshot. */
export async function createProdPlanManpowerTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.PLAN_MP} (
      docno       SERIAL PRIMARY KEY,
      mac         INTEGER NOT NULL,
      plandate    DATE NOT NULL,
      shiftno     SMALLINT NOT NULL,
      ss          TIME,
      se          TIME,
      emp         VARCHAR(200) NOT NULL,
      empname     VARCHAR(400),
      datea       TIMESTAMPTZ,
      usera       VARCHAR(100),
      datec       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      userc       VARCHAR(100),
      datee       TIMESTAMPTZ,
      usere       VARCHAR(100)
    );
    CREATE INDEX IF NOT EXISTS prod_plan_mp_cell_idx
      ON ${T.PLAN_MP} (mac, plandate, shiftno);
    CREATE INDEX IF NOT EXISTS prod_plan_mp_date_idx
      ON ${T.PLAN_MP} (plandate);
  `);
}
