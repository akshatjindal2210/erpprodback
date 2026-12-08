/**
 * Calendar manpower service.
 *
 * Tables: prod_plan_mp (cells + ss/se clocks), prod_plan_mp_log (audit),
 *         prod_plan_log (past JC paint via sessions).
 * MP date mutate:
 *   · super_admin → past + today + future
 *   · special calendar_mp_today → today + future (incl. running shift)
 *   · others → future only
 *
 * Key exports: getOp, saveOp, updateOp, deleteOp, listShifts, listEmployeesHelper.
 */
import { extractListParams } from "../../../../core/lib/utils/query/queryHelper.js";
import { getCompanyDayStart } from "../../../../core/configuration/models/appConfig.model.js";
import { fetchEmpMaster, filterEmployeesLocal, sortEmployeesLocal } from "../../../../hrms/lib/erpApi.js";
import { toEmployeePickerRow } from "../../../../hrms/lib/config/views/employeeHelperViews.js";
import Holiday from "../../../../task/modules/holidays/models/holiday.model.js";
import { canMutateCalendarMpDate } from "../../../lib/utils/productionSpecialPermissions.js";
import { getShiftOp, listActiveShiftCodes, listShiftOps, appendShiftOpSegment, deleteShiftOpSegments, updateShiftOpSegment, isShiftActiveOnDate } from "../models/planManpower.model.js";
import { buildAttributedOccupancy, dayAfterYmd, dayBeforeYmd } from "../utils/occupancy/planOccupancy.js";
import { attachLogDoneMinutes, listRunSessionEventsByPlanDocnos, planActWindowsByPlanDocnos, safeMpLog } from "./planLog.service.js";
import { listPlanningTableRows } from "./plan.service.js";

function localTodayYmd() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Store shift clocks on MP row (history-safe if master changes later). */
function mpShift(meta) {
  return { ss: meta?.start_time || null, se: meta?.end_time || null };
}

/** Enforce calendar MP date rules (past / today / future). */
function assertMpMutateAllowed(dateYmd, ctx = {}) {
  const day = String(dateYmd || "").slice(0, 10);
  const today = localTodayYmd();
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
  if (ctx.isSuperAdmin || canMutateCalendarMpDate(ctx.authUser, day, today)) return;
  const err = new Error(
    day < today
      ? "Only super admin can plan past manpower."
      : "Today's manpower needs Calendar MP — Today permission (or super admin). Future days are open."
  );
  err.statusCode = 403;
  throw err;
}

/** Date gate only — module add/edit/delete already enforced by route accessControl. */
function assertMpActionAllowed(_action, dateYmd, ctx = {}) {
  assertMpMutateAllowed(dateYmd, ctx);
}

/**
 * Calendar past: enrich from prod_plan_log timestamps (+ mpdocno) + session events.
 * Past paint / Consume = ts segments ∩ MP (not stored min). Cells stay prod_plan_mp.
 */
async function enrichPlanRowsFromLog(planRows = []) {
  const list = planRows || [];
  if (!list.length) return { planRows: list, sessionEvents: [] };
  const docnos = list.map((r) => r.docno);
  const [map, sessionEvents] = await Promise.all([
    planActWindowsByPlanDocnos(docnos),
    listRunSessionEventsByPlanDocnos(docnos),
  ]);
  for (const row of list) {
    const w = map.get(Number(row.docno));
    if (!w) continue;
    if (w.first_start) {
      row.log_start = w.first_start;
      if (!row.act_start) row.act_start = w.first_start;
    }
    if (String(row.status || "").toLowerCase() === "complete" && !row.act_end) {
      row.act_end = w.last_complete || w.last_hold || null;
    }
  }
  return { planRows: list, sessionEvents };
}

/** List active shifts — order/kind already applied in listActiveShiftCodes; day_start for FE hint. */
export async function listShifts() {
  const data = await listActiveShiftCodes();
  const day_start = await getCompanyDayStart(); // cached after listActiveShiftCodes
  return { data, total: data.length, day_start };
}

/**
 * Get operator for one cell, OR range list for calendar.
 * Range: from_date / to_date → attributed JC occupancy.
 */
export async function getOp(body = {}) {
  const fromDate = String(body.from_date || body.fromDate || "").slice(0, 10);
  const toDate = String(body.to_date || body.toDate || "").slice(0, 10);

  // Date range (calendar)
  if (fromDate || toDate) {
    const wantAttr = body.attribute !== false && body.attribute !== 0 && body.attribute !== "0";
    const macFilter = Number(body.maccode ?? body.machine_id);
    const macOk = Number.isFinite(macFilter) && macFilter > 0 ? macFilter : null;

    const visible = await listShiftOps({
      from_date: fromDate || null,
      to_date: toDate || null,
      maccode: macOk,
    });

    let holidays = [];
    if (fromDate && toDate) {
      holidays = await Holiday.getBetween(fromDate, toDate);
    }

    if (!wantAttr) {
      return { data: visible, holidays, attributed: false, mp_by_jc: {}, sched_by_jc: {} };
    }

    const planPack = await listPlanningTableRows(null, {
      include_process_plans: false,
      include_sys_dates: true,
    });
    const { planRows, sessionEvents } = await enrichPlanRowsFromLog(planPack.data);
    /** Consume minutes for System End / FIFO remain (sched_by_jc). */
    await attachLogDoneMinutes(planRows);
    const shifts = await listActiveShiftCodes();

    /** Machines in this paint — prefix/suffix MP for full capacity, not only visible week. */
    const macsForRange = () => {
      if (macOk) return [macOk];
      const set = new Set();
      for (const r of visible || []) {
        const m = Number(r.m);
        if (m > 0) set.add(m);
      }
      for (const r of planRows || []) {
        const m = Number(r.maccode);
        if (m > 0) set.add(m);
      }
      return [...set];
    };

    // Manpower before window — so remain is correct
    let prefix = [];
    const before = fromDate ? dayBeforeYmd(fromDate) : null;
    const macs = macsForRange();
    if (before && macs.length) {
      prefix = await listShiftOps({
        to_date: before,
        maccode: macOk || undefined,
        maccodes: !macOk ? macs : undefined,
      });
    }

    /**
     * Manpower AFTER visible window (rest of week/month plan).
     * Calendar `data` stays trimmed; mp_by_jc / sched_by_jc use full capacity.
     */
    let suffix = [];
    const after = toDate ? dayAfterYmd(toDate) : null;
    if (after && macs.length) {
      suffix = await listShiftOps({
        from_date: after,
        maccode: macOk || undefined,
        maccodes: !macOk ? macs : undefined,
      });
    }

    const painted = buildAttributedOccupancy({
      shiftOpRows: [...prefix, ...visible, ...suffix],
      planRows,
      shifts,
      today: body.today || null,
      sessionEvents,
      visibleFrom: fromDate || null,
      visibleTo: toDate || null,
    });
    return {
      data: painted.data,
      holidays,
      attributed: true,
      mp_by_jc: painted.mp_by_jc || {},
      sched_by_jc: painted.sched_by_jc || {},
    };
  }

  // Single cell
  const maccode = Number(body.maccode ?? body.machine_id);
  const date = String(body.date || body.plan_date || "").slice(0, 10);
  const shift = Number(body.shift ?? body.shift_no);

  if (!Number.isFinite(maccode) || maccode <= 0 || !date || !(shift >= 1)) {
    const err = new Error("maccode, date, shift required.");
    err.statusCode = 400;
    throw err;
  }

  const data = await getShiftOp(maccode, date, shift);
  return { data };
}

/** Save manpower — one cell or slots[]. Past dates → super_admin only. */
export async function saveOp(body = {}, ctx = {}) {
  const { user } = ctx;
  const maccode = Number(body.maccode ?? body.machine_id);
  const empCode = String(body.emp_code || "").trim();
  const empName = body.emp_name;
  const shifts = await listActiveShiftCodes();

  // Bulk slots
  if (Array.isArray(body.slots)) {
    if (!Number.isFinite(maccode) || maccode <= 0 || !empCode || !body.slots.length) {
      const err = new Error("maccode, emp_code, slots required.");
      err.statusCode = 400;
      throw err;
    }

    const slots = [];
    for (const s of body.slots) {
      const date = String(s?.date || "").slice(0, 10);
      const shift = Number(s?.shift);
      if (date && shift >= 1) slots.push({ date, shift });
    }
    slots.sort((a, b) => a.date.localeCompare(b.date) || a.shift - b.shift);
    for (const s of slots) assertMpActionAllowed("add", s.date, ctx);

    const data = [];
    for (const s of slots) {
      const meta = shifts.find((x) => Number(x.id) === Number(s.shift));
      if (!meta || !isShiftActiveOnDate(meta, s.date)) {
        const err = new Error("Shift " + s.shift + " is not active on " + s.date + ".");
        err.statusCode = 400;
        throw err;
      }

      const saved = await appendShiftOpSegment({
        maccode,
        plan_date: s.date,
        shift_no: s.shift,
        emp_code: empCode,
        emp_name: empName,
        created_by: user,
        ...mpShift(meta),
      });
      data.push(saved);
    }

    const first = slots[0];
    const last = slots[slots.length - 1];
    const shiftMeta = shifts.find((x) => Number(x.id) === Number(first?.shift));
    const dayShort = (iso) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
      return m ? `${m[3]}/${m[2]}` : null;
    };
    const range =
      first && last && first.date !== last.date
        ? `${dayShort(first.date)}–${dayShort(last.date)}`
        : dayShort(first?.date);
    const sh = shiftMeta?.code || shiftMeta?.short;
    await safeMpLog({
      action: "add",
      mac: maccode,
      mpdocno: data[0]?.i ?? data[0]?.id ?? null,
      emp: empCode,
      userc: user,
      note: [empName, sh ? `Shift ${sh}` : null, slots.length > 1 ? `${slots.length} slots` : null, range]
        .filter(Boolean)
        .join(" · ") || null,
    });

    return { message: "Saved " + data.length + " slot(s).", data };
  }

  // Single cell
  const date = String(body.date || body.plan_date || "").slice(0, 10);
  const shift = Number(body.shift ?? body.shift_no);

  if (!Number.isFinite(maccode) || maccode <= 0 || !date || !(shift >= 1) || !empCode) {
    const err = new Error("maccode, date, shift, emp_code required.");
    err.statusCode = 400;
    throw err;
  }
  assertMpActionAllowed("add", date, ctx);

  const meta = shifts.find((x) => Number(x.id) === Number(shift));
  if (!meta || !isShiftActiveOnDate(meta, date)) {
    const err = new Error("Shift " + shift + " is not active on " + date + ".");
    err.statusCode = 400;
    throw err;
  }

  const saved = await appendShiftOpSegment({
    maccode,
    plan_date: date,
    shift_no: shift,
    emp_code: empCode,
    emp_name: empName,
    created_by: user,
    ...mpShift(meta),
  });
  const day = date.slice(8, 10) + "/" + date.slice(5, 7);
  const sh = meta?.code || meta?.short || null;
  await safeMpLog({
    action: "add",
    mac: maccode,
    mpdocno: saved?.i ?? saved?.id ?? null,
    emp: empCode,
    userc: user,
    note: [empName || null, sh ? `Shift ${sh}` : null, day].filter(Boolean).join(" · ") || null,
  });

  return { message: "Manpower saved.", data: saved };
}

/** Clear whole cell manpower. Past → super_admin only. */
export async function deleteOp(body = {}, ctx = {}) {
  const { user } = ctx;
  const maccode = Number(body.maccode ?? body.machine_id);
  const date = String(body.date || body.plan_date || "").slice(0, 10);
  const shift = Number(body.shift ?? body.shift_no);

  if (!Number.isFinite(maccode) || maccode <= 0 || !date || !(shift >= 1)) {
    const err = new Error("maccode, date, shift required.");
    err.statusCode = 400;
    throw err;
  }
  assertMpActionAllowed("delete", date, ctx);

  const data = await deleteShiftOpSegments({
    maccode,
    plan_date: date,
    shift_no: shift,
  });
  if (!data || !data.length) {
    const err = new Error("No manpower found to remove.");
    err.statusCode = 404;
    throw err;
  }

  const first = data[0] || {};
  const day = date.slice(8, 10) + "/" + date.slice(5, 7);
  await safeMpLog({
    action: "delete",
    mac: maccode,
    mpdocno: first.i ?? first.id ?? null,
    emp: first.e || first.emp_code || null,
    userc: user,
    note: [first.n || first.emp_name || null, day].filter(Boolean).join(" · ") || null,
  });

  return { message: "Shift manpower cleared.", data };
}

/** Update manpower — by id, or replace whole cell. Past → super_admin only. */
export async function updateOp(body = {}, ctx = {}) {
  const { user } = ctx;
  const maccode = Number(body.maccode ?? body.machine_id);
  const date = String(body.date || body.plan_date || "").slice(0, 10);
  const shift = Number(body.shift ?? body.shift_no);
  const empCode = String(body.emp_code || "").trim();
  const empName = body.emp_name != null ? String(body.emp_name).trim() : null;

  if (!Number.isFinite(maccode) || maccode <= 0 || !date || !(shift >= 1)) {
    const err = new Error("maccode, date, shift required.");
    err.statusCode = 400;
    throw err;
  }
  assertMpActionAllowed("edit", date, ctx);
  if (!empCode) {
    const err = new Error("emp_code required.");
    err.statusCode = 400;
    throw err;
  }

  const rowId = Number(body.id ?? body.i);

  // Update one segment by id
  if (Number.isFinite(rowId) && rowId > 0) {
    const data = await updateShiftOpSegment({
      id: rowId,
      emp_code: empCode,
      emp_name: empName,
      updated_by: user,
    });
    if (!data) {
      const err = new Error("Manpower row not found.");
      err.statusCode = 404;
      throw err;
    }

    const day = date.slice(8, 10) + "/" + date.slice(5, 7);
    await safeMpLog({
      action: "update",
      mac: maccode,
      mpdocno: rowId,
      emp: empCode,
      userc: user,
      note: [empName || null, day].filter(Boolean).join(" · ") || null,
    });

    return { message: "Manpower updated.", data };
  }

  // No id → clear cell then add
  const removed = await deleteShiftOpSegments({
    maccode,
    plan_date: date,
    shift_no: shift,
  });
  if (!removed || !removed.length) {
    const err = new Error("No manpower found to update.");
    err.statusCode = 404;
    throw err;
  }

  const shifts = await listActiveShiftCodes();
  const meta = shifts.find((x) => Number(x.id) === Number(shift));
  const saved = await appendShiftOpSegment({
    maccode,
    plan_date: date,
    shift_no: shift,
    emp_code: empCode,
    emp_name: empName,
    created_by: user,
    ...mpShift(meta),
  });
  const day = date.slice(8, 10) + "/" + date.slice(5, 7);
  await safeMpLog({
    action: "update",
    mac: maccode,
    mpdocno: saved?.i ?? saved?.id ?? null,
    emp: empCode,
    userc: user,
    note: [empName || null, day].filter(Boolean).join(" · ") || null,
  });

  return { message: "Manpower updated.", data: saved };
}

/** Employee picker list / one emp. */
export async function employeesHelper(body = {}) {
  const empCode = String(body.emp_code ?? body.id ?? "").trim();
  const allEmps = await fetchEmpMaster({});

  if (empCode) {
    const hit = allEmps.find(
      (r) => String(r.emp_code) === empCode || String(r.emp_dcode) === empCode
    );
    return { data: hit ? toEmployeePickerRow(hit) : null };
  }

  const { page, limit, search } = extractListParams(body);
  const preferredDept = String(body.deptname || body.preferred_dept || "")
    .trim()
    .toLowerCase();
  const filterDepts = (Array.isArray(body.deptnames) ? body.deptnames : [])
    .map((d) => String(d || "").trim().toLowerCase())
    .filter(Boolean);

  let pageNo = Number(page) || 1;
  if (pageNo < 1) pageNo = 1;

  let pageSize = Number(limit) || 40;
  if (pageSize < 1) pageSize = 1;
  if (pageSize > 100) pageSize = 100;

  let list = sortEmployeesLocal(filterEmployeesLocal(allEmps, { search }), "emp_code", "ASC");

  // Hard filter (e.g. PE Quality Inspector → QC / QC Assurance / QC Incoming only).
  if (filterDepts.length) {
    const allow = new Set(filterDepts);
    list = list.filter((a) => allow.has(String(a.deptname || "").trim().toLowerCase()));
  } else if (preferredDept) {
    list = [...list].sort((a, b) => {
      const aMatch = String(a.deptname || "").trim().toLowerCase() === preferredDept ? 0 : 1;
      const bMatch = String(b.deptname || "").trim().toLowerCase() === preferredDept ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return String(a.emp_code || "").localeCompare(String(b.emp_code || ""));
    });
  }

  const start = (pageNo - 1) * pageSize;
  const pageRows = list.slice(start, start + pageSize).map(toEmployeePickerRow);

  return {
    data: pageRows,
    total: list.length,
    page: pageNo,
    limit: pageSize,
  };
}
