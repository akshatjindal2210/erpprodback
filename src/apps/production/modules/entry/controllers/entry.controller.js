/**
 * Production Entry controller — HTTP only.
 * Business logic: services/entry.service.js
 */
import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { logActivity } from "../../../../core/lib/utils/activity/logActivity.js";
import * as entry from "../services/entry.service.js";

const ENTRY_ENTITY = "entry";

function logEntryActivity(req, action, entityId, detail = null, pjobcardno = null) {
  const d = detail && typeof detail === "object" ? { ...detail } : {};
  // JC only once for activity pills (from column), not duplicated inside stored detail
  if (pjobcardno && !d.jc) d.jc = String(pjobcardno).trim();
  return logActivity(req, {
    action,
    entity: ENTRY_ENTITY,
    entity_id: entityId != null ? String(entityId) : null,
    appType: "production",
    record: null,
    details: d,
  }).catch(() => {});
}

function actorOf(req) {
  return auditUserName(req) || req.user?.username || req.user?.name || "user";
}

function isSuperAdmin(req) {
  const t = String(req.user?.type || req.user?.role || "").toLowerCase();
  return t === "super_admin";
}

/** Super admin: null permission (no day limit). */
function permOf(req) {
  return isSuperAdmin(req) ? null : req.permission || null;
}

function ctxOf(req) {
  return {
    actor: actorOf(req),
    userId: req.user?.id ?? null,
    permission: permOf(req),
    user: req.user || null,
  };
}

function fail(res, err, fallback) {
  return res.status(err.status || err.statusCode || 500).json({
    success: false,
    message: err.message || fallback,
  });
}

export async function getProductionEntryJcPlan(req, res) {
  try {
    const result = await entry.jcPlan(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load job card plan.");
  }
}

export async function listProductionEntryRunningJcs(req, res) {
  try {
    const result = await entry.runningJcs(req.body || {}, req.user || null);
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load running job cards.");
  }
}

export async function listProductionEntryJcsByMachine(req, res) {
  try {
    const result = await entry.jcsByMachine(req.body || {}, req.user || null);
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load job cards for machine.");
  }
}

export async function scanProductionEntryBin(req, res) {
  try {
    const result = await entry.scanEntryBin(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Bin scan failed.");
  }
}

export async function listProductionEntryLinkedBins(req, res) {
  try {
    const result = await entry.linkedBins(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load linked bins.");
  }
}

export async function listProductionEntryBinOptions(req, res) {
  try {
    const result = await entry.binOptions(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load bin options.");
  }
}

export async function getProductionEntryInputSettings(req, res) {
  try {
    const result = await entry.inputSettings();
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load input settings.");
  }
}

export async function listProductionEntryCoilOptions(req, res) {
  try {
    const result = await entry.coilOptions(req.body || {}, req.user || null);
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load coil options.");
  }
}

export async function scanProductionEntryCoil(req, res) {
  try {
    const result = await entry.scanCoil(req.body || {}, req.user || null);
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Coil scan failed.");
  }
}

export async function listProductionEntryBins(req, res) {
  try {
    const result = await entry.entryBins(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load entry bins.");
  }
}

export async function getProductionEntryIndustry40Qty(req, res) {
  try {
    const result = await entry.industry40Qty(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load Industry 4.0 qty.");
  }
}

export async function approveProductionEntry(req, res) {
  try {
    const result = await entry.approve(req.body || {}, ctxOf(req));
    await logEntryActivity(
      req,
      "approve",
      result?.data?.docno ?? req.body?.docno ?? req.body?.id,
      result?.log_detail || { summary: "Approved" },
      result?.data?.pjobcardno || req.body?.pjobcardno || req.body?.jc
    );
    return res.json(result);
  } catch (err) {
    return fail(res, err, "Unable to approve entry.");
  }
}

export async function listProductionEntries(req, res) {
  try {
    const result = await entry.list(req.body || {}, permOf(req));
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load entries.");
  }
}

export async function getProductionEntry(req, res) {
  try {
    const result = await entry.get(req.body || {}, permOf(req));
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to load entry.");
  }
}

export async function createProductionEntry(req, res) {
  try {
    const result = await entry.create(req.body || {}, ctxOf(req));
    await logEntryActivity(
      req,
      "create",
      result?.data?.docno,
      result?.log_detail,
      result?.data?.pjobcardno || req.body?.pjobcardno || req.body?.jc
    );
    return res.json(result);
  } catch (err) {
    return fail(res, err, "Unable to create entry.");
  }
}

export async function updateProductionEntry(req, res) {
  try {
    const result = await entry.update(req.body || {}, ctxOf(req));
    await logEntryActivity(
      req,
      "update",
      result?.data?.docno ?? req.body?.docno ?? req.body?.id,
      result?.log_detail,
      result?.data?.pjobcardno || req.body?.pjobcardno || req.body?.jc
    );
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to update entry.");
  }
}

export async function deleteProductionEntry(req, res) {
  try {
    const result = await entry.remove(req.body || {}, ctxOf(req));
    await logEntryActivity(
      req,
      "delete",
      result?.data?.docno ?? req.body?.docno ?? req.body?.id,
      result?.log_detail,
      result?.data?.pjobcardno || req.body?.pjobcardno || req.body?.jc
    );
    return res.json({ success: true, ...result });
  } catch (err) {
    return fail(res, err, "Unable to delete entry.");
  }
}
