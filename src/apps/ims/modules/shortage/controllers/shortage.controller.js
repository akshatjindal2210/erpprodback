import { findShortages, findShortage, insertShortage, updateShortages, deleteShortages } from "../models/shortage.model.js";
import { normalizeShortageMonth, SHORTAGE_BULK_IMPORT_TYPES, SHORTAGE_TYPES } from "../shortage.config.js";
import { SHORTAGE_STATUS, SHORTAGE_STATE_SQL, appendRemark, latestRemarkText, parseRemarks, statusFromFlags, syncStatusFromApproved } from "../shortageStatus.js";
import { logActivity } from "../../../../core/lib/utils/activity/logActivity.js";
import { getCrudModuleConfig } from "../../../../core/lib/config/crud/crudModules.js";
import { extractListParams, sanitizeFilters } from "../../../../core/lib/utils/query/queryHelper.js";
import { sanitizeSearch } from "../../../../core/lib/utils/helper/helper.js";
import { applyApprovalWorkflow, normalizeApprovedInput, auditUserName, applyApprovalUpdateFields } from "../../../../core/lib/utils/auth/approval.js";
import { parsePositiveIntId } from "../../../../core/lib/utils/query/parseId.js";
import { enrichRowsWithIMS, getImsMapsSafe, canonicalCode } from "../../../lib/utils/erp-api/lookup/imsLookup.js";
import { canCreatePackingDeviation } from "../../../lib/utils/imsSpecialPermissions.js";
import { evaluateMonthlyPackingLimit, getItemsMonthlyPackingUsedBatch } from "../../../lib/utils/inventory/monthlyPackingLimit.js";
import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { IMS_TABLES as T, PRODUCTION_TABLES as P } from "../../../../../config/db/dbTables.js";

const CFG = getCrudModuleConfig("shortage");
const BULK_INSERT_CHUNK = 400;
const MASTER_TYPE_QTY_KEYS = ["qty_ppc", "qty_wip", "qty_deviation", "qty_additional"];

const ENTITY = "shortage";

/* ─────────────────────────────  helpers  ───────────────────────────── */

function monthYmKey(monthYmd) {
  const s = normalizeShortageMonth(monthYmd, null);
  return s.slice(0, 7);
}

function normText(v) {
  return String(v ?? "").trim();
}

function sameText(a, b) {
  return normText(a) === normText(b);
}

function sameNum(a, b) {
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) && !Number.isFinite(nb)) return true;
  return na === nb;
}

function sameMonth(a, b) {
  return normalizeShortageMonth(a, null).slice(0, 7) === normalizeShortageMonth(b, null).slice(0, 7);
}

/** API presents latest remark text; numeric status always present for UI filters/badges. */
function presentShortageRow(row) {
  if (!row || typeof row !== "object") return row;
  const status = row.status != null && Number.isFinite(Number(row.status))
    ? Number(row.status)
    : statusFromFlags(row.approved);
  return {
    ...row,
    status,
    remarks: latestRemarkText(row.remarks) || null,
  };
}

async function enrichShortageRows(rows = []) {
  if (!Array.isArray(rows) || rows.length === 0) return rows;
  const { itemMap } = await getImsMapsSafe();
  const enriched = await enrichRowsWithIMS(rows, {
    itemCodeField: "itemdcode",
    itemCodeOut: "item_code",
    itemDescOut: "item_desc",
    maps: { itemMap },
  });
  // Saved shortage grpname wins over IMS item master (user may override group on form).
  return enriched.map((row, i) => {
    const saved = rows[i]?.grpname;
    const item_weight = itemMap.get(canonicalCode(row.itemdcode))?.weight ?? null;
    const withGroup = saved != null && String(saved).trim() !== ""
      ? { ...row, grpname: String(saved).trim(), item_weight }
      : { ...row, item_weight };
    return presentShortageRow(withGroup);
  });
}

/** Append to remarks JSON when UI latest text changes; otherwise leave history alone. */
function applyRemarksUpdate(data, existing, { by, status } = {}) {
  if (data.remarks === undefined) return data;
  const incoming = data.remarks == null ? "" : String(data.remarks).trim();
  const prevLatest = latestRemarkText(existing?.remarks);
  if (incoming === prevLatest) {
    delete data.remarks;
    return data;
  }
  if (!incoming && !prevLatest) {
    data.remarks = parseRemarks(existing?.remarks);
    return data;
  }
  const code = status != null
    ? status
    : (data.status ?? statusFromFlags(data.approved ?? existing?.approved));
  data.remarks = appendRemark(existing?.remarks, { remark: incoming, status: code, by: by || "system" });
  return data;
}

async function resolveShortageGroupName({ itemdcode, itemcode, fallback = null } = {}) {
  const key = canonicalCode(itemdcode ?? itemcode);
  if (!key) return fallback ?? null;
  const { itemMap } = await getImsMapsSafe();
  return itemMap.get(key)?.grpname ?? fallback ?? null;
}

/* ─────────────────────  payload validation & normalization  ───────────────────── */

/**
 * Extracts and validates business fields from request body for CREATE.
 * Returns { ok, errors[], data{} } where data has the safe, typed values.
 */
function parseCreatePayload(body = {}) {
  const errors = [];
  const data = {};

  const itemdcode = body.itemdcode !== undefined && body.itemdcode !== null && body.itemdcode !== ""
    ? parseInt(String(body.itemdcode), 10)
    : null;
  if (!Number.isFinite(itemdcode) || itemdcode <= 0) {
    errors.push("itemdcode is required");
  } else {
    data.itemdcode = itemdcode;
  }

  const rawType = body.type != null ? String(body.type).trim() : "";
  if (!rawType) {
    errors.push("type is required");
  } else if (!SHORTAGE_TYPES.includes(rawType)) {
    errors.push(`type must be one of: ${SHORTAGE_TYPES.join(", ")}`);
  } else {
    data.type = rawType;
  }

  const qty = body.qty !== undefined && body.qty !== null && body.qty !== ""
    ? parseInt(String(body.qty), 10)
    : null;
  if (!Number.isFinite(qty)) {
    errors.push("qty must be a valid number");
  } else if (qty < 1) {
    errors.push("qty must be at least 1");
  } else {
    data.qty = qty;
  }

  if (body.itemcode !== undefined && body.itemcode !== null && body.itemcode !== "") {
    data.itemcode = String(body.itemcode).trim();
  }

  if (body.remarks !== undefined && body.remarks !== null && body.remarks !== "") {
    data.remarks = String(body.remarks).trim();
  }

  // Month is optional on create — applyShortageApproval falls back to today.
  if (body.month !== undefined && body.month !== null && body.month !== "") {
    data.month = body.month;
  }

  if (body.grpname !== undefined && body.grpname !== null && String(body.grpname).trim() !== "") {
    data.grpname = String(body.grpname).trim();
  }

  return { ok: errors.length === 0, errors, data };
}

/**
 * Extracts and validates business fields from request body for UPDATE.
 * Only includes fields explicitly present in body (undefined => skipped, matches old behavior).
 */
function parseUpdatePayload(body = {}) {
  const errors = [];
  const data = {};

  if (body.itemdcode !== undefined) {
    if (body.itemdcode === null || body.itemdcode === "") {
      errors.push("itemdcode is required");
    } else {
      const itemdcode = parseInt(String(body.itemdcode), 10);
      if (!Number.isFinite(itemdcode) || itemdcode <= 0) {
        errors.push("itemdcode must be a valid number");
      } else {
        data.itemdcode = itemdcode;
      }
    }
  }

  if (body.type !== undefined) {
    const rawType = body.type != null ? String(body.type).trim() : "";
    if (!rawType) {
      errors.push("type is required");
    } else if (!SHORTAGE_TYPES.includes(rawType)) {
      errors.push(`type must be one of: ${SHORTAGE_TYPES.join(", ")}`);
    } else {
      data.type = rawType;
    }
  }

  if (body.qty !== undefined) {
    if (body.qty === null || body.qty === "") {
      errors.push("qty is required");
    } else {
      const qty = parseInt(String(body.qty), 10);
      if (!Number.isFinite(qty)) {
        errors.push("qty must be a valid number");
      } else if (qty < 1) {
        errors.push("qty must be at least 1");
      } else {
        data.qty = qty;
      }
    }
  }

  if (body.itemcode !== undefined) {
    // Blank string is allowed here (approve-drawer edge case handled in applyShortageApproval).
    data.itemcode = body.itemcode == null ? "" : String(body.itemcode).trim();
  }

  if (body.remarks !== undefined) {
    data.remarks = body.remarks == null || body.remarks === "" ? null : String(body.remarks).trim();
  }

  if (body.month !== undefined) {
    data.month = body.month;
  }

  if (body.grpname !== undefined) {
    data.grpname = body.grpname == null || String(body.grpname).trim() === "" ? null : String(body.grpname).trim();
  }

  return { ok: errors.length === 0, errors, data };
}

async function resolveShortageGrpname(data, existing, reqBody = {}) {
  const fromBody = reqBody.grpname != null ? String(reqBody.grpname).trim() : "";
  if (fromBody) return fromBody;
  const fromData = data.grpname != null ? String(data.grpname).trim() : "";
  if (fromData) return fromData;
  return resolveShortageGroupName({
    itemdcode: data.itemdcode ?? existing?.itemdcode,
    itemcode: data.itemcode ?? existing?.itemcode,
    fallback: existing?.grpname ?? null,
  });
}

/**
 * Frontend CRUD → pending unless authorize user sets approved=true.
 * Bulk / packing auto-create → autoApprove: true (approved by default).
 * Dual-writes numeric `status` and appends to `remarks` JSON array.
 */
async function applyShortageApproval(data, { mode, req, existing, autoApprove = false }) {
  data.month = normalizeShortageMonth(
    data.month ?? req?.body?.month ?? req?.body?.shortage_month,
    null
  );
  const by = auditUserName(req) || "system";

  if (autoApprove) {
    data.approved = true;
    data.approved_by = by;
    data.approved_at = new Date();
    syncStatusFromApproved(data, existing);
    if (data.remarks !== undefined) {
      const text = data.remarks == null ? "" : String(data.remarks).trim();
      data.remarks = text
        ? appendRemark([], { remark: text, status: data.status, by })
        : [];
    } else {
      data.remarks = [];
    }
    return data;
  }

  const incoming = normalizeApprovedInput(req?.body?.approved);

  if (mode === "create") {
    data.grpname = await resolveShortageGrpname(data, null, req?.body);
    if (incoming === true) {
      applyApprovalWorkflow({ req, fields: data, incomingApproved: true, auditAsName: true });
    } else {
      data.approved = false;
      data.approved_by = null;
      data.approved_at = null;
    }
    syncStatusFromApproved(data, null);
    const text = data.remarks == null ? "" : String(data.remarks).trim();
    data.remarks = text
      ? appendRemark([], { remark: text, status: data.status, by })
      : [];
    return data;
  }

  // UPDATE branch
  // Protect against transient blank itemcode from frontend picker in approve drawer.
  if (data.itemcode !== undefined && normText(data.itemcode) === "" && existing?.itemcode != null) {
    data.itemcode = existing.itemcode;
  }

  data.grpname = await resolveShortageGrpname(data, existing, req?.body);

  const hasBusinessChanges =
    (data.itemdcode !== undefined && !sameNum(data.itemdcode, existing?.itemdcode)) ||
    (data.itemcode !== undefined && !sameText(data.itemcode, existing?.itemcode)) ||
    (data.grpname !== undefined && !sameText(data.grpname, existing?.grpname)) ||
    (data.type !== undefined && !sameText(data.type, existing?.type)) ||
    (data.qty !== undefined && !sameNum(data.qty, existing?.qty)) ||
    (data.month !== undefined && !sameMonth(data.month, existing?.month)) ||
    (data.remarks !== undefined && !sameText(data.remarks, latestRemarkText(existing?.remarks)));

  applyApprovalUpdateFields({
    req,
    fields: data,
    incomingApproved: incoming,
    hasBusinessChanges,
    alreadyApproved: existing?.approved === true,
    auditAsName: true,
  });

  syncStatusFromApproved(data, existing);
  applyRemarksUpdate(data, existing, { by, status: data.status });
  return data;
}

/**
 * Item-wise list: shortage entry → its Production job card (ims_shortage.docno = prod_jc.docno).
 * Adds job_card_no (prod_jc.pjobcardno; null while the card has no number yet).
 */
async function attachJobCard(rows = []) {
  const docnos = [...new Set(rows.map((r) => Number(r.docno)).filter(Boolean))];
  if (!docnos.length) return rows;
  const cards = await dbQuery(
    `SELECT docno, pjobcardno FROM ${P.JC} WHERE docno = ANY($1::int[]) AND COALESCE(is_deleted, false) = false`,
    [docnos]
  );
  const byDocno = new Map(cards.map((c) => [Number(c.docno), c]));
  return rows.map((r) => {
    const jc = byDocno.get(Number(r.docno));
    return jc ? { ...r, job_card_no: String(jc.pjobcardno || "").trim() || null } : r;
  });
}

/* ─────────────────────  CRUD HTTP handlers  ───────────────────── */

export const getShortages = async (req, res) => {
  try {
    const { page, limit, filters, sortBy, order, search } = extractListParams(req.body, {
      sortBy: "id",
      order: "DESC",
    });

    const result = await findShortages({
      filters: sanitizeFilters(filters, CFG.filterFields),
      search: sanitizeSearch(search),
      sort: { by: sortBy, order },
      page,
      limit,
      fields: CFG.listFields,
    });

    const enrichedRows = await attachJobCard(await enrichShortageRows(result.data || []));
    res.json({ success: true, ...result, data: enrichedRows });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getShortageById = async (req, res) => {
  try {
    const id = parsePositiveIntId(req.body?.id);
    if (!id) return res.status(400).json({ success: false, message: "ID required" });

    const data = await findShortage({ id });
    if (!data) return res.status(404).json({ success: false, message: "Not found" });

    const [enriched] = await enrichShortageRows([data]);
    res.json({ success: true, data: enriched });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

export const createShortage = async (req, res) => {
  try {
    const parsed = parseCreatePayload(req.body);
    if (!parsed.ok) {
      return res.status(400).json({ success: false, message: parsed.errors.join("; ") });
    }

    const data = { ...parsed.data, created_by: auditUserName(req) };
    const prepared = await applyShortageApproval(data, { mode: "create", req, existing: null });

    const row = await insertShortage(prepared);

    await logActivity(req, {
      action: "create",
      entity: ENTITY,
      entity_id: row.id,
      record: row,
    });

    const [enriched] = await enrichShortageRows([row]);
    res.status(201).json({ success: true, data: enriched });
  } catch (err) {
    const status = err.statusCode || 500;
    res.status(status).json({ success: false, message: err.message });
  }
};

export const updateShortage = async (req, res) => {
  try {
    const id = parsePositiveIntId(req.body?.id);
    if (!id) return res.status(400).json({ success: false, message: "ID required" });

    const existing = await findShortage({ id });
    if (!existing) return res.status(404).json({ success: false, message: "Not found" });

    const parsed = parseUpdatePayload(req.body);
    if (!parsed.ok) {
      return res.status(400).json({ success: false, message: parsed.errors.join("; ") });
    }

    const prepared = await applyShortageApproval(parsed.data, { mode: "update", req, existing });
    const row = await updateShortages(prepared, { id });
    if (!row) return res.status(404).json({ success: false, message: "Not found" });

    const [enriched] = await enrichShortageRows([row]);

    await logActivity(req, {
      action: "update",
      entity: ENTITY,
      entity_id: id,
      details: { fields: Object.keys(prepared) },
      existing,
      record: row,
      responseData: enriched,
    });
    res.json({ success: true, data: enriched });
  } catch (err) {
    const status = err.statusCode || 500;
    res.status(status).json({ success: false, message: err.message });
  }
};

export const deleteShortage = async (req, res) => {
  try {
    const id = parsePositiveIntId(req.body?.id);
    if (!id) return res.status(400).json({ success: false, message: "ID required" });

    const existing = await findShortage({ id });
    if (!existing) return res.status(404).json({ success: false, message: "Not found" });

    await deleteShortages({ id }, { deleted_by: auditUserName(req) });

    await logActivity(req, {
      action: "delete",
      entity: ENTITY,
      entity_id: id,
      record: existing,
    });

    res.json({ success: true, message: "Deleted successfully" });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

/* ─────────────────  Internal helpers (packing sticker override)  ───────────────── */

/** Insert helper used by packing deviation flow — no activity log, auto-approved. */
export async function createShortageRecordInternal(record, req, options = {}) {
  try {
    const parsed = parseCreatePayload(record);
    if (!parsed.ok) {
      return { success: false, message: parsed.errors.join("; ") };
    }

    const data = { ...parsed.data, created_by: auditUserName(req) };
    const prepared = await applyShortageApproval(data, { mode: "create", req, existing: null, autoApprove: true });
    if (options.approvedBy != null) {
      prepared.approved_by = String(options.approvedBy);
    }

    const row = await insertShortage(prepared);
    const [enriched] = await enrichShortageRows([row]);
    return { success: true, data: enriched };
  } catch (err) {
    return { success: false, message: err.message };
  }
}

/** Roll back auto-created shortage if sticker generation fails after insert. */
export async function revertShortageRecordInternal(id, req) {
  if (id == null) return;
  await deleteShortages({ id }, { deleted_by: auditUserName(req) });
}

/* ─────────────────────────  Bulk import  ───────────────────────── */

/** Existing import rows for itemdcode + calendar month + type (import skip). */
async function findExistingImportKeys(type, pairs = []) {
  if (!pairs.length) return new Set();
  const importType = String(type || "").trim();
  if (!SHORTAGE_BULK_IMPORT_TYPES.includes(importType)) return new Set();
  const dcodes = [...new Set(pairs.map((p) => p.itemdcode).filter((n) => Number.isFinite(n)))];
  const yms = [...new Set(pairs.map((p) => p.ym).filter(Boolean))];
  if (!dcodes.length || !yms.length) return new Set();

  const rows = await dbQuery(
    `
    SELECT itemdcode, to_char(month, 'YYYY-MM') AS ym
    FROM ${T.SHORTAGE}
    WHERE is_deleted = false
      AND type = $3
      AND itemdcode = ANY($1::int[])
      AND to_char(month, 'YYYY-MM') = ANY($2::text[])
    `,
    [dcodes, yms, importType]
  );
  return new Set((rows || []).map((r) => `${r.itemdcode}|${r.ym}`));
}

function normalizeBulkImportType(raw) {
  const type = String(raw ?? "PPC").trim();
  return SHORTAGE_BULK_IMPORT_TYPES.includes(type) ? type : null;
}

function pickBulkRows(body) {
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(body?.records)) return body.records;
  if (Array.isArray(body?.rows)) return body.rows;
  return null;
}

function readRowField(row, keys) {
  if (!row || typeof row !== "object") return "";
  for (const key of keys) {
    if (row[key] != null && String(row[key]).trim() !== "") return String(row[key]).trim();
  }
  const lower = Object.fromEntries(
    Object.entries(row).map(([k, v]) => [String(k).toLowerCase().replace(/[\s_]/g, ""), v])
  );
  for (const key of keys) {
    const norm = String(key).toLowerCase().replace(/[\s_]/g, "");
    if (lower[norm] != null && String(lower[norm]).trim() !== "") return String(lower[norm]).trim();
  }
  return "";
}

function buildItemCodeLookup(itemMap) {
  const byCode = new Map();
  for (const [dcode, item] of itemMap.entries()) {
    const code = canonicalCode(item?.item_code);
    if (!code) continue;
    const key = code.toUpperCase();
    if (!byCode.has(key)) byCode.set(key, dcode);
  }
  return byCode;
}

/**
 * Normalize + group file rows by itemdcode (sum qty).
 * Marks invalid IMS items and same item+month+type already in DB.
 */
async function buildBulkPreviewRows(rawRows, monthRaw, importTypeRaw) {
  const importType = normalizeBulkImportType(importTypeRaw);
  if (!importType) {
    throw new Error(`Import type must be ${SHORTAGE_BULK_IMPORT_TYPES.join(" or ")}.`);
  }
  const month = normalizeShortageMonth(monthRaw, null);
  const { itemMap } = await getImsMapsSafe();
  const byItemCode = buildItemCodeLookup(itemMap);
  const grouped = new Map();

  for (const raw of rawRows || []) {
    if (!raw || typeof raw !== "object") continue;

    let itemdcodeStr = canonicalCode(
      readRowField(raw, ["itemdcode", "item_dcode", "ItemDcode", "Itemdcode"])
    );
    const itemcodeIn = readRowField(raw, ["itemcode", "item_code", "Item_Code", "ItemCode"]);
    const qtyRaw = readRowField(raw, ["qty", "Qty", "quantity", "Quantity"]);
    const qty = parseInt(String(qtyRaw).replace(/,/g, ""), 10);

    if (!itemdcodeStr && itemcodeIn) {
      const codeKey = String(canonicalCode(itemcodeIn) || "").toUpperCase();
      const hit = codeKey ? byItemCode.get(codeKey) : null;
      if (hit) itemdcodeStr = hit;
    }

    const itemdcode = itemdcodeStr != null ? parseInt(String(itemdcodeStr), 10) : NaN;
    if (!Number.isFinite(qty) || qty <= 0) continue;
    if (!Number.isFinite(itemdcode) || itemdcode <= 0) continue;

    const key = String(itemdcode);
    const prev = grouped.get(key);
    if (prev) {
      prev.qty += qty;
      continue;
    }

    const ims = itemMap.get(canonicalCode(itemdcode)) || null;
    const found = Boolean(ims);
    grouped.set(key, {
      key,
      itemdcode,
      itemcode: ims?.item_code || itemcodeIn || String(itemdcode),
      grpname: ims?.grpname || null,
      item_code: ims?.item_code || itemcodeIn || null,
      item_desc: ims?.item_desc || null,
      qty,
      month,
      type: importType,
      valid: found,
      error: found ? null : "Item not found in IMS",
    });
  }

  const rows = Array.from(grouped.values()).sort((a, b) => a.itemdcode - b.itemdcode);
  const ym = monthYmKey(month);
  const existing = await findExistingImportKeys(
    importType,
    rows.map((r) => ({ itemdcode: r.itemdcode, ym }))
  );

  for (const row of rows) {
    const existKey = `${row.itemdcode}|${ym}`;
    if (existing.has(existKey)) {
      row.valid = false;
      row.already_exists = true;
      row.error = `Already in DB for this month (${importType})`;
    }
  }

  return { month, type: importType, rows };
}

/**
 * POST /shortage/bulk-preview — Super Admin. Group + IMS desc + already_exists flags.
 * Body: { month, type: "PPC"|"WIP", data|records|rows: [...] }
 */
export const previewBulkShortages = async (req, res) => {
  try {
    const raw = pickBulkRows(req.body);
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({ success: false, message: "Upload rows are required." });
    }
    const monthRaw = req.body?.month ?? req.body?.shortage_month;
    if (!monthRaw || !String(monthRaw).trim()) {
      return res.status(400).json({ success: false, message: "Month is required." });
    }
    const importType = normalizeBulkImportType(req.body?.type ?? req.body?.import_type);
    if (!importType) {
      return res.status(400).json({
        success: false,
        message: `Import type is required (${SHORTAGE_BULK_IMPORT_TYPES.join(" or ")}).`,
      });
    }
    const { month, type, rows } = await buildBulkPreviewRows(raw, monthRaw, importType);
    if (!rows.length) {
      return res.status(400).json({
        success: false,
        message: "No valid rows. Need item and qty > 0.",
      });
    }
    return res.json({
      success: true,
      data: rows,
      total: rows.length,
      meta: { month, type },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Preview failed." });
  }
};

/**
 * POST /shortage/bulk — Super Admin only.
 * Groups by item, skips invalid / same item+month+type already in DB.
 * Body: { month: "YYYY-MM", type: "PPC"|"WIP", data|records|rows: [...] }
 */
export const bulkCreateShortages = async (req, res) => {
  try {
    const raw = pickBulkRows(req.body);
    if (!Array.isArray(raw) || raw.length === 0) {
      return res.status(400).json({ success: false, message: "Upload rows are required." });
    }
    const monthRaw = req.body?.month ?? req.body?.shortage_month;
    if (!monthRaw || !String(monthRaw).trim()) {
      return res.status(400).json({ success: false, message: "Month is required." });
    }
    const importType = normalizeBulkImportType(req.body?.type ?? req.body?.import_type);
    if (!importType) {
      return res.status(400).json({
        success: false,
        message: `Import type is required (${SHORTAGE_BULK_IMPORT_TYPES.join(" or ")}).`,
      });
    }

    const { month, type, rows } = await buildBulkPreviewRows(raw, monthRaw, importType);
    if (!rows.length) {
      return res.status(400).json({
        success: false,
        message: "No valid rows. Need item and qty > 0.",
      });
    }

    const toInsert = rows.filter((r) => r.valid !== false && !r.already_exists);
    const skipped = rows.length - toInsert.length;

    if (!toInsert.length) {
      return res.status(200).json({
        success: true,
        message: `Nothing to import. ${skipped} skipped (not in IMS or already same item + month + type).`,
        count: 0,
        skipped,
      });
    }

    const user = auditUserName(req) || "system";
    const approvedAt = new Date();
    let count = 0;

    await withTransaction(async (client) => {
      for (let i = 0; i < toInsert.length; i += BULK_INSERT_CHUNK) {
        const chunk = toInsert.slice(i, i + BULK_INSERT_CHUNK);
        const values = [];
        const params = [];
        let p = 1;
        for (const row of chunk) {
          values.push(
            `($${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}::date, '[]'::jsonb, ${SHORTAGE_STATUS.APPROVED}, true, $${p++}, $${p++}, false, $${p++}, NOW())`
          );
          params.push(row.itemdcode, row.itemcode, row.grpname || null, type, row.qty, month, user, approvedAt, user);
        }
        await client.query(
          `
          INSERT INTO ${T.SHORTAGE}
            (itemdcode, itemcode, grpname, type, qty, month, remarks, status, approved, approved_by, approved_at, is_deleted, created_by, created_at)
          VALUES ${values.join(", ")}
          `,
          params
        );
        count += chunk.length;
      }
    });

    return res.status(201).json({
      success: true,
      message:
        skipped > 0
          ? `${count} saved (${type}). ${skipped} skipped.`
          : `${count} ${type} shortage saved.`,
      count,
      skipped,
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Import failed." });
  }
};

/**
 * Shortage status column (see shortageStatus.js):
 *   0 Pending · 1 Approved · 2 Rejected · 3 Cancelled · 4 Accepted
 * Legacy `approved` stays dual-written with status. Master Report never counts Cancelled qty.
 *
 * POST /shortage/master-list
 * One row per itemdcode + calendar month (YYYY-MM). Type qty sums only that month.
 * `filters.state` = report | pending | rejected | cancelled | accepted | action_pending.
 * Without `state`, the old `filters.approved` filter applies (omitted → all statuses).
 */
const latestRemarkSql = `(CASE
  WHEN jsonb_typeof(s.remarks) = 'array' AND jsonb_array_length(s.remarks) > 0
    THEN NULLIF(BTRIM(s.remarks->-1->>'remark'), '')
  ELSE NULL
END)`;

/**
 * POST /shortage/master-list — continues below.
 */
export const getShortageMasterList = async (req, res) => {
  try {
    const filters = req.body?.filters && typeof req.body.filters === "object" ? req.body.filters : {};
    const type = filters.type != null && String(filters.type).trim() !== "" && String(filters.type).toLowerCase() !== "all"
      ? String(filters.type).trim()
      : null;
    const approved =
      filters.approved === true || filters.approved === "true" || filters.approved === 1 || filters.approved === "1"
        ? true
        : filters.approved === false || filters.approved === "false" || filters.approved === 0 || filters.approved === "0"
          ? false
          : null;
    const fromDate = String(filters.from_date ?? "").trim();
    const toDate = String(filters.to_date ?? "").trim();
    const itemdcodeFilter = filters.itemdcode != null && String(filters.itemdcode).trim() !== ""
      ? parseInt(String(filters.itemdcode), 10)
      : null;

    const values = [];
    const where = [`s.is_deleted = false`];

    if (type) {
      values.push(type);
      where.push(`s.type = $${values.length}`);
    }
    const state = SHORTAGE_STATE_SQL[String(filters.state ?? "").trim().toLowerCase()];
    if (state) {
      where.push(state);
    } else if (approved === true) {
      where.push(`s.status IN (${SHORTAGE_STATUS.APPROVED}, ${SHORTAGE_STATUS.ACCEPTED})`);
    } else if (approved === false) {
      where.push(`s.status = ${SHORTAGE_STATUS.PENDING}`);
    }
    if (fromDate) {
      values.push(fromDate.slice(0, 10));
      where.push(`s.month::date >= $${values.length}::date`);
    }
    if (toDate) {
      values.push(toDate.slice(0, 10));
      where.push(`s.month::date <= $${values.length}::date`);
    }
    if (Number.isFinite(itemdcodeFilter) && itemdcodeFilter > 0) {
      values.push(itemdcodeFilter);
      where.push(`s.itemdcode = $${values.length}`);
    }
    const grpname = String(filters.grpname ?? "").trim();
    if (grpname) {
      values.push(grpname);
      where.push(`LOWER(TRIM(COALESCE(s.grpname, ''))) = LOWER($${values.length})`);
    }

    const rows = await dbQuery(
      `SELECT
         s.itemdcode,
         to_char(s.month, 'YYYY-MM') AS year_month,
         MAX(NULLIF(TRIM(s.itemcode), '')) AS itemcode,
         MAX(NULLIF(TRIM(s.grpname), '')) AS grpname,
         COUNT(*)::int AS entry_count,
         COALESCE(SUM(COALESCE(s.qty, 0)), 0)::float AS total_shortage_qty,
         COALESCE(SUM(CASE WHEN s.type = 'PPC' THEN COALESCE(s.qty, 0) ELSE 0 END), 0)::float AS qty_ppc,
         COALESCE(SUM(CASE WHEN s.type = 'WIP' THEN COALESCE(s.qty, 0) ELSE 0 END), 0)::float AS qty_wip,
         COALESCE(SUM(CASE WHEN s.type = 'Deviation' THEN COALESCE(s.qty, 0) ELSE 0 END), 0)::float AS qty_deviation,
         COALESCE(SUM(CASE WHEN s.type = 'Additional' THEN COALESCE(s.qty, 0) ELSE 0 END), 0)::float AS qty_additional,
         MAX(s.created_at) AS created_at,
         (array_agg(NULLIF(TRIM(s.created_by), '') ORDER BY s.created_at DESC NULLS LAST))[1] AS created_by,
         (array_agg(${latestRemarkSql} ORDER BY s.created_at DESC NULLS LAST))[1] AS remarks,
         (array_agg(${latestRemarkSql} ORDER BY s.updated_at DESC NULLS LAST))[1] AS reject_remark,
         (array_agg(NULLIF(TRIM(s.updated_by), '') ORDER BY s.updated_at DESC NULLS LAST))[1] AS rejected_by,
         MAX(s.updated_at) AS rejected_at
       FROM ${T.SHORTAGE} s
       WHERE ${where.join(" AND ")}
       GROUP BY s.itemdcode, to_char(s.month, 'YYYY-MM')
       ORDER BY s.itemdcode ASC, year_month ASC`,
      values
    );

    const list = rows || [];
    const yearMonths = [...new Set(list.map((r) => r.year_month).filter(Boolean))];
    const producedMap = await getItemsMonthlyPackingUsedBatch(
      list.map((r) => r.itemdcode),
      yearMonths,
      { byMonth: true }
    );

    const data = (await enrichShortageRows(
      list.map((r) => {
        const ym = String(r.year_month || "").trim();
        const code = String(r.itemdcode).trim();
        const total = Number(r.total_shortage_qty) || 0;
        const produced = Number(producedMap.get(`${code}|${ym}`) || 0);
        return {
          id: `master-${r.itemdcode}-${ym}`,
          itemdcode: r.itemdcode,
          itemcode: r.itemcode || String(r.itemdcode),
          grpname: r.grpname || null,
          year_month: ym,
          entry_count: Number(r.entry_count) || 0,
          total_shortage_qty: total,
          type_qty: SHORTAGE_TYPES.map((typeName, i) => ({
            type: typeName,
            qty: Number(r[MASTER_TYPE_QTY_KEYS[i]]) || 0,
          })).filter((x) => x.qty > 0),
          produced_qty: produced,
          remaining_balance: total - produced,
          created_at: r.created_at || null,
          created_by: r.created_by || null,
          created_by_name: r.created_by || null,
          remarks: r.remarks || null,
          reject_remark: r.reject_remark || null,
          rejected_by: r.rejected_by || null,
          rejected_at: r.rejected_at || null,
        };
      })
    ));

    return res.json({ success: true, data, total: data.length });
  } catch (err) {
    console.error("getShortageMasterList Error:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to load master shortage report." });
  }
};

/**
 * POST /shortage/reject  { id, remarks? }
 *   remarks (optional) — appended to remarks JSON array (never overwrites history).
 * IMS cancels an entry that Production rejected (Action Pending → Rejected) → status 3 Cancelled.
 * Only an entry still in Rejected (status 2) can be cancelled here (else 409).
 */
export const rejectShortage = async (req, res) => {
  try {
    const id = parsePositiveIntId(req.body?.id);
    if (!id) return res.status(400).json({ success: false, message: "ID required" });

    const user = auditUserName(req) || "system";
    const existing = await findShortage({ id });
    if (!existing) return res.status(404).json({ success: false, message: "Not found" });
    if (Number(existing.status) !== SHORTAGE_STATUS.REJECTED) {
      return res.status(409).json({ success: false, message: "This entry is no longer Cancelled by Production. Please refresh the list." });
    }

    const remarkText = req.body?.remarks !== undefined ? String(req.body.remarks ?? "").trim() : "";
    const nextRemarks = appendRemark(existing.remarks, {
      remark: remarkText || latestRemarkText(existing.remarks) || "",
      status: SHORTAGE_STATUS.CANCELLED,
      by: user,
    });

    const [row] = await dbQuery(
      `UPDATE ${T.SHORTAGE} s
       SET approved = true, approved_by = $2, approved_at = NOW(),
           status = $3, remarks = $4::jsonb
       WHERE s.id = $1 AND s.is_deleted = false AND ${SHORTAGE_STATE_SQL.rejected}
       RETURNING s.id, s.itemdcode, s.itemcode, s.qty, s.status, s.remarks`,
      [id, user, SHORTAGE_STATUS.CANCELLED, JSON.stringify(nextRemarks)]
    );
    if (!row) {
      return res.status(409).json({ success: false, message: "This entry is no longer Cancelled by Production. Please refresh the list." });
    }

    const presented = presentShortageRow(row);
    await logActivity(req, {
      action: "update",
      entity: ENTITY,
      entity_id: id,
      details: { ims_reject: true, cancelled: true, status: SHORTAGE_STATUS.CANCELLED, by: user, remarks: presented.remarks },
      record: presented,
    });
    return res.json({ success: true, message: "Shortage cancelled.", data: presented });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Reject failed." });
  }
};

/**
 * POST /shortage/packing-deviation
 * Packing Entry → Create Deviation (special permission). Auto-approved.
 */
export const createPackingDeviation = async (req, res) => {
  try {
    if (!canCreatePackingDeviation(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Packing Deviation special permission is required.",
      });
    }

    const body = req.body || {};
    const itemdcode = parseInt(String(body.itemdcode ?? ""), 10);
    const qty = parseInt(String(body.qty ?? ""), 10);
    const remarks = String(body.remarks ?? "").trim();
    const itemcode = body.itemcode != null ? String(body.itemcode).trim() : "";

    if (!Number.isFinite(itemdcode) || itemdcode <= 0) {
      return res.status(400).json({ success: false, message: "Valid itemdcode is required." });
    }
    if (!Number.isFinite(qty) || qty < 1) {
      return res.status(400).json({ success: false, message: "Quantity must be at least 1." });
    }
    if (!remarks) {
      return res.status(400).json({ success: false, message: "Remarks are required." });
    }

    const outcome = await createShortageRecordInternal(
      {
        itemdcode,
        itemcode: itemcode || String(itemdcode),
        type: "Deviation",
        qty,
        month: normalizeShortageMonth(body.month ?? body.shortage_month ?? body.doc_dt, null),
        remarks,
      },
      req
    );

    if (!outcome.success) {
      return res.status(400).json({
        success: false,
        message: outcome.message || "Could not create packing deviation.",
      });
    }

    return res.status(201).json({
      success: true,
      message: "Deviation shortage saved and approved.",
      data: outcome.data,
    });
  } catch (err) {
    console.error("createPackingDeviation Error:", err);
    return res.status(500).json({ success: false, message: err.message || "Server error." });
  }
};

/** Safe qty/number for auto-deviation remark lines (null/NaN → "—"). */
function remarkNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? String(n) : "—";
}

/**
 * New Sticker Auto Deviation.
 *
 * Qty formula (from evaluateMonthlyPackingLimit):
 *   allowed  = shortage + floor(shortage × tolerance%)
 *   projected = month used + current packing
 *   excess   = ceil(max(0, projected − allowed))
 *
 * Auto gate formula:
 *   check = FG + current packing − schedule balance
 *   Auto when excess ≥ 1 AND (item Max not set OR check ≤ Max)
 *
 * Docs: frontend/readme/module-flow/formula.md Section 2
 */
export const autoPackingDeviation = async (req, res) => {
  try {
    const b = req.body || {};
    const itemdcode = b.itemdcode;
    const doc_no = b.doc_no != null ? String(b.doc_no).trim() : null;
    if (itemdcode == null || String(itemdcode).trim() === "") {
      return res.status(400).json({ success: false, message: "itemdcode is required." });
    }
    const args = {
      itemdcode,
      item_code: b.item_code ?? b.itemcode ?? null,
      total_qty: b.total_qty,
      packing_config: b.packing_config,
      doc_no,
      doc_dt: b.doc_dt,
      year_month: b.year_month,
      withReorder: true,
    };
    const before = await evaluateMonthlyPackingLimit(args);
    if (before.ok) return res.json({ success: true, data: { created: false, ...before } });

    // check = FG + current packing − schedule balance
    const check = (Number(before.fg_stock_qty) || 0) + (Number(before.requested_qty) || 0) - (Number(before.schedule_balance_qty) || 0);
    const max = Number(before.item_max_qty) || 0;
    const excess = Math.ceil(Number(before.excess_qty) || 0);

    if (excess < 1) {
      return res.json({ success: true, data: { created: false, skipped_auto: true, auto_check_qty: check, ...before } });
    }
    if (max > 0) {
      if (check > max) {
        return res.json({ success: true, data: { created: false, skipped_auto: true, auto_check_qty: check, ...before } });
      }
    }

    const itemcode = String(b.item_code ?? b.itemcode ?? itemdcode).trim() || String(itemdcode);
    const cur = remarkNum(before.requested_qty);
    const allowed = remarkNum(before.allowed_limit);
    const fg = remarkNum(before.fg_stock_qty);
    const shortage = remarkNum(before.base_qty);
    const schBal = remarkNum(before.schedule_balance_qty);
    // Same formulas as above — numbers for user to recalculate.
    const remarks = [
      `Auto deviation — packing #${doc_no || "—"}`,
      `Reason: packing ${cur} over allowed ${allowed}`,
      `Auto qty: +${excess}`,
      `FG: ${fg}`,
      `Shortage: ${shortage}`,
      `Schedule bal: ${schBal}`,
      `Max: ${max}`,
      `Qty formula: (month used + packing) − allowed → +${excess}`,
      `Gate formula: FG + packing − schedule bal = ${fg} + ${cur} − ${schBal} = ${remarkNum(check)} (must be ≤ max ${max})`,
    ].join("\n");

    const outcome = await createShortageRecordInternal(
      {
        itemdcode,
        itemcode,
        type: "Deviation",
        qty: excess,
        month: normalizeShortageMonth(b.doc_dt ?? b.month, null),
        remarks,
      },
      req,
      { approvedBy: "System" }
    );
    if (!outcome.success) {
      return res.status(400).json({ success: false, message: outcome.message || "Auto deviation failed.", data: before });
    }

    const after = await evaluateMonthlyPackingLimit(args);
    if (!after.ok) {
      await revertShortageRecordInternal(outcome.data?.id, req);
      return res.status(400).json({ success: false, message: "Still over limit. Auto deviation removed.", data: { created: false, before, after } });
    }
    return res.status(201).json({
      success: true,
      message: `Deviation +${excess} created.`,
      data: { created: true, excess_qty: excess, deviation: outcome.data, ...after },
    });
  } catch (err) {
    console.error("autoPackingDeviation Error:", err);
    return res.status(500).json({ success: false, message: err.message || "Server error." });
  }
};
