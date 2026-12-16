import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../../config/db/dbTables.js";

/** mjcnew — job card register (one row per JC). jcseriescode 30 = JC · 31 = 2C. */
export async function createMjcnewTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.MJCNEW} (
      docno              INTEGER PRIMARY KEY,
      pjobcardno         VARCHAR(30) UNIQUE,
      jobcarddt          DATE NOT NULL DEFAULT CURRENT_DATE,
      jobcardno          INTEGER,
      jcseriescode       INTEGER NOT NULL DEFAULT 30,
      fyid               INTEGER,
      itemdcode          INTEGER NOT NULL,
      planqty            NUMERIC,
      status             VARCHAR(20) NOT NULL DEFAULT 'Pending',
      statuscode         SMALLINT NOT NULL DEFAULT 1,
      remarks            TEXT,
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
    CREATE INDEX IF NOT EXISTS mjcnew_prime_idx ON ${T.MJCNEW} (itemdcode) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS mjcnew_series_idx ON ${T.MJCNEW} (jcseriescode) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS mjcnew_statuscode_idx ON ${T.MJCNEW} (statuscode) WHERE isdel = false;
    CREATE INDEX IF NOT EXISTS mjcnew_jobcarddt_idx ON ${T.MJCNEW} (jobcarddt) WHERE isdel = false;
    CREATE UNIQUE INDEX IF NOT EXISTS mjcnew_erp_no_uq
      ON ${T.MJCNEW} (jcseriescode, fyid, jobcardno)
      WHERE jobcardno IS NOT NULL AND fyid IS NOT NULL;
  `);
}
