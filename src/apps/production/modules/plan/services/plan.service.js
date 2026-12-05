/**
 * Plan service — board / table / update / reorder / delete.
 * Also builds list rows (estimates, hold badge, live dates).
 */
import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { getImsMapsSafe, canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { buildEstFormulaBreakdown, calcJobCardProductionTime, calcMachineSetupRunMins, effectivePlanDayHours, hoursToPlanShifts, planLineEstimate } from "../../jc/jobCardProductionTime.js";
import { SHIFT_HOURS } from "../../jc/jobCard.config.js";
import { loadPrimeProcesses } from "../../jc/models/jobCard.model.js";
import { deletePlanLine, findPlanLine, listPlanRows, persistSetupRunMins, reorderMachinePlanQueue, updatePlanLine } from "../models/plan.model.js";
import { listActiveShiftCodes, listShiftOps, ratesByMac } from "../models/planManpower.model.js";
import { applyBoardSchedule, applyLiveSystemDates } from "../utils/live-dates/planLiveDates.js";
import { buildAttributedOccupancy } from "../utils/occupancy/planOccupancy.js";
import { attachLogDoneMinutes, findCurrentMpDocno, holdMetricsByPlanDocnos, listMpLog, listPlanLog, listRunSessionEventsByPlanDocnos, safePlanLog, sessionMinutesForPlanLog } from "./planLog.service.js";
import { requestExtend, requestHold } from "./planExtend.service.js";

/** Local today YYYY-MM-DD. */
function localTodayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function addDaysYmd(ymdStr, n) {
  const s = String(ymdStr || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T12:00:00`);
  d.setDate(d.getDate() + (Number(n) || 0));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * MP capacity by mac:jc (by_day hours) for System End on board/table.
 * Loads manpower for plan machines (past → +120d) so Week view still sees full plan.
 */
async function mpByJcForPlanRows(planRows = []) {
  const list = Array.isArray(planRows) ? planRows : [];
  const macs = [...new Set(list.map((r) => Number(r.maccode)).filter((n) => n > 0))];
  if (!macs.length) return {};
  const today = localTodayYmd();
  const toDate = addDaysYmd(today, 120) || today;
  const docnos = list.map((r) => Number(r.docno)).filter((n) => n > 0);
  const [shiftOpRows, shifts, sessionEvents] = await Promise.all([
    listShiftOps({ maccodes: macs, to_date: toDate }),
    listActiveShiftCodes(),
    docnos.length ? listRunSessionEventsByPlanDocnos(docnos) : Promise.resolve([]),
  ]);
  const painted = buildAttributedOccupancy({
    shiftOpRows: shiftOpRows || [],
    planRows: list,
    shifts: shifts || [],
    sessionEvents: sessionEvents || [],
    today,
  });
  return painted.mp_by_jc || {};
}

async function actionMinutesForLog(plandoc, action, atTs = new Date()) {
  return sessionMinutesForPlanLog(plandoc, atTs, action);
}

/** Board / table list. */
export async function planTable(body = {}) {
  const filters = body.filters && typeof body.filters === "object" ? body.filters : body;
  const includePlans = filters.include_process_plans !== false && body.include_process_plans !== false;
  const includeSys = filters.include_sys_dates !== false && body.include_sys_dates !== false;

  const pack = await listPlanningTableRows(null, {
    from_date: filters.from_date || filters.fromDate || "",
    to_date: filters.to_date || filters.toDate || "",
    include_process_plans: includePlans,
    include_sys_dates: includeSys,
  });

  if (includePlans) {
    return { data: pack.data, process_plans: pack.process_plans, total: pack.total };
  }
  return { data: pack.data, total: pack.total };
}

/** One plan line for drawer. Formula block only for super_admin. */
export async function getLine(body = {}, ctx = {}) {
  const docno = Number(body.docno ?? body.id);
  if (!Number.isFinite(docno) || docno <= 0) {
    const err = new Error("docno is required.");
    err.statusCode = 400;
    throw err;
  }

  const row = await findPlanLine(docno);
  if (!row) {
    const err = new Error("Plan line not found.");
    err.statusCode = 404;
    throw err;
  }

  const { itemMap } = await getImsMapsSafe();
  const enriched = enrichPlanRows([row], itemMap);
  const withEst = await attachPlanLineEstimates(enriched);
  applyLiveSystemDates(withEst);
  await attachLogDoneMinutes(withEst);
  /** System End from BE only (consume / pack). Board MP shrink comes from occupancy sched_by_jc. */
  applyBoardSchedule(withEst);

  const detail = toPlanDetailRow(withEst[0], itemMap);
  if (ctx.isSuperAdmin) {
    const mac = Number(withEst[0]?.maccode);
    const rateMap = mac > 0 ? await ratesByMac([mac]) : new Map();
    detail.est_formula = buildEstFormulaBreakdown(withEst[0], rateMap.get(mac) || {});
  }
  return { data: detail };
}

/** Start / hold / complete / machine move. Extend hours → extend service. */
export async function updateLine(body = {}, ctx) {
  const docno = Number(body.docno ?? body.id);
  if (!Number.isFinite(docno) || docno <= 0) {
    const err = new Error("docno is required.");
    err.statusCode = 400;
    throw err;
  }

  const extendHours = Number(body.extend_hours);
  if (Number.isFinite(extendHours) && extendHours > 0) {
    return requestExtend({ ...body, docno, extend_hours: extendHours }, ctx);
  }

  const existing = await findPlanLine(docno);
  if (!existing) {
    const err = new Error("Plan line not found.");
    err.statusCode = 404;
    throw err;
  }

  const statusIn = body.status != null ? String(body.status).toLowerCase() : null;
  const macIn = body.maccode != null ? Number(body.maccode) : null;
  const macInOk = Number.isFinite(macIn) && macIn > 0 ? macIn : null;
  const machineMove = macInOk != null && Number(existing.maccode) !== macInOk;
  const { perm, isSuperAdmin, user } = ctx;

  // Add → Start / Complete · Edit → Hold / machine move · Authorize → approve Hold/Extend.
  if (statusIn === "complete" || statusIn === "running") {
    if (!perm.can_add && !isSuperAdmin) {
      const err = new Error(
        statusIn === "complete" ? "Add permission required to complete." : "Add permission required to start."
      );
      err.statusCode = 403;
      throw err;
    }
  } else if (statusIn === "hold" || machineMove) {
    if (!perm.can_edit && !isSuperAdmin) {
      const err = new Error(
        machineMove ? "Edit permission required to move machine." : "Edit permission required to hold."
      );
      err.statusCode = 403;
      throw err;
    }
  } else if (!perm.can_add && !perm.can_edit && !isSuperAdmin) {
    const err = new Error("Add or edit permission required.");
    err.statusCode = 403;
    throw err;
  }

  /** Hold → pending (or approve-on-save when Authorize + approve:true). */
  if (statusIn === "hold" && !machineMove) {
    return requestHold({ docno, remark: body.remark, approve: body.approve }, ctx);
  }

  const logTs = new Date();
  const nextMacHint = macInOk ?? existing.maccode ?? null;
  /**
   * Start anytime. If current shift has manpower → link mpdocno (counts on that shift).
   * No manpower → still Start; run time is waste until MP is booked.
   */
  let logMpDocno = null;
  if (statusIn === "running" && !machineMove) {
    logMpDocno = await findCurrentMpDocno(nextMacHint, logTs);
  }

  const data = await updatePlanLine(docno, {
    status: body.status,
    maccode: body.maccode,
    updated_by: user,
    /** SA Complete: skip PE qty gate only — previous-stage Complete is always required. */
    skipCompleteGates: statusIn === "complete" && Boolean(isSuperAdmin),
  });

  const nextMac = data?.maccode ?? data?.machine_id ?? existing.maccode ?? null;
  const processName = existing.process_name || data?.process_name || null;
  const machineName =
    data?.machine_name || existing.machine_name || (nextMac != null ? "M" + nextMac : null);
  const fromStatus = String(existing.status || "").toLowerCase() || null;
  const onMachine = "on " + (machineName || "—");

  let action = "status";
  let note = (fromStatus || "—") + " → " + (statusIn || "—") + " " + onMachine;
  const remark = body.remark ? String(body.remark).trim() : null;

  if (machineMove) {
    action = "machine";
    note = "Moved " + (existing.maccode || "—") + " → " + macInOk;
    if (processName) note = note + " · " + processName;
  } else if (statusIn === "running") {
    action = "start";
    note = "Started " + onMachine;
    if (processName) note = note + " · " + processName;
  } else if (statusIn === "complete") {
    action = "complete";
    note = "Completed " + onMachine;
    if (processName) note = note + " · " + processName;
  }
  if (remark && !machineMove) note = note + " — " + remark;

  const logMin = await actionMinutesForLog(docno, action, logTs);
  if (!(logMpDocno > 0)) {
    logMpDocno = await findCurrentMpDocno(nextMac ?? existing.maccode ?? null, logTs);
  }

  await safePlanLog({
    action,
    oaction: fromStatus,
    plandoc: docno,
    min: logMin,
    ts: logTs,
    seq: data?.queue_seq ?? existing.queue_seq ?? null,
    mpdocno: logMpDocno,
    userc: user,
    note,
  });

  if (statusIn === "complete") {
    const jcNo = String(data?.pjobcardno || existing?.pjobcardno || "").trim();
    return {
      message: jcNo ? `${jcNo} completed. Put qty in bin via PE.` : "Completed. Put qty in bin via PE.",
      data,
    };
  }
  return { message: "Plan line updated.", data };
}

/** Board column drag reorder. */
export async function reorderQueue(body = {}, { user }) {
  const maccode = Number(body.maccode ?? body.machine_id);
  const macOk = Number.isFinite(maccode) && maccode > 0 ? maccode : null;
  const ordered = body.ordered_docnos || body.orderedDocnos || body.docnos || [];
  const moved = Number(body.moved_docno ?? body.movedDocno ?? body.docno);
  const movedOk = Number.isFinite(moved) && moved > 0 ? moved : null;

  const data = await reorderMachinePlanQueue({
    maccode: macOk,
    orderedDocnos: Array.isArray(ordered) ? ordered : [],
    movedDocno: movedOk,
    by: user,
  });

  let movedRow = null;
  if (Array.isArray(data)) {
    movedRow = data.find((r) => Number(r.docno) === movedOk) || data[0];
  }

  let line = null;
  if (movedOk) {
    try {
      line = await findPlanLine(movedOk);
    } catch (e) {
      line = null;
    }
  }

  let machine = line?.machine_name || null;
  if (!machine && macOk != null) machine = "M" + macOk;

  let note = "Queue moved on " + (machine || "—");
  if (line?.process_name) note = note + " · " + line.process_name;

  await safePlanLog({
    action: "reorder",
    oaction: line?.status || movedRow?.status || null,
    plandoc: movedOk || movedRow?.docno || null,
    seq: movedRow?.queue_seq ?? null,
    userc: user,
    note,
  });

  return { message: "Queue order updated.", data };
}

/** Delete plan line. */
export async function deleteLine(body = {}, { user }) {
  const docno = Number(body.docno ?? body.id);
  if (!Number.isFinite(docno) || docno <= 0) {
    const err = new Error("docno is required.");
    err.statusCode = 400;
    throw err;
  }

  const deleted = await deletePlanLine(docno, user);
  if (!deleted) {
    const err = new Error("Plan line not found.");
    err.statusCode = 404;
    throw err;
  }

  const parts = [];
  if (deleted.pjobcardno) parts.push(deleted.pjobcardno);
  if (deleted.process_name) parts.push(deleted.process_name);
  if (deleted.machine_name) parts.push(deleted.machine_name);
  const label = parts.join(" · ");
  const prev = deleted.reopened_stage;

  await safePlanLog({
    action: "delete",
    oaction: deleted.status || null,
    plandoc: docno,
    userc: user,
    note: "Removed " + (label || "plan #" + docno),
  });

  let message = "Plan line removed (" + label + ").";
  if (prev != null) {
    message =
      "Plan line removed (" + label + "). Job card back on stage " + prev + " (Pending) on Board.";
  }

  return { message, data: { docno, reopened_stage: prev ?? null } };
}

/** Plan log list — empty if table missing. */
export async function planLogs(body = {}) {
  try {
    const data = await listPlanLog({
      from_date: body.from_date || body.fromDate || null,
      to_date: body.to_date || body.toDate || null,
      limit: body.limit,
    });
    return { data, total: data.length };
  } catch (e) {
    const msg = String(e?.message || "");
    if (msg.includes("prod_plan_log") || msg.includes("does not exist") || msg.includes("relation")) {
      return { data: [], total: 0 };
    }
    throw e;
  }
}

/** Mp log list — empty if table missing. */
export async function mpLogs(body = {}) {
  try {
    const data = await listMpLog({
      from_date: body.from_date || body.fromDate || null,
      to_date: body.to_date || body.toDate || null,
      limit: body.limit,
    });
    return { data, total: data.length };
  } catch (e) {
    const msg = String(e?.message || "");
    if (msg.includes("prod_plan_mp_log") || msg.includes("does not exist") || msg.includes("relation")) {
      return { data: [], total: 0 };
    }
    throw e;
  }
}

/** Attach hold_count / hold_since from prod_plan_log (board Hold badge + hover). */
async function attachHoldMetrics(rows = []) {
  const list = rows || [];
  if (!list.length) return list;
  const map = await holdMetricsByPlanDocnos(list.map((r) => r.docno));
  for (const row of list) {
    const id = Number(row.docno);
    const m = id > 0 ? map.get(id) : null;
    row.hold_count = Math.max(0, Number(m?.hold_count) || 0);
    const st = String(row.status || "").toLowerCase();
    /** Current pause start only while status is Hold. */
    if (st !== "hold") {
      row.hold_since = null;
      continue;
    }
    row.hold_since = m?.hold_since || null;
    /** Fallback when hold logged without plan_docno / legacy rows. */
    if (!row.hold_since && row.updated_at) {
      const d = new Date(row.updated_at);
      if (!Number.isNaN(d.getTime())) row.hold_since = d.toISOString();
    }
  }
  return list;
}

/**
 * Logged run hours from prod_entry (start/end).
 * Key = `jc` (all machines) and `jc:mac` (this machine / stage only).
 * Calendar + drawer must use per-machine — stage-2 time must not shrink stage-1 remain.
 *
 * Wall-clock only (endtime − starttime). Open runs (no end) skip.
 * Never use netShiftHours (0.5h floor + lunch) — that is shift-master only.
 */
async function loggedHoursByJc(pjcList = []) {
  const map = new Map();
  const list = [...new Set((pjcList || []).map((x) => String(x || "").trim()).filter(Boolean))];
  if (!list.length) return map;
  const rows = await dbQuery(
    `SELECT pjobcardno, machine,
            CASE
              WHEN starttime IS NOT NULL AND endtime IS NOT NULL AND endtime > starttime
              THEN EXTRACT(EPOCH FROM (endtime - starttime)) / 3600.0
              ELSE NULL
            END AS wall_hours
     FROM ${T.ENTRY}
     WHERE pjobcardno = ANY($1::text[])`,
    [list]
  );
  for (const row of rows || []) {
    const jc = String(row.pjobcardno || "").trim();
    if (!jc) continue;
    /**
     * Wall clock only (endtime − starttime).
     * Do NOT use netShiftHours here — that helper is for shift-master settings and
     * forces Math.max(0.5, …) + optional lunch −30m, which invents 0.5h on short/Hold entries.
     * Open runs (no endtime) → wall_hours NULL → skip until closed.
     */
    let h = Number(row.wall_hours);
    /** Ignore sub-minute noise from rapid Start→Hold toggles. */
    if (!(h > 1 / 60)) continue;
    h = Math.round(h * 100) / 100;
    map.set(jc, Math.round(((map.get(jc) || 0) + h) * 100) / 100);
    const mac = Number(row.machine);
    if (mac > 0) {
      const k = `${jc}:${mac}`;
      map.set(k, Math.round(((map.get(k) || 0) + h) * 100) / 100);
    }
  }
  return map;
}

function enrichPlanRows(rows = [], itemMap) {
  return rows.map((row) => {
    const dcode = Number(row.itemdcode);
    if (!dcode) {
      return {
        ...row,
        prime_item_dcode: null,
        prime_item_code: null,
        prime_item_desc: null,
      };
    }
    const info = itemMap.get(canonicalCode(dcode)) || {};
    return {
      ...row,
      prime_item_dcode: dcode,
      prime_item_code: info.item_code || String(dcode),
      prime_item_desc: info.item_desc ?? null,
    };
  });
}

/** Fingerprint JC process_plan for estimate cache (avoid recompute per stage row). */
function processPlanSig(plan = []) {
  return (Array.isArray(plan) ? plan : [])
    .map((s) => {
      const macs = (s.machines || [])
        .map((m) => Number(m.machine_id ?? m.maccode ?? m.id) || 0)
        .filter((n) => n > 0)
        .sort((a, b) => a - b)
        .join(",");
      return `${s.stage_no ?? ""}:${Number(s.process_id) || 0}:${macs}`;
    })
    .join("|");
}

/**
 * Complete lines: actual qty / shifts / hours from act_start → act_end.
 * Board FE only displays these — no FE recalculation.
 */
function attachCompleteActualStats(row, shiftHours = SHIFT_HOURS) {
  const st = String(row?.status || "").toLowerCase();
  if (st !== "complete") {
    row.act_qty = null;
    row.act_shifts = null;
    row.act_hours = null;
    return;
  }
  const a = row.act_start ? new Date(row.act_start).getTime() : NaN;
  const b = row.act_end ? new Date(row.act_end).getTime() : NaN;
  let hrs = 0;
  if (Number.isFinite(a) && Number.isFinite(b) && b > a) {
    hrs = Math.round(((b - a) / 3600000) * 10) / 10;
  } else {
    hrs = Math.max(0, Number(row.logged_hours) || 0);
    if (hrs > 0) hrs = Math.round(hrs * 10) / 10;
  }
  if (!(hrs > 0.05)) {
    row.act_qty = null;
    row.act_shifts = null;
    row.act_hours = null;
    return;
  }
  const per = Math.max(1, Number(shiftHours) || 8);
  const estH = Number(row.est_hours) > 0 ? Number(row.est_hours) : 0;
  const planQty = Number(row.line_qty ?? row.qty) || 0;
  row.act_hours = hrs;
  row.act_shifts = Math.max(1, Math.ceil(hrs / per));
  row.act_qty =
    estH > 0.05 && planQty > 0 ? Math.max(0, Math.round(planQty * (hrs / estH))) : planQty || null;
}

/**
 * Add est_shifts / est_hours / logged_hours. System dates = live pack later.
 * Fast path: stored setup_min / run_min (machine final) — skip heavy JC recompute.
 * Legacy rows (mins NULL): fill from Machine Master cavity/cycle/setup, persist, then fast path.
 * Slow path: calcJobCardProductionTime only when machine rates unavailable.
 */
async function attachPlanLineEstimates(rows = []) {
  const list = rows || [];
  if (!list.length) return list;

  const loggedMap = await loggedHoursByJc(list.map((r) => r.pjobcardno || r.job_card_no));

  /** One-shot backfill so drawer / board show Setup Min · Run Min for old lines. */
  const missingMins = list.filter(
    (r) =>
      Number(r.maccode) > 0 &&
      Number(r.docno) > 0 &&
      (r.setup_min == null || r.setup_min === "" || r.run_min == null || r.run_min === "")
  );
  const persist = [];
  if (missingMins.length) {
    const rateMap = await ratesByMac([
      ...new Set(missingMins.map((r) => Number(r.maccode)).filter((n) => n > 0)),
    ]);
    for (const row of missingMins) {
      const mins = calcMachineSetupRunMins(
        rateMap.get(Number(row.maccode)),
        Number(row.qty) || 0
      );
      if (mins.setup_min == null && mins.run_min == null) continue;
      row.setup_min = mins.setup_min;
      row.run_min = mins.run_min;
      persist.push({
        docno: Number(row.docno),
        setup_min: mins.setup_min,
        run_min: mins.run_min,
      });
    }
    if (persist.length) {
      try {
        await persistSetupRunMins(persist);
      } catch {
        /* non-fatal — response still has mins */
      }
    }
  }

  const needCalc = list.filter(
    (r) => !(Number(r.setup_min) >= 0 && Number(r.run_min) >= 0 && Number(r.maccode) > 0)
  );
  const itemDcodes = [
    ...new Set(needCalc.map((r) => Number(r.itemdcode)).filter((n) => n > 0)),
  ];
  const primeByItem = itemDcodes.length ? await loadPrimeProcesses(itemDcodes) : new Map();
  const estCache = new Map();
  /** day_min × plan_pct for system suggest span (blank day_min → 600 = 10h). */
  const rateMap = await ratesByMac([
    ...new Set(list.map((r) => Number(r.maccode)).filter((n) => n > 0)),
  ]);

  for (const row of list) {
    const setupMin = Number(row.setup_min);
    const runMin = Number(row.run_min);
    const storedOk =
      Number(row.maccode) > 0 &&
      Number.isFinite(setupMin) &&
      setupMin >= 0 &&
      Number.isFinite(runMin) &&
      runMin >= 0;

    if (storedOk) {
      const setupSec = setupMin * 60;
      const runSec = runMin * 60;
      const sec = setupSec + runSec;
      const hrs = sec > 0 ? Math.round((sec / 3600) * 10) / 10 : null;
      const macRates = rateMap.get(Number(row.maccode)) || {};
      Object.assign(row, {
        plan_qty: Number(row.qty) || 0,
        line_qty: Number(row.line_qty ?? row.qty) || 0,
        multi_jc_split: false,
        est_setup_seconds: setupSec || null,
        est_run_seconds: runSec || null,
        est_hours: hrs,
        est_shifts: hrs > 0 ? hoursToPlanShifts(hrs, macRates) : null,
        plan_day_hrs: effectivePlanDayHours(macRates),
        est_error: null,
      });
    } else {
      const itemdcode = Number(row.itemdcode) || 0;
      const qty = Number(row.qty) || 0;
      const plan = Array.isArray(row.process_plan) ? row.process_plan : [];
      const cacheKey = `${itemdcode}:${qty}:${processPlanSig(plan)}`;

      let estimate = estCache.get(cacheKey);
      if (!estimate) {
        try {
          estimate = calcJobCardProductionTime({
            qty,
            stages: primeByItem.get(itemdcode) || [],
            process_plan: plan,
          });
        } catch (err) {
          estimate = {
            valid: false,
            plan_error: err?.message || "Estimate failed",
            qty,
            stages: [],
          };
        }
        estCache.set(cacheKey, estimate);
      }

      Object.assign(row, planLineEstimate(estimate, row.maccode, row.stage_no, row.qty));
      if (
        Number(row.maccode) > 0 &&
        (row.setup_min == null || row.run_min == null) &&
        (row.est_setup_seconds != null || row.est_run_seconds != null)
      ) {
        row.setup_min = Math.floor((Number(row.est_setup_seconds) || 0) / 60);
        row.run_min = Math.floor((Number(row.est_run_seconds) || 0) / 60);
      }
      row.plan_day_hrs = effectivePlanDayHours(rateMap.get(Number(row.maccode)) || {});
    }

    const jcNo = String(row.pjobcardno || row.job_card_no || "").trim();
    const mac = Number(row.maccode);
    /** Prefer this machine's entries; fallback to JC-total only when mac missing. */
    let logged = jcNo
      ? Number(mac > 0 ? loggedMap.get(`${jcNo}:${mac}`) || 0 : loggedMap.get(jcNo) || 0)
      : 0;
    /**
     * Planning + no act_start → logged_hours = 0.
     * Old cron wrote System prod_entry from manpower alone; FE Done/FIFO must wait for Start.
     * Cron also soft-deletes those leftover System rows so Start does not revive fake hours.
     */
    const st = String(row.status || "").trim().toLowerCase();
    if (st === "planning" && !row.act_start) logged = 0;
    row.logged_hours = logged;
    if (!Number(row.job_card_docno)) row.est_error = "Missing job card.";

    /** Complete board: act_qty / act_shifts / act_hours from act_start→act_end (FE only displays). */
    attachCompleteActualStats(row, SHIFT_HOURS);
  }

  return list;
}

/**
 * Slim process_plan for board DnD — ids only (no names / rm_items).
 * Shared once per JC via process_plans map (not repeated on every stage row).
 */
function slimProcessPlan(plan = []) {
  return (Array.isArray(plan) ? plan : [])
    .map((s) => {
      const process_id = Number(s.process_id) || null;
      if (!process_id) return null;
      const machines = (s.machines || [])
        .map((m) => Number(m.machine_id ?? m.maccode ?? m.id))
        .filter((id) => id > 0)
        .map((machine_id) => ({ machine_id }));
      return {
        stage_no: s.stage_no != null ? Number(s.stage_no) : null,
        process_id,
        machines,
      };
    })
    .filter(Boolean);
}

/** Lean /plan/table row — board + calendar + table list (no process_plan; see process_plans). */
function toPlanTableRow(row = {}) {
  /** Date/timestamptz → YYYY-MM-DD (local). Never String(date).slice — that becomes "Fri Nov 20". */
  const d = (v) => {
    if (!v) return null;
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v.trim())) return v.trim().slice(0, 10);
    const dt = v instanceof Date ? v : new Date(v);
    if (Number.isNaN(dt.getTime())) return null;
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
  };
  const out = {
    docno: Number(row.docno) || null,
    pjobcardno: row.pjobcardno || null,
    job_card_docno: Number(row.job_card_docno) || null,
    prime_item_code: row.prime_item_code || null,
    proccode: Number(row.proccode) || null,
    process_name: row.process_name || null,
    maccode: row.maccode != null ? Number(row.maccode) : null,
    machine_name: row.machine_name || null,
    stage_no: row.stage_no != null ? Number(row.stage_no) : null,
    status: String(row.status || "pending").toLowerCase(),
    qty: Number(row.line_qty ?? row.qty) || 0,
    plan_qty: Number(row.plan_qty ?? row.qty) || 0,
    jobcarddt: d(row.jobcarddt),
    setup_min: row.setup_min != null ? Number(row.setup_min) : null,
    run_min: row.run_min != null ? Number(row.run_min) : null,
    queue_seq: row.queue_seq != null ? Number(row.queue_seq) : null,
    est_shifts: row.est_shifts != null ? Number(row.est_shifts) : null,
    est_hours: row.est_hours != null ? Number(row.est_hours) : null,
    est_setup_seconds: row.est_setup_seconds != null ? Number(row.est_setup_seconds) : null,
    est_run_seconds: row.est_run_seconds != null ? Number(row.est_run_seconds) : null,
    plan_day_hrs: row.plan_day_hrs != null ? Number(row.plan_day_hrs) : null,
    /** Consume from prod_plan_log — minutes only (FE → hours). */
    done_min: Math.max(0, Number(row.log_done_min) || 0),
    hold_count: Math.max(0, Number(row.hold_count) || 0),
  };
  if (row.hold_since) {
    const hs = row.hold_since instanceof Date ? row.hold_since.toISOString() : String(row.hold_since);
    if (hs) out.hold_since = hs;
  }
  if (row.act_qty != null && Number(row.act_qty) >= 0) out.act_qty = Number(row.act_qty);
  if (row.act_shifts != null && Number(row.act_shifts) > 0) out.act_shifts = Number(row.act_shifts);
  if (row.act_hours != null && Number(row.act_hours) > 0) out.act_hours = Number(row.act_hours);

  if (row.multi_jc_split) out.multi_jc_split = true;
  const dept = String(row.process_deptname || "").trim();
  if (dept) out.process_deptname = dept;
  // Live sys_* only when computed (board/calendar); table view skips.
  if (row.sys_start) out.sys_start = d(row.sys_start);
  if (row.sys_end) out.sys_end = d(row.sys_end);
  /** Board Pl/Est — BE resolveBoardSchedule (FE display only). */
  if (row.pl_dt) out.pl_dt = d(row.pl_dt);
  if (row.est_dt) out.est_dt = d(row.est_dt);
  if (row.pl_kind) out.pl_kind = String(row.pl_kind);
  if (row.mp_start) out.mp_start = d(row.mp_start);
  if (row.mp_end) out.mp_end = d(row.mp_end);
  /** Actual timestamps keep clock time — calendar FIFO / same-day half-half needs HH:mm. */
  const ts = (v) => {
    if (!v) return null;
    if (v instanceof Date && !Number.isNaN(v.getTime())) return v.toISOString();
    const dt = new Date(v);
    return Number.isNaN(dt.getTime()) ? null : dt.toISOString();
  };
  if (row.act_start) out.act_start = ts(row.act_start);
  if (row.act_end) out.act_end = ts(row.act_end);
  // Board edit audit (usere / datee only — no create/authorize cols on prod_plan)
  out.updated_by = row.updated_by_name || row.updated_by || null;
  out.updated_by_name = row.updated_by_name || row.updated_by || null;
  out.updated_at = row.updated_at || null;
  return out;
}

/** First RM on JC process_plan (later stages often have qty only). */
function firstPlanRm(process_plan = []) {
  for (const s of process_plan || []) {
    const r = (s.rm_items || [])[0];
    const d = Number(r?.rm_item_dcode ?? r?.itemdcode);
    if (!(d > 0)) continue;
    return {
      rm_itemdcode: d,
      rm_item_code: r.rm_item_code ? String(r.rm_item_code).trim() : null,
    };
  }
  return null;
}

/** dcode → IMS item_code. */
function rmItemCode(row = {}, itemMap = null) {
  if (row.rm_item_code) return String(row.rm_item_code).trim();
  const dcode = canonicalCode(row.rm_itemdcode);
  const code = dcode ? itemMap?.get?.(dcode)?.item_code : null;
  return code ? String(code).trim() : null;
}

/** /plan/get drawer row (+ RM wire code). */
function toPlanDetailRow(row = {}, itemMap = null) {
  const base = toPlanTableRow(row);
  const own = Number(row.rm_itemdcode) > 0 ? Number(row.rm_itemdcode) : null;
  const fb = own ? null : firstPlanRm(row.process_plan);
  const rm_itemdcode = own || fb?.rm_itemdcode || null;
  const rmQty = row.rm_qty != null && row.rm_qty !== "" ? Number(row.rm_qty) : null;
  return {
    ...base,
    line_qty: Number(row.line_qty ?? row.qty) || 0,
    act_start: row.act_start || null,
    act_end: row.act_end || null,
    est_error: row.est_error || null,
    rm_itemdcode,
    rm_item_code: rmItemCode(
      { rm_itemdcode, rm_item_code: row.rm_item_code || fb?.rm_item_code },
      itemMap
    ),
    rm_qty: Number.isFinite(rmQty) ? rmQty : null,
  };
}

/**
 * Board / calendar list payload.
 * @returns {{ data: object[], process_plans: Record<string, object[]>, total: number }}
 */
export async function listPlanningTableRows(jcDocno, filters = {}) {
  const rows = await listPlanRows(jcDocno, filters);
  if (!rows.length) return { data: [], process_plans: {}, total: 0 };
  const { itemMap } = await getImsMapsSafe();
  const rich = await attachHoldMetrics(await attachPlanLineEstimates(enrichPlanRows(rows, itemMap)));

  /** Board/calendar need live sys_*; table view skips (faster, no Sys Est columns). */
  const wantSys = filters?.include_sys_dates !== false;
  if (wantSys) {
    applyLiveSystemDates(rich);
  }

  const fromDate = String(filters?.from_date || "").slice(0, 10);
  const toDate = String(filters?.to_date || "").slice(0, 10);
  const filtered =
    /^\d{4}-\d{2}-\d{2}$/.test(fromDate) || /^\d{4}-\d{2}-\d{2}$/.test(toDate)
      ? rich.filter((r) => {
          const d = String(
            (wantSys ? r.sys_start : null) || r.jobcarddt || ""
          ).slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
          if (/^\d{4}-\d{2}-\d{2}$/.test(fromDate) && d < fromDate) return false;
          if (/^\d{4}-\d{2}-\d{2}$/.test(toDate) && d > toDate) return false;
          return true;
        })
      : rich;

  /** Consume minutes — then System End with MP by_day capacity (planned hours minus). */
  await attachLogDoneMinutes(filtered);
  if (wantSys) {
    const mpByJc = await mpByJcForPlanRows(filtered);
    applyBoardSchedule(filtered, mpByJc);
  }

  const wantPlans = filters?.include_process_plans !== false;
  /** One process_plan per JC — not copied onto every stage/machine row. */
  const process_plans = {};
  const data = filtered.map((row) => {
    if (wantPlans) {
      const pjc = String(row.pjobcardno || "").trim();
      if (pjc && !process_plans[pjc]) {
        process_plans[pjc] = slimProcessPlan(row.process_plan);
      }
    }
    return toPlanTableRow(row);
  });
  return { data, process_plans: wantPlans ? process_plans : {}, total: data.length };
}
