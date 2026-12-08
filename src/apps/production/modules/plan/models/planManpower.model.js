/**
 * prod_plan_mp model — one row per machine × date × shift × operator segment.
 * DB clocks: ss (shift start TIME), se (shift end TIME) — snapshotted on save.
 * API row: { m, d, s, i, e, n?, ss?, se? }.
 */
import dbQuery from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E, MST_TABLES, PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { netShiftHours, isShiftActiveOnDate, normalizeActiveDays, classifyShiftKind, sortShiftsByDayStart } from "../../../../core/lib/utils/shift/shiftHours.util.js";
import { getCompanyDayStart } from "../../../../core/configuration/models/appConfig.model.js";

const TABLE = T.PLAN_MP;
const MP_COLS = `docno AS id, mac AS maccode, plandate AS plan_date, shiftno AS shift_no, ss, se, emp AS emp_code, empname AS emp_name`;

export { isShiftActiveOnDate };

/** Active Shift Master rows — hours / overnight / kind; order = production day (day_start). */
export async function listActiveShiftCodes() {
  const [rows, dayStart] = await Promise.all([
    dbQuery(
      `SELECT code, start_time, end_time, lunch, setting_allow, active_days
       FROM ${MST_TABLES.SHIFTS}
       WHERE is_active = true
       ORDER BY start_time ASC, code ASC`
    ),
    getCompanyDayStart(),
  ]);

  /** Ids stay start_time order (stable shiftno); display order uses day_start. */
  const mapped = (rows || []).map((row, index) => {
    const hoursInfo = netShiftHours(row.start_time, row.end_time, row.lunch);
    const shift = {
      id: index + 1,
      code: String(row.code || "").trim() || `S${index + 1}`,
      hours: hoursInfo.hours,
      start_time: formatShiftClock(row.start_time),
      end_time: formatShiftClock(row.end_time),
      setting_allow: !!row.setting_allow,
      active_days: normalizeActiveDays(row.active_days),
      kind: classifyShiftKind(row.start_time, row.end_time, dayStart),
    };
    if (hoursInfo.overnight) shift.overnight = true;
    return shift;
  });
  return sortShiftsByDayStart(mapped, dayStart);
}

function formatShiftClock(value) {
  if (value == null || value === "") return "";
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    const hh = String(value.getHours()).padStart(2, "0");
    const mm = String(value.getMinutes()).padStart(2, "0");
    const ss = String(value.getSeconds()).padStart(2, "0");
    return `${hh}:${mm}:${ss}`;
  }
  const s = String(value).trim();
  const m = s.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return s.slice(0, 8);
  return `${String(Number(m[1])).padStart(2, "0")}:${m[2]}:${m[3] || "00"}`;
}

export async function getShiftsPerDay() {
  const [row] = await dbQuery(
    `SELECT COUNT(*)::int AS count FROM ${MST_TABLES.SHIFTS} WHERE is_active = true`
  );
  return Math.max(1, Number(row?.count) || 1);
}

function toApiRow(row) {
  const out = {
    m: Number(row.maccode),
    d: String(row.plan_date || "").slice(0, 10),
    s: Number(row.shift_no),
    i: Number(row.id),
    e: String(row.emp_code || "").trim(),
  };
  const name = String(row.emp_name || "").trim();
  if (name) out.n = name;
  const ss = formatShiftClock(row.ss);
  const se = formatShiftClock(row.se);
  if (ss) out.ss = ss;
  if (se) out.se = se;
  return out;
}

export async function ratesByMac(maccodes) {
  const map = new Map();
  if (!maccodes?.length) return map;

  const rows = await dbQuery(
    `SELECT maccode, cavity, maccycletime, setup_time, day_min, plan_pct
     FROM ${E.MACHINE_MASTER}
     WHERE is_deleted = false AND maccode = ANY($1::int[])`,
    [maccodes]
  );
  for (const row of rows || []) map.set(Number(row.maccode), row);
  return map;
}

export async function getShiftOp(maccode, planDate, shiftNo) {
  const rows = await dbQuery(
    `SELECT ${MP_COLS}
     FROM ${TABLE}
     WHERE mac = $1 AND plandate = $2::date AND shiftno = $3
     ORDER BY docno`,
    [Number(maccode), String(planDate).slice(0, 10), Number(shiftNo)]
  );
  if (!rows?.length) return null;
  return { segments: rows.map(toApiRow) };
}

export async function listShiftOps({ from_date, to_date, maccode, maccodes } = {}) {
  const params = [];
  const where = [];

  if (from_date) {
    params.push(String(from_date).slice(0, 10));
    where.push(`plandate >= $${params.length}::date`);
  }
  if (to_date) {
    params.push(String(to_date).slice(0, 10));
    where.push(`plandate <= $${params.length}::date`);
  }
  if (Number(maccode) > 0) {
    params.push(Number(maccode));
    where.push(`mac = $${params.length}`);
  } else if (Array.isArray(maccodes) && maccodes.length) {
    const ids = [...new Set(maccodes.map(Number).filter((n) => n > 0))];
    if (ids.length) {
      params.push(ids);
      where.push(`mac = ANY($${params.length}::int[])`);
    }
  }

  const rows = await dbQuery(
    `SELECT ${MP_COLS}
     FROM ${TABLE}
     ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
     ORDER BY plandate, shiftno, docno`,
    params
  );
  return (rows || []).map(toApiRow);
}

export async function appendShiftOpSegment({
  maccode, plan_date, shift_no, emp_code, emp_name, created_by, ss = null, se = null,
} = {}) {
  const user = String(created_by || "").trim() || "System";
  const now = new Date();
  const [row] = await dbQuery(
    `INSERT INTO ${TABLE}
       (mac, plandate, shiftno, ss, se, emp, empname, userc, datec, usere, datee)
     VALUES ($1, $2::date, $3, $4::time, $5::time, $6, $7, $8, $9, $8, $9)
     RETURNING ${MP_COLS}`,
    [
      Number(maccode),
      String(plan_date).slice(0, 10),
      Number(shift_no),
      formatShiftClock(ss) || null,
      formatShiftClock(se) || null,
      String(emp_code || "").trim(),
      emp_name ? String(emp_name).trim() : null,
      user,
      now,
    ]
  );
  return row ? toApiRow(row) : null;
}

export async function deleteShiftOpSegments({ maccode, plan_date, shift_no, id } = {}) {
  const rowId = Number(id);
  let rows;

  if (rowId >= 1) {
    rows = await dbQuery(
      `DELETE FROM ${TABLE} WHERE docno = $1
       RETURNING ${MP_COLS}`,
      [rowId]
    );
  } else {
    rows = await dbQuery(
      `DELETE FROM ${TABLE}
       WHERE mac = $1 AND plandate = $2::date AND shiftno = $3
       RETURNING ${MP_COLS}`,
      [Number(maccode), String(plan_date).slice(0, 10), Number(shift_no)]
    );
  }

  return (rows || []).map(toApiRow);
}

export async function updateShiftOpSegment({ id, emp_code, emp_name, updated_by } = {}) {
  const rowId = Number(id);
  if (!(rowId >= 1)) return null;

  const [row] = await dbQuery(
    `UPDATE ${TABLE}
     SET emp = COALESCE($2, emp),
         empname = COALESCE($3, empname),
         usere = $4,
         datee = $5
     WHERE docno = $1
     RETURNING ${MP_COLS}`,
    [
      rowId,
      emp_code != null ? String(emp_code).trim() : null,
      emp_name != null ? String(emp_name).trim() : null,
      String(updated_by || "").trim() || "System",
      new Date(),
    ]
  );
  return row ? toApiRow(row) : null;
}
