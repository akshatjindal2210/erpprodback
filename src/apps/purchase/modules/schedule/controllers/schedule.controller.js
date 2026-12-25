import {
  SCH_STATUS, acceptItems, completeSchedule, deleteSchedule, findSchedule, listNewShortage,
  listScheduleActivity, listSchedules, rejectItems, resetRejectedItems, saveSchedule,
} from "../models/schedule.model.js";
import { enrichShortageRows } from "../../shortage/controllers/shortage.controller.js";
import { latestRemarkText } from "../../../../ims/modules/shortage/shortageStatus.js";
import { canonicalCode, getImsMapsSafe } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { auditUserName } from "../../../../core/lib/utils/auth/approval.js";
import { logActivity } from "../../../../core/lib/utils/activity/logActivity.js";
import { parsePositiveIntId } from "../../../../core/lib/utils/query/parseId.js";
import { isOldMonth } from "../../../../../platform/utils/date/shortageMonth.js";

/** Purchase → BOP Shortage. Activity Log: entity purchase_bop_shortage, entity_id = docno. */

const ENTITY = "purchase_bop_shortage";
const MAX_REMARK = 500;

/** View → pur_bop_shortage statuscode ("all" → null). */
const VIEW_STATUS = {
  pending: SCH_STATUS.PENDING,
  running: SCH_STATUS.RUNNING,
  complete: SCH_STATUS.COMPLETE,
  all: null,
};

const ACTIVITY_TITLE = {
  APPROVE: "Shortage accepted",
  UPDATE: "Schedule saved",
  COMPLETE: "Schedule completed",
  DELETE: "Schedule deleted",
};

/** "2026-12-01 00:00:00" → "2026-12-01" · anything else → null. */
function dayOrNull(value) {
  const text = String(value ?? "").trim().slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return text;
  return null;
}

/** Optional month range for the model. Example: { from_date: "2026-11-01", to_date: "2026-11-30" } · none → every month */
function monthRange(body = {}) {
  return { fromDate: dayOrNull(body.from_date), toDate: dayOrNull(body.to_date) };
}

/** [101, "102", 0, "x"] → [101, 102] */
function parseItemCodes(raw) {
  const out = [];
  for (const value of Array.isArray(raw) ? raw : []) {
    const n = Number(value);
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/** [{ prime_key: 47, itemdcodes: [47, 19233], qty?: 5000 }] → [{ primeKey: 47, itemdcodes: [47, 19233], qty: 5000 | null }] */
function parseGroups(raw) {
  const out = [];
  for (const g of Array.isArray(raw) ? raw : []) {
    const primeKey = Number(g?.prime_key);
    const itemdcodes = parseItemCodes(g?.itemdcodes);
    let qty = Number(g?.qty);
    if (!Number.isFinite(qty) || qty <= 0) qty = null; // no / bad qty → sum of the lines
    if (Number.isInteger(primeKey) && primeKey > 0 && itemdcodes.length) out.push({ primeKey, itemdcodes, qty });
  }
  return out;
}

/** true / "true" / 1 / "1" → true */
function isTrue(value) {
  return value === true || value === "true" || value === 1 || value === "1";
}

function remarkOf(body = {}) {
  return String(body.remark ?? body.remarks ?? "").trim().slice(0, MAX_REMARK);
}

function userOf(req) {
  return auditUserName(req) || "system";
}

function fail(res, status, message) {
  return res.status(status).json({ success: false, message });
}

function logSchedule(req, action, docno, extra = {}) {
  return logActivity(req, { action, entity: ENTITY, entity_id: docno, appType: "purchase", ...extra });
}

/** KG = item weight × qty, 2 decimals. Example: weight 0.0125 × qty 1000 → 12.5 */
function weightKg(weight, qty) {
  return Math.round(Number(weight) * Number(qty) * 100) / 100;
}

/**
 * Total weight of a row's items. getWeight(item) → item master weight (null = not set).
 * weight_missing = true when one item has no weight (UI shows the total with a "*").
 */
function addTotalWeight(target, items, getWeight) {
  let total = 0;
  let missing = false;
  for (const it of items) {
    const weight = getWeight(it);
    if (weight == null || weight === "") missing = true;
    else total += weightKg(weight, it.qty);
  }
  target.total_weight_kg = Math.round(total * 100) / 100;
  target.weight_missing = missing;
}

/**
 * Item rows → one row per prime item (+ docno when accepted), same as Maintain Job Card.
 * HW008 (1,198,159) + HW008TW (178,168) → { prime_item_code: "HW008", qty: 1376327, itemdcodes: [47, 19233], items: [...] }
 */
function groupByPrimeItem(rows = []) {
  const groups = new Map();
  for (const row of rows) {
    const primeKey = Number(row.primitemdcode) || Number(row.itemdcode);
    const id = `${primeKey}-${row.docno || 0}`;
    if (!groups.has(id)) {
      groups.set(id, {
        id,
        prime_key: primeKey,
        prime_item_code: row.primitem_code || row.item_code || row.itemcode,
        prime_item_desc: row.primitemdesc || row.item_desc || null,
        docno: row.docno || null,
        month: row.month,
        oldest_month: row.oldest_month || row.month, // oldest line month (old-month row color)
        qty: 0,
        entry_count: 0,
        shortage_ids: [],
        approved_at: null,
        itemdcodes: [],
        items: [],
        remarks: null,
      });
    }
    const group = groups.get(id);
    group.qty += Number(row.qty) || 0;
    group.entry_count += Number(row.entry_count) || 0;
    group.shortage_ids.push(...(row.shortage_ids || []));
    // latest IMS approval of the prime item's lines
    if (row.approved_at && (!group.approved_at || new Date(row.approved_at) > new Date(group.approved_at))) group.approved_at = row.approved_at;
    if (row.month > group.month) group.month = row.month;
    if (row.oldest_month && row.oldest_month < group.oldest_month) group.oldest_month = row.oldest_month;
    group.itemdcodes.push(Number(row.itemdcode));
    group.items.push({ item_code: row.item_code || row.itemcode, qty: Number(row.qty) || 0, weight: row.item_weight ?? null });
    if (row.remarks) group.remarks = latestRemarkText(row.remarks) || null;
  }
  const list = [...groups.values()];
  for (const group of list) {
    addTotalWeight(group, group.items, (it) => it.weight);
    group.shortage_ids.sort((a, b) => a - b);
  }
  list.sort((a, b) => String(a.prime_item_code).localeCompare(String(b.prime_item_code)));
  return list;
}

export const getNewShortage = async (req, res) => {
  try {
    const decision = String(req.body?.decision ?? "pending").trim().toLowerCase();
    const rows = await listNewShortage({ decision, ...monthRange(req.body), openOnly: isTrue(req.body?.open_only) });
    // old_month → violet row (oldest line month before this month; Cancelled rows keep red)
    const data = groupByPrimeItem(await enrichShortageRows(rows)).map((row) => ({
      ...row,
      old_month: decision !== "rejected" && isOldMonth(row.oldest_month),
    }));
    return res.json({ success: true, data, total: data.length });
  } catch (err) {
    return fail(res, 500, err.message || "Failed to load new shortage.");
  }
};

export const acceptShortage = async (req, res) => {
  try {
    const groups = parseGroups(req.body?.groups);
    if (!groups.length) return fail(res, 400, "Select at least one item.");

    const remark = remarkOf(req.body);
    const docnos = await acceptItems({ groups, ...monthRange(req.body), remark, user: userOf(req) });
    if (!docnos.length) return fail(res, 409, "Nothing to accept. Refresh the list.");

    for (const docno of docnos) await logSchedule(req, "approve", docno, { details: { remark } });
    return res.json({ success: true, message: `${docnos.length} item(s) accepted.`, data: { docnos } });
  } catch (err) {
    return fail(res, 500, err.message || "Accept failed.");
  }
};

export const rejectShortage = async (req, res) => {
  try {
    const itemdcodes = parseItemCodes(req.body?.itemdcodes);
    if (!itemdcodes.length) return fail(res, 400, "Select at least one item.");
    const remark = remarkOf(req.body);
    if (!remark) return fail(res, 400, "Enter a reason to reject.");

    const count = await rejectItems({ itemdcodes, ...monthRange(req.body), remark, user: userOf(req) });
    if (!count) return fail(res, 409, "Nothing to reject. Refresh the list.");
    return res.json({ success: true, message: `${count} entr${count === 1 ? "y" : "ies"} rejected and sent back to IMS.` });
  } catch (err) {
    return fail(res, 500, err.message || "Reject failed.");
  }
};

/** Delete a Cancelled item → back to Pending. */
export const resetShortage = async (req, res) => {
  try {
    const itemdcodes = parseItemCodes(req.body?.itemdcodes);
    if (!itemdcodes.length) return fail(res, 400, "Select at least one cancelled item.");

    const count = await resetRejectedItems({ itemdcodes, ...monthRange(req.body), user: userOf(req) });
    if (!count) return fail(res, 409, "Nothing to move back. Refresh the list.");
    return res.json({ success: true, message: `${count} entr${count === 1 ? "y" : "ies"} moved back to pending.` });
  } catch (err) {
    return fail(res, 500, err.message || "Delete failed.");
  }
};

export const getSchedules = async (req, res) => {
  try {
    const view = String(req.body?.view ?? "all").trim().toLowerCase();
    let statuscode = null;
    if (view in VIEW_STATUS) statuscode = VIEW_STATUS[view];

    // Default report hides Complete; an explicit Status (e.g. Complete) still shows its rows
    const openOnly = statuscode === null && isTrue(req.body?.open_only);
    const rows = await listSchedules({ statuscode, ...monthRange(req.body), openOnly });
    const data = await enrichShortageRows(rows);

    // Total Weight (KG) from each item's IMS weight × qty
    const { itemMap } = await getImsMapsSafe();
    for (const row of data) {
      addTotalWeight(row, row.items || [], (it) => itemMap.get(canonicalCode(it.itemdcode))?.weight ?? null);
      // old_month → violet row (schedule month before this month, not Complete)
      row.old_month = Number(row.statuscode) !== SCH_STATUS.COMPLETE && isOldMonth(row.month);
    }
    return res.json({ success: true, data, total: data.length });
  } catch (err) {
    return fail(res, 500, err.message || "Failed to load schedules.");
  }
};

export const saveScheduleById = async (req, res) => {
  try {
    const docno = parsePositiveIntId(req.body?.docno);
    if (!docno) return fail(res, 400, "Doc No is required.");
    const schdate = dayOrNull(req.body?.schdate);
    if (!schdate) return fail(res, 400, "Schedule date is required.");
    const schqty = Number(req.body?.schqty);
    if (!Number.isFinite(schqty) || schqty <= 0) return fail(res, 400, "Schedule qty must be greater than 0.");

    if (!(await findSchedule(docno))) return fail(res, 404, "Schedule not found.");

    const row = await saveSchedule({ docno, schdate, schqty, remarks: remarkOf(req.body) || null, user: userOf(req) });
    if (!row) return fail(res, 409, "A completed schedule cannot be changed.");

    await logSchedule(req, "update", docno, { details: { schdate, schqty, remarks: row.remarks } });
    return res.json({ success: true, message: "Schedule saved.", data: row });
  } catch (err) {
    return fail(res, 500, err.message || "Save failed.");
  }
};

export const completeScheduleById = async (req, res) => {
  try {
    const docno = parsePositiveIntId(req.body?.docno);
    if (!docno) return fail(res, 400, "Doc No is required.");

    const row = await completeSchedule({ docno, user: userOf(req) });
    if (!row) return fail(res, 409, "Only a running schedule can be completed.");

    await logSchedule(req, "complete", docno);
    return res.json({ success: true, message: "Schedule completed.", data: row });
  } catch (err) {
    return fail(res, 500, err.message || "Complete failed.");
  }
};

export const deleteScheduleById = async (req, res) => {
  try {
    const docno = parsePositiveIntId(req.body?.docno);
    if (!docno) return fail(res, 400, "Doc No is required.");

    const row = await deleteSchedule({ docno, user: userOf(req) });
    if (!row) return fail(res, 409, "A completed schedule cannot be deleted.");

    await logSchedule(req, "delete", docno);
    return res.json({ success: true, message: "Schedule deleted. Its entries are back in New Shortage." });
  } catch (err) {
    return fail(res, 500, err.message || "Delete failed.");
  }
};

/** Activity Log rows in the Job Card Activity Log drawer shape. */
export const getScheduleActivity = async (req, res) => {
  try {
    const docno = parsePositiveIntId(req.body?.docno);
    if (!docno) return fail(res, 400, "Doc No is required.");

    const rows = await listScheduleActivity(docno);
    const data = rows.map((r) => {
      const changes = [];
      for (const [field, value] of Object.entries(r.log_data?.info || {})) {
        if (value != null && value !== "") changes.push({ field, to: value });
      }
      return {
        id: r.id,
        source: "Schedule",
        action: r.action_type,
        title: ACTIVITY_TITLE[r.action_type] || r.description,
        user: r.user_name || "System",
        at: r.created_at,
        status: null,
        changes,
      };
    });
    return res.json({ success: true, data });
  } catch (err) {
    return fail(res, 500, err.message || "Failed to load activity log.");
  }
};
