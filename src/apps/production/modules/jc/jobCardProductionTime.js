/**
 * Job Card — Est. Production Time (per machine).
 *
 * Machine Master gives, per machine:
 *   cavity     = pcs per cycle (Machine Master; was speed)
 *   duration   = one cycle in seconds          (e.g. 60  → 100 pcs every 1 min)
 *   setup_time = setup in seconds, once per job (e.g. 3600 → 1h)
 *
 * Formula (each selected machine, full job qty):
 *   cycles  = ceil(qty / cavity)
 *   run     = cycles × duration
 *   total   = setup + run
 *   shifts  = ceil(total_hours / ((day_min/60) × plan_pct/100))
 *             = calendar days of capacity when no manpower
 *             day_min default 600 (10h), plan_pct default 80 → e.g. 8h/day
 *
 * Multiple Job Card (multi_jc) — see MULTI_JC_SPLIT_TIME in jobCard.config.js:
 *   false = machine-wise (default): each machine = full qty (current)
 *   true  = half-half: setup / run / total / shifts ÷ machine count
 */
import { findPrimeProcess } from "./models/jobCard.model.js";
import { MULTI_JC_SPLIT_TIME, SHIFT_HOURS } from "./jobCard.config.js";
import { storeQtyByRmItemDcodes } from "../../../rmstore/modules/issue-request/utils/stock/issueRequestCoilReserve.js";

export { SHIFT_HOURS };

/** Blank machine day_min → 600 min/day (10h). Used with plan_pct for system suggest span. */
export const DEFAULT_DAY_MIN = 600;
export const DEFAULT_PLAN_PCT = 80;

/**
 * Effective planned hours per calendar day:
 *   (day_min/60, default 10h) × plan_pct/100 (default 80%)
 * Example: 600 min × 80% = 8h/day → 100h job ≈ 13 days (ceil).
 */
export function effectivePlanDayHours(mac = {}) {
  const rawMin = Number(mac?.day_min);
  const dayHrs = (Number.isFinite(rawMin) && rawMin > 0 ? rawMin : DEFAULT_DAY_MIN) / 60;
  let pct = Number(mac?.plan_pct);
  if (!Number.isFinite(pct) || pct <= 0) pct = DEFAULT_PLAN_PCT;
  if (pct > 100) pct = 100;
  return Math.max(0.1, Math.round(dayHrs * pct) / 100);
}

/** Work hours → planned day count (system suggest; 1 unit = 1 calendar day @ dayAvg h). */
export function hoursToPlanShifts(hours, mac = {}) {
  const h = Math.max(0, Number(hours) || 0);
  return h > 0 ? Math.ceil(h / effectivePlanDayHours(mac)) : 0;
}

const toShifts = (seconds, mac = {}) => (seconds > 0 ? hoursToPlanShifts(seconds / 3600, mac) : 0);

/** Machine Master rates — cavity (pcs/cycle), duration (sec/cycle). */
export function parseMachineRates(mac = {}) {
  const cavityRaw = parseFloat(String(mac.cavity ?? mac.speed ?? "").replace(/,/g, ""));
  const cavity = Number.isFinite(cavityRaw) && cavityRaw > 0 ? cavityRaw : 1;
  const duration = Math.max(0, Number(mac.maccycletime ?? mac.duration) || 0);
  return { cavity, duration };
}

/**
 * Slot hours → required / expected qty for that machine.
 * cycles = floor(hours × 3600 / duration); qty = cycles × cavity.
 */
export function qtyFromSlotHours(mac, hours) {
  const { cavity, duration } = parseMachineRates(mac);
  const hrs = Math.max(0, Number(hours) || 0);
  if (!(duration > 0) || !(hrs > 0)) return 0;
  return Math.round(Math.floor((hrs * 3600) / duration) * cavity);
}

/** One machine making `qty` pcs → { setup, run, total, shifts } in seconds. */
function machineTime(mac, qty) {
  const { cavity, duration } = parseMachineRates(mac);
  const setup_seconds = Math.max(0, +mac.setup_time || 0);
  const cycles = qty > 0 ? Math.ceil(qty / cavity) : 0;
  const run_seconds = cycles * duration;
  const seconds = setup_seconds + run_seconds;
  return {
    machine_id: +mac.machine_id || +mac.maccode || null,
    machine_name: mac.macname || mac.name || mac.machine_label || `Machine ${mac.machine_id || mac.maccode}`,
    machine_number: mac.number || null,
    qty,
    cavity,
    duration,
    cycles,
    setup_seconds,
    run_seconds,
    seconds,
    shifts: toShifts(seconds, mac),
    day_min: mac.day_min != null && Number(mac.day_min) > 0 ? Number(mac.day_min) : null,
    plan_pct: mac.plan_pct != null ? Number(mac.plan_pct) : null,
  };
}

/**
 * Store on prod_plan when machine is final — whole minutes from Machine Master
 * cavity / cycle / setup_time × line qty.
 */
export function calcMachineSetupRunMins(mac, qty) {
  if (!mac) return { setup_min: null, run_min: null };
  const m = finalizeMachine(machineTime(mac, Math.max(0, Number(qty) || 0)));
  return {
    setup_min: Math.floor((Number(m.setup_seconds) || 0) / 60),
    run_min: Math.floor((Number(m.run_seconds) || 0) / 60),
  };
}

/** Snap to whole minutes — same as UI "44h 25m" lines — so top total = sum of rows. */
function finalizeMachine(m) {
  const setup_seconds = Math.floor(Math.max(0, +m.setup_seconds || 0) / 60) * 60;
  const run_seconds = Math.floor(Math.max(0, +m.run_seconds || 0) / 60) * 60;
  const seconds = setup_seconds + run_seconds;
  return { ...m, setup_seconds, run_seconds, seconds, shifts: toShifts(seconds, m) };
}

/**
 * true + multi_jc + 2+ machines → divide setup / run / total / shifts by machine count.
 * false → leave as calculated (current).
 */
function applyMultiJcSplit(machines, multiJc) {
  const n = machines.length;
  if (!MULTI_JC_SPLIT_TIME || !multiJc || n < 2) return machines.map(finalizeMachine);
  return machines.map((m) =>
    finalizeMachine({
      ...m,
      qty: m.qty / n,
      cycles: m.cycles / n,
      setup_seconds: m.setup_seconds / n,
      run_seconds: m.run_seconds / n,
    })
  );
}

const fail = (qty, plan_error) => ({
  valid: false,
  plan_error,
  qty,
  shift_hours: SHIFT_HOURS,
  total_seconds: null,
  shifts: null,
  stages: [],
});

/** Picked plan → { stage_no: { process_id, machine_ids, rm_item_dcodes } }. */
function picksByStage(process_plan = []) {
  const picks = {};
  for (const s of process_plan) {
    picks[+s.stage_no] = {
      process_id: +s.process_id,
      machine_ids: (s.machine_ids ?? (s.machines || []).map((m) => m.machine_id)).map(Number),
      rm_item_dcodes: (s.rm_item_dcodes ?? (s.rm_items || []).map((r) => r.rm_item_dcode)).map(Number),
    };
  }
  return picks;
}

export function calcJobCardProductionTime({ qty = 0, stages = [], process_plan = [] }) {
  const q = Math.max(0, +qty || 0);
  if (!stages.length) return fail(q, "No prime process saved for this item.");

  const picks = picksByStage(process_plan);
  const stageRows = [];
  let total_seconds = 0;
  let total_shifts = 0;

  for (const { stage_no, processes = [] } of stages) {
    const pick = picks[+stage_no] || {};
    const proc = processes.find((p) => p.process_id === pick.process_id);
    if (!proc) return fail(q, `Stage ${stage_no}: select a process.`);
    if (proc.machines?.length && !pick.machine_ids?.length) return fail(q, `Stage ${stage_no}: select a machine.`);
    if (proc.rm_items?.length && !pick.rm_item_dcodes?.length) return fail(q, `Stage ${stage_no}: select RM.`);

    const machines = applyMultiJcSplit(
      pick.machine_ids
        .map((id) => proc.machines?.find((m) => +m.machine_id === id))
        .filter(Boolean)
        .map((mac) => machineTime(mac, q)),
      Boolean(proc.multi_jc)
    );
    const stage_seconds = machines.reduce((sum, m) => sum + m.seconds, 0);
    const stage_shifts = machines.reduce((sum, m) => sum + (m.shifts || 0), 0);
    total_seconds += stage_seconds;
    total_shifts += stage_shifts;
    stageRows.push({
      stage_no,
      process_name: proc.process_name ?? null,
      multi_jc: Boolean(proc.multi_jc) && machines.length > 1,
      multi_jc_split: MULTI_JC_SPLIT_TIME && Boolean(proc.multi_jc) && machines.length > 1,
      seconds: stage_seconds,
      shifts: stage_shifts,
      machines,
    });
  }

  return {
    valid: true,
    qty: q,
    multi_jc_split_time: MULTI_JC_SPLIT_TIME,
    shift_hours: SHIFT_HOURS,
    total_seconds,
    shifts: total_shifts,
    stages: stageRows,
  };
}

/** One machine row from JC estimate (plan line maccode + stage). No maccode → first machine on stage. */
export function machineEstForPlan(est, maccode, stageNo = null) {
  if (!est?.valid || !est.stages?.length) return null;
  const mac = Number(maccode) || 0;
  const stage = stageNo != null ? Number(stageNo) : null;
  const pool = [];
  for (const st of est.stages) {
    if (stage != null && Number(st.stage_no) !== stage) continue;
    pool.push(...(st.machines || []));
  }
  if (!pool.length) return null;
  const hit = mac ? pool.find((m) => Number(m.machine_id) === mac) : pool[0];
  if (!hit) return null;

  const setup_seconds = Number(hit.setup_seconds) || 0;
  const run_seconds = Number(hit.run_seconds) || 0;
  const sec = setup_seconds + run_seconds;
  return {
    shifts: Number(hit.shifts) > 0 ? Number(hit.shifts) : sec > 0 ? toShifts(sec) : null,
    setup_seconds,
    run_seconds,
    qty: Number(hit.qty) > 0 ? Math.round(Number(hit.qty)) : null,
  };
}

/** Hours same as Setup / Run / Total chips (1 decimal). */
const fmtHrs = (h) => String(Math.round((Number(h) || 0) * 10) / 10);

function fmtNum(n, digits = 2) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "0";
  if (Number.isInteger(v)) return v.toLocaleString();
  return Number(v.toFixed(digits)).toLocaleString(undefined, {
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  });
}

/** Same DD/MM/YYYY as drawer. */
function fmtDocDay(v) {
  if (!v) return "—";
  if (typeof v === "string") {
    const m = v.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  }
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return "—";
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
}

const finiteNum = (v) => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const line = (key, label, value) => ({ key, label, value });

/**
 * View-drawer Formula — clear steps, not too short / not noisy.
 * Each line: values used → convert → result (matches chips above).
 */
export function buildEstFormulaBreakdown(row = {}, mac = {}) {
  const qty = Math.max(0, Number(row.line_qty ?? row.qty) || 0);
  const { cavity, duration } = parseMachineRates(mac);
  const rawDiv = qty > 0 && cavity > 0 ? qty / cavity : 0;
  const cycles = qty > 0 && cavity > 0 ? Math.ceil(rawDiv) : 0;
  const runSec = cycles * Math.max(0, duration);

  const setupMin = finiteNum(row.setup_min) ?? Math.floor(Math.max(0, Number(mac.setup_time) || 0) / 60);
  const runMin = finiteNum(row.run_min) ?? Math.floor(runSec / 60);
  const setupHrs = Math.round((setupMin / 60) * 10) / 10;
  const runHrs = Math.round((runMin / 60) * 10) / 10;
  const totalHrs = Number(row.est_hours) > 0 ? Number(row.est_hours) : Math.round(((setupMin + runMin) / 60) * 10) / 10;

  const dayMinRaw = Number(mac.day_min);
  const dayMin = Number.isFinite(dayMinRaw) && dayMinRaw > 0 ? dayMinRaw : DEFAULT_DAY_MIN;
  let planPct = Number(mac.plan_pct);
  if (!Number.isFinite(planPct) || planPct <= 0) planPct = DEFAULT_PLAN_PCT;
  if (planPct > 100) planPct = 100;
  const dayClockHrs = dayMin / 60;
  const dayHrs = effectivePlanDayHours(mac);
  const shifts = Number(row.est_shifts) > 0 ? Number(row.est_shifts) : totalHrs > 0 ? hoursToPlanShifts(totalHrs, mac) : null;
  const shiftRaw = totalHrs > 0 && dayHrs > 0 ? totalHrs / dayHrs : 0;

  const lines = [
    line(
      "qty",
      "Qty",
      cavity > 0
        ? `${fmtNum(qty)} pcs  |  cavity ${fmtNum(cavity)} pcs/cycle  |  cycle ${fmtNum(duration)} sec`
        : `${fmtNum(qty)} pcs`
    ),
    line(
      "cycles",
      "Cycles",
      qty > 0 && cavity > 0
        ? `${fmtNum(qty)} ÷ ${fmtNum(cavity)} = ${fmtNum(rawDiv, 2)}  →  ceil = ${fmtNum(cycles)}`
        : "—"
    ),
    line("setup", "Setup", `${fmtNum(setupMin)} min ÷ 60 = ${fmtHrs(setupHrs)}h`),
    line(
      "run",
      "Run",
      duration > 0 && cycles > 0
        ? `${fmtNum(cycles)} × ${fmtNum(duration)} sec = ${fmtNum(runSec)} sec ÷ 3600 = ${fmtHrs(runHrs)}h`
        : `${fmtNum(runMin)} min ÷ 60 = ${fmtHrs(runHrs)}h`
    ),
    line("total", "Total", `Setup ${fmtHrs(setupHrs)}h + Run ${fmtHrs(runHrs)}h = ${fmtHrs(totalHrs)}h`),
    line("day", "Day", `${fmtNum(dayMin)} min ÷ 60 = ${fmtHrs(dayClockHrs)}h × ${planPct}% = ${fmtHrs(dayHrs)}h`),
    line(
      "shifts",
      "Shifts",
      totalHrs > 0 && dayHrs > 0
        ? `${fmtHrs(totalHrs)} ÷ ${fmtHrs(dayHrs)}/day = ${fmtNum(shiftRaw, 2)}  →  ceil = ${shifts} days`
        : "—"
    ),
  ];

  if (row.sys_start && row.sys_end) {
    lines.push(line("span", "Span", `${fmtDocDay(row.sys_start)} → ${fmtDocDay(row.sys_end)}  (${shifts || "—"} days @ ${fmtHrs(dayHrs)}h)`));
  }

  return { total_hrs: totalHrs, day_hrs: dayHrs, est_shifts: shifts, lines };
}

/** Board / plan API — one prod_plan row (same math as Maintain JC). */
export function planLineEstimate(est, maccode, stageNo, jcQty) {
  const plan_qty = Math.max(0, Number(jcQty) || 0);
  const none = (est_error = null) => ({
    plan_qty,
    line_qty: plan_qty,
    multi_jc_split: false,
    est_shifts: null,
    est_setup_seconds: null,
    est_run_seconds: null,
    est_hours: null,
    est_error,
  });
  if (!est?.valid) return none(est?.plan_error || "No estimate");

  const m = machineEstForPlan(est, maccode, stageNo);
  if (!m) {
    const mac = Number(maccode) || 0;
    return none(mac ? `Machine ${mac} not on JC plan (stage ${stageNo ?? "?"})` : null);
  }

  const st = est.stages.find((s) => Number(s.stage_no) === Number(stageNo));
  const line_qty = m.qty ?? plan_qty;
  const sec = m.setup_seconds + m.run_seconds;
  return {
    ...none(),
    line_qty,
    multi_jc_split: Boolean(st?.multi_jc_split) && line_qty < plan_qty,
    est_shifts: m.shifts,
    est_setup_seconds: m.setup_seconds || null,
    est_run_seconds: m.run_seconds || null,
    est_hours: sec > 0 ? Math.round((sec / 3600) * 10) / 10 : null,
  };
}

/** Issuable store KG per stage (same pool as Issue Request) — attached onto estimate for UI view only. */
async function withRmAvailable(estimate, process_plan = []) {
  const plan = Array.isArray(process_plan) ? process_plan : [];
  const idsOf = (s) =>
    [...(s.rm_item_dcodes || []), ...(s.rm_items || []).map((r) => r.rm_item_dcode)]
      .map(Number)
      .filter((n) => Number.isFinite(n) && n > 0);
  const all = [...new Set(plan.flatMap(idsOf))];
  let byDcode = {};
  try {
    byDcode = all.length ? await storeQtyByRmItemDcodes(all) : {};
  } catch {
    byDcode = {};
  }
  const byStage = {};
  for (const s of plan) {
    const ids = idsOf(s);
    if (!ids.length) {
      byStage[Number(s.stage_no)] = null;
      continue;
    }
    if (ids.some((id) => byDcode[id] == null)) {
      byStage[Number(s.stage_no)] = null;
      continue;
    }
    byStage[Number(s.stage_no)] = +ids.reduce((sum, id) => sum + (Number(byDcode[id]) || 0), 0).toFixed(3);
  }
  const stages = Array.isArray(estimate?.stages) ? estimate.stages : [];
  return {
    ...estimate,
    stages: (stages.length ? stages : plan.map((s) => ({ stage_no: s.stage_no, machines: [] }))).map((st) => ({
      ...st,
      rm_available_kg: byStage[Number(st.stage_no)] ?? null,
    })),
    rm_available_by_stage: byStage,
  };
}

export async function estimateProductionForItem(itemDcode, qty, processPlan = []) {
  const stages = await findPrimeProcess(itemDcode);
  const base = !stages?.length
    ? fail(Math.max(0, +qty || 0), "No approved prime process saved for this item in Engineering → Prime Process Master.")
    : calcJobCardProductionTime({ qty, stages, process_plan: processPlan });
  return withRmAvailable(base, processPlan);
}
