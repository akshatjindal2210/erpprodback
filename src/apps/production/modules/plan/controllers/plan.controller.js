/**
 * Plan controller — only HTTP.
 * Call service → return JSON. Logic lives in services.
 */
import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import * as plan from "../services/plan.service.js";
import * as extend from "../services/planExtend.service.js";
import * as mp from "../services/planMp.service.js";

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
    const ctx = {
      user: auditUserName(req) || "System",
      perm: req.permission || {},
      isSuperAdmin: req.user?.type === "super_admin",
    };
    const result = await extend.requestExtend(req.body || {}, ctx);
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
    const ctx = {
      user: auditUserName(req) || "System",
      perm: req.permission || {},
      isSuperAdmin: req.user?.type === "super_admin",
    };
    const result = await extend.approveExtend(req.body || {}, ctx);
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
    const ctx = {
      user: auditUserName(req) || "System",
      perm: req.permission || {},
      isSuperAdmin: req.user?.type === "super_admin",
    };
    const result = await extend.rejectExtend(req.body || {}, ctx);
    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({
      success: false,
      message: err.message || "Failed to reject extend.",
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
