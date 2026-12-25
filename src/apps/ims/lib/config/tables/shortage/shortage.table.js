import dbQuery from "../../../../../../config/db/db.js";
import { patchTableSchema, patchCol } from "../../../../../../config/db/ensureDbColumns.js";
import { IMS_TABLES as T } from "../../../../../../config/db/dbTables.js";

/**
 * statuscode: 0 pending · 1 approved · 2 accepted · 3 reject · 4 cancel · 5 complete
 * status:     same state as text ("pending", "approved", …) — see shortageStatus.js
 * approved_by / approved_at: who approved and when (no approved true/false column)
 * remarks: JSONB [{ remark, status, by, at }, ...] — append only, UI shows latest
 *
 * Old DBs (status SMALLINT + approved) are converted by migrations/v5.2.16/01_shortageStatusCode.js.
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
      status          VARCHAR(20) NOT NULL DEFAULT 'pending',
      statuscode      SMALLINT NOT NULL DEFAULT 0,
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
  `);

  // Columns may be missing on older DBs — patch columns first, then their indexes
  await patchTableSchema(dbQuery, T.SHORTAGE, {
    columns: [
      patchCol("grpname", "VARCHAR(120)"),
      patchCol("docno", "INTEGER"),
      patchCol("statuscode", "SMALLINT NOT NULL DEFAULT 0"),
    ],
    indexes: [
      `CREATE INDEX IF NOT EXISTS idx_shortage_statuscode ON ${T.SHORTAGE}(statuscode) WHERE is_deleted = false`,
      `CREATE INDEX IF NOT EXISTS idx_shortage_docno ON ${T.SHORTAGE}(docno) WHERE is_deleted = false AND docno IS NOT NULL`,
    ],
  });
}
