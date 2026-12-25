import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { IMS_TABLES, MST_TABLES, PRODUCTION_TABLES, PURCHASE_TABLES } from "../../../../../config/db/dbTables.js";
import { SHORTAGE_STATUS, appendRemark, shortageStatusText } from "../../../../ims/modules/shortage/shortageStatus.js";
import { SHORTAGE_LIST_TYPES } from "../../shortage/shortage.config.js";
import { PURCHASE_GROUP_NAME } from "../../../lib/config/groupFilter.js";

/**
 * Purchase schedule — DB layer.
 *   Accept   → pur_bop_shortage pending (1) + lines accepted (2) with its docno
 *   Reject   → lines reject (3), docno cleared → back to IMS
 *   Save     → pur_bop_shortage running (2)
 *   Complete → pur_bop_shortage complete (3) + lines complete (5)
 *   Delete   → pur_bop_shortage isdel + lines back to approved (1), docno cleared
 */

const BOP_SHORTAGE = PURCHASE_TABLES.BOP_SHORTAGE;
const SHORTAGE = IMS_TABLES.SHORTAGE;

export const SCH_STATUS = { PENDING: 1, RUNNING: 2, COMPLETE: 3 };
const SCH_TEXT = { 1: "pending", 2: "running", 3: "complete" };

/** Same lock key as Production nextDocno → prod_jc, mjcnew and pur_bop_shortage share one docno series. */
const DOCNO_LOCK_KEY = 42007001;

/** BOP lines of the list types in the month range. $1 group · $2 types · $3 from · $4 to. */
const BOP_LINES = `
  s.is_deleted = false
  AND LOWER(TRIM(COALESCE(s.grpname, ''))) = LOWER($1)
  AND s.type = ANY($2::text[])
  AND ($3::date IS NULL OR s.month >= $3::date)
  AND ($4::date IS NULL OR s.month <= $4::date)`;

/** New Shortage › Decision (Cancelled in the UI = rejected). */
const DECISION_WHERE = {
  pending: `s.statuscode = ${SHORTAGE_STATUS.APPROVED} AND s.docno IS NULL`,
  accepted: `s.statuscode IN (${SHORTAGE_STATUS.ACCEPTED}, ${SHORTAGE_STATUS.COMPLETE}) AND EXISTS (SELECT 1 FROM ${BOP_SHORTAGE} c WHERE c.docno = s.docno)`,
  rejected: `s.statuscode = ${SHORTAGE_STATUS.REJECTED}`,
};

function bopParams(fromDate, toDate) {
  return [PURCHASE_GROUP_NAME, SHORTAGE_LIST_TYPES, fromDate || null, toDate || null];
}

async function nextDocno(client) {
  await client.query(`SELECT pg_advisory_xact_lock($1)`, [DOCNO_LOCK_KEY]);
  const { rows } = await client.query(
    `SELECT GREATEST(
       COALESCE((SELECT MAX(docno) FROM ${PRODUCTION_TABLES.JC}), 0),
       COALESCE((SELECT MAX(docno) FROM ${PRODUCTION_TABLES.MJCNEW}), 0),
       COALESCE((SELECT MAX(docno) FROM ${BOP_SHORTAGE}), 0)
     ) + 1 AS docno`
  );
  return Number(rows[0].docno);
}

/** Lock the lines of these items for one decision (inside a transaction). */
async function lockLines(client, decision, itemdcodes, fromDate, toDate) {
  const { rows } = await client.query(
    `SELECT s.id, s.qty, s.month, s.remarks
     FROM ${SHORTAGE} s
     WHERE ${BOP_LINES} AND ${DECISION_WHERE[decision]} AND s.itemdcode = ANY($5::int[])
     ORDER BY s.id
     FOR UPDATE`,
    [...bopParams(fromDate, toDate), itemdcodes]
  );
  return rows;
}

/** Set one line's status and add a remark history entry. `extraSql` = more SET parts ($6 …). */
async function setLineStatus(client, line, { code, remark, user, extraSql = "", extraValues = [] }) {
  const remarks = appendRemark(line.remarks, { remark: remark || "", status: code, by: user });
  await client.query(
    `UPDATE ${SHORTAGE}
     SET statuscode = $2, status = $3, remarks = $4::jsonb, updated_by = $5, updated_at = NOW()${extraSql}
     WHERE id = $1`,
    [line.id, code, shortageStatusText(code), JSON.stringify(remarks), user, ...extraValues]
  );
}

/** New Shortage — one row per item (+ docno when accepted). */
export async function listNewShortage({ decision = "pending", fromDate, toDate, openOnly = false }) {
  let where = DECISION_WHERE[decision] || DECISION_WHERE.pending;
  // Default view: Complete lines leave the list
  if (openOnly) where = `${where} AND s.statuscode <> ${SHORTAGE_STATUS.COMPLETE}`;
  return dbQuery(
    `SELECT s.itemdcode,
            s.docno,
            MAX(s.itemcode) AS itemcode,
            MAX(s.grpname) AS grpname,
            MAX(s.month) AS month,
            MIN(s.month) AS oldest_month,
            SUM(s.qty)::float AS qty,
            COUNT(*)::int AS entry_count,
            array_agg(s.id ORDER BY s.id) AS shortage_ids,
            MAX(s.approved_at) AS approved_at,
            (array_agg(s.remarks ORDER BY s.updated_at DESC NULLS LAST))[1] AS remarks
     FROM ${SHORTAGE} s
     WHERE ${BOP_LINES} AND ${where}
     GROUP BY s.itemdcode, s.docno
     ORDER BY s.itemdcode, s.docno`,
    bopParams(fromDate, toDate)
  );
}

/**
 * Accept → one pur_bop_shortage row per prime item (qty = entered qty, else sum of the lines; month = latest).
 * groups = [{ primeKey: 47 (HW008), itemdcodes: [47, 19233 (HW008TW)], qty: null }]
 */
export async function acceptItems({ groups, fromDate, toDate, remark, user }) {
  return withTransaction(async (client) => {
    const docnos = [];
    for (const group of groups) {
      const lines = await lockLines(client, "pending", group.itemdcodes, fromDate, toDate);
      if (!lines.length) continue;

      let qty = 0;
      let month = null;
      for (const line of lines) {
        qty += Number(line.qty) || 0;
        if (!month || line.month > month) month = line.month;
      }
      if (group.qty) qty = group.qty; // qty changed in the Accept drawer

      const docno = await nextDocno(client);
      await client.query(
        `INSERT INTO ${BOP_SHORTAGE} (docno, itemdcode, month, qty, status, statuscode, userc, datec, isapp, usera, datea)
         VALUES ($1, $2, date_trunc('month', $3::date)::date, $4, $5, $6, $7, NOW(), true, $7, NOW())`,
        [docno, group.primeKey, month, qty, SCH_TEXT[SCH_STATUS.PENDING], SCH_STATUS.PENDING, user]
      );
      for (const line of lines) {
        await setLineStatus(client, line, { code: SHORTAGE_STATUS.ACCEPTED, remark, user, extraSql: ", docno = $6", extraValues: [docno] });
      }
      docnos.push(docno);
    }
    return docnos;
  });
}

/** Reject → lines reject (3), docno + approval cleared. Returns the line count. */
export async function rejectItems({ itemdcodes, fromDate, toDate, remark, user }) {
  return withTransaction(async (client) => {
    const lines = await lockLines(client, "pending", itemdcodes, fromDate, toDate);
    for (const line of lines) {
      await setLineStatus(client, line, {
        code: SHORTAGE_STATUS.REJECTED,
        remark,
        user,
        extraSql: ", docno = NULL, approved_by = NULL, approved_at = NULL",
      });
    }
    return lines.length;
  });
}

/** Delete a Cancelled item → its rejected lines back to approved (Accept / Reject again). Returns the line count. */
export async function resetRejectedItems({ itemdcodes, fromDate, toDate, user }) {
  return withTransaction(async (client) => {
    const lines = await lockLines(client, "rejected", itemdcodes, fromDate, toDate);
    for (const line of lines) {
      await setLineStatus(client, line, { code: SHORTAGE_STATUS.APPROVED, remark: "Moved back to pending", user });
    }
    return lines.length;
  });
}

/**
 * Schedules (statuscode null = all) with Items (Qty): [{ itemdcode: 47, item_code: "HW008", qty: 1198159 }, …].
 * openOnly (Default view, All Status) → Complete schedules leave the list.
 */
export async function listSchedules({ statuscode = null, fromDate, toDate, openOnly = false }) {
  return dbQuery(
    `SELECT c.*,
            (SELECT COUNT(*)::int FROM ${SHORTAGE} s WHERE s.docno = c.docno AND s.is_deleted = false) AS entry_count,
            (SELECT COALESCE(json_agg(json_build_object('itemdcode', x.itemdcode, 'item_code', x.itemcode, 'qty', x.qty) ORDER BY x.itemcode), '[]'::json)
             FROM (SELECT s.itemdcode, MAX(s.itemcode) AS itemcode, SUM(s.qty)::float AS qty FROM ${SHORTAGE} s
                   WHERE s.docno = c.docno AND s.is_deleted = false GROUP BY s.itemdcode) x) AS items
     FROM ${BOP_SHORTAGE} c
     WHERE c.isdel = false
       AND ($1::smallint IS NULL OR c.statuscode = $1)
       AND ($4::boolean = false OR c.statuscode <> ${SCH_STATUS.COMPLETE})
       AND ($2::date IS NULL OR c.month >= $2::date)
       AND ($3::date IS NULL OR c.month <= $3::date)
     ORDER BY c.docno DESC`,
    [statuscode, fromDate || null, toDate || null, Boolean(openOnly)]
  );
}

export async function findSchedule(docno) {
  const [row] = await dbQuery(`SELECT * FROM ${BOP_SHORTAGE} WHERE docno = $1 AND isdel = false`, [docno]);
  return row || null;
}

/** Save → running. Only a pending / running row; returns the row or null. */
export async function saveSchedule({ docno, schdate, schqty, remarks, user }) {
  const [row] = await dbQuery(
    `UPDATE ${BOP_SHORTAGE}
     SET schdate = $2, schqty = $3, remarks = $4, status = $5, statuscode = $6, usere = $7, datee = NOW()
     WHERE docno = $1 AND isdel = false AND statuscode IN (${SCH_STATUS.PENDING}, ${SCH_STATUS.RUNNING})
     RETURNING *`,
    [docno, schdate, schqty, remarks, SCH_TEXT[SCH_STATUS.RUNNING], SCH_STATUS.RUNNING, user]
  );
  return row || null;
}

/** Complete a running schedule + its accepted lines. Returns the row or null. */
export async function completeSchedule({ docno, user }) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE ${BOP_SHORTAGE}
       SET status = $2, statuscode = $3, usere = $4, datee = NOW()
       WHERE docno = $1 AND isdel = false AND statuscode = ${SCH_STATUS.RUNNING}
       RETURNING *`,
      [docno, SCH_TEXT[SCH_STATUS.COMPLETE], SCH_STATUS.COMPLETE, user]
    );
    if (!rows.length) return null;
    await client.query(
      `UPDATE ${SHORTAGE} SET statuscode = $2, status = $3
       WHERE docno = $1 AND is_deleted = false AND statuscode = ${SHORTAGE_STATUS.ACCEPTED}`,
      [docno, SHORTAGE_STATUS.COMPLETE, shortageStatusText(SHORTAGE_STATUS.COMPLETE)]
    );
    return rows[0];
  });
}

/** Delete a pending / running schedule → its lines back to New Shortage. Returns the row or null. */
export async function deleteSchedule({ docno, user }) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE ${BOP_SHORTAGE}
       SET isdel = true, userd = $2, dated = NOW()
       WHERE docno = $1 AND isdel = false AND statuscode <> ${SCH_STATUS.COMPLETE}
       RETURNING *`,
      [docno, user]
    );
    if (!rows.length) return null;
    await client.query(
      `UPDATE ${SHORTAGE} SET statuscode = $2, status = $3, docno = NULL
       WHERE docno = $1 AND is_deleted = false`,
      [docno, SHORTAGE_STATUS.APPROVED, shortageStatusText(SHORTAGE_STATUS.APPROVED)]
    );
    return rows[0];
  });
}

export async function listScheduleActivity(docno) {
  return dbQuery(
    `SELECT id, user_name, action_type, description, log_data, created_at
     FROM ${MST_TABLES.ACTIVITY_LOGS}
     WHERE entity = 'purchase_bop_shortage' AND entity_id = $1
     ORDER BY created_at DESC, id DESC
     LIMIT 200`,
    [String(docno)]
  );
}
