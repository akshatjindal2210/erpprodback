/**
 * Pending approvals: Extend hours + Hold.
 * approved: NULL = pending, true = approved, false = rejected.
 * Until approved → board status / run_min do NOT change.
 */
import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T, ENGINEERING_TABLES as E } from "../../../../../config/db/dbTables.js";
import { PROCESS_STATUS } from "../../jc/processPlanStatus.js";
import { calcMachineSetupRunMins } from "../../jc/jobCardProductionTime.js";
import { findPlanLine, updatePlanLine } from "../models/plan.model.js";
import { findPlanLog } from "../models/planLog.model.js";
import { ratesByMac } from "../models/planManpower.model.js";
import {
  writePlanLog,
  patchPlanLog,
  resolvePlanLogLinks,
  sessionMinutesForPlanLog,
} from "./planLog.service.js";

const EXTEND_ACTIONS = new Set(["extend_request", "extend", "extend_reject"]);
const HOLD_ACTIONS = new Set(["hold_request", "hold", "hold_reject"]);

function kindFromAction(action) {
  const a = String(action || "").toLowerCase();
  if (HOLD_ACTIONS.has(a)) return "hold";
  if (EXTEND_ACTIONS.has(a)) return "extend";
  return null;
}

/** Load pending/processed request + machine/process names (raw plan_log row). */
async function loadRequest(docno) {
  const row = await findPlanLog(docno);
  if (!row) return null;

  const action = String(row.action || "").toLowerCase();
  const kind = kindFromAction(action);
  if (!kind) return null;

  let status = "pending";
  if (row.approved === true) status = "approved";
  if (row.approved === false) status = "rejected";

  const planDoc = row.plandoc != null ? Number(row.plandoc) : row.plan_docno != null ? Number(row.plan_docno) : null;
  const seqN = row.seq != null && row.seq !== "" ? Number(row.seq) : NaN;
  const mpN = row.mpdocno != null && row.mpdocno !== "" ? Number(row.mpdocno) : NaN;
  const out = {
    id: Number(row.docno),
    kind,
    plan_docno: Number.isFinite(planDoc) && planDoc > 0 ? planDoc : null,
    pjobcardno: row.pjobcardno || null,
    maccode: row.maccode != null ? Number(row.maccode) : null,
    machine_name: null,
    process_name: null,
    stage_no: null,
    seq: Number.isFinite(seqN) ? seqN : null,
    mpdocno: Number.isFinite(mpN) ? mpN : null,
    /** Ledger minutes (DB) — hours are derived only for UI. */
    min: row.min != null && row.min !== "" ? Math.round(Number(row.min) * 100) / 100 : null,
    extend_hours:
      kind === "extend" && row.min != null
        ? Math.round((Number(row.min) / 60) * 100) / 100
        : null,
    remark: row.note || null,
    status,
    requested_by: row.userc || null,
    requested_at: row.datec || null,
    approved_by: row.usera || null,
    approved_at: row.datea || null,
    reject_remark: status === "rejected" ? row.note || null : null,
  };

  if (!out.plan_docno) return out;

  const nameRows = await dbQuery(
    `SELECT p.stageno AS stage_no, p.maccode,
            m.macname AS machine_name, pr.procname AS process_name
     FROM ${T.PLAN} p
     LEFT JOIN ${E.MACHINE_MASTER} m ON m.maccode = COALESCE($2::int, p.maccode)
     LEFT JOIN ${E.PROCESS_MASTER} pr ON pr.proccode = p.proccode
     WHERE p.docno = $1`,
    [out.plan_docno, out.maccode]
  );
  const names = nameRows[0];
  if (names) {
    out.machine_name = names.machine_name || null;
    out.process_name = names.process_name || null;
    if (names.stage_no != null) out.stage_no = Number(names.stage_no);
    if (names.maccode != null && out.maccode == null) out.maccode = Number(names.maccode);
  }

  return out;
}

const loadExtend = loadRequest;

function assertAuth(ctx, verb) {
  if (!ctx.perm.can_authorize && !ctx.isSuperAdmin) {
    const err = new Error(`Authorize permission required to ${verb}.`);
    err.statusCode = 403;
    throw err;
  }
}

/** Create pending extend request — run_min unchanged until approve. */
export async function requestExtend(body = {}, ctx) {
  const docno = Number(body.docno ?? body.id);
  if (!Number.isFinite(docno) || docno <= 0) {
    const err = new Error("docno is required.");
    err.statusCode = 400;
    throw err;
  }

  if (!ctx.perm.can_edit && !ctx.isSuperAdmin) {
    const err = new Error("Edit permission required to extend.");
    err.statusCode = 403;
    throw err;
  }

  const line = await findPlanLine(docno);
  if (!line) {
    const err = new Error("Plan line not found.");
    err.statusCode = 404;
    throw err;
  }

  if (String(line.status || "").toLowerCase() !== PROCESS_STATUS.RUNNING) {
    const err = new Error("Only Running jobs can be extended.");
    err.statusCode = 400;
    throw err;
  }

  const hours = Number(body.extend_hours);
  if (!Number.isFinite(hours) || hours <= 0) {
    const err = new Error("Enter hours greater than 0.");
    err.statusCode = 400;
    throw err;
  }

  const openRows = await dbQuery(
    `SELECT docno FROM ${T.PLAN_LOG}
     WHERE plandoc = $1 AND action = 'extend_request' AND approved IS NULL
     LIMIT 1`,
    [docno]
  );
  if (openRows[0]) {
    const err = new Error("An extend request is already pending approval for this job.");
    err.statusCode = 409;
    throw err;
  }

  const addH = Math.round(hours * 100) / 100;
  const remark = body.remark ? String(body.remark).trim() : null;
  let note = "Extend +" + addH + "h submitted for approval";
  if (remark) note = "Extend +" + addH + "h submitted — " + remark;

  /** min = requested extend minutes (ledger) — minutes first, 2 dp like Hold. */
  const extendMin = Math.round(addH * 60 * 100) / 100;
  const logTs = new Date();
  const sessionMin = await sessionMinutesForPlanLog(docno, logTs, "hold");
  if (sessionMin > 0) {
    note = note + ` · ran ${sessionMin}m this session`;
  }
  const { seq, mpdocno } = await resolvePlanLogLinks(line, logTs);

  const inserted = await writePlanLog({
    action: "extend_request",
    oaction: line.status || null,
    plandoc: docno,
    min: extendMin,
    ts: logTs,
    seq,
    mpdocno,
    userc: ctx.user,
    approved: null,
    note,
  });

  const data = await loadRequest(inserted?.docno);
  const showH = data?.extend_hours != null ? Math.round(Number(data.extend_hours) * 10) / 10 : addH;

  if (body.approve === true || body.auto_approve === true) {
    if (!ctx.perm.can_authorize && !ctx.isSuperAdmin) {
      const err = new Error("Authorize permission required to approve on save.");
      err.statusCode = 403;
      throw err;
    }
    return approveExtend({ id: inserted?.docno }, ctx);
  }

  return {
    message: "Extend +" + showH + "h sent for approval.",
    data,
  };
}

/**
 * Create pending Hold request — status stays Running until approve.
 */
export async function requestHold(body = {}, ctx) {
  const docno = Number(body.docno ?? body.id);
  if (!Number.isFinite(docno) || docno <= 0) {
    const err = new Error("docno is required.");
    err.statusCode = 400;
    throw err;
  }

  if (!ctx.perm.can_edit && !ctx.isSuperAdmin) {
    const err = new Error("Edit permission required to hold.");
    err.statusCode = 403;
    throw err;
  }

  const line = await findPlanLine(docno);
  if (!line) {
    const err = new Error("Plan line not found.");
    err.statusCode = 404;
    throw err;
  }

  if (String(line.status || "").toLowerCase() !== PROCESS_STATUS.RUNNING) {
    const err = new Error("Only Running jobs can be held.");
    err.statusCode = 400;
    throw err;
  }

  const openRows = await dbQuery(
    `SELECT docno FROM ${T.PLAN_LOG}
     WHERE plandoc = $1 AND action = 'hold_request' AND approved IS NULL
     LIMIT 1`,
    [docno]
  );
  if (openRows[0]) {
    const err = new Error("A hold request is already pending approval for this job.");
    err.statusCode = 409;
    throw err;
  }

  const machineName = line.machine_name || (line.maccode != null ? "M" + line.maccode : "—");
  const processName = line.process_name || null;
  let note = "Hold submitted for approval on " + machineName;
  if (processName) note = note + " · " + processName;
  const remark = body.remark ? String(body.remark).trim() : null;
  if (remark) note = note + " — " + remark;

  /** Ledger: no run → min 0; ran → actual session minutes (approve keeps same min). */
  const logTs = new Date();
  const sessionMin = await sessionMinutesForPlanLog(docno, logTs, "hold");
  const { seq, mpdocno } = await resolvePlanLogLinks(line, logTs);

  const inserted = await writePlanLog({
    action: "hold_request",
    oaction: line.status || null,
    plandoc: docno,
    min: sessionMin ?? 0,
    ts: logTs,
    seq,
    mpdocno,
    userc: ctx.user,
    approved: null,
    note,
  });

  if (body.approve === true || body.auto_approve === true) {
    if (!ctx.perm.can_authorize && !ctx.isSuperAdmin) {
      const err = new Error("Authorize permission required to approve on save.");
      err.statusCode = 403;
      throw err;
    }
    return approveExtend({ id: inserted?.docno }, ctx);
  }

  return {
    message: "Hold sent for approval.",
    pending: true,
    data: await loadRequest(inserted?.docno),
  };
}

/** List pending Hold + Extend (Pending tab). */
export async function pendingExtends(body = {}) {
  let lim = Number(body.limit) || 200;
  if (lim < 1) lim = 1;
  if (lim > 500) lim = 500;

  const rows = await dbQuery(
    `SELECT l.docno FROM ${T.PLAN_LOG} l
     WHERE l.action IN ('extend_request', 'hold_request') AND l.approved IS NULL
     ORDER BY l.datec DESC, l.docno DESC
     LIMIT $1`,
    [lim]
  );

  const data = [];
  for (const r of rows || []) {
    const row = await loadRequest(r.docno);
    if (row) data.push(row);
  }

  return { data, count: data.length };
}

async function approveExtendInner(req, body, ctx) {
  const line = await findPlanLine(req.plan_docno);
  if (!line) {
    const err = new Error("Plan line not found.");
    err.statusCode = 404;
    throw err;
  }
  if (String(line.status || "").toLowerCase() !== PROCESS_STATUS.RUNNING) {
    const err = new Error("Job is no longer Running — cannot approve extend.");
    err.statusCode = 400;
    throw err;
  }

  let setupMin = line.setup_min != null ? Number(line.setup_min) : null;
  let runMin = line.run_min != null ? Number(line.run_min) : null;
  const maccode = Number(line.maccode) || 0;

  if (maccode > 0 && (setupMin == null || runMin == null)) {
    const rates = await ratesByMac([maccode]);
    const calc = calcMachineSetupRunMins(rates.get(maccode), Number(line.qty) || 0);
    if (setupMin == null) setupMin = calc.setup_min;
    if (runMin == null) runMin = calc.run_min;
  }

  /** Prefer ledger minutes (DB); hours only for note display. */
  const ledgerMin = req.min != null ? Number(req.min) : Number(req.extend_hours) * 60;
  const addMin = Math.max(1, Math.round(Math.max(0, ledgerMin) * 100) / 100);
  const runBefore = runMin != null ? Number(runMin) : 0;
  const runAfter = runBefore + addMin;
  const addH = Math.round((addMin / 60) * 100) / 100;

  const decideRaw = body.remark ?? body.decide_remark;
  const decide = decideRaw ? String(decideRaw).trim() : null;
  let note = "Extended +" + addH + "h approved";
  if (decide) note = "Extended +" + addH + "h approved — " + decide;

  await dbQuery(
    `UPDATE ${T.PLAN}
     SET setupmin = $2, runmin = $3, usere = $4, datee = $5
     WHERE docno = $1`,
    [req.plan_docno, setupMin, runAfter, ctx.user, new Date()]
  );

  await patchPlanLog(req.id, {
    action: "extend",
    oaction: "extend_request",
    approved: true,
    usere: ctx.user,
    usera: ctx.user,
    min: addMin,
    note,
  });

  const data = await loadRequest(req.id);
  data.setup_min = setupMin;
  data.run_min = runAfter;
  data.run_min_before = runBefore;
  data.run_min_after = runAfter;
  data.extend_hours = addH;

  return { message: "Extended by " + addH + "h.", data };
}

async function approveHoldInner(req, body, ctx) {
  const line = await findPlanLine(req.plan_docno);
  if (!line) {
    const err = new Error("Plan line not found.");
    err.statusCode = 404;
    throw err;
  }
  if (String(line.status || "").toLowerCase() !== PROCESS_STATUS.RUNNING) {
    const err = new Error("Job is no longer Running — cannot approve hold.");
    err.statusCode = 400;
    throw err;
  }

  const decideRaw = body.remark ?? body.decide_remark;
  const decide = decideRaw ? String(decideRaw).trim() : null;
  const machineName = line.machine_name || (line.maccode != null ? "M" + line.maccode : "—");
  let note = "Hold approved on " + machineName;
  if (decide) note = note + " — " + decide;

  const data = await updatePlanLine(req.plan_docno, {
    status: PROCESS_STATUS.HOLD,
    updated_by: ctx.user,
  });

  /** Recompute Start→now ∩ MP shift windows (do not keep stale wall-clock hold_request.min). */
  const sessionMin = await sessionMinutesForPlanLog(req.plan_docno, new Date(), "hold");

  await patchPlanLog(req.id, {
    action: "hold",
    oaction: "hold_request",
    approved: true,
    usere: ctx.user,
    usera: ctx.user,
    min: sessionMin,
    note,
  });

  return {
    message: "Hold approved.",
    data: { ...(await loadRequest(req.id)), plan: data },
  };
}

/** Approve pending Hold or Extend — only then board reflects. */
export async function approveExtend(body = {}, ctx) {
  const reqId = Number(body.id ?? body.extend_id);
  if (!Number.isFinite(reqId) || reqId <= 0) {
    const err = new Error("id is required.");
    err.statusCode = 400;
    throw err;
  }

  assertAuth(ctx, "approve");

  const req = await loadRequest(reqId);
  if (!req) {
    const err = new Error("Request not found.");
    err.statusCode = 404;
    throw err;
  }
  if (req.status !== "pending") {
    const err = new Error("This request is already processed.");
    err.statusCode = 409;
    throw err;
  }
  if (!req.plan_docno) {
    const err = new Error("Plan line not found.");
    err.statusCode = 404;
    throw err;
  }

  if (req.kind === "hold") return approveHoldInner(req, body, ctx);
  return approveExtendInner(req, body, ctx);
}

/** Edit pending Hold / Extend request (hours and/or remark) before approve. */
export async function updatePendingRequest(body = {}, ctx) {
  const reqId = Number(body.id ?? body.extend_id);
  if (!Number.isFinite(reqId) || reqId <= 0) {
    const err = new Error("id is required.");
    err.statusCode = 400;
    throw err;
  }
  if (!ctx.perm.can_edit && !ctx.isSuperAdmin) {
    const err = new Error("Edit permission required.");
    err.statusCode = 403;
    throw err;
  }

  const req = await loadRequest(reqId);
  if (!req) {
    const err = new Error("Request not found.");
    err.statusCode = 404;
    throw err;
  }
  if (req.status !== "pending") {
    const err = new Error("Only pending Hold / Extend requests can be edited.");
    err.statusCode = 409;
    throw err;
  }

  const remarkRaw = body.remark ?? body.note;
  const hasRemark = remarkRaw != null;
  const remark = hasRemark ? String(remarkRaw).trim() : null;
  const patch = { usere: ctx.user };

  if (req.kind === "extend") {
    const hoursRaw = body.extend_hours ?? body.hours;
    if (hoursRaw != null && hoursRaw !== "") {
      const h = Number(hoursRaw);
      if (!Number.isFinite(h) || h <= 0) {
        const err = new Error("extend_hours must be greater than 0.");
        err.statusCode = 400;
        throw err;
      }
      const addMin = Math.max(1, Math.round(h * 60 * 100) / 100);
      const addH = Math.round((addMin / 60) * 100) / 100;
      patch.min = addMin;
      if (hasRemark) {
        patch.note = remark || ("Extend +" + addH + "h submitted");
      } else {
        patch.note = "Extend +" + addH + "h submitted";
      }
    } else if (hasRemark) {
      patch.note = remark;
    }
  } else if (hasRemark) {
    patch.note = remark;
  }

  if (patch.min == null && patch.note === undefined) {
    const err = new Error("Nothing to update.");
    err.statusCode = 400;
    throw err;
  }

  await patchPlanLog(req.id, patch);
  return { message: "Request updated.", data: await loadRequest(req.id) };
}

/** Reject pending Hold or Extend — board unchanged. */
export async function rejectExtend(body = {}, ctx) {
  const reqId = Number(body.id ?? body.extend_id);
  if (!Number.isFinite(reqId) || reqId <= 0) {
    const err = new Error("id is required.");
    err.statusCode = 400;
    throw err;
  }

  assertAuth(ctx, "reject");

  const req = await loadRequest(reqId);
  if (!req) {
    const err = new Error("Request not found.");
    err.statusCode = 404;
    throw err;
  }
  if (req.status !== "pending") {
    const err = new Error("This request is already processed.");
    err.statusCode = 409;
    throw err;
  }

  const rejectRaw = body.reject_remark ?? body.remark;
  const rejectTxt = rejectRaw ? String(rejectRaw).trim() : null;

  if (req.kind === "hold") {
    let note = "Hold rejected";
    if (rejectTxt) note = "Hold rejected — " + rejectTxt;
    await patchPlanLog(req.id, {
      action: "hold_reject",
      oaction: "hold_request",
      approved: false,
      usere: ctx.user,
      usera: ctx.user,
      note,
    });
    return { message: "Hold request rejected.", data: await loadRequest(req.id) };
  }

  const addH = req.extend_hours != null ? Math.round(Number(req.extend_hours) * 10) / 10 : null;
  let note = "Extend +" + addH + "h rejected";
  if (rejectTxt) note = "Extend +" + addH + "h rejected — " + rejectTxt;

  await patchPlanLog(req.id, {
    action: "extend_reject",
    oaction: "extend_request",
    approved: false,
    usere: ctx.user,
    usera: ctx.user,
    note,
  });

  return {
    message: "Extend request rejected.",
    data: await loadRequest(req.id),
  };
}

export { loadExtend, loadRequest };
