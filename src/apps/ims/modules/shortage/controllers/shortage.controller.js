import { findShortages, findShortage, insertShortage, updateShortages, deleteShortages } from "../models/shortage.model.js";
import { normalizeShortageMonth, SHORTAGE_BULK_IMPORT_TYPES, SHORTAGE_TYPES } from "../shortage.config.js";
import { SHORTAGE_STATUS, buildRemarkEntry, isOpenOldLine, openOldMonthSql, SHORTAGE_STATE_SQL, appendRemark, latestRemarkText, parseRemarks, applyApprovedToStatus, isShortageApproved, setShortageStatus, shortageLockedMessage, shortageStatusText } from "../shortageStatus.js";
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

/** API presents latest remark text; statuscode as a number for UI filters/badges. */
function presentShortageRow(row) {
  if (!row || typeof row !== "object") return row;
  const statuscode = Number(row.statuscode) || SHORTAGE_STATUS.PENDING;
  return {
    ...row,
    statuscode,
    status: shortageStatusText(statuscode),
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
function applyRemarksUpdate(data, existing, { by } = {}) {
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
  // New statuscode of this save, else the row's current one
  let code = Number(existing?.statuscode) || SHORTAGE_STATUS.PENDING;
  if (data.statuscode != null) code = data.statuscode;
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
 * Writes statuscode + status (+ approved_by / approved_at when approved) and appends to `remarks` JSON array.
 * Request body `approved: true` = "approve this line" action (no approved column in DB).
 */
async function applyShortageApproval(data, { mode, req, existing, autoApprove = false }) {
  data.month = normalizeShortageMonth(
    data.month ?? req?.body?.month ?? req?.body?.shortage_month,
    null
  );
  const by = auditUserName(req) || "system";

  if (autoApprove) {
    setShortageStatus(data, SHORTAGE_STATUS.APPROVED);
    data.approved_by = by;
    data.approved_at = new Date();
    if (data.remarks !== undefined) {
      const text = data.remarks == null ? "" : String(data.remarks).trim();
      data.remarks = text
        ? appendRemark([], { remark: text, status: data.statuscode, by })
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
      // Checks approve permission and sets approved / approved_by / approved_at
      applyApprovalWorkflow({ req, fields: data, incomingApproved: true, auditAsName: true });
      applyApprovedToStatus(data, null);
    } else {
      setShortageStatus(data, SHORTAGE_STATUS.PENDING);
    }
    const text = data.remarks == null ? "" : String(data.remarks).trim();
    data.remarks = text
      ? appendRemark([], { remark: text, status: data.statuscode, by })
      : [];
    return data;
  }

  // UPDATE branch
  // Protect against transient blank itemcode from frontend picker in approve drawer.
  if (data.itemcode !== undefined && normText(data.itemcode) === "" && existing?.itemcode != null) {
    data.itemcode = existing.itemcode;
  }

  // Packing deviation rows are saved without a group: keep it blank on edit.
  // Example: approved Deviation (group "") edited → group stays "", status stays approved.
  if (normText(existing?.grpname) === "") {
    delete data.grpname;
  } else {
    data.grpname = await resolveShortageGrpname(data, existing, req?.body);
  }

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
    alreadyApproved: isShortageApproved(existing?.statuscode),
    auditAsName: true,
  });

  applyApprovedToStatus(data, existing);
  applyRemarksUpdate(data, existing, { by });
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
    `SELECT a.docno, jc.pjobcardno
     FROM ${P.JC} a
     LEFT JOIN ${P.MJCNEW} jc ON jc.docno = a.mjcdocno AND jc.isdel = false
     WHERE a.docno = ANY($1::int[]) AND a.isdel = false`,
    [docnos]
  );
  const byDocno = new Map(cards.map((c) => [Number(c.docno), c]));
  return rows.map((r) => {
    // BOP line → docno of pur_bop_shortage (Purchase). Example: docno 16 → link_no "BOP 16"
    if (r.docno && String(r.grpname || "").trim().toLowerCase() === "bop") {
      return { ...r, link_no: `BOP ${r.docno}` };
    }
    // Production line → its job card no. Example: link_no "JC-14375"
    const jc = byDocno.get(Number(r.docno));
    if (!jc) return r;
    const jobCardNo = String(jc.pjobcardno || "").trim() || null;
    return { ...r, job_card_no: jobCardNo, link_no: jobCardNo };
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
    // old_month → violet row on the page (open line from a month before this one)
    res.json({ success: true, ...result, data: enrichedRows.map((row) => ({ ...row, old_month: isOpenOldLine(row) })) });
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
    // Accepted / Complete = Production has it → locked
    const lockedMsg = shortageLockedMessage(existing, "edit");
    if (lockedMsg) return res.status(409).json({ success: false, message: lockedMsg });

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
    // Accepted / Complete = Production has it → locked
    const lockedMsg = shortageLockedMessage(existing, "delete");
    if (lockedMsg) return res.status(409).json({ success: false, message: lockedMsg });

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
            `($${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}::date, '[]'::jsonb, '${shortageStatusText(SHORTAGE_STATUS.APPROVED)}', ${SHORTAGE_STATUS.APPROVED}, $${p++}, $${p++}, false, $${p++}, NOW())`
          );
          params.push(row.itemdcode, row.itemcode, row.grpname || null, type, row.qty, month, user, approvedAt, user);
        }
        // Bulk import lines are approved straight away (status 'approved', statuscode 1)
        await client.query(
          `
          INSERT INTO ${T.SHORTAGE}
            (itemdcode, itemcode, grpname, type, qty, month, remarks, status, statuscode, approved_by, approved_at, is_deleted, created_by, created_at)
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
 * Shortage statuscode column (see shortageStatus.js):
 *   0 pending · 1 approved · 2 accepted · 3 reject · 4 cancel · 5 complete
 * Master Report never counts Cancelled qty.
 *
 * POST /shortage/master-list
 * One row per itemdcode + calendar month (YYYY-MM). Type qty sums only that month.
 * `filters.state` = report | pending | rejected | cancelled | accepted | complete | action_pending.
 * Without `state`, the old `filters.approved` filter applies (true → approved/accepted/complete,
 * false → pending, omitted → all statuses).
 */
const latestRemarkSql = `(CASE
  WHEN jsonb_typeof(s.remarks) = 'array' AND jsonb_array_length(s.remarks) > 0
    THEN NULLIF(BTRIM(s.remarks->-1->>'remark'), '')
  ELSE NULL
END)`;


/** Reports send no_deviation: true → Deviation lines are left out. */
const isOn = (value) => value === true || value === "true";
const isDeviation = (line) => String(line?.type || "").toLowerCase() === "deviation";

/**
 * POST /shortage/master-list — Reports › Report: one row per item (all months added up).
 * filters: { state: "report", type?, grpname?, open_only?, no_deviation?, from_date?, to_date? }
 * Example row: MS074TW → shortage_ids [237, 617, 1104, 1636] · total 422,504 · pack 228,180 · balance 194,324 · last approved 02 Dec
 */
export const getShortageMasterList = async (req, res) => {
  try {
    const filters = req.body?.filters && typeof req.body.filters === "object" ? req.body.filters : {};
    const values = [];
    const where = ["s.is_deleted = false"];

    const state = SHORTAGE_STATE_SQL[String(filters.state ?? "").trim().toLowerCase()];
    if (state) where.push(state); // e.g. report = Approved / Accepted / Complete
    if (isOn(filters.open_only)) where.push(`s.statuscode <> ${SHORTAGE_STATUS.COMPLETE}`);
    if (isOn(filters.no_deviation)) where.push(`LOWER(COALESCE(s.type, '')) <> 'deviation'`);

    const type = String(filters.type ?? "").trim();
    if (type && type.toLowerCase() !== "all") {
      values.push(type);
      where.push(`s.type = $${values.length}`);
    }
    const grpname = String(filters.grpname ?? "").trim();
    if (grpname) {
      values.push(grpname);
      where.push(`LOWER(TRIM(COALESCE(s.grpname, ''))) = LOWER($${values.length})`);
    }
    const fromDate = String(filters.from_date ?? "").slice(0, 10);
    if (fromDate) {
      values.push(fromDate);
      where.push(`s.month >= $${values.length}::date`);
    }
    const toDate = String(filters.to_date ?? "").slice(0, 10);
    if (toDate) {
      values.push(toDate);
      where.push(`s.month <= $${values.length}::date`);
    }

    const rows = await dbQuery(
      `SELECT
         s.itemdcode,
         MAX(NULLIF(TRIM(s.itemcode), '')) AS itemcode,
         MAX(NULLIF(TRIM(s.grpname), '')) AS grpname,
         MAX(to_char(s.month, 'YYYY-MM')) AS year_month,                         -- latest month
         array_agg(DISTINCT to_char(s.month, 'YYYY-MM')) AS months,              -- every month (for Pack)
         COUNT(*)::int AS entry_count,
         array_agg(s.id ORDER BY s.id) AS shortage_ids,
         SUM(COALESCE(s.qty, 0))::float AS all_qty,                              -- every type (for Weight)
         SUM(CASE WHEN s.type = 'PPC' THEN COALESCE(s.qty, 0) ELSE 0 END)::float AS qty_ppc,
         SUM(CASE WHEN s.type = 'WIP' THEN COALESCE(s.qty, 0) ELSE 0 END)::float AS qty_wip,
         SUM(CASE WHEN s.type = 'Deviation' THEN COALESCE(s.qty, 0) ELSE 0 END)::float AS qty_deviation,
         SUM(CASE WHEN s.type = 'Additional' THEN COALESCE(s.qty, 0) ELSE 0 END)::float AS qty_additional,
         MAX(s.approved_at) AS last_approved_at,
         (CURRENT_DATE - MAX(s.approved_at)::date)::int AS age_days,
         (array_agg(${latestRemarkSql} ORDER BY s.approved_at DESC NULLS LAST) FILTER (WHERE ${latestRemarkSql} IS NOT NULL))[1] AS last_remark,
         bool_or(${openOldMonthSql("s")}) AS old_month
       FROM ${T.SHORTAGE} s
       WHERE ${where.join(" AND ")}
       GROUP BY s.itemdcode
       ORDER BY s.itemdcode`,
      values
    );

    // Pack is per month → load every month the items have, then add them up per item
    const months = [...new Set(rows.flatMap((r) => r.months || []))];
    const packMap = await getItemsMonthlyPackingUsedBatch(rows.map((r) => r.itemdcode), months, { byMonth: true });

    const data = rows.map((r) => {
      const total = (Number(r.qty_ppc) || 0) + (Number(r.qty_additional) || 0); // Total Shortage = PPC + Additional
      let pack = 0;
      for (const month of r.months || []) pack += Number(packMap.get(`${r.itemdcode}|${month}`) || 0);
      return {
        id: `master-${r.itemdcode}`,
        itemdcode: r.itemdcode,
        itemcode: r.itemcode || String(r.itemdcode),
        grpname: r.grpname || null,
        year_month: r.year_month,
        entry_count: r.entry_count,
        shortage_ids: r.shortage_ids || [],
        type_qty: SHORTAGE_TYPES.map((type, i) => ({ type, qty: Number(r[MASTER_TYPE_QTY_KEYS[i]]) || 0 })).filter((x) => x.qty > 0),
        total_shortage_qty: total,
        full_shortage_qty: Number(r.all_qty) || 0,
        produced_qty: pack,
        remaining_balance: total - pack, // Balance = Total Shortage − Pack
        last_approved_at: r.last_approved_at || null,
        age_days: r.age_days == null ? null : Number(r.age_days), // null = never approved
        last_remark: r.last_remark || null,
        old_month: Boolean(r.old_month),
      };
    });

    return res.json({ success: true, data: await enrichShortageRows(data), total: data.length });
  } catch (err) {
    console.error("getShortageMasterList Error:", err);
    return res.status(500).json({ success: false, message: err.message || "Failed to load master shortage report." });
  }
};

/** All shortage lines for these filters (the model returns at most 1000 per page). */
async function loadAllLines(filters) {
  const lines = [];
  for (let page = 1; page < 100; page++) {
    const { data = [], total = 0 } = await findShortages({ filters, page, limit: 1000, sort: { by: "id", order: "ASC" }, fields: CFG.listFields });
    lines.push(...data);
    if (!data.length || lines.length >= Number(total)) break;
  }
  return lines;
}

/** Whole days from a date to today. Example (today 17 Dec): 1 Dec → 16 */
function daysSince(time) {
  const start = new Date(time);
  start.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return Math.round((today - start) / 86400000);
}

/**
 * POST /shortage/prime-list — Reports › Primary Report: approved / accepted shortage grouped by prime item
 * (same idea as Maintain Job Card → New Shortage). Same filters as the list (type, group, open_only, no_deviation).
 * Example row:
 *   { prime_item_code: "HN005", items: [{ item_code: "HN005", qty: 279000 }, { item_code: "HN005TW", qty: 153333 }],
 *     total_qty: 432333, total_weight_kg: 432.33, entry_count: 3, shortage_ids: [1569, 1584, 1605],
 *     old_month: false, last_approved_at: "2026-12-02T…", last_remark: "…", age_days: 15 (days since the last approval) }
 */
export const getShortagePrimeList = async (req, res) => {
  try {
    const raw = req.body?.filters && typeof req.body.filters === "object" ? req.body.filters : {};
    const filters = { ...sanitizeFilters(raw, CFG.filterFields), approved: true };

    let lines = await enrichShortageRows(await loadAllLines(filters));
    if (isOn(raw.no_deviation)) lines = lines.filter((line) => !isDeviation(line));

    const groups = new Map();
    for (const line of lines) {
      const key = String(line.primitemdcode || line.itemdcode); // no prime in the item master → the item is its own prime
      let group = groups.get(key);
      if (!group) {
        group = {
          id: `prime-${key}`,
          prime_key: key,
          prime_item_code: line.primitem_code || line.item_code || line.itemcode,
          prime_item_desc: line.primitemdesc || line.item_desc || null,
          total_qty: 0,
          total_weight_kg: 0,
          entry_count: 0,
          shortage_ids: [],
          items: {}, // { "HN005": 279000, "HN005TW": 153333 }
          old_month: false,
          last_approved: 0, // latest approved_at (timestamp)
          last_remark: null,
          remark_at: 0, // approved_at of last_remark
        };
        groups.set(key, group);
      }

      const qty = Number(line.qty) || 0;
      const code = line.item_code || line.itemcode;
      group.total_qty += qty;
      group.total_weight_kg += (Number(line.item_weight) || 0) * qty;
      group.entry_count += 1;
      group.shortage_ids.push(line.id);
      group.items[code] = (group.items[code] || 0) + qty;
      if (isOpenOldLine(line)) group.old_month = true;

      // Last Approved = latest approved_at · Last Remark = latest remark (with text) by approval time
      const approvedAt = line.approved_at ? new Date(line.approved_at).getTime() : 0;
      if (approvedAt > group.last_approved) group.last_approved = approvedAt;
      const remark = latestRemarkText(line.remarks);
      if (remark && approvedAt >= group.remark_at) {
        group.remark_at = approvedAt;
        group.last_remark = remark;
      }
    }

    const data = [...groups.values()].map(({ items, last_approved, remark_at, ...group }) => ({
      ...group,
      total_weight_kg: Math.round(group.total_weight_kg * 100) / 100,
      items: Object.entries(items).map(([item_code, qty]) => ({ item_code, qty })),
      last_approved_at: last_approved ? new Date(last_approved) : null,
      age_days: last_approved ? daysSince(last_approved) : null, // Days since the last approval (null = never approved)
    }));
    return res.json({ success: true, data, total: data.length });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Failed to load the primary report." });
  }
};

/**
 * POST /shortage/complete — IMS closes Approved (1) or Accepted (2) lines → Complete (5).
 * Body: { ids: [1572, 1573], remarks?: "Closed by IMS" }. Other statuses are skipped.
 * Writes updated_by / updated_at and one remark history entry per line.
 * Example: ids [1572 (approved), 1600 (pending)] → { completed: 1, skipped: 1 }
 */
export const completeShortages = async (req, res) => {
  try {
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(parsePositiveIntId).filter(Boolean);
    if (!ids.length) return res.status(400).json({ success: false, message: "Select at least one entry." });

    const user = auditUserName(req) || "system";
    const remark = String(req.body?.remarks ?? "").trim() || "Completed in IMS";
    const entry = buildRemarkEntry({ remark, status: SHORTAGE_STATUS.COMPLETE, by: user });

    const rows = await dbQuery(
      `UPDATE ${T.SHORTAGE}
       SET statuscode = $2, status = $3, updated_by = $4, updated_at = NOW(),
           remarks = COALESCE(remarks, '[]'::jsonb) || $5::jsonb
       WHERE id = ANY($1::int[])
         AND is_deleted = false
         AND statuscode IN (${SHORTAGE_STATUS.APPROVED}, ${SHORTAGE_STATUS.ACCEPTED})
       RETURNING id`,
      [ids, SHORTAGE_STATUS.COMPLETE, shortageStatusText(SHORTAGE_STATUS.COMPLETE), user, JSON.stringify([entry])]
    );
    if (!rows.length) {
      return res.status(409).json({ success: false, message: "Only Approved or Accepted entries can be completed. Please refresh the list." });
    }

    for (const row of rows) {
      await logActivity(req, { action: "update", entity: ENTITY, entity_id: row.id, details: { completed: true, status: SHORTAGE_STATUS.COMPLETE, by: user, remarks: remark } });
    }
    const skipped = ids.length - rows.length;
    let message = `${rows.length} entr${rows.length === 1 ? "y" : "ies"} completed.`;
    if (skipped) message += ` ${skipped} skipped (not Approved / Accepted).`;
    return res.json({ success: true, message, data: { completed: rows.length, skipped } });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message || "Complete failed." });
  }
};

/**
 * POST /shortage/reject  { id, remarks? } — IMS cancels a Pending / Approved / Rejected entry.
 * Accepted, Complete or already Cancelled → 409. Remarks are appended; approved_by / approved_at stay as they are.
 */
export const rejectShortage = async (req, res) => {
  try {
    const id = parsePositiveIntId(req.body?.id);
    if (!id) return res.status(400).json({ success: false, message: "ID required" });

    const user = auditUserName(req) || "system";
    const existing = await findShortage({ id });
    if (!existing) return res.status(404).json({ success: false, message: "Not found" });

    const remark = String(req.body?.remarks ?? "").trim() || latestRemarkText(existing.remarks);
    const nextRemarks = appendRemark(existing.remarks, { remark, status: SHORTAGE_STATUS.CANCELLED, by: user });

    // Only Pending (0), Approved (1) or Rejected (3) can be cancelled
    const [row] = await dbQuery(
      `UPDATE ${T.SHORTAGE} s
       SET statuscode = $2, status = $3, remarks = $4::jsonb
       WHERE s.id = $1
         AND s.is_deleted = false
         AND s.statuscode IN (${SHORTAGE_STATUS.PENDING}, ${SHORTAGE_STATUS.APPROVED}, ${SHORTAGE_STATUS.REJECTED})
       RETURNING s.id, s.itemdcode, s.itemcode, s.qty, s.status, s.statuscode, s.remarks`,
      [id, SHORTAGE_STATUS.CANCELLED, shortageStatusText(SHORTAGE_STATUS.CANCELLED), JSON.stringify(nextRemarks)]
    );
    if (!row) {
      return res.status(409).json({ success: false, message: "Only Pending, Approved or Rejected entries can be cancelled. Please refresh the list." });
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
