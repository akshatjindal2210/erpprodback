/**
 * prod_plan_log service — write + Done minutes.
 *
 * Past / Consume / calendar total = Start→Hold/Complete timestamps ∩ MP windows
 * (stored min never used there). Stored min = Extend ledger + Activity Log only.
 * API time fields = minutes (done_min / setup_min / run_min); FE shows hours.
 */
import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { listActiveShiftCodes, listShiftOps } from "../models/planManpower.model.js";
import { buildPlanRunSessions, hoursPaintedBySession } from "../utils/occupancy/planOccupancy.js";
import * as db from "../models/planLog.model.js";

/** Finite number only — null/"" stay null (Number(null)===0 must NOT become 0). */
function numOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Round minutes to 2 dp (done_min / Extend ledger / Activity Log). */
function roundMin(m) {
  return Math.round(Math.max(0, Number(m) || 0) * 100) / 100;
}

/** Session hours: MP paint, else wall-clock (no MP / no overlap → avoid 0). Never uses stored min. */
function sessionHoursWithWallFallback(session, cells, shifts) {
  const painted = hoursPaintedBySession(session, cells || [], shifts);
  if (painted > 0) return painted;
  const a0 = Number(session?.a0);
  const a1 = Number(session?.a1);
  if (!(Number.isFinite(a0) && Number.isFinite(a1) && a1 > a0)) return 0;
  return (a1 - a0) / 3600000;
}

/** Minutes → hours (2 dp). Never round hours first then ×60 (that turns 10m into 12m). */
function hoursFromMin(m) {
  return Math.round((roundMin(m) / 60) * 100) / 100;
}

function localYmd(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return null;
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function prevYmd(ymd) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ""))) return null;
  const dt = new Date(`${ymd}T00:00:00`);
  if (Number.isNaN(dt.getTime())) return null;
  dt.setDate(dt.getDate() - 1);
  return localYmd(dt);
}

function hmsOf(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(dt.getTime())) return null;
  return `${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}:${String(dt.getSeconds()).padStart(2, "0")}`;
}

function inShiftWindow(nowHms, startRaw, endRaw) {
  const now = String(nowHms || "").slice(0, 8);
  const start = String(startRaw || "").slice(0, 8);
  const end = String(endRaw || "").slice(0, 8);
  if (!now || !start || !end) return false;
  if (start <= end) return now >= start && now <= end;
  return now >= start || now <= end;
}

/**
 * Current day/night prod_plan_mp.docno for machine.
 * Exact plandate + shiftno only (overnight → previous date when still in night end).
 */
export async function findCurrentMpDocno(maccode, atTs = new Date()) {
  const mac = Number(maccode);
  if (!(mac > 0)) return null;

  const at = atTs instanceof Date ? atTs : new Date(atTs);
  if (Number.isNaN(at.getTime())) return null;

  const nowHms = hmsOf(at);
  const today = localYmd(at);
  const yesterday = prevYmd(today);
  if (!nowHms || !today) return null;

  const shifts = await listActiveShiftCodes();
  if (!Array.isArray(shifts) || !shifts.length) return null;

  let shiftNo = null;
  let planDate = today;
  for (let i = 0; i < shifts.length; i += 1) {
    const s = shifts[i];
    const start = String(s.start_time || "").slice(0, 8);
    const end = String(s.end_time || "").slice(0, 8);
    if (!inShiftWindow(nowHms, start, end)) continue;
    shiftNo = Number(s.id) || i + 1;
    const overnight = !!(s.overnight || (start && end && start > end));
    if (overnight && nowHms <= end && yesterday) planDate = yesterday;
    break;
  }

  /** Exact day/night cell only — never borrow the other shift on the same date. */
  if (!(shiftNo > 0) || !planDate) return null;
  const exact = await dbQuery(
    `SELECT docno
     FROM ${T.PLAN_MP}
     WHERE mac = $1 AND plandate = $2::date AND shiftno = $3
     ORDER BY docno DESC
     LIMIT 1`,
    [mac, planDate, shiftNo]
  );
  return exact?.[0]?.docno != null ? Number(exact[0].docno) : null;
}

/** seq = plan queue_seq (INTEGER) · mpdocno = manpower cell when present. */
export async function resolvePlanLogLinks(line = {}, atTs = new Date()) {
  let seqRaw = line?.queue_seq ?? line?.seq;
  const planDoc = numOrNull(line?.docno ?? line?.id ?? line?.plandoc);
  if ((seqRaw == null || seqRaw === "") && planDoc > 0) {
    const rows = await dbQuery(`SELECT seq FROM ${T.PLAN} WHERE docno = $1`, [planDoc]);
    seqRaw = rows?.[0]?.seq;
  }
  const seqN = numOrNull(seqRaw);
  /** prod_plan_log.seq is INTEGER — store rounded queue position. */
  const seq = seqN != null ? Math.round(seqN) : null;
  const mac = line?.maccode ?? line?.machine_id ?? null;
  const mpdocno = await findCurrentMpDocno(mac, atTs);
  return { seq, mpdocno };
}

const ACTION_LABEL = {
  start: "Start",
  hold: "Hold",
  hold_request: "Hold Req",
  hold_reject: "Hold Reject",
  complete: "Complete",
  extend: "Extend",
  extend_request: "Extend Req",
  extend_reject: "Extend Reject",
  reorder: "Queue reorder",
  machine: "Machine move",
  delete: "Delete",
  add: "Add",
  update: "Edit",
};

function mapPlanRow(r) {
  if (!r) return null;

  const min = numOrNull(r.min);
  const mac = numOrNull(r.maccode);
  const stageNo = numOrNull(r.stageno);
  const seq = numOrNull(r.seq);
  const mpdocno = numOrNull(r.mpdocno);
  const plandoc = numOrNull(r.plandoc);
  const action = String(r.action || "");
  const isExtend = action.startsWith("extend");
  let approval = null;
  if (r.approved === true || r.approved === 1) approval = "approved";
  else if (r.approved === false || r.approved === 0) approval = "rejected";
  else if (action.toLowerCase() === "extend_request" || action.toLowerCase() === "hold_request") {
    approval = "pending";
  }

  const ts = r.ts || r.datec || null;
  return {
    id: Number(r.docno),
    action: r.action,
    action_label: ACTION_LABEL[r.action] || r.action,
    note: r.note || null,
    plandoc,
    pjobcardno: r.pjobcardno || null,
    maccode: mac,
    machine_name: r.machine_name || null,
    process_name: r.process_name || null,
    stage_no: stageNo,
    seq,
    mpdocno,
    ts,
    created_by_name: r.userc || null,
    created_at: r.datec || null,
    approved_by_name: r.usera || null,
    approved_at: r.datea || null,
    oaction: r.oaction || null,
    details: {
      est_min: min,
      /** Hours derived from stored minutes only (same as FE minToHours). */
      extend_hours: min != null && isExtend ? hoursFromMin(min) : null,
      from_status: r.oaction || null,
      oaction: r.oaction || null,
      approval_status: approval,
      seq,
      mpdocno,
      plandoc,
      ts,
    },
  };
}

/**
 * Register Hold/Complete Min — fill only when ledger `min` is missing.
 * Do NOT overwrite prod_plan_log.min (written at Hold/Complete approve).
 * Live recompute was replacing e.g. wall 1m with tiny MP-slice 0.07m when Start had no MP.
 */
async function enrichRegisterSessionMinutes(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  const need = list.filter((r) => {
    const a = String(r?.action || "").toLowerCase();
    if (!(a === "hold" || a === "complete") || !(Number(r?.plandoc) > 0)) return false;
    /** Ledger already has minutes — Activity Log must show that value. */
    const stored = numOrNull(r?.details?.est_min ?? r?.min);
    return stored == null;
  });
  if (!need.length) return list;

  const planIds = [...new Set(need.map((r) => Number(r.plandoc)).filter((n) => n > 0))];
  const [events, shifts] = await Promise.all([
    db.listRunSessionEventsByPlanDocnos(planIds),
    listActiveShiftCodes(),
  ]);
  const sessions = buildPlanRunSessions(events, new Date());
  if (!sessions.length) return list;

  let fromDate = null;
  let toDate = null;
  const macs = new Set();
  for (const s of sessions) {
    macs.add(Number(s.mac));
    const a = localYmd(new Date(s.a0));
    const b = localYmd(new Date(s.a1));
    if (a && (!fromDate || a < fromDate)) fromDate = a;
    if (b && (!toDate || b > toDate)) toDate = b;
  }
  if (!fromDate || !macs.size) return list;

  const mpRows = await listShiftOps({
    from_date: fromDate,
    to_date: toDate,
    maccodes: [...macs],
  });
  /** listShiftOps → { m, d, s, ss, se } */
  const cellsByMac = new Map();
  for (const r of mpRows || []) {
    const mac = Number(r.m);
    if (!(mac > 0)) continue;
    if (!cellsByMac.has(mac)) cellsByMac.set(mac, []);
    cellsByMac.get(mac).push({ date: r.d, shift: r.s, ss: r.ss, se: r.se });
  }

  /** plandoc → closed sessions with painted min (MP clip, else wall). */
  const paintedByPlan = new Map();
  for (const s of sessions) {
    const id = Number(s.plandoc);
    if (!(id > 0)) continue;
    const hours = sessionHoursWithWallFallback(s, cellsByMac.get(Number(s.mac)) || [], shifts);
    const paintedMin = roundMin(hours * 60);
    if (!paintedByPlan.has(id)) paintedByPlan.set(id, []);
    paintedByPlan.get(id).push({ a1: Number(s.a1), paintedMin });
  }

  for (const row of need) {
    const sessionsFor = paintedByPlan.get(Number(row.plandoc)) || [];
    if (!sessionsFor.length) continue;
    const endMs = row.ts ? new Date(row.ts).getTime() : NaN;
    let best = sessionsFor[sessionsFor.length - 1];
    if (Number.isFinite(endMs)) {
      let closest = null;
      let bestDiff = Infinity;
      for (const s of sessionsFor) {
        const d = Math.abs(Number(s.a1) - endMs);
        if (d < bestDiff) {
          bestDiff = d;
          closest = s;
        }
      }
      if (closest) best = closest;
    }
    if (!best) continue;
    row.details = { ...(row.details || {}), est_min: best.paintedMin };
  }
  return list;
}

/** Register needs: action · machine · note · created. */
function mapMpRow(r) {
  if (!r) return null;
  return {
    id: Number(r.docno),
    action: r.action,
    action_label: ACTION_LABEL[r.action] || r.action,
    maccode: r.mac != null ? Number(r.mac) : null,
    emp_code: r.emp || null,
    note: r.note || null,
    created_by_name: r.userc || null,
    created_at: r.datec || null,
  };
}

/** Attach done_min source: log_done_min (+ logged_hours for BE FIFO only). */
export async function attachLogDoneMinutes(rows = [], atTs = new Date()) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return list;

  const ids = [...new Set(list.map((r) => Number(r.docno)).filter((n) => n > 0))];
  const now = atTs instanceof Date ? atTs : new Date(atTs);
  if (!ids.length) {
    for (const row of list) row.log_done_min = 0;
    return list;
  }

  const [events, shifts] = await Promise.all([
    db.listRunSessionEventsByPlanDocnos(ids),
    listActiveShiftCodes(),
  ]);
  const sessions = buildPlanRunSessions(events, now);

  const byPlan = new Map();
  let fromDate = null;
  let toDate = null;
  const macs = new Set();
  for (const s of sessions) {
    const id = Number(s.plandoc);
    if (!(id > 0)) continue;
    if (!byPlan.has(id)) byPlan.set(id, []);
    byPlan.get(id).push(s);
    if (s.mac > 0) macs.add(Number(s.mac));
    const a = s.startDate || localYmd(new Date(s.a0));
    const b = s.endDate || localYmd(new Date(s.a1));
    if (a && (!fromDate || a < fromDate)) fromDate = a;
    if (b && (!toDate || b > toDate)) toDate = b;
  }

  const cellsByMac = new Map();
  if (macs.size && fromDate) {
    const mpRows = await listShiftOps({
      from_date: fromDate,
      to_date: toDate || localYmd(now),
      maccodes: [...macs],
    });
    for (const r of mpRows || []) {
      const mac = Number(r.m);
      if (!(mac > 0)) continue;
      if (!cellsByMac.has(mac)) cellsByMac.set(mac, []);
      cellsByMac.get(mac).push({ date: r.d, shift: r.s, ss: r.ss, se: r.se });
    }
  }

  for (const row of list) {
    let hours = 0;
    for (const s of byPlan.get(Number(row.docno)) || []) {
      /** Timestamps ∩ MP; wall-clock if MP/shift missing — never stored log.min. */
      hours += sessionHoursWithWallFallback(s, cellsByMac.get(Number(s.mac)) || [], shifts);
    }
    /** Minutes first (DB shape); hours derived — never 1-dp hour then ×60. */
    const doneMin = roundMin(hours * 60);
    row.log_done_min = doneMin;
    row.logged_hours = hoursFromMin(doneMin);
  }
  return list;
}

/** Minutes for Hold/Complete ledger write — last Start → now on MP cells. */
export async function sessionMinutesForPlanLog(plandoc, atTs = new Date(), action = null) {
  const planDocNo = Number(plandoc);
  const act = String(action || "").toLowerCase();
  if (!(planDocNo > 0) || act === "start") return 0;
  if (act === "reorder" || act === "delete" || act === "add" || act === "update") return 0;

  const now = atTs instanceof Date ? atTs : new Date(atTs);
  if (Number.isNaN(now.getTime())) return 0;

  const [planRows, events, shifts] = await Promise.all([
    dbQuery(`SELECT docno, pjobcardno, maccode FROM ${T.PLAN} WHERE docno = $1`, [planDocNo]),
    db.listRunSessionEventsByPlanDocnos([planDocNo]),
    listActiveShiftCodes(),
  ]);
  const plan = planRows?.[0];
  const mac = Number(plan?.maccode);
  if (!(mac > 0)) return 0;

  const a1 = now.getTime();
  /** Last Start at-or-before this action (machine running until Hold/Complete). */
  const startEv = [...(events || [])]
    .filter((e) => e.action === "start" && new Date(e.at).getTime() <= a1)
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
  if (!startEv?.at) return 0;

  const a0 = new Date(startEv.at).getTime();
  if (!(a1 > a0)) return 0;

  const wallMin = roundMin((a1 - a0) / 60000);

  /** Start without MP → wall-clock minutes (waste until manpower). */
  if (!(Number(startEv.mpdocno) > 0)) return wallMin;

  const startDate = localYmd(new Date(a0));
  const endDate = localYmd(now);
  const mpRows = await listShiftOps({ from_date: startDate, to_date: endDate, maccode: mac });
  const cells = (mpRows || []).map((r) => ({ date: r.d, shift: r.s, ss: r.ss, se: r.se }));
  /** Start→action ∩ MP windows → minutes; else wall. Real minutes (no 6-min floor). */
  const hours = hoursPaintedBySession(
    { mac, a0, a1, startDate, startShift: null, endDate, endShift: null },
    cells,
    shifts
  );
  if (hours > 0) return roundMin(hours * 60);
  return wallMin;
}

export async function writePlanLog(input = {}) {
  let action = input.action != null ? String(input.action).trim().slice(0, 24) : "";
  if (!action) return null;
  action = action.toLowerCase();

  const note = input.note != null ? String(input.note).trim().slice(0, 500) || null : null;
  const oaction = input.oaction != null ? String(input.oaction).trim().slice(0, 24) || null : null;
  const userc = input.userc != null ? String(input.userc).trim().slice(0, 100) || null : null;

  const seqIn = numOrNull(input.seq);
  const row = await db.insertPlanLog({
    action,
    plandoc: numOrNull(input.plandoc),
    min: numOrNull(input.min),
    ts: input.ts || null,
    seq: seqIn != null ? Math.round(seqIn) : null,
    mpdocno: numOrNull(input.mpdocno),
    note,
    oaction,
    approved: input.approved ?? null,
    userc,
  });

  if (!row) return null;
  return { docno: Number(row.docno) };
}

export async function safePlanLog(input) {
  try {
    return await writePlanLog(input);
  } catch {
    return null;
  }
}

export async function safeMpLog(input = {}) {
  try {
    let action = input.action != null ? String(input.action).trim().slice(0, 16) : "";
    if (!action) return null;
    action = action.toLowerCase();
    const row = await db.insertMpLog({
      action,
      mpdocno: numOrNull(input.mpdocno),
      mac: numOrNull(input.mac),
      emp: input.emp != null ? String(input.emp).trim().slice(0, 40) || null : null,
      note: input.note != null ? String(input.note).trim().slice(0, 500) || null : null,
      userc: input.userc != null ? String(input.userc).trim().slice(0, 100) || null : null,
    });
    return row ? { docno: Number(row.docno) } : null;
  } catch {
    return null;
  }
}

export async function patchPlanLog(docno, patch = {}) {
  const logId = Number(docno);
  if (!Number.isFinite(logId) || logId <= 0) return null;

  const existing = await db.findPlanLog(logId);
  if (!existing) return null;

  let action = null;
  if (patch.action != null) {
    action = String(patch.action).trim().slice(0, 24).toLowerCase() || null;
  }

  let oaction = null;
  if (patch.oaction !== undefined) {
    oaction = patch.oaction != null ? String(patch.oaction).trim().slice(0, 24) || null : null;
  }

  let note = null;
  if (patch.note !== undefined) {
    note = patch.note != null ? String(patch.note).trim().slice(0, 500) || null : null;
  }

  let approved = null;
  if (patch.approved !== undefined) approved = patch.approved;

  const clearApproved = Boolean(patch.clearApproved);
  const touchAudit = !clearApproved && (patch.approved !== undefined || patch.usera != null);
  const usere = patch.usere != null ? String(patch.usere).trim().slice(0, 100) || null : null;
  const usera = patch.usera != null ? String(patch.usera).trim().slice(0, 100) || null : null;

  const row = await db.updatePlanLog(logId, {
    action,
    oaction,
    note,
    approved,
    min: numOrNull(patch.min),
    usere,
    touchAudit,
    usera,
    clearApproved,
  });

  if (!row) return null;
  return { docno: Number(row.docno) };
}

export async function getPlanLog(docno) {
  const id = Number(docno);
  if (!Number.isFinite(id) || id <= 0) return null;
  const row = await db.findPlanLog(id);
  return mapPlanRow(row);
}

export async function listPlanLog({ from_date, to_date, limit } = {}) {
  let lim = Number(limit) || 200;
  if (lim < 1) lim = 1;
  if (lim > 500) lim = 500;

  const rows = await db.listPlanLogRows({
    from: from_date ? String(from_date).slice(0, 10) : null,
    to: to_date ? String(to_date).slice(0, 10) : null,
    limit: lim,
  });

  const out = [];
  for (const r of rows || []) {
    const mapped = mapPlanRow(r);
    if (mapped) out.push(mapped);
  }
  await enrichRegisterSessionMinutes(out);
  return out;
}

export async function listMpLog({ from_date, to_date, limit } = {}) {
  let lim = Number(limit) || 200;
  if (lim < 1) lim = 1;
  if (lim > 500) lim = 500;

  const rows = await db.listMpLogRows({
    from: from_date ? String(from_date).slice(0, 10) : null,
    to: to_date ? String(to_date).slice(0, 10) : null,
    limit: lim,
  });

  const out = [];
  for (const r of rows || []) {
    out.push(mapMpRow(r));
  }
  return out;
}

export { holdMetricsByPlanDocnos, planActWindowsByPlanDocnos, listRunSessionEventsByPlanDocnos } from "../models/planLog.model.js";
