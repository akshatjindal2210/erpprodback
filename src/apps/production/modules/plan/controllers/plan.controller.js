/**
 * Plan controller — only HTTP.
 * Call service → return JSON. Logic lives in services.
 * Activity log entity = `production_sequence` (Production Sequence).
 */
import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { logActivity } from "../../../../core/lib/utils/activity/logActivity.js";
import { buildRootCardStickerDocs } from "../../../lib/sticker/rootCardStickerDesign.js";
import * as plan from "../services/plan.service.js";
import * as extend from "../services/planExtend.service.js";
import * as planLogUndo from "../services/planLogUndo.service.js";
import * as mp from "../services/planMp.service.js";

/** Settings / Activity Log module slug — label: Production Sequence. */
const ENTITY = "production_sequence";

function ctxOf(req) {
  return {
    user: auditUserName(req) || "System",
    perm: req.permission || {},
    isSuperAdmin: req.user?.type === "super_admin",
  };
}

/** Fire-and-forget activity row (JC no as entity_id when present). */
function logPlan(req, action, entityId, details = {}) {
  const id = entityId != null && String(entityId).trim() !== "" ? String(entityId).trim() : null;
  return logActivity(req, {
    action,
    entity: ENTITY,
    entity_id: id,
    appType: "production",
    details,
    record: null,
  }).catch(() => {});
}

function jcOf(data, body = {}) {
  return data?.pjobcardno || body?.pjobcardno || data?.id || body?.id || null;
}

// ── Board / table ──

export async function getPlanningTable(req, res) {
  try {
    const result = await plan.planTable(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to load planning table.",
    });
  }
}

export async function getPlanningLine(req, res) {
  try {
    const result = await plan.getLine(req.body || {}, {
      isSuperAdmin: req.user?.type === "super_admin",
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to load plan line.",
    });
  }
}

export async function updatePlanningLine(req, res) {
  try {
    const ctx = {
      user: auditUserName(req) || "System",
      perm: req.permission || {},
      isSuperAdmin: req.user?.type === "super_admin",
    };
    const result = await plan.updateLine(req.body || {}, ctx);
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to update plan line.",
    });
  }
}

export async function reorderPlanningQueue(req, res) {
  try {
    const ctx = {
      user: auditUserName(req) || "System",
      perm: req.permission || {},
      isSuperAdmin: req.user?.type === "super_admin",
    };
    const result = await plan.reorderQueue(req.body || {}, ctx);
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to reorder queue.",
    });
  }
}

export async function deletePlanningLine(req, res) {
  try {
    const ctx = {
      user: auditUserName(req) || "System",
      perm: req.permission || {},
      isSuperAdmin: req.user?.type === "super_admin",
    };
    const result = await plan.deleteLine(req.body || {}, ctx);
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to delete plan line.",
    });
  }
}

export async function getPlanLog(req, res) {
  try {
    const result = await plan.planLogs(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to load plan log.",
    });
  }
}

export async function getMpLog(req, res) {
  try {
    const result = await plan.mpLogs(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to load manpower log.",
    });
  }
}

// ── Extend ──

export async function requestPlanExtend(req, res) {
  try {
    const result = await extend.requestExtend(req.body || {}, ctxOf(req));
    const data = result?.data || null;
    void logPlan(req, "submit", jcOf(data, req.body), {
      Event: result?.message || "Extend / Hold request submitted",
      kind: data?.kind || null,
      log_id: data?.id || null,
      plan_docno: data?.plan_docno || null,
      jc: data?.pjobcardno || null,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to submit extend.",
    });
  }
}

export async function getPendingPlanExtends(req, res) {
  try {
    const result = await extend.pendingExtends(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to load pending extends.",
    });
  }
}

export async function approvePlanExtend(req, res) {
  try {
    const result = await extend.approveExtend(req.body || {}, ctxOf(req));
    const data = result?.data || null;
    void logPlan(req, "approve", jcOf(data, req.body), {
      Event: result?.message || "Request approved",
      kind: data?.kind || null,
      log_id: data?.id || null,
      plan_docno: data?.plan_docno || null,
      jc: data?.pjobcardno || null,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to approve extend.",
    });
  }
}

export async function rejectPlanExtend(req, res) {
  try {
    const result = await extend.rejectExtend(req.body || {}, ctxOf(req));
    const data = result?.data || null;
    void logPlan(req, "reject", jcOf(data, req.body), {
      Event: result?.message || "Request rejected",
      kind: data?.kind || null,
      log_id: data?.id || null,
      plan_docno: data?.plan_docno || null,
      jc: data?.pjobcardno || null,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to reject extend.",
    });
  }
}

export async function updatePendingPlanExtend(req, res) {
  try {
    const result = await extend.updatePendingRequest(req.body || {}, ctxOf(req));
    const data = result?.data || null;
    void logPlan(req, "update", jcOf(data, req.body), {
      Event: result?.message || "Pending request updated",
      kind: data?.kind || null,
      log_id: data?.id || null,
      plan_docno: data?.plan_docno || null,
      jc: data?.pjobcardno || null,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to update request.",
    });
  }
}

/** Register Delete — one-step undo (see planLogUndo.service). Activity = Delete. */
export async function deletePendingPlanExtend(req, res) {
  try {
    const result = await planLogUndo.undoPlanLog(req.body || {}, ctxOf(req));
    const data = result?.data || null;
    void logPlan(req, "delete", jcOf(data, req.body), {
      Event: result?.message || "Deleted one action",
      undo: data?.undo || null,
      kind: data?.kind || null,
      log_id: data?.id || null,
      plan_docno: data?.plan_docno || null,
      status: data?.status || null,
      jc: data?.pjobcardno || null,
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to delete.",
    });
  }
}

// ── Calendar manpower ──

export async function getPlanningShifts(req, res) {
  try {
    const result = await mp.listShifts();
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to load shifts.",
    });
  }
}

export async function getPlanningShiftOp(req, res) {
  try {
    const result = await mp.getOp(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to load operator.",
    });
  }
}

function mpMutateCtx(req) {
  return {
    user: auditUserName(req) || "System",
    authUser: req.user || null,
    perm: req.permission || {},
    isSuperAdmin: req.user?.type === "super_admin",
  };
}

export async function savePlanningShiftOp(req, res) {
  try {
    const result = await mp.saveOp(req.body || {}, mpMutateCtx(req));
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to save manpower.",
    });
  }
}

export async function updatePlanningShiftOp(req, res) {
  try {
    const result = await mp.updateOp(req.body || {}, mpMutateCtx(req));
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to update manpower.",
    });
  }
}

export async function deletePlanningShiftOp(req, res) {
  try {
    const result = await mp.deleteOp(req.body || {}, mpMutateCtx(req));
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to remove manpower.",
    });
  }
}

export async function getPlanningEmployeesHelper(req, res) {
  try {
    const result = await mp.employeesHelper(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to load employees.",
    });
  }
}

/** ROOT CARD stickers — backend HTML; frontend only prints. */
export async function printRootCardStickers(req, res) {
  try {
    const slots = Array.isArray(req.body?.slots) ? req.body.slots : [];
    if (!slots.length) {
      return res.status(400).json({ success: false, message: "Select at least one shift slot to print." });
    }
    // console.log("[ROOT CARD] print body/slots", JSON.stringify(slots, null, 2));
    const result = await buildRootCardStickerDocs(slots, {
      printedBy: auditUserName(req) || "PLAN",
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to build ROOT CARD stickers.",
    });
  }
}
