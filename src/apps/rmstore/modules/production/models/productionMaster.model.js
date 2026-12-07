import dbQuery, { withTransaction } from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E } from "../../../../../config/db/dbTables.js";
import { canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { resolvePrimeItemDcode } from "../../../../engineering/modules/item-process/models/itemProcess.model.js";
import { fgLabelMap, resolveProductionSnapshot } from "../utils/erpItems.js";
import { enrichProductionRow } from "../utils/productionRmHelpers.js";

/**
 * Item RM lives on Engineering `eng_item_process.rm_items` (one row per prime item).
 * RM Store writes `rm_items` + the row approval (is_approved / approved_by / approved_at, shared with the process);
 * process columns are never touched.
 */
const TBL = E.ITEM_PROCESS;

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

const SELECT_COLS = `
  item_dcode,
  rm_items,
  is_approved AS approved,
  approved_by,
  approved_at,
  is_deleted,
  deleted_by,
  deleted_at,
  created_by,
  created_at,
  updated_by,
  updated_at
`;

const HAS_RM = `jsonb_typeof(COALESCE(rm_items, '[]'::jsonb)) = 'array' AND jsonb_array_length(COALESCE(rm_items, '[]'::jsonb)) > 0`;

const FILTER_COLUMN = {
  item_dcode: "item_dcode",
  approved: "is_approved",
};

const SORT_COLUMN = {
  item_dcode: "item_dcode",
  item_code: "item_dcode",
  approved: "is_approved",
  created_at: "created_at",
  updated_at: "updated_at",
};

function normalizeApprovedFilter(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "approved", "y", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "pending", "draft", "n", "off"].includes(normalized)) return false;
  }
  return value;
}

function sortSql(sort = {}) {
  const col = SORT_COLUMN[sort.by] || "item_dcode";
  const order = sort.order === "ASC" ? "ASC" : "DESC";
  return `${col} ${order}`;
}

async function attachFgLabels(rows) {
  const labels = await fgLabelMap();
  return (rows || []).map((row) => {
    const fg = labels.get(canonicalCode(row.item_dcode));
    return enrichProductionRow({
      ...row,
      item_code: fg?.item_code || row.item_code || "",
      item_desc: fg?.item_desc || row.item_desc || "",
    });
  });
}

function buildWhere(filters = {}) {
  const values = [];
  let i = 1;
  const conds = ["is_deleted = false", HAS_RM];

  for (const [key, rawVal] of Object.entries(filters)) {
    if (rawVal === undefined || rawVal === null || rawVal === "") continue;
    if (key === "from_date") {
      values.push(rawVal);
      conds.push(`created_at >= $${i++}`);
      continue;
    }
    if (key === "to_date") {
      values.push(rawVal);
      conds.push(`created_at <= $${i++}`);
      continue;
    }
    const column = FILTER_COLUMN[key];
    if (!column) continue;
    const val = key === "approved" ? normalizeApprovedFilter(rawVal) : rawVal;
    values.push(val);
    conds.push(`${column} = $${i++}`);
  }

  return { where: `WHERE ${conds.join(" AND ")}`, values };
}

export const findProductions = async ({ filters = {}, search, sort = {}, page = 1, limit = 10 }) => {
  const { where, values } = buildWhere(filters);
  const safePage = Math.max(1, Number(page) || 1);
  const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 10));
  const orderBy = sortSql(sort);

  if (search && String(search).trim()) {
    const rows = await dbQuery(`SELECT ${SELECT_COLS} FROM ${TBL} ${where} ORDER BY ${orderBy}`, values);
    const labeled = await attachFgLabels(rows);
    const q = String(search).trim().toLowerCase();
    const matched = labeled.filter((row) => {
      const blob = `${row.item_dcode} ${row.item_code || ""} ${row.item_desc || ""} ${JSON.stringify(row.rm_items || [])}`.toLowerCase();
      return blob.includes(q);
    });
    const start = (safePage - 1) * safeLimit;
    return {
      data: matched.slice(start, start + safeLimit),
      total: matched.length,
      page: safePage,
      limit: safeLimit,
    };
  }

  const [{ count }] = await dbQuery(`SELECT COUNT(*) FROM ${TBL} ${where}`, values);
  const rows = await dbQuery(
    `SELECT ${SELECT_COLS} FROM ${TBL} ${where} ORDER BY ${orderBy} LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
    [...values, safeLimit, (safePage - 1) * safeLimit]
  );

  return {
    data: await attachFgLabels(rows),
    total: Number(count),
    page: safePage,
    limit: safeLimit,
  };
};

export const findProduction = async (filters) => {
  const keys = Object.keys(filters).filter(
    (k) => FILTER_COLUMN[k] && filters[k] !== undefined && filters[k] !== null && filters[k] !== ""
  );
  if (!keys.length) return null;
  const values = keys.map((k) => (k === "approved" ? normalizeApprovedFilter(filters[k]) : filters[k]));
  const conds = keys.map((k, idx) => `${FILTER_COLUMN[k]} = $${idx + 1}`).join(" AND ");
  const [row] = await dbQuery(
    `SELECT ${SELECT_COLS} FROM ${TBL} WHERE ${conds} AND is_deleted = false AND ${HAS_RM} LIMIT 1`,
    values
  );
  if (!row) return null;
  const [labeled] = await attachFgLabels([row]);
  return labeled;
};

/** One FG whose Engineering RM list includes this wire. */
export const findProductionFgForRmWire = async ({ item_code, item_dcode } = {}) => {
  const code = item_code ? String(item_code).trim() : "";
  const dcodeNum = item_dcode != null && item_dcode !== "" ? Number(item_dcode) : NaN;
  const dcode = Number.isFinite(dcodeNum) && dcodeNum > 0 ? dcodeNum : null;
  if (!code && dcode == null) return null;

  const values = [];
  let i = 1;
  const rmMatch = [];
  if (code) {
    rmMatch.push(`UPPER(TRIM(COALESCE(elem->>'rm_item_code', ''))) = UPPER(TRIM($${i++}::text))`);
    values.push(code);
  }
  if (dcode != null) {
    rmMatch.push(`NULLIF(TRIM(COALESCE(elem->>'rm_item_dcode', '')), '')::bigint = $${i++}::bigint`);
    values.push(dcode);
  }

  const [row] = await dbQuery(
    `SELECT item_dcode
     FROM ${TBL}
     WHERE is_deleted = false
       AND ${HAS_RM}
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(rm_items, '[]'::jsonb)) elem
         WHERE ${rmMatch.join(" OR ")}
       )
     ORDER BY is_approved DESC NULLS LAST, item_dcode DESC
     LIMIT 1`,
    values
  );
  if (!row) return null;

  const fg = (await fgLabelMap()).get(canonicalCode(row.item_dcode));
  const fgCode = fg?.item_code ? String(fg.item_code).trim() : "";
  if (!fgCode) return null;
  return { fg_item_code: fgCode, fg_item_desc: fg?.item_desc ? String(fg.item_desc).trim() : null };
};

/** Approved Engineering rows whose RM list includes this wire. */
export async function findApprovedFgItemsForRmWire({ item_code, item_dcode } = {}) {
  const code = item_code ? String(item_code).trim().replace(/\s+/g, " ") : "";
  const dcodeNum = item_dcode != null && item_dcode !== "" ? Number(item_dcode) : NaN;
  const dcode = Number.isFinite(dcodeNum) && dcodeNum > 0 ? dcodeNum : null;
  if (!code && dcode == null) return [];

  const values = [];
  let i = 1;
  const rmMatch = [];
  if (code) {
    rmMatch.push(
      `regexp_replace(UPPER(TRIM(COALESCE(elem->>'rm_item_code', ''))), '\\s+', ' ', 'g') = $${i++}::text`
    );
    values.push(code.toUpperCase());
  }
  if (dcode != null) {
    rmMatch.push(`NULLIF(TRIM(COALESCE(elem->>'rm_item_dcode', '')), '')::bigint = $${i++}::bigint`);
    values.push(dcode);
  }

  const rows = await dbQuery(
    `SELECT DISTINCT item_dcode
     FROM ${TBL}
     WHERE is_deleted = false
       AND is_approved = true
       AND ${HAS_RM}
       AND EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(rm_items, '[]'::jsonb)) elem
         WHERE ${rmMatch.join(" OR ")}
       )`,
    values
  );

  return attachFgLabels(rows);
}

/** Approved RM lists. Wire order in rm_items is the sequence (1 = primary). */
export async function findApprovedProductionRowsLite() {
  const rows = await dbQuery(
    `SELECT item_dcode, rm_items FROM ${TBL} WHERE is_deleted = false AND is_approved = true AND ${HAS_RM}`
  );
  return attachFgLabels(rows);
}

const rmDcodes = (list) => (Array.isArray(list) ? list : []).map((r) => Number(r?.rm_item_dcode)).filter((n) => n > 0);

/**
 * Item RM write — changes `rm_items` and the row approval (is_approved / approved_by / approved_at).
 * Approval is one flag per item row, shared with the Engineering process. Process columns are never touched.
 * `approval` = { approved, approved_by, approved_at } from applyApprovalWorkflow (pending when not approved).
 * @returns {{ changed: boolean }}
 */
export async function saveProductionRm({ item_dcode, rm_items, user, allowUpdate = true, approval = {} }) {
  const dcode = Number(item_dcode);
  if (!(dcode > 0)) throw httpError(400, "Select a production item.");
  if ((await resolvePrimeItemDcode(dcode)) !== dcode) {
    throw httpError(400, "This is a finish item. Select its prime item.");
  }
  const ids = [...new Set((Array.isArray(rm_items) ? rm_items : []).map((r) => Number(r?.rm_item_dcode ?? r)).filter((n) => n > 0))];
  const { rm_items: rm } = await resolveProductionSnapshot(dcode, ids);
  const ok = approval?.approved === true;
  const approvedBy = ok ? approval.approved_by ?? user : null;
  const approvedAt = ok ? approval.approved_at ?? new Date() : null;

  return withTransaction(async (client) => {
    const { rows } = await client.query(`SELECT rm_items, is_deleted FROM ${TBL} WHERE item_dcode = $1 FOR UPDATE`, [dcode]);
    const alive = rows[0] && rows[0].is_deleted !== true;
    const prev = alive ? rmDcodes(rows[0].rm_items) : [];
    if (!allowUpdate && prev.length) throw httpError(409, "RM already mapped.");
    if (allowUpdate && !prev.length) throw httpError(404, "RM mapping not found. Use New to add it.");

    const json = JSON.stringify(rm);
    if (alive) {
      if (prev.length && prev.join() === rmDcodes(rm).join()) return { changed: false };
      await client.query(
        `UPDATE ${TBL}
         SET rm_items = $2::jsonb, updated_by = $3, updated_at = NOW(),
             is_approved = $4, approved_by = $5, approved_at = $6
         WHERE item_dcode = $1`,
        [dcode, json, user, ok, approvedBy, approvedAt]
      );
    } else {
      await client.query(
        `INSERT INTO ${TBL} (item_dcode, rm_items, created_by, is_approved, approved_by, approved_at)
         VALUES ($1, $2::jsonb, $3, $4, $5, $6)
         ON CONFLICT (item_dcode) DO UPDATE SET
           rm_items = EXCLUDED.rm_items, is_deleted = false, deleted_by = NULL, deleted_at = NULL,
           created_by = EXCLUDED.created_by, created_at = NOW(),
           is_approved = EXCLUDED.is_approved, approved_by = EXCLUDED.approved_by,
           approved_at = EXCLUDED.approved_at`,
        [dcode, json, user, ok, approvedBy, approvedAt]
      );
    }
    return { changed: true };
  });
}

/** Authorize / un-authorize the RM list only (no RM change). */
export async function setProductionRmApproval({ item_dcode, fields }) {
  const ok = fields?.approved === true;
  const [row] = await dbQuery(
    `UPDATE ${TBL}
     SET is_approved = $2, approved_by = $3, approved_at = $4
     WHERE item_dcode = $1 AND is_deleted = false AND ${HAS_RM}
     RETURNING item_dcode`,
    [Number(item_dcode), ok, ok ? fields.approved_by ?? null : null, ok ? fields.approved_at ?? new Date() : null]
  );
  if (!row) throw httpError(404, "RM mapping not found.");
  return { item_dcode: Number(item_dcode) };
}

/**
 * Clear the RM list. If the item has no Engineering process, the row is soft-deleted (item is blank again,
 * so New works). Otherwise only the RM list is cleared and the process stays.
 */
export async function deleteProductionRm({ item_dcode, user }) {
  const [row] = await dbQuery(
    `UPDATE ${TBL}
     SET rm_items = '[]'::jsonb,
         is_deleted = (prime_process IS NULL AND finish_process IS NULL),
         deleted_by = CASE WHEN prime_process IS NULL AND finish_process IS NULL THEN $2 ELSE deleted_by END,
         deleted_at = CASE WHEN prime_process IS NULL AND finish_process IS NULL THEN NOW() ELSE deleted_at END,
         is_approved = CASE WHEN prime_process IS NULL AND finish_process IS NULL THEN false ELSE is_approved END,
         approved_by = CASE WHEN prime_process IS NULL AND finish_process IS NULL THEN NULL ELSE approved_by END,
         approved_at = CASE WHEN prime_process IS NULL AND finish_process IS NULL THEN NULL ELSE approved_at END
     WHERE item_dcode = $1 AND is_deleted = false AND ${HAS_RM} RETURNING item_dcode`,
    [Number(item_dcode), user ?? null]
  );
  if (!row) throw httpError(404, "RM mapping not found.");
  return { item_dcode: Number(item_dcode) };
}
