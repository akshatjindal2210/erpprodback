import dbQuery from "../../../../../../config/db/db.js";
import { patchTableSchema, patchCol } from "../../../../../../config/db/ensureDbColumns.js";
import { IMS_TABLES as T } from "../../../../../../config/db/dbTables.js";

/**
 * status: 0 Pending · 1 Approved · 2 Rejected · 3 Cancelled · 4 Accepted
 * remarks: JSONB [{ remark, status, by, at }, ...] — append only, UI shows latest
 */
export async function createShortageTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.SHORTAGE} (
      id              SERIAL PRIMARY KEY,
      itemdcode       INTEGER NOT NULL,
      itemcode        VARCHAR(50),
      grpname         VARCHAR(120),
      type            VARCHAR(32) NOT NULL,
      qty             INTEGER NOT NULL CHECK (qty > 0),
      month           DATE NOT NULL DEFAULT CURRENT_DATE,
      remarks         JSONB DEFAULT '[]'::jsonb,
      status          SMALLINT NOT NULL DEFAULT 0,
      approved        BOOLEAN DEFAULT false,
      approved_by     TEXT,
      approved_at     TIMESTAMP,
      docno           INTEGER,
      is_deleted      BOOLEAN DEFAULT false,
      deleted_by      TEXT,
      deleted_at      TIMESTAMP,
      created_by      TEXT,
      created_at      TIMESTAMP DEFAULT NOW(),
      updated_by      TEXT,
      updated_at      TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_shortage_itemdcode ON ${T.SHORTAGE}(itemdcode) WHERE is_deleted = false;
    CREATE INDEX IF NOT EXISTS idx_shortage_month ON ${T.SHORTAGE}(month) WHERE is_deleted = false;
    CREATE INDEX IF NOT EXISTS idx_shortage_approved ON ${T.SHORTAGE}(approved) WHERE is_deleted = false;
  `);

  // status / docno may be missing on older DBs — patch columns first, then their indexes
  await patchTableSchema(dbQuery, T.SHORTAGE, {
    columns: [
      patchCol("grpname", "VARCHAR(120)"),
      patchCol("docno", "INTEGER"),
      patchCol("status", "SMALLINT NOT NULL DEFAULT 0"),
    ],
    indexes: [
      `CREATE INDEX IF NOT EXISTS idx_shortage_status ON ${T.SHORTAGE}(status) WHERE is_deleted = false`,
      `CREATE INDEX IF NOT EXISTS idx_shortage_docno ON ${T.SHORTAGE}(docno) WHERE is_deleted = false AND docno IS NOT NULL`,
    ],
  });
}
