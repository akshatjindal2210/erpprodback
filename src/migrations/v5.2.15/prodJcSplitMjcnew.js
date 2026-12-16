/**
 * prod_jc split — old `prod_jc` held the job card AND the accept stub (is_deleted / status_code / approved …).
 * Now: `mjcnew` = job card register, `prod_jc` = accept / pending register (isdel / statuscode / mjcdocno …).
 *
 * Runs only while an old-shape prod_jc (is_deleted, no isdel) or a left-over prod_jc_old exists. Two steps,
 * each one transaction; a crash between them resumes from prod_jc_old on the next boot (no data lost):
 *   1. moveOldAside — numbered rows (pjobcardno set) → mjcnew (same docno); old prod_plan FK dropped;
 *                     prod_jc renamed to prod_jc_old (its indexes too, so the new table can use the names)
 *   2. fillAccepts  — new prod_jc (createJobCardTable) gets one accept row per old row, SAME docno so
 *                     ims_shortage.docno links stay: numbered → mjcdocno = docno; stub → pending.
 *                     qty / month from the shortage lines; tooling_* → toola / toolr / usert / datet.
 *                     prod_plan.pjobcardno FK → mjcnew; prod_jc_old dropped.
 */
import dbQuery, { withTransaction } from "../../config/db/db.js";
import { IMS_TABLES, PRODUCTION_TABLES as T } from "../../config/db/dbTables.js";
import { columnExists, tableExists } from "../../config/db/ensureDbColumns.js";
import { shortageNotCancelledSql } from "../../apps/ims/modules/shortage/shortageStatus.js";
import { createMjcnewTable } from "../../apps/production/lib/config/tables/jc/mjcnew.table.js";
import { createJobCardTable } from "../../apps/production/lib/config/tables/jc/jc.table.js";

const OLD = `${T.JC}_old`;
const NUMBERED = `NULLIF(TRIM(COALESCE(o.pjobcardno, '')), '') IS NOT NULL`;
const PLAN_FK = "prod_plan_pjobcardno_fkey";

const planExists = async (client) =>
  (await client.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [T.PLAN])).rows[0]?.ok;

/** Step 1 — copy job cards to mjcnew, then set the old table aside as prod_jc_old. */
export async function moveOldAside(client) {
  await client.query(`
    INSERT INTO ${T.MJCNEW}
      (docno, pjobcardno, jobcarddt, jobcardno, jcseriescode, fyid, itemdcode, planqty,
       status, statuscode, remarks, userc, datec, usere, datee, isapp, usera, datea, isdel, userd, dated)
    SELECT docno, pjobcardno, jobcarddt, jobcardno, jcseriescode, fyid, itemdcode, planqty,
           status, COALESCE(status_code, 1), remarks, created_by, created_at, updated_by, updated_at,
           COALESCE(approved, false), approved_by, approved_at, COALESCE(is_deleted, false), deleted_by, deleted_at
    FROM ${T.JC} o
    WHERE ${NUMBERED}
    ON CONFLICT (docno) DO NOTHING`);

  if (await planExists(client)) await client.query(`ALTER TABLE ${T.PLAN} DROP CONSTRAINT IF EXISTS ${PLAN_FK}`);
  await client.query(`ALTER TABLE ${T.JC} RENAME TO ${OLD}`);
  const { rows } = await client.query(
    `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1`,
    [OLD]
  );
  for (const { indexname } of rows) await client.query(`ALTER INDEX "${indexname}" RENAME TO "${indexname}_old"`);
}

/** Step 2 — accept rows on the new prod_jc (same docno), plan FK → mjcnew, drop prod_jc_old. */
export async function fillAccepts(client) {
  const linesOf = `FROM ${IMS_TABLES.SHORTAGE} s WHERE s.docno = o.docno AND COALESCE(s.is_deleted, false) = false`;
  await client.query(`
    INSERT INTO ${T.JC}
      (docno, itemdcode, month, qty, mjcdocno, status, statuscode, remarks,
       toola, toolr, usert, datet, userc, datec, usere, datee, isapp, usera, datea, isdel, userd, dated)
    SELECT o.docno, o.itemdcode,
           COALESCE((SELECT date_trunc('month', MAX(s.month))::date ${linesOf}),
                    date_trunc('month', COALESCE(o.created_at, NOW()))::date),
           COALESCE((SELECT SUM(s.qty) ${linesOf} AND ${shortageNotCancelledSql("s")}), o.planqty, 0),
           CASE WHEN ${NUMBERED} THEN o.docno END,
           CASE WHEN ${NUMBERED} THEN 'JC Created' ELSE 'Pending' END,
           CASE WHEN ${NUMBERED} THEN 2 ELSE 1 END,
           CASE WHEN ${NUMBERED} THEN NULL ELSE o.remarks END,
           o.tooling_approved, o.tooling_remark, o.tooling_by, o.tooling_at,
           o.created_by, o.created_at, o.updated_by, o.updated_at,
           true, o.created_by, o.created_at,
           COALESCE(o.is_deleted, false), o.deleted_by, o.deleted_at
    FROM ${OLD} o
    ON CONFLICT (docno) DO NOTHING`);

  if (await planExists(client)) {
    await client.query(`ALTER TABLE ${T.PLAN} DROP CONSTRAINT IF EXISTS ${PLAN_FK}`);
    await client.query(
      `ALTER TABLE ${T.PLAN} ADD CONSTRAINT ${PLAN_FK}
         FOREIGN KEY (pjobcardno) REFERENCES ${T.MJCNEW}(pjobcardno) ON DELETE CASCADE`
    );
  }
  await client.query(`DROP TABLE ${OLD}`);
}

export default async function up() {
  const legacy =
    (await tableExists(dbQuery, T.JC)) &&
    (await columnExists(dbQuery, T.JC, "is_deleted")) &&
    !(await columnExists(dbQuery, T.JC, "isdel"));
  if (legacy) {
    await createMjcnewTable();
    await withTransaction(moveOldAside);
  }
  if (await tableExists(dbQuery, OLD)) {
    await createJobCardTable();
    await withTransaction(fillAccepts);
  }
}
