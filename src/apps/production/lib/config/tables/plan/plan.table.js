import dbQuery from "../../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T, ENGINEERING_TABLES as E } from "../../../../../../config/db/dbTables.js";
import { ensureColumns, ensureIndexes, patchCol, renameColumnIfExists } from "../../../../../../config/db/ensureDbColumns.js";

/** prod_plan — process+machine on a JC. audit datec/userc · datee/usere · datea/usera */

/** Legacy prod_job_card_plan / long names → current short schema. Safe on every boot. */
export async function patchProdPlanColumns(query = dbQuery) {
  await renameColumnIfExists(query, T.PLAN, "queue_seq", "seq");
  await renameColumnIfExists(query, T.PLAN, "rm_itemdcode", "rmitemdcode");
  await renameColumnIfExists(query, T.PLAN, "rm_qty", "rmqty");
  await renameColumnIfExists(query, T.PLAN, "stage_no", "stageno");
  await renameColumnIfExists(query, T.PLAN, "created_at", "datec");
  await renameColumnIfExists(query, T.PLAN, "created_by", "userc");
  await renameColumnIfExists(query, T.PLAN, "updated_at", "datee");
  await renameColumnIfExists(query, T.PLAN, "updated_by", "usere");

  await ensureColumns(query, T.PLAN, [
    patchCol("seq", "NUMERIC"),
    patchCol("rmitemdcode", "INTEGER"),
    patchCol("rmqty", "NUMERIC"),
    patchCol("stageno", "INTEGER"),
    patchCol("setupmin", "INTEGER"),
    patchCol("runmin", "INTEGER"),
    patchCol("actstart", "TIMESTAMPTZ"),
    patchCol("actend", "TIMESTAMPTZ"),
    patchCol("datec", "TIMESTAMPTZ DEFAULT NOW()"),
    patchCol("userc", "VARCHAR(100)"),
    patchCol("datee", "TIMESTAMPTZ"),
    patchCol("usere", "VARCHAR(100)"),
    patchCol("datea", "TIMESTAMPTZ"),
    patchCol("usera", "VARCHAR(100)"),
  ]);
}

export async function createProdPlanTable() {
  await dbQuery(`
    CREATE TABLE IF NOT EXISTS ${T.PLAN} (
      docno         SERIAL PRIMARY KEY,
      pjobcardno    VARCHAR(30) NOT NULL REFERENCES ${T.JC}(pjobcardno) ON DELETE CASCADE,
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
      datea         TIMESTAMPTZ,
      usera         VARCHAR(100),
      datec         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      userc         VARCHAR(100),
      datee         TIMESTAMPTZ,
      usere         VARCHAR(100)
    )
  `);

  await patchProdPlanColumns(dbQuery);

  await ensureIndexes(dbQuery, [
    `CREATE UNIQUE INDEX IF NOT EXISTS prod_plan_uq ON ${T.PLAN} (pjobcardno, proccode, COALESCE(maccode, 0))`,
    `CREATE INDEX IF NOT EXISTS prod_plan_pjc_idx ON ${T.PLAN} (pjobcardno)`,
    `CREATE INDEX IF NOT EXISTS prod_plan_mac_seq_idx ON ${T.PLAN} (maccode, seq)`,
  ]);
}