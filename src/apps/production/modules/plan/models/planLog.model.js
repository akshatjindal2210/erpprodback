/**
 * prod_plan_log / prod_plan_mp_log — SQL only.
 * Sessions: Start/Hold/Complete + ts (+ mpdocno) → calendar past / Done.
 * Column min is Extend ledger + Activity Log; past calc ignores it.
 */
import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T, ENGINEERING_TABLES as E } from "../../../../../config/db/dbTables.js";

export async function insertPlanLog(p) {
  const rows = await dbQuery(
    `INSERT INTO ${T.PLAN_LOG}
       (action, plandoc, min, ts, seq, mpdocno, note, oaction, approved, datec, userc)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW(), $10)
     RETURNING docno`,
    [p.action, p.plandoc, p.min, p.ts, p.seq, p.mpdocno, p.note, p.oaction, p.approved, p.userc]
  );
  return rows[0] || null;
}

export async function insertMpLog(p) {
  const rows = await dbQuery(
    `INSERT INTO ${T.PLAN_MP_LOG}
       (action, mpdocno, mac, emp, note, datec, userc)
     VALUES ($1, $2, $3, $4, $5, NOW(), $6)
     RETURNING docno`,
    [p.action, p.mpdocno, p.mac, p.emp, p.note, p.userc]
  );
  return rows[0] || null;
}

/** Update plan log. touchAudit → datea/usera. clearApproved → approved/usera/datea = NULL (undo → pending). */
export async function updatePlanLog(docno, p) {
  const clearApproved = Boolean(p.clearApproved);
  const rows = await dbQuery(
    `UPDATE ${T.PLAN_LOG}
     SET action   = COALESCE($2, action),
         oaction  = COALESCE($3, oaction),
         note     = COALESCE($4, note),
         approved = CASE WHEN $10::boolean THEN NULL ELSE COALESCE($5, approved) END,
         min      = COALESCE($6, min),
         datee    = NOW(),
         usere    = COALESCE($7, usere),
         datea    = CASE
                      WHEN $10::boolean THEN NULL
                      WHEN $8::boolean THEN NOW()
                      ELSE datea
                    END,
         usera    = CASE
                      WHEN $10::boolean THEN NULL
                      WHEN $8::boolean THEN COALESCE($9, usera)
                      ELSE usera
                    END
     WHERE docno = $1
     RETURNING docno`,
    [docno, p.action, p.oaction, p.note, p.approved, p.min, p.usere, !!p.touchAudit, p.usera, clearApproved]
  );
  return rows[0] || null;
}

const PLAN_LOG_JOIN = `
  LEFT JOIN ${T.PLAN} p ON p.docno = l.plandoc
  LEFT JOIN ${E.MACHINE_MASTER} m ON m.maccode = p.maccode AND COALESCE(m.is_deleted, false) = false
  LEFT JOIN ${E.PROCESS_MASTER} pr ON pr.proccode = p.proccode AND COALESCE(pr.is_deleted, false) = false`;

const PLAN_LOG_SELECT = `SELECT l.*, p.pjobcardno, p.maccode, p.stageno, m.macname AS machine_name, pr.procname AS process_name`;

function uniqDocnos(docnos = []) {
  const ids = [];
  for (const d of docnos) {
    const n = Number(d);
    if (n > 0 && !ids.includes(n)) ids.push(n);
  }
  return ids;
}

function toIso(v) {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function dateRangeClause(col, { from, to }, params) {
  const where = [];
  if (from) {
    params.push(from);
    where.push(`${col} >= $${params.length}::date`);
  }
  if (to) {
    params.push(to);
    where.push(`${col} <= $${params.length}::date`);
  }
  return where.length ? `WHERE ${where.join(" AND ")}` : "";
}

export async function findPlanLog(docno) {
  const rows = await dbQuery(
    `${PLAN_LOG_SELECT}
     FROM ${T.PLAN_LOG} l
     ${PLAN_LOG_JOIN}
     WHERE l.docno = $1`,
    [docno]
  );
  return rows[0] || null;
}

/** True if a newer plan-changing log exists on this line (must step back newest first). */
export async function hasLaterPlanChange(plandoc, afterDocno) {
  const planId = Number(plandoc);
  const id = Number(afterDocno);
  if (!(planId > 0) || !(id > 0)) return false;
  const rows = await dbQuery(
    `SELECT docno FROM ${T.PLAN_LOG}
     WHERE plandoc = $1 AND docno > $2
       AND action IN (
         'start', 'complete', 'machine',
         'hold', 'hold_request', 'hold_reject',
         'extend', 'extend_request', 'extend_reject'
       )
     ORDER BY docno ASC LIMIT 1`,
    [planId, id]
  );
  return Boolean(rows?.[0]);
}

/** Hard-delete one log row. Optional `actions` = only those action names. */
export async function deletePlanLog(docno, actions = null) {
  const id = Number(docno);
  if (!(id > 0)) return null;
  if (Array.isArray(actions) && actions.length) {
    const rows = await dbQuery(
      `DELETE FROM ${T.PLAN_LOG} WHERE docno = $1 AND action = ANY($2::text[]) RETURNING docno`,
      [id, actions]
    );
    return rows[0] || null;
  }
  const rows = await dbQuery(`DELETE FROM ${T.PLAN_LOG} WHERE docno = $1 RETURNING docno`, [id]);
  return rows[0] || null;
}

/** Cancel pending Hold / Extend request only. */
export async function deletePendingRequestLog(docno) {
  const id = Number(docno);
  if (!(id > 0)) return null;
  const rows = await dbQuery(
    `DELETE FROM ${T.PLAN_LOG}
     WHERE docno = $1
       AND action IN ('extend_request', 'hold_request')
       AND approved IS NULL
     RETURNING docno`,
    [id]
  );
  return rows[0] || null;
}

export async function listPlanLogRows({ from, to, limit }) {
  const params = [];
  const whereSql = dateRangeClause("l.datec::date", { from, to }, params);
  params.push(limit);
  return dbQuery(
    `${PLAN_LOG_SELECT}
     FROM ${T.PLAN_LOG} l
     ${PLAN_LOG_JOIN}
     ${whereSql}
     ORDER BY l.datec DESC, l.docno DESC
     LIMIT $${params.length}`,
    params
  );
}

export async function listMpLogRows({ from, to, limit }) {
  const params = [];
  const whereSql = dateRangeClause("datec::date", { from, to }, params);
  params.push(limit);
  return dbQuery(
    `SELECT * FROM ${T.PLAN_MP_LOG}
     ${whereSql}
     ORDER BY datec DESC, docno DESC
     LIMIT $${params.length}`,
    params
  );
}

/** Hold badge metrics by plan docno. */
export async function holdMetricsByPlanDocnos(docnos = []) {
  const ids = uniqDocnos(docnos);
  const map = new Map();
  if (!ids.length) return map;

  const rows = await dbQuery(
    `SELECT plandoc,
            COUNT(*)::int AS hold_count,
            MAX(datec) AS hold_since
     FROM ${T.PLAN_LOG}
     WHERE plandoc = ANY($1::int[])
       AND LOWER(action) = 'hold'
     GROUP BY plandoc`,
    [ids]
  );

  for (const r of rows || []) {
    map.set(Number(r.plandoc), {
      hold_count: Number(r.hold_count) || 0,
      hold_since: toIso(r.hold_since),
    });
  }
  return map;
}

/**
 * Start / Complete windows from prod_plan_log — calendar past paint backfill.
 * Keys: plandoc → { first_start, last_complete, last_hold } (ISO or null).
 */
export async function planActWindowsByPlanDocnos(docnos = []) {
  const ids = uniqDocnos(docnos);
  const map = new Map();
  if (!ids.length) return map;

  const rows = await dbQuery(
    `SELECT plandoc,
            MIN(COALESCE(ts, datec)) FILTER (WHERE LOWER(action) = 'start') AS first_start,
            MAX(COALESCE(ts, datec)) FILTER (WHERE LOWER(action) = 'complete') AS last_complete,
            MAX(COALESCE(ts, datec)) FILTER (WHERE LOWER(action) = 'hold') AS last_hold
     FROM ${T.PLAN_LOG}
     WHERE plandoc = ANY($1::int[])
       AND LOWER(action) IN ('start', 'hold', 'complete')
     GROUP BY plandoc`,
    [ids]
  );

  for (const r of rows || []) {
    const id = Number(r.plandoc);
    if (!(id > 0)) continue;
    map.set(id, {
      first_start: toIso(r.first_start),
      last_complete: toIso(r.last_complete),
      last_hold: toIso(r.last_hold),
    });
  }
  return map;
}

/**
 * Chronological Start / Hold / Complete events for calendar run sessions.
 * at = COALESCE(ts, datec) · mpdocno → prod_plan_mp cell.
 * min is returned for Activity Log only — session builders must ignore it.
 */
export async function listRunSessionEventsByPlanDocnos(docnos = []) {
  const ids = uniqDocnos(docnos);
  if (!ids.length) return [];

  const rows = await dbQuery(
    `SELECT l.plandoc,
            p.pjobcardno,
            p.maccode,
            LOWER(l.action) AS action,
            COALESCE(l.ts, l.datec) AS at,
            l.min,
            l.mpdocno,
            mp.plandate AS mp_date,
            mp.shiftno AS mp_shift,
            mp.mac AS mp_mac
     FROM ${T.PLAN_LOG} l
     INNER JOIN ${T.PLAN} p ON p.docno = l.plandoc
     LEFT JOIN ${T.PLAN_MP} mp ON mp.docno = l.mpdocno
     WHERE l.plandoc = ANY($1::int[])
       AND LOWER(l.action) IN ('start', 'hold', 'complete')
       AND COALESCE(l.ts, l.datec) IS NOT NULL
     ORDER BY COALESCE(l.ts, l.datec) ASC, l.docno ASC`,
    [ids]
  );

  return (rows || []).map((r) => {
    const min = r.min != null && r.min !== "" ? Number(r.min) : null;
    const mpDate = r.mp_date ? String(r.mp_date).slice(0, 10) : null;
    const mpShift = r.mp_shift != null ? Number(r.mp_shift) : null;
    return {
      plandoc: Number(r.plandoc) || null,
      pjobcardno: String(r.pjobcardno || "").trim(),
      maccode: Number(r.mp_mac || r.maccode) || null,
      action: String(r.action || "").toLowerCase(),
      at: toIso(r.at),
      min: Number.isFinite(min) ? min : null,
      mpdocno: Number(r.mpdocno) || null,
      mp_date: mpDate && /^\d{4}-\d{2}-\d{2}$/.test(mpDate) ? mpDate : null,
      mp_shift: Number.isFinite(mpShift) && mpShift > 0 ? mpShift : null,
    };
  });
}
