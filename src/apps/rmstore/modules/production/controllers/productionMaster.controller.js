import { findProductions, findProduction, saveProductionRm, setProductionRmApproval, deleteProductionRm } from "../models/productionMaster.model.js";
import { enrichProductionMasterRows } from "../utils/erpItems.js";
import { logRmstoreActivity } from "../../../lib/utils/activity/logRmstoreActivity.js";
import { extractListParams, sanitizeFilters } from "../../../../core/lib/utils/query/queryHelper.js";
import { sanitizeSearch } from "../../../../core/lib/utils/helper/helper.js";
import { parsePositiveIntId } from "../../../../core/lib/utils/query/parseId.js";
import { applyApprovalWorkflow, auditUserName, normalizeApprovedInput } from "../../../../core/lib/utils/auth/approval.js";
import { assertWithinEditDays } from "../../../../core/lib/utils/auth/permissionDays.js";

const MODULE = "rm_production_master";
const FILTER_FIELDS = ["item_dcode", "approved", "from_date", "to_date"];

const fail = (res, status, message) => res.status(status).json({ success: false, message });
const send = (res, err) => fail(res, err.statusCode || 500, err.message);
const log = (req, action, entity_id, record = null, extra = {}) =>
  logRmstoreActivity(req, { action, entity: MODULE, entity_id, details: { item_dcode: entity_id, ...extra }, record }).catch(() => {});

async function loadOne(item_dcode) {
  const row = await findProduction({ item_dcode });
  if (!row) return null;
  const [data] = await enrichProductionMasterRows([row]);
  return data;
}

export const getProductions = async (req, res) => {
  try {
    const { page, limit, filters, sortBy, order, search } = extractListParams(req.body || {}, {
      sortBy: "item_dcode",
      order: "DESC",
    });
    const listFilters = sanitizeFilters(filters, FILTER_FIELDS);
    delete listFilters.from_date;
    delete listFilters.to_date;
    const resData = await findProductions({
      filters: listFilters,
      search: sanitizeSearch(search),
      sort: { by: sortBy, order },
      page,
      limit,
    });
    const data = await enrichProductionMasterRows(resData.data || []);
    return res.json({ success: true, ...resData, data });
  } catch (err) {
    return send(res, err);
  }
};

export const getProductionById = async (req, res) => {
  try {
    const data = await loadOne(req.body.item_dcode || req.body.id);
    if (!data) return fail(res, 404, "Production mapping not found.");
    return res.json({ success: true, data });
  } catch (err) {
    return send(res, err);
  }
};

/** New: map RM items to a prime item. Pending unless an authorized user also approves it. */
export const createProduction = async (req, res) => {
  try {
    const item_dcode = parsePositiveIntId(req.body?.item_dcode);
    if (!item_dcode) return fail(res, 400, "Select a production item.");

    const approval = {};
    applyApprovalWorkflow({
      req,
      fields: approval,
      incomingApproved: normalizeApprovedInput(req.body?.approved) === true,
      hasBusinessChanges: false,
      alreadyApproved: false,
      auditAsName: true,
    });

    await saveProductionRm({ item_dcode, rm_items: req.body?.rm_items, user: auditUserName(req), allowUpdate: false, approval });
    const data = await loadOne(item_dcode);
    await log(req, "create", item_dcode, data);
    if (approval.approved) await log(req, "authorize", item_dcode, null, { with_create: true, approved: true });
    return res.status(201).json({
      success: true,
      data,
      toast_type: "success",
      message: approval.approved ? "Item RM saved and approved." : "Item RM saved. Pending approval.",
    });
  } catch (err) {
    if (err?.code === "23505") return fail(res, 409, "This item was just saved by another request. Refresh and try again.");
    return send(res, err);
  }
};

/**
 * Update:
 * - rm_items changed → replace the list; approved:true authorizes it, otherwise it goes back to Pending
 * - rm_items unchanged / omitted + approved → authorize / un-authorize only
 */
export const updateProduction = async (req, res) => {
  try {
    const item_dcode = parsePositiveIntId(req.body?.item_dcode);
    if (!item_dcode) return fail(res, 400, "A valid production item is required.");
    const incomingApproved = normalizeApprovedInput(req.body?.approved);
    const hasRmBody = Array.isArray(req.body?.rm_items);
    if (!hasRmBody && incomingApproved === undefined) return fail(res, 400, "Select at least one RM item.");

    const existing = await loadOne(item_dcode);
    if (!existing) return fail(res, 404, "Item RM mapping not found.");
    const alreadyApproved = existing.approved === true;

    let changed = false;
    if (hasRmBody) {
      if (req.user?.type !== "super_admin" && !req.permission?.can_edit) {
        return fail(res, 403, "You do not have edit permission.");
      }
      const denied = assertWithinEditDays(req, existing.created_at);
      if (denied) return fail(res, denied.status, denied.message);

      const approval = {};
      if (incomingApproved === true) {
        applyApprovalWorkflow({ req, fields: approval, incomingApproved: true, hasBusinessChanges: true, alreadyApproved, auditAsName: true });
      }
      ({ changed } = await saveProductionRm({ item_dcode, rm_items: req.body.rm_items, user: auditUserName(req), allowUpdate: true, approval }));
      if (changed) {
        const data = await loadOne(item_dcode);
        await log(req, "update", item_dcode, data);
        if (approval.approved) await log(req, "authorize", item_dcode, null, { with_update: true, approved: true });
        return res.json({
          success: true,
          data,
          toast_type: "success",
          message: approval.approved ? "Item RM saved and approved." : "Item RM saved. Pending approval.",
        });
      }
    }

    if (incomingApproved === undefined) return fail(res, 400, "No changes to save.");
    if (req.user?.type !== "super_admin" && !req.permission?.can_authorize) {
      return fail(res, 403, "You do not have approval permission.");
    }

    const fields = {};
    applyApprovalWorkflow({ req, fields, incomingApproved, hasBusinessChanges: false, alreadyApproved, auditAsName: true });
    await setProductionRmApproval({ item_dcode, fields });
    const data = await loadOne(item_dcode);
    await log(req, fields.approved ? "authorize" : "update", item_dcode, data, { approval_only: true, approved: fields.approved === true });
    return res.json({
      success: true,
      data,
      toast_type: "success",
      message: fields.approved ? "Item RM approved." : "Item RM set to pending.",
    });
  } catch (err) {
    return send(res, err);
  }
};

/** Delete: clear the RM list. */
export const deleteProduction = async (req, res) => {
  try {
    const item_dcode = parsePositiveIntId(req.body?.item_dcode ?? req.body?.id);
    if (!item_dcode) return fail(res, 400, "A valid production item is required.");
    const existing = await loadOne(item_dcode);
    if (!existing) return fail(res, 404, "Item RM mapping not found.");

    await deleteProductionRm({ item_dcode, user: auditUserName(req) });
    await log(req, "delete", item_dcode, existing);
    return res.json({ success: true, toast_type: "success", message: "Item RM deleted." });
  } catch (err) {
    return send(res, err);
  }
};
