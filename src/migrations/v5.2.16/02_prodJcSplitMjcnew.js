/**
 * Split old prod_jc (job card + accept stub in one table) into:
 *   mjcnew  = job card (numbered rows)
 *   prod_jc = accept row per old row, same docno → ims_shortage.docno links stay
 *
 * Runs only while prod_jc is old (is_deleted, no isdel) or prod_jc_old is left over.
 * Needs ims_shortage.statuscode → runs after 01_shortageStatusCode.js.
 */
import dbQuery, { withTransaction } from "../../config/db/db.js";
import { IMS_TABLES, PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { columnExists, tableExists } from "../../config/db/ensureDbColumns.js";
import { shortageNotCancelledSql } from "../../apps/ims/modules/shortage/shortageStatus.js";
import { createMjcnewTable } from "../../apps/production/lib/config/tables/jc/mjcnew.table.js";
import { createJobCardTable } from "../../apps/production/lib/config/tables/jc/jc.table.js";

const OLD = `${T.JC}_old`;
const PLAN_FK = "prod_plan_pjobcardno_fkey";
/** Old row has a job card number → it is a real job card. */
const NUMBERED = `NULLIF(TRIM(COALESCE(o.pjobcardno, '')), '') IS NOT NULL`;

/** Step 1 — numbered rows → mjcnew, then rename prod_jc → prod_jc_old (indexes too, so names are free). */
async function moveOldAside(client) {
  await client.query(`
    INSERT INTO ${T.MJCNEW}
      (docno, pjobcardno, jobcarddt, jobcardno, jcseriescode, fyid, itemdcode, planqty,
       status, statuscode, remarks, userc, datec, usere, datee, isapp, usera, datea, isdel, userd, dated)
    SELECT docno, pjobcardno, COALESCE(jobcarddt, created_at::date, CURRENT_DATE), jobcardno,
           COALESCE(jcseriescode, 30), fyid, itemdcode, planqty,
           COALESCE(status, 'Pending'), COALESCE(status_code, 1), remarks,
           created_by, created_at, updated_by, updated_at,
           COALESCE(approved, false), approved_by, approved_at,
           COALESCE(is_deleted, false), deleted_by, deleted_at
    FROM ${T.JC} o
    WHERE ${NUMBERED}
    ON CONFLICT (docno) DO NOTHING`);

  await client.query(`ALTER TABLE IF EXISTS ${T.PLAN} DROP CONSTRAINT IF EXISTS ${PLAN_FK}`);
  await client.query(`ALTER TABLE ${T.JC} RENAME TO ${OLD}`);

  const { rows } = await client.query(`SELECT indexname FROM pg_indexes WHERE tablename = $1`, [OLD]);
  for (const row of rows) {
    await client.query(`ALTER INDEX "${row.indexname}" RENAME TO "${row.indexname}_old"`);
  }
}

/** Step 2 — one accept row per old row on the new prod_jc, plan FK → mjcnew, drop prod_jc_old. */
async function fillAccepts(client) {
  const lines = `FROM ${IMS_TABLES.SHORTAGE} s WHERE s.docno = o.docno AND COALESCE(s.is_deleted, false) = false`;

  await client.query(`
    INSERT INTO ${T.JC}
      (docno, itemdcode, month, qty, mjcdocno, status, statuscode, remarks,
       toola, toolr, usert, datet, userc, datec, usere, datee, isapp, usera, datea, isdel, userd, dated)
    SELECT o.docno, o.itemdcode,
           COALESCE((SELECT date_trunc('month', MAX(s.month))::date ${lines}),
                    date_trunc('month', COALESCE(o.created_at, NOW()))::date),
           COALESCE((SELECT SUM(s.qty) ${lines} AND ${shortageNotCancelledSql("s")}), o.planqty, 0),
           CASE WHEN ${NUMBERED} THEN o.docno END,
           CASE WHEN ${NUMBERED} THEN 'Linked' ELSE 'Pending' END,
           CASE WHEN ${NUMBERED} THEN 2 ELSE 1 END,
           CASE WHEN ${NUMBERED} THEN NULL ELSE o.remarks END,
           o.tooling_approved, o.tooling_remark, o.tooling_by, o.tooling_at,
           o.created_by, o.created_at, o.updated_by, o.updated_at,
           true, o.created_by, o.created_at,
           COALESCE(o.is_deleted, false), o.deleted_by, o.deleted_at
    FROM ${OLD} o
    ON CONFLICT (docno) DO NOTHING`);

  const plan = await client.query(`SELECT to_regclass($1) AS tbl`, [T.PLAN]);
  if (plan.rows[0].tbl) {
    await client.query(`ALTER TABLE ${T.PLAN} DROP CONSTRAINT IF EXISTS ${PLAN_FK}`);
    await client.query(`
      ALTER TABLE ${T.PLAN} ADD CONSTRAINT ${PLAN_FK}
        FOREIGN KEY (pjobcardno) REFERENCES ${T.MJCNEW}(pjobcardno) ON DELETE CASCADE`);
  }
  await client.query(`DROP TABLE ${OLD}`);
}

export default async function up() {
  const oldShape =
    (await tableExists(dbQuery, T.JC)) &&
    (await columnExists(dbQuery, T.JC, "is_deleted")) &&
    !(await columnExists(dbQuery, T.JC, "isdel"));

  if (oldShape) {
    await createMjcnewTable();
    await withTransaction(moveOldAside);
  }
  // Also resumes a crash between the two steps (prod_jc_old still there).
  if (await tableExists(dbQuery, OLD)) {
    await createJobCardTable();
    await withTransaction(fillAccepts);
  }
}
