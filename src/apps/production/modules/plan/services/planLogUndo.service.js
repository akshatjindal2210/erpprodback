/**
 * Register Delete = one step back.
 * pending → remove · reject → pending · approved Hold/Extend → reverse board · Start → PREV.
 */
import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { PROCESS_STATUS } from "../../jc/processPlanStatus.js";
import { findPlanLine, updatePlanLine } from "../models/plan.model.js";
import { deletePendingRequestLog, deletePlanLog, findPlanLog, hasLaterPlanChange } from "../models/planLog.model.js";
import { patchPlanLog } from "./planLog.service.js";
import { loadRequest } from "./planExtend.service.js";

function err(message, statusCode = 400) {
  const e = new Error(message);
  e.statusCode = statusCode;
  throw e;
}

function assertDeletePerm(ctx) {
  if (!ctx.perm.can_delete && !ctx.isSuperAdmin) {
    err("Delete permission required.", 403);
  }
}

function pendingNote(req) {
  if (req.kind === "hold") return "Hold submitted";
  const h = req.extend_hours != null ? Math.round(Number(req.extend_hours) * 10) / 10 : null;
  return h != null ? `Extend +${h}h submitted` : "Extend submitted";
}

/** Log row → pending Hold / Extend request again. */
async function restorePending(req, ctx) {
  const line = req.plan_docno ? await findPlanLine(req.plan_docno) : null;
  await patchPlanLog(req.id, {
    action: req.kind === "hold" ? "hold_request" : "extend_request",
    oaction: line?.status ? String(line.status).toLowerCase() : null,
    approved: null,
    clearApproved: true,
    usere: ctx.user,
    note: pendingNote(req),
  });
  return loadRequest(req.id);
}

async function assertTip(plandoc, logId) {
  if (await hasLaterPlanChange(plandoc, logId)) {
    err("Delete the newer action on this job first (Hold / Extend / Complete / Start).", 409);
  }
}

/** Block Start delete if a later stage is already Running / Hold / Complete. */
async function assertNoLaterStageHot(pjobcardno, stageNo) {
  const pjc = String(pjobcardno || "").trim();
  const stage = Number(stageNo);
  if (!pjc || !Number.isFinite(stage)) return;

  const rows = await dbQuery(
    `SELECT status FROM ${T.PLAN} WHERE pjobcardno = $1 AND stageno > $2`,
    [pjc, stage]
  );
  const hot = (rows || []).some((r) => {
    const s = String(r.status || "").toLowerCase();
    return (
      s === PROCESS_STATUS.RUNNING ||
      s === PROCESS_STATUS.HOLD ||
      s === PROCESS_STATUS.COMPLETE
    );
  });
  if (hot) {
    err("A later stage is already active — delete Start there first.", 409);
  }
}

/** Start unlocked next stage (Pending→Planning). Reverse when this stage is idle again. */
async function relockNextIfIdle(pjobcardno, stageNo, user) {
  const pjc = String(pjobcardno || "").trim();
  const stage = Number(stageNo);
  if (!pjc || !Number.isFinite(stage)) return;

  const same = await dbQuery(
    `SELECT status FROM ${T.PLAN} WHERE pjobcardno = $1 AND stageno = $2`,
    [pjc, stage]
  );
  const stillHot = (same || []).some((r) => {
    const s = String(r.status || "").toLowerCase();
    return s === PROCESS_STATUS.RUNNING || s === PROCESS_STATUS.HOLD || s === PROCESS_STATUS.COMPLETE;
  });
  if (stillHot) return;

  const [next] = await dbQuery(
    `SELECT MIN(stageno)::int AS stage_no FROM ${T.PLAN} WHERE pjobcardno = $1 AND stageno > $2`,
    [pjc, stage]
  );
  const nextStage = Number(next?.stage_no);
  if (!(nextStage > 0)) return;

  await dbQuery(
    `UPDATE ${T.PLAN}
     SET status = $3, usere = $5, datee = NOW()
     WHERE pjobcardno = $1 AND stageno = $2 AND LOWER(COALESCE(status, '')) = $4`,
    [pjc, nextStage, PROCESS_STATUS.PENDING, PROCESS_STATUS.PLANNING, user]
  );
}

async function undoStart(raw, ctx) {
  const planDoc = Number(raw.plandoc ?? raw.plan_docno);
  const logId = Number(raw.docno);
  if (!(planDoc > 0)) err("Plan line not found for this Start log.", 404);
  await assertTip(planDoc, logId);

  const line = await findPlanLine(planDoc);
  if (!line) err("Plan line not found.", 404);
  if (String(line.status || "").toLowerCase() !== PROCESS_STATUS.RUNNING) {
    err("Can only delete Start while the job is still Running.", 409);
  }
  await assertNoLaterStageHot(line.pjobcardno, line.stage_no);

  const prev = String(raw.oaction || "").toLowerCase();
  const backTo = [PROCESS_STATUS.HOLD, PROCESS_STATUS.PLANNING, PROCESS_STATUS.PENDING].includes(prev)
    ? prev
    : PROCESS_STATUS.PLANNING;

  await updatePlanLine(planDoc, { status: backTo, updated_by: ctx.user, skipCompleteGates: true });
  // Resume (Hold → Start) does not set actstart. Only a first start does — clear that.
  if (backTo !== PROCESS_STATUS.HOLD) {
    await dbQuery(
      `UPDATE ${T.PLAN} SET actstart = NULL, usere = $2, datee = NOW() WHERE docno = $1`,
      [planDoc, ctx.user]
    );
  }
  await relockNextIfIdle(line.pjobcardno, line.stage_no, ctx.user);
  await deletePlanLog(logId, ["start"]);
  return {
    message: `Start deleted — status is ${backTo} again.`,
    data: {
      id: logId,
      undo: "start",
      status: backTo,
      pjobcardno: line.pjobcardno || null,
      plan_docno: planDoc,
      kind: "start",
    },
  };
}

async function undoPending(req) {
  const deleted = await deletePendingRequestLog(req.id);
  if (!deleted) err("Pending request was already processed or removed.", 409);
  const kind = req.kind === "hold" ? "Hold" : "Extend";
  return {
    message: `${kind} request deleted.`,
    data: {
      id: req.id,
      undo: "delete_pending",
      kind: req.kind,
      pjobcardno: req.pjobcardno || null,
      plan_docno: req.plan_docno || null,
    },
  };
}

async function undoReject(req, ctx) {
  if (req.plan_docno > 0) await assertTip(req.plan_docno, req.id);
  const data = await restorePending(req, ctx);
  const kind = req.kind === "hold" ? "Hold" : "Extend";
  return {
    message: `${kind} reject deleted — request is pending again.`,
    data: { ...data, undo: "restore_pending" },
  };
}

async function undoHold(req, ctx) {
  if (!(req.plan_docno > 0)) err("Plan line not found.", 404);
  await assertTip(req.plan_docno, req.id);

  const line = await findPlanLine(req.plan_docno);
  if (!line) err("Plan line not found.", 404);
  if (String(line.status || "").toLowerCase() !== PROCESS_STATUS.HOLD) {
    err("Can only delete Hold while the job is still on Hold.", 409);
  }

  await updatePlanLine(req.plan_docno, {
    status: PROCESS_STATUS.RUNNING,
    updated_by: ctx.user,
    skipCompleteGates: true,
  });
  const data = await restorePending(req, ctx);
  return {
    message: "Hold deleted — job is Running again; Hold request is pending.",
    data: { ...data, undo: "undo_hold" },
  };
}

async function undoExtend(req, ctx) {
  if (!(req.plan_docno > 0)) err("Plan line not found.", 404);
  await assertTip(req.plan_docno, req.id);

  const line = await findPlanLine(req.plan_docno);
  if (!line) err("Plan line not found.", 404);
  if (String(line.status || "").toLowerCase() !== PROCESS_STATUS.RUNNING) {
    err("Can only delete Extend while the job is still Running.", 409);
  }

  // runmin is an integer column — same rounding as the approve write.
  const addMin = Math.max(0, Math.round(Number(req.min) || 0));
  const runAfter = Math.max(0, Math.round((Number(line.run_min) || 0) - addMin));
  await dbQuery(
    `UPDATE ${T.PLAN} SET runmin = $2, usere = $3, datee = NOW() WHERE docno = $1`,
    [req.plan_docno, runAfter, ctx.user]
  );

  const data = await restorePending(req, ctx);
  return {
    message: "Extend deleted — extra hours removed; Extend request is pending.",
    data: { ...data, undo: "undo_extend", run_min: runAfter },
  };
}

/** POST /plan/extend/delete — Register Delete by log id (reverts one action). */
export async function undoPlanLog(body = {}, ctx) {
  assertDeletePerm(ctx);

  const id = Number(body.id ?? body.extend_id);
  if (!(id > 0)) err("id is required.");

  const raw = await findPlanLog(id);
  if (!raw) err("Log not found.", 404);

  const action = String(raw.action || "").toLowerCase();
  if (action === "start") return undoStart(raw, ctx);

  const req = await loadRequest(id);
  if (!req) err("Delete only works on Start / Hold / Extend logs.");

  if (req.status === "pending") return undoPending(req);
  if (req.status === "rejected") return undoReject(req, ctx);
  if (req.status === "approved") {
    return req.kind === "hold" ? undoHold(req, ctx) : undoExtend(req, ctx);
  }

  err("This log cannot be deleted.");
}
