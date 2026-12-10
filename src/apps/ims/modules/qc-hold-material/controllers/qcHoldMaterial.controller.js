import { findQcHoldMaterials, findQcHoldMaterialById, findQcHoldMaterialByIdForTxLog, findQcHoldMaterialsForTxLog, findActiveQcHoldParents, insertQcHoldMaterial, updateQcHoldMaterial, softDeleteQcHoldMaterial, findDistinctQcHoldReasons } from "../models/qcHoldMaterial.model.js";
import { withTransaction } from "../../../../../config/db/db.js";
import dbQuery from "../../../../../config/db/db.js";
import { getCrudModuleConfig } from "../../../../core/lib/config/crud/crudModules.js";
import { extractListParams, sanitizeFilters } from "../../../../core/lib/utils/query/queryHelper.js";
import { sanitizeSearch } from "../../../../core/lib/utils/helper/helper.js";
import { applyApprovalWorkflow, normalizeApprovedInput, auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { resolveQcHoldPackingMeta } from "../utils/packing/qcHoldPackingMeta.js";
import { enrichHoldScannedBoxes, enrichQcHoldListRows } from "../utils/list/qcHoldList.js";
import { buildQcHoldTransactionLog } from "../utils/list/qcHoldTransactionLog.js";
import { VALID_SUBMISSION_TYPES, normalizeSubmissionType, validateSubmissionQuantities } from "../utils/submission/qcHoldSubmission.js";
import { findBoxByUidOrNoUid } from "../../box/models/box.model.js";
import { isBoxSellable, isBoxOnQcHold } from "../../box/utils/inventory/boxInventory.js";
import { applyQcHoldToBoxes, countRevertableBoxesForHold, expandFullHoldBoxesForPacking, normalizeHoldScanMode, QC_HOLD_SCAN_FULL, QC_HOLD_SCAN_PARTIAL, releaseQcHoldFromBoxes, releaseQcHoldRevertTx, resolveHoldBoxUids, syncQcHoldBoxStock, validateBoxesForHold } from "../utils/stock/qcHoldBoxStock.js";
import { createQcHoldCompletionBoxesTx, consumeQcHoldSourceBoxesTx, consumeQcHoldSourceQtyTx, listQcHoldCompletionBoxes, listQcHoldPrintStickers, activateQcHoldCompletionBoxesTx, softDeletePendingQcHoldCompletionBoxesTx, softDeleteQcHoldCompletionBoxesByHoldTx, ensureQcHoldSubmissionCompletionBoxesTx } from "../utils/packing/qcHoldCompletionPacking.js";
import { parseBoxUidList } from "../utils/stock/qcHoldBalances.js";
import { appendHoldActivity, appendSubmission, approveSubmissionInData, buildHoldDataPatch, buildPendingHoldData, clearHoldBoxesFromHoldData, deriveStatusFromHoldData, findSubmissionById, hasPendingSubmission, isSubmissionApprovalRequired, listSubmissions, parseHoldData, patchSubmissionCompletedBoxes, removeBoxesFromHoldData, rollupHoldDataAfterApproval, submissionToApi } from "../utils/list/qcHoldData.js";
import { QC_HOLD_MSG, qcHoldBoxBelongsToPacking } from "../../../lib/constants/qcHoldMaterial.messages.js";
import { parsePositiveIntId } from "../../../../core/lib/utils/query/parseId.js";

const CFG = getCrudModuleConfig("qc_hold_material");
// Transaction tab includes deleted holds so Delete / audit events stay visible.

function mapCompletionStickers(completionBoxes = []) {
  return (completionBoxes || []).map((row, idx) => ({
    box_uid: row.box_uid,
    box_no_uid: row.box_no_uid,
    packing_number: row.packing_number,
    qty: Number(row.qty) || 0,
    is_loose: !!row.is_loose,
    box_no: idx + 1,
    total_boxes: completionBoxes.length,
    unit: "PCS",
  }));
}

export const getQcHoldPackingMeta = async (req, res) => {
  try {
    const { packing_number } = req.body || {};
    const meta = await resolveQcHoldPackingMeta(packing_number);
    if (!meta) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.PACKING_NUMBER_REQUIRED });
    }
    res.json({ success: true, data: meta });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const verifyQcHoldBox = async (req, res) => {
  try {
    const { box_no_uid, packing_number, hold_id, full_hold_resolve } = req.body || {};
    const code = String(box_no_uid ?? "").trim();
    if (!code) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.BOX_NO_UID_REQUIRED });
    }
    const box = await findBoxByUidOrNoUid(code);
    if (!box || box.is_deleted) {
      return res.status(404).json({ success: false, message: QC_HOLD_MSG.BOX_NOT_FOUND });
    }
    const resolvePackingOnly =
      full_hold_resolve === true || String(full_hold_resolve).toLowerCase() === "true";
    const editHoldId = hold_id != null ? parseInt(hold_id, 10) : null;
    if (!resolvePackingOnly && !isBoxSellable(box)) {
      if (isBoxOnQcHold(box) && editHoldId && Number(box.qc_hold_id) === editHoldId) {
        // allow re-scan while editing same hold
      } else if (isBoxOnQcHold(box)) {
        return res.status(400).json({ success: false, message: QC_HOLD_MSG.BOX_ALREADY_ON_QC_HOLD });
      } else {
        return res.status(400).json({ success: false, message: QC_HOLD_MSG.BOX_NOT_IN_STORE_INVENTORY });
      }
    }
    const pn = String(packing_number ?? "").trim();
    const boxPn = String(box.packing_number ?? "").trim();
    if (pn && boxPn && pn !== boxPn) {
      return res.status(400).json({
        success: false,
        message: qcHoldBoxBelongsToPacking(boxPn, pn),
      });
    }
    const meta = boxPn ? await resolveQcHoldPackingMeta(boxPn) : null;
    res.json({
      success: true,
      data: {
        box_no_uid: box.box_no_uid,
        box_uid: box.box_uid,
        packing_number: boxPn,
        qty: Number(box.qty) || 0,
        itemdcode: box.itemdcode ?? meta?.itemdcode ?? null,
        location_no: box.location_no ?? meta?.store_in_location ?? null,
        packing_meta: meta,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getQcHoldMaterials = async (req, res) => {
  try {
    const { page, limit, filters, sortBy, order, search } = extractListParams(req.body, {
      sortBy: "hold_id",
      order: "DESC",
    });
    const result = await findQcHoldMaterials({
      page,
      limit,
      filters: sanitizeFilters(filters, CFG.filterFields),
      sort: { by: sortBy, order },
      search: sanitizeSearch(search),
      permission: req.permission,
    });
    const enriched = await enrichQcHoldListRows(result.data || []);
    res.json({ success: true, ...result, data: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getActiveQcHoldParents = async (req, res) => {
  try {
    const search = sanitizeSearch(req.body?.search);
    const requireInStoreBoxes = req.body?.require_in_store_boxes === true;
    const rows = await findActiveQcHoldParents(search, { requireInStoreBoxes });
    const enriched = await enrichQcHoldListRows(rows);
    res.json({ success: true, data: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getQcHoldMaterialById = async (req, res) => {
  try {
    const pk = parsePositiveIntId(req.body?.hold_id ?? req.body?.id);
    if (!pk) return res.status(400).json({ success: false, message: QC_HOLD_MSG.HOLD_ID_REQUIRED });
    const row = await findQcHoldMaterialById(pk);
    if (!row) return res.status(404).json({ success: false, message: QC_HOLD_MSG.NOT_FOUND });
    const [enriched] = await enrichQcHoldListRows([row]);
    // Heal stale status column when balance already cleared (e.g. old partial rows).
    if (enriched?.status && String(row.status || "").toLowerCase() !== String(enriched.status).toLowerCase()) {
      await updateQcHoldMaterial(pk, { status: enriched.status });
    }
    const submissions = listSubmissions(row.hold_data).map((s) => submissionToApi(s, pk));
    const scanned_boxes = await enrichHoldScannedBoxes(enriched);
    res.json({ success: true, data: { ...enriched, submissions, scanned_boxes } });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const expandQcHoldFullBoxes = async (req, res) => {
  try {
    const { packing_number } = req.body || {};
    const raw = String(packing_number ?? "").trim();
    if (!raw) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.PACKING_NUMBER_REQUIRED });
    }

    // Input supports either packing number or job card number.
    let boxes = await expandFullHoldBoxesForPacking(raw);
    let packingsForJobCard = [];
    let resolvedPacking = raw;

    if (!boxes.length) {
      const jcRows = await dbQuery(
        `SELECT DISTINCT NULLIF(TRIM(doc_no::text), '') AS packing_number
         FROM ims_dailyprod
         WHERE NULLIF(TRIM(job_card_no::text), '') = NULLIF(TRIM($1::text), '')
           AND NULLIF(TRIM(doc_no::text), '') IS NOT NULL
         ORDER BY 1`,
        [raw]
      );
      packingsForJobCard = (jcRows || [])
        .map((r) => (r?.packing_number != null ? String(r.packing_number).trim() : ""))
        .filter(Boolean);

      // Fallback: old/alternative job cards may exist only in stock adjustment.
      if (!packingsForJobCard.length) {
        const saRows = await dbQuery(
          `SELECT DISTINCT NULLIF(TRIM(sa.packing_number::text), '') AS packing_number
           FROM ims_stock_adjustment sa
           WHERE sa.is_deleted = false
             AND NULLIF(TRIM(sa.job_card_no::text), '') = NULLIF(TRIM($1::text), '')
             AND NULLIF(TRIM(sa.packing_number::text), '') IS NOT NULL
           ORDER BY 1`,
          [raw]
        );
        packingsForJobCard = (saRows || [])
          .map((r) => (r?.packing_number != null ? String(r.packing_number).trim() : ""))
          .filter(Boolean);
      }

      if (packingsForJobCard.length) {
        const perPacking = await Promise.all(packingsForJobCard.map((pn) => expandFullHoldBoxesForPacking(pn)));
        const flat = perPacking.flat();
        const seen = new Set();
        boxes = flat.filter((b) => {
          const key = String(b?.box_no_uid ?? "").trim();
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        if (boxes.length) resolvedPacking = packingsForJobCard.join(" | ");
      }
    }

    if (!boxes.length) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.NO_SELLABLE_BOXES_FOR_PACKING });
    }
    const meta = await resolveQcHoldPackingMeta(packingsForJobCard[0] || resolvedPacking);
    res.json({
      success: true,
      data: {
        packing_number: resolvedPacking,
        input_value: raw,
        matched_packings: packingsForJobCard,
        boxes,
        packing_meta: meta,
        total_boxes: boxes.length,
        total_qty: boxes.reduce((s, b) => s + (Number(b.qty) || 0), 0),
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const createQcHoldMaterial = async (req, res) => {
  try {
    const { packing_number, item_dcode, qty, remarks, reason, scanned_box_uids, hold_scan_mode } = req.body;

    const rawScanMode = String(hold_scan_mode ?? "").trim().toLowerCase();
    const scanMode = normalizeHoldScanMode(hold_scan_mode);
    if (rawScanMode === QC_HOLD_SCAN_PARTIAL && scanMode !== QC_HOLD_SCAN_PARTIAL) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.PARTIAL_HOLD_DISABLED });
    }
    let boxUids = parseBoxUidList(scanned_box_uids);
    const resolvedPacking = packing_number != null ? String(packing_number).trim() : "";
    const resolvedItem = item_dcode != null ? parseInt(item_dcode, 10) : null;
    let qtyNum = qty != null ? parseInt(qty, 10) : 0;

    if (!resolvedPacking && boxUids.length === 0) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.SCAN_BOX_OR_PACKING });
    }
    if (!resolvedItem && boxUids.length === 0) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.ITEM_REQUIRED });
    }
    if (!qtyNum || qtyNum < 1) {
      if (boxUids.length > 0) {
        let sum = 0;
        for (const uid of boxUids) {
          const box = await findBoxByUidOrNoUid(uid);
          if (box?.qty) sum += Number(box.qty) || 0;
        }
        qtyNum = sum;
      }
    }
    if (!qtyNum || qtyNum < 1) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.VALID_QTY_REQUIRED });
    }
    if (!String(reason ?? "").trim()) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.REASON_REQUIRED });
    }

    const resolvedPackingForExpand =
      resolvedPacking || (boxUids.length ? String((await findBoxByUidOrNoUid(boxUids[0]))?.packing_number ?? "").trim() : "");
    boxUids = await resolveHoldBoxUids({
      holdScanMode: scanMode,
      scannedUids: boxUids,
      packingNumber: resolvedPackingForExpand,
    });
    if (!boxUids.length) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.NO_BOXES_TO_HOLD });
    }

    const validationError = await validateBoxesForHold(boxUids, {
      packingNumber: scanMode === QC_HOLD_SCAN_FULL ? null : resolvedPackingForExpand,
    });
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError });
    }

    if (scanMode === QC_HOLD_SCAN_FULL || boxUids.length > 0) {
      let sum = 0;
      for (const uid of boxUids) {
        const box = await findBoxByUidOrNoUid(uid);
        if (box?.qty) sum += Number(box.qty) || 0;
      }
      if (sum > 0) qtyNum = sum;
    }

    const userId = req.user?.id ?? null;
    const userName = auditUserName(req);
    const payload = {
      packing_number: resolvedPacking || resolvedPackingForExpand || null,
      item_dcode: resolvedItem,
      remarks: remarks != null ? String(remarks).trim() : null,
      reason: String(reason).trim(),
      status: "pending",
      hold_data: buildPendingHoldData({ boxes: boxUids, qty: qtyNum, hold_scan_mode: scanMode }),
      approved: true,
      approved_by: null,
      approved_at: null,
      created_by: userName,
    };

    const created = await insertQcHoldMaterial(payload);
    await applyQcHoldToBoxes(created.hold_id, boxUids, { userId });

    const [enriched] = await enrichQcHoldListRows([created]);
    res.json({ success: true, data: enriched, message: QC_HOLD_MSG.PENDING_HOLD_SAVED });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const submitQcHoldMaterial = async (req, res) => {
  try {
    const { hold_id, submission_type, completed_qty, rejected_qty, remarks, reason } = req.body;

    const pk = hold_id != null ? parseInt(hold_id, 10) : null;
    if (!pk) return res.status(400).json({ success: false, message: QC_HOLD_MSG.HOLD_ID_REQUIRED });

    const rawType = String(submission_type ?? "").trim().toLowerCase();
    if (!VALID_SUBMISSION_TYPES.has(rawType)) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.SUBMISSION_TYPE_INVALID });
    }
    const type = normalizeSubmissionType(rawType);
    if (rawType === "partial" && type !== "partial") {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.PARTIAL_SUBMIT_DISABLED });
    }
    if (!String(reason ?? "").trim()) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.REASON_REQUIRED });
    }

    const hold = await findQcHoldMaterialById(pk);
    if (!hold) return res.status(404).json({ success: false, message: QC_HOLD_MSG.HOLD_NOT_FOUND });

    const holdData = parseHoldData(hold.hold_data);
    if (holdData.hold_type !== "pending_hold") {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.ONLY_PENDING_CAN_SUBMIT });
    }

    const [enrichedHold] = await enrichQcHoldListRows([hold]);
    const balanceQty = Number(enrichedHold.balance_qty) || 0;
    if (balanceQty <= 0) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.NO_BALANCE_LEFT });
    }
    if (hasPendingSubmission(hold.hold_data)) {
      return res.status(400).json({
        success: false,
        message: QC_HOLD_MSG.SUBMISSION_ALREADY_AWAITING,
      });
    }

    let finalCompletedQty = Math.max(0, parseInt(completed_qty, 10) || 0);
    let rejectedQtyNum = Math.max(0, parseInt(rejected_qty, 10) || 0);

    if (type === "revert") {
      finalCompletedQty = balanceQty;
      rejectedQtyNum = 0;
      const revertableBoxes = await countRevertableBoxesForHold(pk, holdData.boxes);
      if (revertableBoxes <= 0) {
        return res.status(400).json({ success: false, message: QC_HOLD_MSG.REVERT_NO_BOXES_ON_HOLD });
      }
    } else if (type === "full") {
      rejectedQtyNum = Math.max(0, balanceQty - finalCompletedQty);
    } else {
      rejectedQtyNum = 0;
    }

    const qtyError = validateSubmissionQuantities({
      type,
      balanceQty,
      completedQty: finalCompletedQty,
      rejectedQty: rejectedQtyNum,
    });
    if (qtyError) {
      return res.status(400).json({ success: false, message: qtyError });
    }

    const requiresApprovalForPartialClose = type === "partial" && finalCompletedQty >= balanceQty;

    const { holdData: nextHoldData, submission } = appendSubmission(
      hold.hold_data,
      {
        submission_type: type,
        requires_approval: requiresApprovalForPartialClose,
        completed_box_uids: [],
        completed_qty: finalCompletedQty,
        completed_boxes: 0,
        rejected_qty: rejectedQtyNum,
        rejected_boxes: 0,
        remarks: remarks != null ? String(remarks).trim() : null,
        reason: String(reason).trim(),
      },
      auditUserName(req)
    );

    const userName = auditUserName(req);
    let holdDataToSave = nextHoldData;
    let apiSubmission = submissionToApi(submission, pk);
    let statusPatch = {};
    let message = QC_HOLD_MSG.SUBMITTED_AWAITING_APPROVAL;

    // Partial submit applies directly, except the final closing partial which needs approval.
    if (type === "partial" && !requiresApprovalForPartialClose) {
      const approvedNow = approveSubmissionInData(nextHoldData, submission.submission_id, userName);
      if (!approvedNow) {
        return res.status(400).json({
          success: false,
          message: QC_HOLD_MSG.COULD_NOT_APPROVE_SUBMISSION,
        });
      }
      holdDataToSave = rollupHoldDataAfterApproval(approvedNow.holdData, approvedNow.submission);
      const nextStatus = deriveStatusFromHoldData(holdDataToSave);
      statusPatch = {
        status: nextStatus,
        approved: true,
        approved_by: userName,
        approved_at: new Date(),
      };
      apiSubmission = submissionToApi(approvedNow.submission, pk);
      message = "Partial submitted";
    } else if (requiresApprovalForPartialClose) {
      message = "Final partial submitted — waiting for super admin approval";
    }

    await updateQcHoldMaterial(pk, {
      hold_data: holdDataToSave,
      ...statusPatch,
    });

    res.json({
      success: true,
      data: apiSubmission,
      message,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const approveQcHoldSubmissionController = async (req, res) => {
  try {
    const { submission_id, hold_id, completed_qty, rejected_qty, reason, remarks } = req.body;
    let hold = null;
    let submission = null;

    if (hold_id) {
      hold = await findQcHoldMaterialById(hold_id);
      if (hold) {
        const pending = listSubmissions(hold.hold_data, { pendingOnly: true }).filter(isSubmissionApprovalRequired);
        submission = submission_id
          ? pending.find((s) => Number(s.submission_id) === Number(submission_id))
            || findSubmissionById(hold.hold_data, submission_id)
          : pending[0] || null;
      }
    } else if (submission_id) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.HOLD_ID_WITH_SUBMISSION_REQUIRED });
    }

    if (!hold || !submission) {
      return res.status(404).json({ success: false, message: QC_HOLD_MSG.NO_PENDING_SUBMISSION });
    }
    if (submission.approved) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.SUBMISSION_ALREADY_APPROVED });
    }

    const type = String(submission.submission_type ?? "").trim().toLowerCase();
    if (!VALID_SUBMISSION_TYPES.has(type)) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.INVALID_SUBMISSION_TYPE });
    }

    const finalReason =
      reason !== undefined ? String(reason ?? "").trim() : String(submission.reason ?? "").trim();
    if (!finalReason) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.REASON_REQUIRED });
    }

    const finalRemarks =
      remarks !== undefined
        ? remarks != null
          ? String(remarks).trim()
          : null
        : submission.remarks != null
          ? String(submission.remarks).trim()
          : null;

    const [enrichedHold] = await enrichQcHoldListRows([hold]);
    const balanceQty = Number(enrichedHold.balance_qty) || 0;

    let finalCompletedQty =
      completed_qty !== undefined
        ? Math.max(0, parseInt(completed_qty, 10) || 0)
        : Number(submission.completed_qty) || 0;
    let finalRejectedQty =
      rejected_qty !== undefined
        ? Math.max(0, parseInt(rejected_qty, 10) || 0)
        : Number(submission.rejected_qty) || 0;

    if (type === "revert") {
      finalCompletedQty = balanceQty;
      finalRejectedQty = 0;
    } else if (type === "full") {
      finalRejectedQty = Math.max(0, balanceQty - finalCompletedQty);
    } else {
      finalRejectedQty = 0;
    }

    const qtyError = validateSubmissionQuantities({
      type,
      balanceQty,
      completedQty: finalCompletedQty,
      rejectedQty: finalRejectedQty,
    });
    if (qtyError) {
      return res.status(400).json({ success: false, message: qtyError });
    }

    const patch = {
      completed_qty: finalCompletedQty,
      completed_boxes: 0,
      rejected_qty: finalRejectedQty,
      rejected_boxes: 0,
      reason: finalReason,
      remarks: finalRemarks,
    };

    const approvedResult = approveSubmissionInData(
      hold.hold_data,
      submission.submission_id,
      auditUserName(req),
      patch
    );
    if (!approvedResult) {
      return res.status(404).json({ success: false, message: QC_HOLD_MSG.COULD_NOT_APPROVE_SUBMISSION });
    }

    const userId = req.user?.id ?? null;
    const userName = auditUserName(req);
    const sourceBoxUids = parseHoldData(hold.hold_data).boxes;

    let updatedHold;
    let completionBoxes = [];
    let packingConfig = null;
    let approvedSubmission = approvedResult.submission;

    try {
      ({ updatedHold, completionBoxes, packingConfig, approvedSubmission } = await withTransaction(async (client) => {
        if (type === "revert") {
          await softDeleteQcHoldCompletionBoxesByHoldTx(client, {
            holdId: hold.hold_id,
            userId,
            userName,
          });

          const released = await releaseQcHoldRevertTx(client, {
            holdId: hold.hold_id,
            userId,
            sourceBoxUids,
          });
          if (!released.released) {
            const err = new Error(QC_HOLD_MSG.REVERT_NO_BOXES_ON_HOLD);
            err.statusCode = 400;
            throw err;
          }

          const revertedBoxUids = (released.boxes || [])
            .map((b) => String(b.box_no_uid ?? b.box_uid ?? "").trim())
            .filter(Boolean);

          const submissionWithBoxes = {
            ...approvedResult.submission,
            completed_qty: finalCompletedQty,
            completed_boxes: revertedBoxUids.length,
            completed_box_uids: revertedBoxUids,
            rejected_qty: 0,
            rejected_boxes: 0,
          };

          let nextHoldData = patchSubmissionCompletedBoxes(
            approvedResult.holdData,
            submission.submission_id,
            {
              boxUids: revertedBoxUids,
              completedBoxes: revertedBoxUids.length,
            }
          );
          nextHoldData = rollupHoldDataAfterApproval(nextHoldData, submissionWithBoxes);
          nextHoldData = clearHoldBoxesFromHoldData(nextHoldData);

          const row = await updateQcHoldMaterial(hold.hold_id, {
            hold_data: nextHoldData,
            status: "complete",
            approved: true,
            approved_by: userName,
            approved_at: new Date(),
          });

          return {
            updatedHold: row,
            completionBoxes: released.boxes || [],
            packingConfig: null,
            approvedSubmission: submissionWithBoxes,
          };
        }

        let completionResult = {
          boxes: [],
          boxUids: [],
          completed_boxes: 0,
          packing_config: null,
        };

        if (finalCompletedQty > 0) {
          const pendingSubmission = findSubmissionById(approvedResult.holdData, submission.submission_id);
          const pendingUids = Array.isArray(pendingSubmission?.completed_box_uids)
            ? pendingSubmission.completed_box_uids.map((v) => String(v).trim()).filter(Boolean)
            : [];

          if (pendingUids.length > 0) {
            completionResult = await activateQcHoldCompletionBoxesTx(client, {
              holdId: hold.hold_id,
              boxUids: pendingUids,
              userId,
            });
            if (!completionResult.boxes?.length) {
              const err = new Error("Could not activate completion stickers for this submission.");
              err.statusCode = 400;
              throw err;
            }
          } else {
            completionResult = await createQcHoldCompletionBoxesTx(client, {
              hold,
              completedQty: finalCompletedQty,
              userId,
              userName,
              pendingUntilApproval: false,
              submissionId: submission.submission_id,
            });
          }
        }

        const submissionWithBoxes = {
          ...approvedResult.submission,
          completed_boxes: completionResult.completed_boxes,
          completed_box_uids: completionResult.boxUids,
        };

        let nextHoldData = patchSubmissionCompletedBoxes(
          approvedResult.holdData,
          submission.submission_id,
          {
            boxUids: completionResult.boxUids,
            completedBoxes: completionResult.completed_boxes,
          }
        );
        nextHoldData = rollupHoldDataAfterApproval(nextHoldData, submissionWithBoxes);
        const status = deriveStatusFromHoldData(nextHoldData);

        if (finalCompletedQty > 0) {
          const consumeResult = await consumeQcHoldSourceQtyTx(client, {
            holdId: hold.hold_id,
            sourceBoxUids,
            completedQty: finalCompletedQty,
            userId,
            userName,
          });
          if (!consumeResult.consumedUids?.length && !consumeResult.qtyReduced && !consumeResult.noSourceBoxes) {
            const err = new Error(
              "Approved quantity could not be removed from QC hold source boxes. Check hold box list and try again."
            );
            err.statusCode = 400;
            throw err;
          }
          // Guard: partial-consumption drift. If source boxes can't cover the approved qty
          // (e.g. narrow scope in sourceBoxUids), fail loudly instead of silently understocking.
          if (!consumeResult.noSourceBoxes && (Number(consumeResult.consumedQty) || 0) < finalCompletedQty) {
            const err = new Error("Approved quantity exceeds what could be consumed from selected QC hold boxes. Adjust selection or qty.");
            err.statusCode = 400;
            throw err;
          }
          if (consumeResult.consumedUids?.length) {
            nextHoldData = removeBoxesFromHoldData(nextHoldData, consumeResult.consumedUids);
          }
        }

        if (status === "complete") {
          let remainingUids = parseHoldData(nextHoldData).boxes;
          if (!remainingUids.length) {
            const { rows: leftover } = await client.query(
              `SELECT b.box_no_uid FROM ims_box_table b
               WHERE b.is_deleted = false AND b.qc_hold_id = $1::integer`,
              [hold.hold_id]
            );
            remainingUids = (leftover || []).map((r) => String(r.box_no_uid).trim()).filter(Boolean);
          }
          if (remainingUids.length) {
            await consumeQcHoldSourceBoxesTx(client, {
              holdId: hold.hold_id,
              sourceBoxUids: remainingUids,
              userId,
              userName,
            });
            nextHoldData = removeBoxesFromHoldData(nextHoldData, remainingUids);
          }
        }

        const row = await updateQcHoldMaterial(hold.hold_id, {
          hold_data: nextHoldData,
          status,
          approved: true,
          approved_by: userName,
          approved_at: new Date(),
        });

        return {
          updatedHold: row,
          completionBoxes: completionResult.boxes,
          packingConfig: completionResult.packing_config,
          approvedSubmission: submissionWithBoxes,
        };
      }));
    } catch (err) {
      const code = err?.statusCode === 400 ? 400 : 500;
      return res.status(code).json({ success: false, message: err.message });
    }

    const apiSubmission = submissionToApi(approvedSubmission, hold.hold_id);
    const [enriched] = await enrichQcHoldListRows([updatedHold]);
    const completion_stickers = mapCompletionStickers(completionBoxes);

    res.json({
      success: true,
      data: {
        hold: enriched,
        submission: apiSubmission,
        completion_stickers,
        packing_config: packingConfig,
      },
      message: type === "revert" ? QC_HOLD_MSG.REVERT_APPROVED : QC_HOLD_MSG.SUBMISSION_APPROVED,
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getQcHoldCompletionBoxes = async (req, res) => {
  try {
    const { hold_id, submission_id } = req.body || {};
    const pk = hold_id != null ? parseInt(hold_id, 10) : null;
    if (!pk) {
      return res.status(400).json({ success: false, message: QC_HOLD_MSG.HOLD_ID_REQUIRED });
    }

    let hold = await findQcHoldMaterialById(pk);
    if (!hold) {
      return res.status(404).json({ success: false, message: QC_HOLD_MSG.NOT_FOUND });
    }

    let submission = submission_id
      ? findSubmissionById(hold.hold_data, submission_id)
      : null;
    if (!submission) {
      const pending = listSubmissions(hold.hold_data, { pendingOnly: true });
      submission = pending[0] || null;
    }
    if (!submission) {
      const approved = listSubmissions(hold.hold_data, { approvedOnly: true });
      submission = approved.length ? approved[approved.length - 1] : null;
    }

    const userId = req.user?.id ?? null;
    const userName = auditUserName(req);
    let packingConfig = null;
    const isRevert = String(submission?.submission_type ?? "").trim().toLowerCase() === "revert";

    const ensureList = isRevert
      ? []
      : [
          ...listSubmissions(hold.hold_data, { approvedOnly: true }),
          ...listSubmissions(hold.hold_data, { pendingOnly: true }),
        ].filter(
          (s) =>
            String(s.submission_type ?? "").trim().toLowerCase() !== "revert" &&
            (Number(s.completed_qty) || 0) > 0
        );

    for (const sub of ensureList) {
      try {
        const ensured = await withTransaction(async (client) =>
          ensureQcHoldSubmissionCompletionBoxesTx(client, { hold, submission: sub, userId, userName })
        );
        packingConfig = ensured.packing_config || packingConfig;
        if (ensured.holdData) {
          hold = await updateQcHoldMaterial(pk, {
            hold_data: ensured.holdData,
          });
        }
      } catch (err) {
        const code = err?.statusCode === 400 ? 400 : 500;
        return res.status(code).json({ success: false, message: err.message });
      }
    }

    const [enriched] = await enrichQcHoldListRows([hold]);
    const boxes = await listQcHoldPrintStickers({
      hold,
      submission,
      allCompletions: !isRevert,
    });
    const packingMeta = hold.packing_number
      ? await resolveQcHoldPackingMeta(hold.packing_number)
      : null;

    res.json({
      success: true,
      data: {
        hold: enriched,
        submission: submission ? submissionToApi(submission, pk) : null,
        boxes,
        packing_meta: packingMeta,
        packing_config: packingConfig,
      },
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updateQcHoldMaterialController = async (req, res) => {
  try {
    const { id, hold_id, packing_number, item_dcode, qty, remarks, reason, approved, scanned_box_uids, hold_scan_mode } = req.body;
    const pk = hold_id ?? id;
    if (!pk) return res.status(400).json({ success: false, message: QC_HOLD_MSG.HOLD_ID_REQUIRED });

    const existing = await findQcHoldMaterialById(pk);
    if (!existing) return res.status(404).json({ success: false, message: QC_HOLD_MSG.NOT_FOUND });

    const payload = {
      updated_by: auditUserName(req),
      updated_at: new Date(),
    };

    if (packing_number !== undefined) payload.packing_number = String(packing_number).trim();
    if (item_dcode !== undefined) payload.item_dcode = parseInt(item_dcode, 10);
    if (remarks !== undefined) payload.remarks = remarks != null ? String(remarks).trim() : null;
    if (reason !== undefined) {
      if (!String(reason).trim()) {
        return res.status(400).json({ success: false, message: QC_HOLD_MSG.REASON_REQUIRED });
      }
      payload.reason = String(reason).trim();
    }
    // `status` from body is ignored — always derived from hold_data balances below.

    const holdDataPatch = {};
    const prevHoldData = parseHoldData(existing.hold_data);
    const prevBoxUids = [...(prevHoldData.boxes || [])];

    if (hold_scan_mode !== undefined) {
      holdDataPatch.hold_scan_mode = normalizeHoldScanMode(hold_scan_mode, {
        legacyMode: prevHoldData.hold_scan_mode,
      });
    }
    if (qty !== undefined) {
      const qtyNum = parseInt(qty, 10);
      if (!qtyNum || qtyNum < 1) {
        return res.status(400).json({ success: false, message: QC_HOLD_MSG.VALID_QTY_REQUIRED });
      }
      holdDataPatch.qty = qtyNum;
    }
    if (scanned_box_uids !== undefined) {
      let boxUids = parseBoxUidList(scanned_box_uids);
      const scanMode = normalizeHoldScanMode(hold_scan_mode ?? prevHoldData.hold_scan_mode, {
        legacyMode: prevHoldData.hold_scan_mode,
      });
      const pn =
        payload.packing_number ??
        existing.packing_number ??
        (boxUids.length ? String((await findBoxByUidOrNoUid(boxUids[0]))?.packing_number ?? "").trim() : "");
      boxUids = await resolveHoldBoxUids({
        holdScanMode: scanMode,
        scannedUids: boxUids,
        packingNumber: pn,
      });
      const validationError = await validateBoxesForHold(boxUids, {
        holdId: pk,
        packingNumber: scanMode === QC_HOLD_SCAN_FULL ? null : pn,
      });
      if (validationError) {
        return res.status(400).json({ success: false, message: validationError });
      }
      holdDataPatch.boxes = boxUids;
      holdDataPatch.total_boxes = boxUids.length;
      holdDataPatch.hold_scan_mode = scanMode;
      if (qty === undefined && boxUids.length > 0) {
        let sum = 0;
        for (const uid of boxUids) {
          const box = await findBoxByUidOrNoUid(uid);
          if (box?.qty) sum += Number(box.qty) || 0;
        }
        if (sum > 0) holdDataPatch.qty = sum;
      }
    }
    if (Object.keys(holdDataPatch).length) {
      payload.hold_data = buildHoldDataPatch(existing.hold_data, holdDataPatch);
    }

    // Always sync status from hold_data balances (cleared → complete, never stuck on partial).
    payload.status = deriveStatusFromHoldData(payload.hold_data ?? existing.hold_data);

    const normalizedApproved = normalizeApprovedInput(approved);
    if (normalizedApproved !== undefined) payload.approved = normalizedApproved;
    applyApprovalWorkflow({
      req,
      fields: payload,
      incomingApproved: normalizedApproved,
      hasBusinessChanges: true,
      alreadyApproved: !!existing?.approved,
      auditAsName: true,
    });

    const userName = auditUserName(req);
    const editInfo = {};
    if (payload.reason !== undefined) editInfo.Reason = payload.reason;
    if (payload.remarks !== undefined) editInfo.Remark = payload.remarks;
    payload.hold_data = appendHoldActivity(payload.hold_data ?? existing.hold_data, {
      action_type: "UPDATE",
      event: "Hold edited",
      created_by: userName,
      info: editInfo,
    });

    const updated = await updateQcHoldMaterial(pk, payload);

    if (scanned_box_uids !== undefined) {
      const nextBoxUids = holdDataPatch.boxes || prevBoxUids;
      await syncQcHoldBoxStock(pk, prevBoxUids, nextBoxUids, { userId: req.user?.id ?? null });
    }
    if (payload.status === "complete") {
      await releaseQcHoldFromBoxes(pk);
    }

    const [enriched] = await enrichQcHoldListRows([updated]);
    res.json({ success: true, data: enriched, message: QC_HOLD_MSG.QC_HOLD_UPDATED });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const deleteQcHoldMaterialController = async (req, res) => {
  try {
    const { id, hold_id } = req.body;
    const pk = hold_id ?? id;
    if (!pk) return res.status(400).json({ success: false, message: QC_HOLD_MSG.HOLD_ID_REQUIRED });

    const existing = await findQcHoldMaterialById(pk);
    if (!existing) return res.status(404).json({ success: false, message: QC_HOLD_MSG.NOT_FOUND });

    const userName = auditUserName(req);
    await updateQcHoldMaterial(pk, {
      hold_data: appendHoldActivity(existing.hold_data, {
        action_type: "DELETE",
        event: "Hold deleted",
        created_by: userName,
      }),
      updated_by: userName,
      updated_at: new Date(),
    });

    const deleted = await softDeleteQcHoldMaterial(pk, userName);
    if (!deleted) return res.status(404).json({ success: false, message: QC_HOLD_MSG.NOT_FOUND });

    await withTransaction(async (client) => {
      await softDeletePendingQcHoldCompletionBoxesTx(client, {
        holdId: pk,
        userId: req.user?.id ?? null,
        userName,
      });
    });
    await releaseQcHoldFromBoxes(pk);

    res.json({ success: true, message: QC_HOLD_MSG.QC_HOLD_DELETED });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getQcHoldReasonsViews = async (req, res) => {
  try {
    const { search, limit } = req.body || {};
    const rows = await findDistinctQcHoldReasons({ search, limit });
    res.json({
      success: true,
      data: (rows || []).map((r) => ({
        id: r.reason,
        reason: r.reason,
        last_used_at: r.last_used_at,
      })),
    });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getQcHoldTransactionLog = async (req, res) => {
  try {
    const holdId = parsePositiveIntId(req.body?.hold_id ?? req.body?.id);
    const fromDate = req.body?.from_date || req.body?.date_from || undefined;
    const toDate = req.body?.to_date || req.body?.date_to || undefined;
    const search = sanitizeSearch(req.body?.search) || undefined;
    const page = Math.max(parseInt(req.body?.page, 10) || 1, 1);
    const limit = Math.min(
      Math.max(parseInt(req.body?.limit, 10) || (holdId ? 200 : 1000), 1),
      holdId ? 500 : 1000
    );

    if (holdId) {
      const hold = await findQcHoldMaterialByIdForTxLog(holdId);
      if (!hold) return res.status(404).json({ success: false, message: QC_HOLD_MSG.NOT_FOUND });
      const { data } = await buildQcHoldTransactionLog({ holds: [hold], page: 1, limit });
      return res.json({ success: true, data });
    }

    // Load holds first. Date and search run after each hold is expanded into events,
    // so an edit/delete still shows when the search matches that event.
    const holds = await findQcHoldMaterialsForTxLog({ limit: 5000 });
    const { data, total } = await buildQcHoldTransactionLog({
      holds,
      fromDate,
      toDate,
      search,
      page,
      limit,
    });
    res.json({ success: true, data, total });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
