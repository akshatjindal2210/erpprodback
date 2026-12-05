import dbQuery from "../../../../../config/db/db.js";
import { ENGINEERING_TABLES as E } from "../../../../../config/db/dbTables.js";
import { canonicalCode } from "../../../../ims/lib/utils/erp-api/lookup/imsLookup.js";
import { fgLabelMap } from "../utils/erpItems.js";
import { enrichProductionRow } from "../utils/productionRmHelpers.js";

/** RM Store reads Item RM from Engineering. Writes stay on the Engineering screens. */
const TBL = E.ITEM_PROCESS;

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
