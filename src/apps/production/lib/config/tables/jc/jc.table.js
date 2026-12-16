import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../../config/db/dbTables.js";

/**
 * prod_jc — accept / pending register. mjcdocno NULL = JC not created yet.
 * month = shortage month as 1st date with year (2026-11-01 = Nov 2026). isapp/usera/datea = accepted / by / on.
 * toola = tooling: NULL pending · true Yes · false No. toolr = tooling remark. usert/datet = tooling by / on.
 */
export async function createJobCardTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.JC} (
      docno              INTEGER PRIMARY KEY,
      itemdcode          INTEGER NOT NULL,
      month              DATE NOT NULL DEFAULT date_trunc('month', CURRENT_DATE)::date,
      qty                NUMERIC NOT NULL DEFAULT 0,
      mjcdocno           INTEGER REFERENCES ${T.MJCNEW}(docno),
      status             VARCHAR(20) NOT NULL DEFAULT 'Pending',
      statuscode         SMALLINT NOT NULL DEFAULT 1,
      remarks            TEXT,
      toola              BOOLEAN,
      toolr              TEXT,
      usert              TEXT,
      datet              TIMESTAMP,
      userc              TEXT,
      datec              TIMESTAMP DEFAULT NOW(),
      usere              TEXT,
      datee              TIMESTAMP,
      isapp              BOOLEAN NOT NULL DEFAULT false,
      usera              TEXT,
      datea              TIMESTAMP,
      isdel              BOOLEAN NOT NULL DEFAULT false,
      userd              TEXT,
      dated              TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS prod_jc_prime_idx ON ${T.JC} (itemdcode) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS prod_jc_toola_idx ON ${T.JC} (toola) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS prod_jc_statuscode_idx ON ${T.JC} (statuscode) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS prod_jc_month_idx ON ${T.JC} (month) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS prod_jc_datea_idx ON ${T.JC} (datea) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS prod_jc_mjcdocno_idx ON ${T.JC} (mjcdocno) WHERE isdel = false;
  `);
}
