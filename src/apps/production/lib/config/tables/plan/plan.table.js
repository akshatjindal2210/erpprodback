import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T, ENGINEERING_TABLES as E } from "../../../../../../config/db/dbTables.js";
import { ensureColumns, ensureIndexes, patchCol } from "../../../../../../config/db/ensureDbColumns.js";

/**
 * prod_plan — final short schema (CREATE only).
 * Live underscore / long-name cleanup → migrations/v5.2.10/prodPlanShortColumns.js
 * Idle create/authorize audit drop → migrations/v5.2.10/prodPlanDropIdleAudit.js
 *
 * rmitemdcode · rmqty · seq · actstart · actend
 * audit kept: usere/datee (Board edits). No userc/datec/usera/datea.
 * API still aliases snake keys in plan.model.js (rm_itemdcode, queue_seq, …).
 */
export async function createProdPlanTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.PLAN} (
      docno         SERIAL PRIMARY KEY,
      pjobcardno    VARCHAR(30) NOT NULL REFERENCES ${T.MJCNEW}(pjobcardno) ON DELETE CASCADE,
      proccode      INTEGER NOT NULL REFERENCES ${E.PROCESS_MASTER}(proccode),
      maccode       INTEGER REFERENCES ${E.MACHINE_MASTER}(maccode),
      stageno       INTEGER,
      status        VARCHAR(20) NOT NULL DEFAULT 'planning',
      rmitemdcode   INTEGER,
      rmqty         NUMERIC,
      seq           NUMERIC,
      setupmin      INTEGER,
      runmin        INTEGER,
      actstart      TIMESTAMPTZ,
      actend        TIMESTAMPTZ,
      datee         TIMESTAMPTZ,
      usere         VARCHAR(100)
    )
  `);

  await ensureColumns(dbQuery, T.PLAN, [
    patchCol("stageno", "INTEGER"),
    patchCol("rmitemdcode", "INTEGER"),
    patchCol("rmqty", "NUMERIC"),
    patchCol("seq", "NUMERIC"),
    patchCol("setupmin", "INTEGER"),
    patchCol("runmin", "INTEGER"),
    patchCol("actstart", "TIMESTAMPTZ"),
    patchCol("actend", "TIMESTAMPTZ"),
    patchCol("datee", "TIMESTAMPTZ"),
    patchCol("usere", "VARCHAR(100)"),
  ]);

  await ensureIndexes(dbQuery, [
    // One row per JC + stage + process + machine: the same process may repeat in another stage
    // (Engineering setting eng_repeat_mid_process). Create the new index first, then drop the old
    // stage-less one (prod_plan_uq) — old rows are already unique, so this never fails.
    `CREATE UNIQUE INDEX IF NOT EXISTS prod_plan_stage_uq ON ${T.PLAN} (pjobcardno, COALESCE(stageno, 0), proccode, COALESCE(maccode, 0))`,
    `DROP INDEX IF EXISTS prod_plan_uq`,
    `CREATE INDEX IF NOT EXISTS prod_plan_pjc_idx ON ${T.PLAN} (pjobcardno)`,
    `CREATE INDEX IF NOT EXISTS prod_plan_mac_seq_idx ON ${T.PLAN} (maccode, seq)`,
    // M/C live load: open lines by machine (status stored lowercase)
    `CREATE INDEX IF NOT EXISTS prod_plan_mac_status_idx ON ${T.PLAN} (maccode, status)`,
  ]);
}
