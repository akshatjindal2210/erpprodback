/**
 * Live machine load from open prod_plan lines (pending / planning / running / hold).
 * - machineLiveLoadByIds — Add/Edit dropdown API
 * - attachMachineLiveLoad — Register list (FE display-only field)
 */
import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { parseProcessPlan, PROCESS_STATUS } from "../processPlanStatus.js";
import { SHIFT_HOURS } from "../jobCard.config.js";

const MAX_IDS = 500;
const OPEN = [
  PROCESS_STATUS.PENDING,
  PROCESS_STATUS.PLANNING,
  PROCESS_STATUS.RUNNING,
  PROCESS_STATUS.HOLD,
];

function empty(id) {
  return { machine_id: id, jc: 0, shifts: 0, hours: 0 };
}

function uniqMacIds(raw = []) {
  const out = [];
  const seen = new Set();
  for (const n of raw) {
    const id = Number(n);
    if (!(id > 0) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_IDS) break;
  }
  return out;
}

/** maccodes on process_plan rows. */
function macsFromPlans(rows = []) {
  const ids = [];
  for (const row of rows) {
    for (const stage of parseProcessPlan(row?.process_plan)) {
      for (const m of stage.machines || []) ids.push(m.machine_id ?? m.machineId);
    }
  }
  return uniqMacIds(ids);
}

/**
 * @param {number[]} machineIds
 * @returns {Promise<Record<string, { machine_id: number, jc: number, shifts: number, hours: number }>>}
 */
export async function machineLiveLoadByIds(machineIds = []) {
  const ids = uniqMacIds(machineIds);
  const byId = Object.fromEntries(ids.map((id) => [String(id), empty(id)]));
  if (!ids.length) return byId;

  const shiftH = Number(SHIFT_HOURS) > 0 ? Number(SHIFT_HOURS) : 8;
  const rows = await dbQuery(
    `SELECT p.maccode AS machine_id,
            COUNT(DISTINCT NULLIF(TRIM(p.pjobcardno), ''))::int AS jc,
            COALESCE(SUM(
              CASE WHEN (COALESCE(p.setupmin, 0) + COALESCE(p.runmin, 0)) > 0
                THEN GREATEST(1, CEIL(((COALESCE(p.setupmin, 0) + COALESCE(p.runmin, 0))::float / 60.0) / $3::float))
                ELSE 0 END
            ), 0)::int AS shifts,
            ROUND((COALESCE(SUM(COALESCE(p.setupmin, 0) + COALESCE(p.runmin, 0)), 0)::numeric / 60), 1)::float AS hours
     FROM ${T.PLAN} p
     INNER JOIN ${T.JC} j
       ON j.pjobcardno = p.pjobcardno
      AND j.approved = true
      AND COALESCE(j.is_deleted, false) = false
     WHERE p.maccode = ANY($1::int[])
       AND p.status = ANY($2::text[])
     GROUP BY p.maccode`,
    [ids, OPEN, shiftH]
  );

  for (const row of rows || []) {
    const id = Number(row.machine_id);
    if (!(id > 0) || !(String(id) in byId)) continue;
    byId[String(id)] = {
      machine_id: id,
      jc: Math.max(0, Number(row.jc) || 0),
      shifts: Math.max(0, Math.round(Number(row.shifts) || 0)),
      hours: Math.max(0, Number(row.hours) || 0),
    };
  }
  return byId;
}

/** One batch SQL → each row gets `machine_load_by_id` (FE display only). */
export async function attachMachineLiveLoad(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  for (const row of list) row.machine_load_by_id = {};
  if (!list.length) return list;

  try {
    const byId = await machineLiveLoadByIds(macsFromPlans(list));
    for (const row of list) {
      row.machine_load_by_id = Object.fromEntries(
        macsFromPlans([row])
          .map((id) => [String(id), byId[String(id)]])
          .filter(([, v]) => v)
      );
    }
  } catch {
    /* chips still show status */
  }
  return list;
}
