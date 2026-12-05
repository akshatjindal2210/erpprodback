import { fetchImsDataRaw } from "../../../lib/services/ims.service.js";
import { toImsIrPublicUploadPath } from "../../../lib/middleware/upload.js";
import { clearGateInvoiceReceiving, findGateByBillNo, findMatchedOutGateRows, findUnmatchedOutGateRows, saveGateInvoiceReceiving } from "../../gate-entry/models/gateEntry.model.js";
import { GATE_PENDING_MIN_BILL_DT, resolveGateImsBilldtFilter } from "../../gate-entry/utils/imsBillDateFilter.js";
import { applyTimestamp, UPLOAD_TIMESTAMP_TYPES } from "../../../../rmstore/lib/utils/applyUploadTimestamp.js";
import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { buildGateReceivingPayload, expandIrUploadPath, isErpNullString, parseExistingPathsFromBody, parseReceivingMeta } from "../utils/buildInvReceivingUploadFilter.js";
import { moduleDocuments, syncDocumentPaths, mapMulterFilesWithRemarks, receivingDocumentsFromRows, receivingFileFromRows, unlinkDiskFiles } from "../../../../../lib/documents/index.js";
import { normDocPath } from "../../../../../lib/documents/documents.utils.js";

const MODULE = "invoice_receiving";
const irDocuments = moduleDocuments(MODULE);
const MODE_PERM = { add: "can_add", edit: "can_edit", approve: "can_authorize" };

function irPublicPath(p) {
  return normDocPath(expandIrUploadPath(p) || p);
}

/** Map gate row → Invoice Receiving list/drawer shape (no ERP). billdt as stored — same as Gate Entry. */
async function mapGateToIrRow(gate, accName = null, docRows = null) {
  if (!gate || typeof gate !== "object") return gate;
  const meta = parseReceivingMeta(gate.receiving_meta);

  // list se rows aayi hain to wahi use karo, warna 1 query (update/delete ke liye)
  const rows = docRows ?? (await irDocuments.listActive(gate.uid, { metadata: true }));
  const receivingfile = receivingFileFromRows(rows);
  const receiving_documents = receivingDocumentsFromRows(rows);

  const out = {
    gate_uid: gate.uid,
    prnbillno: String(gate.bill_no ?? "").trim() || null,
    billdt: gate.bill_dt ?? null,
    acc_name: accName || meta?.acc_name || null,
    transport: gate.transporter_name || meta?.transport || null,
    vehicleno: gate.vehicle_number || meta?.vehicleno || null,
    remarks: gate.remarks ?? null,
    receivingfile,
    receiving_documents,
    receiverefno: gate.receiving_meta ?? null,
  };

  if (meta && typeof meta === "object") {
    for (const k of ["remarks", "approved", "uploaded_by", "uploaded_at", "approved_by", "approved_at"]) {
      if ((out[k] == null || out[k] === "") && meta[k] != null && meta[k] !== "") out[k] = meta[k];
    }
  }

  return out;
}

/** Add = Pending until approved · Edit = approved Register · Approve = authorize. */
const canMode = (req, mode) => {
  if (String(req.user?.type || "").toLowerCase() === "super_admin") return true;
  const p = req.permission || {};
  if (mode === "approve") return Boolean(p.can_authorize);
  if (mode === "add") return Boolean(p.can_add);
  if (mode === "edit") return Boolean(p.can_edit);
  return false;
};

function parseTruthyFlag(v) {
  if (v === true || v === 1) return true;
  const s = String(v ?? "").trim().toLowerCase();
  return s === "true" || s === "1" || s === "yes" || s === "y";
}

/** Customer name from invmnote (display only — same as Gate Entry register). */
async function accNameByBillKeys(billKeys) {
  const map = new Map();
  if (!billKeys?.size) return map;

  const fy = resolveGateImsBilldtFilter(null, { useTodayAsEnd: true, minFrom: GATE_PENDING_MIN_BILL_DT });
  let json = await fetchImsDataRaw("invmnote", fy.filter);
  if (!json?.success) json = await fetchImsDataRaw("invmnote", null);

  for (const rec of Array.isArray(json?.records) ? json.records : []) {
    const billno = String(rec?.billno ?? rec?.bill_no ?? rec?.DocNo ?? "")
      .trim()
      .toLowerCase();
    if (!billno || !billKeys.has(billno) || map.has(billno)) continue;
    const acc = String(rec?.acc_name ?? "").trim();
    if (acc) map.set(billno, acc);
  }
  return map;
}

async function mapGatesToIrRows(gates) {
  const list = gates || [];
  const billKeys = new Set(list.map((g) => String(g?.bill_no ?? "").trim().toLowerCase()).filter(Boolean));
  const accByBill = await accNameByBillKeys(billKeys);
  const docsByUid = await irDocuments.listActiveMany(list.map((g) => g?.uid), { metadata: true });

  return Promise.all(
    list.map((g) => {
      const key = String(g?.bill_no ?? "").trim().toLowerCase();
      return mapGateToIrRow(g, accByBill.get(key) || null, docsByUid.get(String(g?.uid)) || []);
    })
  );
}

/**
 * Fully local on Gate Entry — no invreceiving / internal API.
 * Pending = unmatched OUT · Register = matched OUT (files from `documents`).
 */
export async function listInvoiceReceiving(req, res) {
  try {
    const type = req.body?.type == null ? "" : String(req.body.type);
    const from_date = req.body?.from_date ?? req.body?.fromDate ?? null;
    const to_date = req.body?.to_date ?? req.body?.toDate ?? null;
    const mergePending = parseTruthyFlag(req.body?.gate_registered_only);
    const isRegister = type === "register";

    if (!isRegister) {
      const gates = await findUnmatchedOutGateRows();
      const rows = await mapGatesToIrRows(gates);
      return res.json({ success: true, message: "Gate Out pending for invoice receiving.", data: rows });
    }

    const gates = await findMatchedOutGateRows({
      from_date,
      to_date,
      apply_pending_min_bill_dt: mergePending && !from_date && !to_date,
    });
    const rows = await mapGatesToIrRows(gates);
    return res.json({ success: true, message: "Gate Out invoice receiving register.", data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to load invoice receiving.", data: [] });
  }
}

/** Add / Edit / Approve — save attachment + meta on Gate Entry only. */
export async function updateInvoiceReceiving(req, res) {
  try {
    const modeRaw = String(req.body?.mode || "add").toLowerCase();
    const mode = MODE_PERM[modeRaw] ? modeRaw : "add";
    if (!canMode(req, mode)) return res.status(403).json({ success: false, message: "No access for this action." });

    const newFiles = mapMulterFilesWithRemarks(req, (f) => toImsIrPublicUploadPath(f));
    // Expand kept paths so sync/unlink match listActive (`uploads/…`) — do not rewrite newFiles
    const existingPaths = parseExistingPathsFromBody(req.body)
      .map((p) => irPublicPath(p))
      .filter((p) => !isErpNullString(p));
    const file_paths = [...existingPaths, ...newFiles.map((f) => f.docPath).filter(Boolean)];

    if (file_paths.length === 0) {
      return res.status(400).json({ success: false, message: "At least one PDF or image attachment is required." });
    }

    const prnbillno = String(req.body?.prnbillno ?? "").trim();
    if (!prnbillno) {
      return res.status(400).json({ success: false, message: "Bill number (prnbillno) is required." });
    }

    const wantApproved = parseTruthyFlag(req.body?.approved);
    if (wantApproved && !canMode(req, "approve")) {
      return res.status(403).json({ success: false, message: "No permission to approve." });
    }
    const touchUpload = newFiles.length > 0 || mode === "add";
    const existingGate = await findGateByBillNo(prnbillno);
    const previousMeta = parseReceivingMeta(existingGate?.receiving_meta);
    const payload = buildGateReceivingPayload(req, {
      approved: wantApproved,
      remarks: req.body?.remarks,
      touchUpload,
      previousMeta,
    });

    if (touchUpload && newFiles.length > 0) {
      const meta = parseReceivingMeta(payload.receiving_meta);
      const uploader = String(meta?.uploaded_by || auditUserName(req) || "").trim();
      const stampedAt = new Date();
      for (const file of newFiles.map((x) => x.file)) {
        await applyTimestamp(file, UPLOAD_TIMESTAMP_TYPES.IMAGE, uploader, stampedAt);
      }
    }

    const gate = await saveGateInvoiceReceiving(prnbillno, {
      receiving_meta: payload.receiving_meta,
    });

    if (!gate) {
      return res.status(404).json({
        success: false,
        message: "Gate Out entry not found for this bill. Save Gate Entry first.",
      });
    }

    // Snapshot before soft-sync; hard-unlink only paths actually dropped (IR opt-in)
    const before = await irDocuments.listActive(gate.uid);
    const keepSet = new Set(file_paths.map(irPublicPath).filter(Boolean));
    const removed = before.filter((d) => !keepSet.has(irPublicPath(d.doc_path)));

    await syncDocumentPaths(irDocuments, {
      modRef: gate.uid,
      userOrId: req,
      keepPaths: existingPaths,
      newFiles,
    });
    unlinkDiskFiles(removed);

    return res.json({
      success: true,
      message: "Invoice receiving saved on Gate Entry.",
      data: { mode, row: await mapGateToIrRow(gate) },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to update invoice receiving." });
  }
}

/** Clear receiving on Gate Entry — bill returns to Pending. */
export async function deleteInvoiceReceiving(req, res) {
  try {
    const isSuper = String(req.user?.type || "").toLowerCase() === "super_admin";
    if (!isSuper && !req.permission?.can_delete) {
      return res.status(403).json({ success: false, message: "No access for this action." });
    }

    const prnbillno = String(req.body?.prnbillno ?? "").trim();
    if (!prnbillno) {
      return res.status(400).json({ success: false, message: "Bill number (prnbillno) is required." });
    }

    const gate = await clearGateInvoiceReceiving(prnbillno);
    if (!gate) {
      return res.status(404).json({
        success: false,
        message: "Gate Out entry not found for this bill.",
      });
    }

    const before = await irDocuments.listActive(gate.uid);
    await irDocuments.removeAllActive(gate.uid);
    unlinkDiskFiles(before);

    return res.json({
      success: true,
      message: "Invoice receiving cleared on Gate Entry.",
      data: { row: await mapGateToIrRow(gate) },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err?.message || "Failed to clear invoice receiving." });
  }
}
