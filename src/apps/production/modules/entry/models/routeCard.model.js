/**
 * Root card reads. Each function is one table (or one join).
 * Shaping and print stay in services/routeCard.service.js.
 */
import dbQuery from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, PRODUCTION_TABLES as T, RMSTORE_TABLES as R } from "../../../../../config/db/dbTables.js";

/** prod_jc by job card number or docno. */
export async function findJobCard(jcId) {
  const [row] = await dbQuery(
    `SELECT docno, pjobcardno, jobcardno, jobcarddt::text AS jobcarddt, itemdcode, planqty
     FROM ${T.JC}
     WHERE COALESCE(is_deleted, false) = false
       AND (UPPER(TRIM(pjobcardno)) = UPPER(TRIM($1)) OR docno::text = TRIM($1))
     LIMIT 1`,
    [String(jcId || "").trim()]
  );
  return row || null;
}

/** prod_plan stages, with process and machine names. */
export async function findPlanRows(pjobcardno) {
  return dbQuery(
    `SELECT p.stageno AS stage_no, p.proccode, p.maccode, p.status, pr.procname AS process_name, m.macname AS machine_name
     FROM ${T.PLAN} p
     LEFT JOIN ${E.PROCESS_MASTER} pr
       ON pr.proccode = p.proccode AND COALESCE(pr.is_deleted, false) = false
     LEFT JOIN ${E.MACHINE_MASTER} m
       ON m.maccode = p.maccode AND COALESCE(m.is_deleted, false) = false
     WHERE p.pjobcardno = $1
     ORDER BY p.stageno NULLS LAST, p.proccode, m.macname NULLS LAST, p.maccode`,
    [pjobcardno]
  );
}

/** Distinct MRN numbers and QC inspector names for coils issued to this job card. */
export async function findCoilHead(pjobcardno) {
  const rows = await dbQuery(
    `SELECT DISTINCT m.mrn_no, q.inspected_by
     FROM ${R.COIL_TABLE} c
     JOIN ${R.OUT_ENTRY} o ON o.out_uid = c.out_uid
     JOIN ${R.MRN} m ON m.uid = c.mrn_uid
     LEFT JOIN LATERAL (
       SELECT NULLIF(TRIM(qc.inspected_by), '') AS inspected_by
       FROM ${R.QC_CHECK} qc
       WHERE COALESCE(qc.is_deleted, false) = false
         AND (
           qc.qc_check_uid = c.qc_uid
           OR LOWER(TRIM(qc.coil_no_uid)) = LOWER(TRIM(c.coil_no_uid))
         )
       ORDER BY (qc.qc_check_uid = c.qc_uid) DESC NULLS LAST, qc.qc_check_uid DESC
       LIMIT 1
     ) q ON true
     WHERE COALESCE(o.is_deleted, false) = false
       AND UPPER(TRIM(o.pjobcardno)) = UPPER(TRIM($1))
       AND m.mrn_no IS NOT NULL
     ORDER BY m.mrn_no, q.inspected_by`,
    [pjobcardno]
  );
  const nums = [];
  const names = [];
  for (const r of rows || []) {
    const n = String(r.mrn_no ?? "").trim();
    if (n && !nums.includes(n)) nums.push(n);
    const name = String(r.inspected_by || "").trim();
    if (name && !names.includes(name)) names.push(name);
  }
  return {
    mrn: nums.length ? nums.join(", ") : null,
    inspector: names.length ? names.join(", ") : null,
  };
}
