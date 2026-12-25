import dbQuery from "../../../../../../config/db/db.js";
import { RMSTORE_TABLES as T } from "../../../../../../config/db/dbTables.js";

export async function createRmStoreInProcessRequestTable(tableName = T.IN_PROCESS_REQUEST) {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${tableName} (
      docno                INTEGER NOT NULL,
      type                 VARCHAR(20) NOT NULL DEFAULT 'reject_coil',
      typecode             SMALLINT NOT NULL DEFAULT 4,
      coilno               VARCHAR(120) NOT NULL DEFAULT '',
      mrn_uid              VARCHAR(100),
      qty_receive          NUMERIC(12,3) NOT NULL DEFAULT 0,
      qty_consume          NUMERIC(12,3) NOT NULL DEFAULT 0,
      jc                   VARCHAR(100),
      machine              VARCHAR(100),
      coils                JSONB,
      docfile              JSONB,
      rjc                  VARCHAR(100),
      rqty                 NUMERIC(12,3),
      remark               TEXT,
      reason               TEXT,
      stage                VARCHAR(30),
      userc                TEXT,
      datec                TIMESTAMP DEFAULT NOW(),
      usere                TEXT,
      datee                TIMESTAMP,
      isapp                BOOLEAN DEFAULT false,
      usera                TEXT,
      datea                TIMESTAMP,
      isdel                BOOLEAN DEFAULT false,
      userd                TEXT,
      dated                TIMESTAMP,
      PRIMARY KEY (docno)
    );
  `);
}
