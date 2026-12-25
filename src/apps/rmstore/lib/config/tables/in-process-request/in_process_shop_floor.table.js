import dbQuery from "../../../../../../config/db/db.js";
import { RMSTORE_TABLES as T } from "../../../../../../config/db/dbTables.js";

export async function createRmStoreInProcessShopFloorTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.IN_PROCESS_SHOP_FLOOR} (
      coilno               VARCHAR(120) PRIMARY KEY,
      mrn_uid              VARCHAR(100),
      qty                  NUMERIC(12,3) NOT NULL DEFAULT 0,
      out_uid              INTEGER,
      jc                   VARCHAR(100),
      machine              VARCHAR(100),
      rjc                  VARCHAR(100),
      rmachine             VARCHAR(100),
      datec                TIMESTAMP,
      datee                TIMESTAMP DEFAULT NOW()
    );
  `);
}
