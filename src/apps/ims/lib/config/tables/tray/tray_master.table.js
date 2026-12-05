import dbQuery from "../../../../../../config/db/db.js";
import { IMS_TABLES as T } from "../../../../../../config/db/dbTables.js";
import { columnExists, dropColumnIfExists, patchCol, patchTableSchema, renameColumnIfExists } from "../../../../../../config/db/ensureDbColumns.js";

/**
 * ims_tray_master — shared tray table.
 * PRD live bins need: locid (was lid), aqty (was qty), mqty, entrytype, ref, pjobcardno.
 */
export async function createTrayMasterTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.TRAY_MASTER} (
      id             SERIAL PRIMARY KEY,
      code           VARCHAR(100) NOT NULL UNIQUE,
      type           VARCHAR(20) NOT NULL,
      serial_number  INTEGER NOT NULL,
      batch_id       INTEGER NOT NULL REFERENCES ${T.TRAY_BATCH}(id),
      letter         VARCHAR(20),
      weight         NUMERIC(14, 3),
      status         VARCHAR(20) NOT NULL DEFAULT 'active',
      box_uid        INTEGER REFERENCES ${T.BOX_TABLE}(box_uid) ON DELETE SET NULL,
      pjobcardno     VARCHAR(50),
      entrytype      VARCHAR(30),
      ref            VARCHAR(50),
      aqty           NUMERIC(14, 3),
      mqty           NUMERIC(14, 3),
      locid          INTEGER,
      updated_by     TEXT,
      updated_at     TIMESTAMP DEFAULT NOW()
    );

    CREATE INDEX IF NOT EXISTS tray_master_batch_idx ON ${T.TRAY_MASTER} (batch_id);
    CREATE INDEX IF NOT EXISTS tray_master_status_idx ON ${T.TRAY_MASTER} (status);
    CREATE INDEX IF NOT EXISTS idx_tray_master_box_uid ON ${T.TRAY_MASTER}(box_uid) WHERE box_uid IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS tray_master_type_serial_legacy_uq
      ON ${T.TRAY_MASTER} (type, serial_number)
      WHERE letter IS NULL OR BTRIM(letter) = '';
    CREATE UNIQUE INDEX IF NOT EXISTS tray_master_type_letter_serial_uq
      ON ${T.TRAY_MASTER} (type, letter, serial_number)
      WHERE letter IS NOT NULL AND BTRIM(letter) <> '';
  `);

  // PRD: old names → new (safe if already renamed)
  await renameColumnIfExists(dbQuery, T.TRAY_MASTER, "job_card_no", "pjobcardno");
  await renameColumnIfExists(dbQuery, T.TRAY_MASTER, "location_id", "lid");
  await renameColumnIfExists(dbQuery, T.TRAY_MASTER, "lid", "locid");

  await patchTableSchema(dbQuery, T.TRAY_MASTER, {
    columns: [
      patchCol("pjobcardno", "VARCHAR(50)"),
      patchCol("entrytype", "VARCHAR(30)"),
      patchCol("ref", "VARCHAR(50)"),
      patchCol("aqty", "NUMERIC(14, 3)"),
      patchCol("mqty", "NUMERIC(14, 3)"),
      patchCol("locid", "INTEGER"),
    ],
    indexes: [
      `CREATE INDEX IF NOT EXISTS tray_master_pjobcardno_idx ON ${T.TRAY_MASTER} (pjobcardno) WHERE pjobcardno IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS tray_master_locid_idx ON ${T.TRAY_MASTER} (locid) WHERE locid IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS tray_master_entrytype_idx ON ${T.TRAY_MASTER} (entrytype) WHERE entrytype IS NOT NULL`,
    ],
  });

  // qty → aqty (keep value), drop qty
  if (await columnExists(dbQuery, T.TRAY_MASTER, "qty")) {
    await dbQuery(
      `UPDATE ${T.TRAY_MASTER}
       SET aqty = qty
       WHERE aqty IS NULL AND qty IS NOT NULL`
    );
    await dropColumnIfExists(dbQuery, T.TRAY_MASTER, "qty");
  }
}
