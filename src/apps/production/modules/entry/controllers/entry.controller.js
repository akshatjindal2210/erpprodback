import dbQuery from "../../../../../config/db/db.js";
import { PRODUCTION_TABLES as T } from "../../../../../config/db/dbTables.js";
import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { listEntryBinLines, listLinkedSetupBins, scanBin } from "../../bin-manage/models/binManage.model.js";
import { createEntry, deleteEntry, getEntry, isDocdtWithinDays, listEntries, updateEntry } from "../models/entry.model.js";
import { applyEntryBinFlow } from "../utils/applyEntryBinFlow.js";

function userOf(req) {
  return auditUserName(req) || req.user?.username || req.user?.name || "user";
}

function isSuperAdmin(req) {
  const t = String(req.user?.type || req.user?.role || "").toLowerCase();
  return t === "super_admin";
}

function permOf(req) {
  if (isSuperAdmin(req)) return null;
  return req.permission || null;
}

function daysDenied(kind, days) {
  const err = new Error(
    kind === "view"
      ? `View limit exceeded. You can only see entries from the last ${days} day(s).`
      : kind === "add"
        ? `Date outside allowed range. You can only add entries for the last ${days} day(s).`
        : `Edit limit exceeded. You can only change entries from the last ${days} day(s).`
  );
  err.status = 403;
  return err;
}

function assertViewDocdt(req, docdt) {
  const p = permOf(req);
  const days = Number(p?.can_view_days) || 0;
  if (days > 0 && !isDocdtWithinDays(docdt, days)) throw daysDenied("view", days);
}

function assertAddDocdt(req, docdt) {
  const p = permOf(req);
  const days = Number(p?.can_view_days) || 0;
  if (days > 0 && !isDocdtWithinDays(docdt, days)) throw daysDenied("add", days);
}

function assertEditDocdt(req, docdt) {
  const p = permOf(req);
  const days = Number(p?.can_edit_days) || 0;
  if (days > 0 && !isDocdtWithinDays(docdt, days)) throw daysDenied("edit", days);
}

/** Job-card plan lines (machine + process) for Entry autofill. */
export async function getProductionEntryJcPlan(req, res) {
  try {
    const jc = String(req.body?.jc || req.body?.pjobcardno || "").trim();
    if (!jc) return res.status(400).json({ success: false, message: "jc required." });
    const data = await dbQuery(
      `SELECT proccode, maccode, stageno AS stage_no, status
       FROM ${T.PLAN}
       WHERE pjobcardno = $1
       ORDER BY
         CASE WHEN LOWER(TRIM(COALESCE(status, ''))) = 'running' THEN 0 ELSE 1 END,
         stageno NULLS LAST, proccode, maccode`,
      [jc]
    );
    return res.json({ success: true, data: data || [], total: (data || []).length });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load job card plan." });
  }
}

/** Approved JCs with this machine currently running on prod_plan (bin manage + entry). */
export async function listProductionEntryJcsByMachine(req, res) {
  try {
    const mac = Number(req.body?.maccode ?? req.body?.machine);
    if (!(mac > 0)) return res.status(400).json({ success: false, message: "maccode required." });
    const data = await dbQuery(
      `SELECT DISTINCT p.pjobcardno
       FROM ${T.PLAN} p
       INNER JOIN ${T.JC} j ON j.pjobcardno = p.pjobcardno
         AND j.approved = true AND COALESCE(j.is_deleted, false) = false
       WHERE p.maccode = $1::int
         AND NULLIF(TRIM(p.pjobcardno), '') IS NOT NULL
         AND LOWER(TRIM(COALESCE(p.status, ''))) = 'running'
       ORDER BY p.pjobcardno`,
      [mac]
    );
    return res.json({ success: true, data: data || [], total: (data || []).length });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load job cards for machine." });
  }
}

export async function listProductionEntries(req, res) {
  try {
    const body = req.body || {};
    const data = await listEntries({
      from_date: body.from_date || body.fromDate,
      to_date: body.to_date || body.toDate,
      permission: permOf(req),
    });
    return res.json({ success: true, data, total: data.length });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to list entries." });
  }
}

export async function getProductionEntry(req, res) {
  try {
    const data = await getEntry(req.body?.docno ?? req.body?.id);
    if (!data) return res.status(404).json({ success: false, message: "Entry not found." });
    assertViewDocdt(req, data.docdt);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, message: err.message || "Failed to get entry." });
  }
}

/** Bin scan for entry UI — production_entry permission only. */
export async function scanProductionEntryBin(req, res) {
  try {
    const code = req.body?.code ?? req.body?.end_bin ?? req.body?.raw;
    const data = await scanBin(code);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(err.statusCode || err.status || 500).json({
      success: false,
      message: err.message || "Bin scan failed.",
    });
  }
}

/** Bins already linked in Bin Manage Assign for this JC (+ machine) — auto-fill Entry. */
export async function listProductionEntryLinkedBins(req, res) {
  try {
    const data = await listLinkedSetupBins({
      pjobcardno: req.body?.jc ?? req.body?.pjobcardno,
      machine: req.body?.machine ?? req.body?.maccode,
      stage: req.body?.stage,
    });
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(err.statusCode || err.status || 500).json({
      success: false,
      message: err.message || "Failed to load linked bins.",
    });
  }
}

/** Bin lines (+ qty) applied for this Production Entry docno. */
export async function listProductionEntryBins(req, res) {
  try {
    const docno = req.body?.docno ?? req.body?.id;
    const data = await listEntryBinLines(docno);
    return res.json({ success: true, data });
  } catch (err) {
    return res.status(err.statusCode || err.status || 500).json({
      success: false,
      message: err.message || "Failed to load entry bins.",
    });
  }
}

export async function createProductionEntry(req, res) {
  try {
    const body = req.body || {};
    assertAddDocdt(req, body.docdt);
    const actor = userOf(req);
    const data = await createEntry(body, actor);

    // Optional bin OK-qty move — same request as entry (production_entry add only).
    const flow = body.bin_flow && typeof body.bin_flow === "object" ? body.bin_flow : null;
    if (flow) {
      try {
        await applyEntryBinFlow(flow, { docno: data?.docno, actor });
      } catch (binErr) {
        return res.json({
          success: true,
          bin_ok: false,
          bin_error: binErr.message || "bin error",
          message: data?.docno
            ? `Entry #${data.docno} saved, but bin failed: ${binErr.message || "bin error"}`
            : binErr.message || "Bin update failed.",
          data,
        });
      }
    }

    return res.json({ success: true, bin_ok: true, message: "Entry created.", data });
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, message: err.message || "Failed to create entry." });
  }
}

export async function updateProductionEntry(req, res) {
  try {
    const id = req.body?.docno ?? req.body?.id;
    const existing = await getEntry(id);
    if (!existing) return res.status(404).json({ success: false, message: "Entry not found." });
    assertEditDocdt(req, existing.docdt);
    if (req.body?.docdt != null) assertAddDocdt(req, req.body.docdt);
    const data = await updateEntry(id, req.body || {}, userOf(req));
    if (!data) return res.status(404).json({ success: false, message: "Entry not found." });
    return res.json({ success: true, message: "Entry updated.", data });
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, message: err.message || "Failed to update entry." });
  }
}

export async function deleteProductionEntry(req, res) {
  try {
    const id = req.body?.docno ?? req.body?.id;
    const existing = await getEntry(id);
    if (!existing) return res.status(404).json({ success: false, message: "Entry not found." });
    assertEditDocdt(req, existing.docdt);
    const data = await deleteEntry(id, userOf(req));
    if (!data) return res.status(404).json({ success: false, message: "Entry not found." });
    return res.json({ success: true, message: "Entry deleted.", data });
  } catch (err) {
    return res.status(err.status || 500).json({ success: false, message: err.message || "Failed to delete entry." });
  }
}
